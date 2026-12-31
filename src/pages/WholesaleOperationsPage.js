import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { useToast } from '../components/ToastProvider';
import { formatCurrency } from '../utils/currency';
import * as wholesaleApi from '../api/wholesale';
import * as transfersApi from '../api/transfers';
import * as productUnitsApi from '../api/productUnits';
import { enqueueHttp, isOfflineBackupEnabled } from '../offline/offlineBackup';
import OfflineQueueIndicator from '../components/OfflineQueueIndicator';
import Modal from '../components/Modal';
import BarcodeScannerModal from '../components/BarcodeScannerModal';
import ProductLiveSearchField from '../components/ProductLiveSearchField';
import { refreshAffectedProducts } from '../utils/inventoryRefresh';
import { ensureSupplierByName } from '../utils/suppliers';
import LoadingDots from '../components/LoadingDots';
import { useAppLanguage } from '../utils/localization';
import { filterBranchesByAccess, filterBranchesByType, formatBranchInventoryLabel, groupBranchesByInventoryType, normalizeBranchType } from '../utils/branchTypes';
import { clampAvailableQuantity, getProductStockAtBranch, getReservedLineQuantity } from '../utils/branchStock';
import { formatDateTime, getOperationSearchValues, getProductDisplayMeta, matchesDateField, matchesFilterText, withItemNames } from '../utils/inventoryFilters';
import { findLoadedSerializedUnit, findProductByScanCode, mergeSerializedUnitLine, productTrackType } from '../utils/transferScan';
import { canCompleteManagerStageAsActor, directorApproverNameFromRow } from '../utils/approvalAuth';
import * as storageLocationsApi from '../api/storageLocations';
import ShelfAssignField from '../components/ShelfAssignField';
import { confirmAdditionalShelf, normalizeShelfIds, shelfLabelText } from '../utils/shelves';

function labelForArea(area, op, t) {
  const prefix = String(area || 'wholesale').toLowerCase() === 'warehouse' ? t('Warehouse') : t('Distribution');
  const suffix = op === 'purchase' ? t('Purchase') : op === 'transfer' ? t('Transfer') : op === 'adjustment' ? t('Adjustment') : t('Refund');
  return `${prefix} ${suffix}`;
}

function normalizeReviewStatus(value) {
  return String(value || '').toLowerCase() === 'cancelled' ? 'cancelled' : 'accepted';
}

function categoryForProduct(products, productId, variantId, fallbackName) {
  const meta = getProductDisplayMeta(products, productId, variantId, { productName: fallbackName, name: fallbackName });
  const named = String(fallbackName || meta.productName || '').trim().toLowerCase();
  const match = meta.product || (named
    ? (Array.isArray(products) ? products : []).find((entry) => String(entry?.name || '').trim().toLowerCase() === named)
    : null);
  return String(match?.category || 'Uncategorized').trim() || 'Uncategorized';
}

function normalizeReviewItemsForCompare(items = []) {
  return (Array.isArray(items) ? items : []).map((item, index) => ({
    lineId: String(item?.lineId || `${index + 1}`),
    productId: String(item?.productId || ''),
    variantId: String(item?.variantId || ''),
    qty: Math.max(0, Number(item?.qty || 0)),
    unitIds: Array.isArray(item?.unitIds) ? item.unitIds.map(String).filter(Boolean) : [],
    selectedUnits: Array.isArray(item?.selectedUnits)
      ? item.selectedUnits.map((unit) => ({
          unitId: String(unit?.unitId || ''),
          imei: String(unit?.imei || '').trim(),
          serialNumber: String(unit?.serialNumber || '').trim()
        }))
      : [],
    serializedEntries: Array.isArray(item?.serializedEntries)
      ? item.serializedEntries.map((entry) => ({
          imei: String(entry?.imei || '').trim(),
          serialNumber: String(entry?.serialNumber || '').trim()
        }))
      : [],
    status: normalizeReviewStatus(item?.status)
  }));
}

function asStringArray(values = []) {
  return Array.from(new Set((Array.isArray(values) ? values : [values]).map((value) => String(value || '').trim()).filter(Boolean)));
}

function normalizeConflictCode(value = '') {
  return String(value || '').trim().toLowerCase();
}

function buildReviewConflict(error) {
  const data = error?.data && typeof error.data === 'object' ? error.data : {};
  const unavailableUnitIds = asStringArray(data?.unavailableUnitIds);
  const unavailableUnitCodes = asStringArray(data?.unavailableUnitCodes);
  const hasQuantityConflict = Number.isFinite(Number(data?.availableQty)) || Number.isFinite(Number(data?.lockedQty));
  if (unavailableUnitIds.length === 0 && unavailableUnitCodes.length === 0 && !hasQuantityConflict) return null;
  return {
    message: String(data?.error || error?.message || '').trim(),
    unavailableUnitIds,
    unavailableUnitCodes,
    unavailableUnitIdSet: new Set(unavailableUnitIds.map(String)),
    unavailableUnitCodeSet: new Set(unavailableUnitCodes.map((value) => normalizeConflictCode(value))),
    currentStock: Number.isFinite(Number(data?.currentStock)) ? Number(data.currentStock) : null,
    lockedQty: Number.isFinite(Number(data?.lockedQty)) ? Number(data.lockedQty) : null,
    availableQty: Number.isFinite(Number(data?.availableQty)) ? Number(data.availableQty) : null
  };
}

function getItemConflictState(item = {}, reviewConflict = null) {
  if (!reviewConflict) return { hasConflict: false, selectedUnits: [], unitIdConflicts: 0 };
  const selectedUnits = [
    ...(Array.isArray(item?.selectedUnits) ? item.selectedUnits : []),
    ...(Array.isArray(item?.serializedEntries) ? item.serializedEntries : [])
  ].map((unit) => {
    const unitId = String(unit?.unitId || '').trim();
    const code = normalizeConflictCode(unit?.imei || unit?.serialNumber || '');
    const isConflict = (unitId && reviewConflict.unavailableUnitIdSet.has(unitId))
      || (code && reviewConflict.unavailableUnitCodeSet.has(code));
    return { ...unit, isConflict };
  });
  const unitIdConflicts = asStringArray(item?.unitIds).filter((id) => reviewConflict.unavailableUnitIdSet.has(String(id))).length;
  return {
    hasConflict: selectedUnits.some((unit) => unit.isConflict) || unitIdConflicts > 0,
    selectedUnits,
    unitIdConflicts
  };
}

function formatAdjustmentTypeLabel(value, t) {
  return String(value || '').toLowerCase() === 'decrease' ? t('Decrease') : t('Increase');
}

function summarizeAdjustmentType(row, items, t) {
  const itemTypes = Array.from(new Set(
    (Array.isArray(items) ? items : [])
      .map((item) => String(item?.adjustmentType || '').toLowerCase())
      .filter(Boolean)
  ));
  if (itemTypes.length > 1) return t('Mixed Adjustment');
  if (itemTypes.length === 1) return formatAdjustmentTypeLabel(itemTypes[0], t);
  return formatAdjustmentTypeLabel(row?.adjustmentType || 'increase', t);
}

function getAdjustmentTypePillStyle(label) {
  const lower = String(label || '').toLowerCase();
  if (lower.includes('decrease')) {
    return { background: '#fef2f2', border: '1px solid #fecaca', color: '#b91c1c' };
  }
  if (lower.includes('mixed')) {
    return { background: '#fffbeb', border: '1px solid #fde68a', color: '#92400e' };
  }
  return { background: '#ecfdf5', border: '1px solid #a7f3d0', color: '#047857' };
}

function computeOperationValue(row = {}) {
  const items = Array.isArray(row?.items) ? row.items : [];
  if (items.length > 0) {
    const summed = items.reduce((sum, item) => sum + (Number(item?.qty || 0) * Number(item?.cost || 0)), 0);
    if (summed > 0) return summed;
  }
  if (String(row?.operationType || '').toLowerCase() === 'refund') return Number(row?.requestedAmount || 0);
  return Number(row?.cost || 0) * Math.max(1, Number(row?.qty || 0));
}

function WholesaleOperationsPage({ operationType, operationArea = 'wholesale' }) {
  const { t } = useAppLanguage();
  const toast = useToast();
  const dispatch = useDispatch();
  const products = useSelector(s => s.products.products);
  const branches = useSelector(s => s.branches.branches);
  const suppliers = useSelector(s => s.suppliers?.suppliers || []);
  const settings = useSelector(s => s.settings);
  const auth = useSelector(s => s.auth);
  const currentBranchId = useSelector(s => s.settings.currentBranchId);
  const offlineBackupAllowed = isOfflineBackupEnabled(settings);
  const roleLower = String(auth.role || '').toLowerCase();
  const assigned = auth.user?.assignedBranches || 'all';

  const branchOptions = useMemo(() => {
    return Array.isArray(branches) ? branches : [];
  }, [branches]);
  const accessibleBranchOptions = useMemo(
    () => filterBranchesByAccess(branchOptions, {
      role: auth.role,
      assigned,
      branchId: auth.user?.branchId
    }),
    [assigned, auth.role, auth.user?.branchId, branchOptions]
  );
  const allowedBranchIds = useMemo(() => {
    if (roleLower === 'superadmin' || roleLower === 'admin' || assigned === 'all') return null;
    return new Set(
      [auth.user?.branchId, ...(Array.isArray(assigned) ? assigned : [assigned])]
        .map((value) => String(value || '').trim())
        .filter(Boolean)
    );
  }, [assigned, auth.user?.branchId, roleLower]);
  const normalizedArea = String(operationArea || 'wholesale').toLowerCase() === 'warehouse' ? 'warehouse' : 'wholesale';
  const scopedBranchOptions = useMemo(
    () => filterBranchesByType(accessibleBranchOptions, normalizedArea),
    [accessibleBranchOptions, normalizedArea]
  );
  const hasScopedBranches = scopedBranchOptions.length > 0;
  const hasEnoughTransferBranches = branchOptions.length >= 2;
  const createBlockedMessage = useMemo(() => {
    if (!hasScopedBranches) {
      return normalizedArea === 'warehouse'
        ? t('Create at least one warehouse branch before recording warehouse purchases, transfers, or adjustments.')
        : t('Create at least one distribution branch before recording distribution purchases, transfers, or adjustments.');
    }
    if (operationType === 'transfer' && !hasEnoughTransferBranches) {
      return t('Create at least two branches before making transfers.');
    }
    return '';
  }, [hasEnoughTransferBranches, hasScopedBranches, normalizedArea, operationType, t]);

  const branchNameById = useMemo(() => {
    const map = new Map();
    branches.forEach(branch => map.set(branch.id, branch.name || branch.code || branch.id));
    return map;
  }, [branches]);
  const branchTypeById = useMemo(() => {
    const map = new Map();
    branches.forEach(branch => map.set(String(branch.id), String(branch.branchType || 'retail').toLowerCase()));
    return map;
  }, [branches]);
  const inventoryTypeForBranch = useCallback((targetBranchId) => {
    return normalizeBranchType(branchTypeById.get(String(targetBranchId || '')) || 'retail');
  }, [branchTypeById]);

  const [statusFilter, setStatusFilter] = useState('pending_director');
  const [operations, setOperations] = useState([]);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [selectedRow, setSelectedRow] = useState(null);
  const [decisionRemark, setDecisionRemark] = useState('');
  const [reviewing, setReviewing] = useState(false);
  const [reviewConflict, setReviewConflict] = useState(null);
  const [items, setItems] = useState([]);
  const [reviewItems, setReviewItems] = useState([]);
  const [serializedUnits, setSerializedUnits] = useState([]);
  const [serializedUnitsQuery, setSerializedUnitsQuery] = useState('');
  const [serializedLoading, setSerializedLoading] = useState(false);
  const [serializedEntriesText, setSerializedEntriesText] = useState('');
  const [serializedScanInput, setSerializedScanInput] = useState('');
  const [serializedBatchMode, setSerializedBatchMode] = useState(true);
  const [serializedCameraOpen, setSerializedCameraOpen] = useState(false);
  const pageSize = 50;
  const [trackingQuery, setTrackingQuery] = useState('');
  const [trackingDateField, setTrackingDateField] = useState('created');
  const [trackingDateFrom, setTrackingDateFrom] = useState('');
  const [trackingDateTo, setTrackingDateTo] = useState('');

  const [productId, setProductId] = useState('');
  const [productQuery, setProductQuery] = useState('');
  const [variantId, setVariantId] = useState('');
  const [branchId, setBranchId] = useState(scopedBranchOptions[0]?.id || '');
  const [fromBranchId, setFromBranchId] = useState(scopedBranchOptions[0]?.id || '');
  const [toBranchId, setToBranchId] = useState(scopedBranchOptions.find(branch => String(branch.id) !== String(scopedBranchOptions[0]?.id || ''))?.id || '');
  const [qty, setQty] = useState(1);
  const [packName, setPackName] = useState('');
  const [cost, setCost] = useState('');
  const [requestedAmount, setRequestedAmount] = useState('');
  const [adjustmentType, setAdjustmentType] = useState('increase');
  const [supplier, setSupplier] = useState('');
  const [transactionTitle, setTransactionTitle] = useState('');
  const [reason, setReason] = useState('');
  const [remark, setRemark] = useState('');
  const [shelves, setShelves] = useState([]);
  const [shelfIds, setShelfIds] = useState([]);

  const selectedProduct = useMemo(() => products.find(product => String(product.id) === String(productId)) || null, [productId, products]);
  const filteredProducts = useMemo(() => {
    const term = String(productQuery || '').trim().toLowerCase();
    if (!term) return [];
    return products.filter((product) => {
      const variantText = Array.isArray(product.variants)
        ? product.variants.map((variant) => `${variant.label || ''} ${variant.sku || ''} ${variant.barcode || ''}`).join(' ')
        : '';
      const hay = `${product.name || ''} ${product.sku || ''} ${product.barcode || ''} ${product.category || ''} ${variantText}`.toLowerCase();
      return hay.includes(term);
    });
  }, [productQuery, products]);
  const selectedVariant = useMemo(() => {
    if (!selectedProduct || !variantId) return null;
    return (selectedProduct.variants || []).find(v => String(v.id) === String(variantId)) || null;
  }, [selectedProduct, variantId]);
  const selectedTrackType = String(selectedVariant?.trackType || selectedProduct?.trackType || 'quantity');
  useEffect(() => {
    if (operationType === 'refund') return;
    if (!selectedProduct) {
      setCost('');
      return;
    }
    const nextCost = Number(selectedProduct.costPrice || 0);
    setCost(Number.isFinite(nextCost) ? String(nextCost) : '');
    if (operationType === 'purchase') setShelfIds(normalizeShelfIds(selectedProduct.shelfIds));
  }, [operationType, productId, variantId, selectedProduct]);

  useEffect(() => {
    let ignore = false;
    storageLocationsApi.listStorageLocations({ includeInactive: true })
      .then((rows) => { if (!ignore) setShelves(Array.isArray(rows) ? rows : []); })
      .catch(() => { if (!ignore) setShelves([]); });
    return () => { ignore = true; };
  }, []);

  async function createShelf(name) {
    const created = await storageLocationsApi.createStorageLocation(name);
    setShelves((prev) => [...prev.filter((row) => String(row.id) !== String(created.id)), created]);
    return created;
  }
  const grants = useMemo(() => (Array.isArray(auth.grants) ? auth.grants : []), [auth.grants]);
  const canDirectorApprove = roleLower === 'superadmin' || roleLower === 'admin' || roleLower === 'director'
    || (normalizedArea === 'warehouse' ? grants.includes('approve_warehouse_director') : grants.includes('approve_distribution_director'));
  const canManagerApprove = roleLower === 'superadmin' || roleLower === 'admin' || roleLower === 'manager'
    || (normalizedArea === 'warehouse' ? grants.includes('approve_warehouse_manager') : grants.includes('approve_distribution_manager'));
  const canViewCost = roleLower === 'superadmin' || roleLower === 'admin' || grants.includes('view_profit') || grants.includes('view_financials');
  const canCreateRequest = useMemo(() => {
    if (roleLower === 'superadmin' || roleLower === 'admin') return true;
    if (operationType === 'transfer') {
      return normalizedArea === 'warehouse' ? grants.includes('add_warehouse_transfers') : grants.includes('add_wholesale_transfers');
    }
    if (operationType === 'purchase') {
      return normalizedArea === 'warehouse' ? grants.includes('add_warehouse_purchases') : grants.includes('add_wholesale_purchases');
    }
    if (operationType === 'adjustment') {
      return normalizedArea === 'warehouse' ? grants.includes('add_warehouse_adjustments') : grants.includes('add_wholesale_adjustments');
    }
    if (operationType === 'refund') {
      return normalizedArea === 'warehouse' ? grants.includes('add_warehouse_refunds') : grants.includes('add_distribution_refunds');
    }
    return false;
  }, [grants, normalizedArea, operationType, roleLower]);
  const defaultBranchIdRef = useRef(scopedBranchOptions[0]?.id || '');
  const defaultTransferToBranchIdRef = useRef(branchOptions.find(branch => String(branch.id) !== String(scopedBranchOptions[0]?.id || ''))?.id || '');
  const serializedScanInputRef = useRef(null);
  const productSearchInputRef = useRef(null);
  const qtyInputRef = useRef(null);
  const productScanBusyRef = useRef(false);
  const transferFromBranchOptions = useMemo(
    () => filterBranchesByType(accessibleBranchOptions, normalizedArea),
    [accessibleBranchOptions, normalizedArea]
  );
  const transferToBranchOptions = useMemo(
    () => branchOptions.filter(branch => String(branch.id) !== String(fromBranchId || '')),
    [branchOptions, fromBranchId]
  );
  const groupedTransferFromOptions = useMemo(
    () => groupBranchesByInventoryType(transferFromBranchOptions),
    [transferFromBranchOptions]
  );
  const groupedTransferToOptions = useMemo(
    () => groupBranchesByInventoryType(transferToBranchOptions),
    [transferToBranchOptions]
  );
  useEffect(() => {
    if (!isCreateOpen || operationType !== 'transfer') return;
    // #region debug-point C:transfer-branch-options
    fetch('http://127.0.0.1:7777/event', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: 'reconciliation-transfer-bugs', runId: 'pre-fix', hypothesisId: 'C', location: 'WholesaleOperationsPage.js:transfer-branch-options', msg: '[DEBUG] Transfer branch options recalculated', data: { user: String(auth.user?.name || auth.user?.username || ''), currentBranchId: String(currentBranchId || ''), fromBranchId: String(fromBranchId || ''), toBranchId: String(toBranchId || ''), scopedBranchOptions: transferFromBranchOptions.map((branch) => ({ id: String(branch?.id || ''), name: String(branch?.name || '') })), branchOptions: branchOptions.map((branch) => ({ id: String(branch?.id || ''), name: String(branch?.name || '') })), transferToBranchOptions: transferToBranchOptions.map((branch) => ({ id: String(branch?.id || ''), name: String(branch?.name || '') })), grants: Array.isArray(auth.grants) ? auth.grants : [] }, ts: Date.now() }) }).catch(() => {});
    // #endregion
  }, [auth.grants, auth.user?.name, auth.user?.username, branchOptions, currentBranchId, fromBranchId, isCreateOpen, operationType, toBranchId, transferFromBranchOptions, transferToBranchOptions]);
  const serializedEntries = useMemo(() => String(serializedEntriesText || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(line => {
    const parts = line.split(/[,\t|]/).map(part => part.trim()).filter(Boolean);
    return { imei: parts[0] || '', serialNumber: parts[1] || parts[0] || '' };
  }), [serializedEntriesText]);
  const usesSerializedSelection = selectedTrackType === 'serialized' && (operationType === 'transfer' || (operationType === 'adjustment' && adjustmentType === 'decrease'));
  const sourceBranchId = operationType === 'transfer' ? fromBranchId : branchId;
  const sourceInventoryType = operationType === 'transfer'
    ? inventoryTypeForBranch(fromBranchId)
    : inventoryTypeForBranch(branchId) || normalizedArea;
  const quantityIsCapped = selectedTrackType !== 'serialized'
    && (operationType === 'transfer' || (operationType === 'adjustment' && adjustmentType === 'decrease'));
  const availableStock = getProductStockAtBranch(selectedProduct, {
    variantId,
    branchId: sourceBranchId,
    inventoryType: sourceInventoryType
  });
  const remainingAvailable = Math.max(0, availableStock - getReservedLineQuantity(items, productId, variantId));
  const selectedPack = operationType === 'transfer'
    ? ((selectedProduct?.packs || []).find((pack) => pack.name === packName) || null)
    : null;
  const packFactor = operationType !== 'transfer' || selectedTrackType === 'serialized' || !selectedPack
    ? 1
    : Math.max(1, Math.floor(Number(selectedPack.quantity) || 1));
  const pieceQuantity = Math.abs(Number(qty) || 0) * packFactor;
  const maxEntry = packFactor > 1 ? Math.floor(remainingAvailable / packFactor) : remainingAvailable;
  const quantityDisabled = selectedTrackType === 'serialized' || (quantityIsCapped && maxEntry <= 0);

  useEffect(() => {
    if (!isCreateOpen) return;
    setProductId('');
    setProductQuery('');
    setVariantId('');
    setPackName('');
    setTransactionTitle('');
  }, [isCreateOpen]);

  useEffect(() => {
    if (selectedTrackType === 'serialized' && !usesSerializedSelection) {
      setQty(Math.max(0, serializedEntries.length));
    }
  }, [selectedTrackType, serializedEntries.length, usesSerializedSelection]);

  useEffect(() => {
    if (!quantityIsCapped || selectedTrackType === 'serialized') return;
    setQty((prev) => {
      if (maxEntry > 0 && Number(prev || 0) < 1) return 1;
      return clampAvailableQuantity(prev, maxEntry);
    });
  }, [quantityIsCapped, maxEntry, selectedTrackType]);

  useEffect(() => {
    defaultBranchIdRef.current = scopedBranchOptions[0]?.id || '';
    defaultTransferToBranchIdRef.current = branchOptions.find(branch => String(branch.id) !== String(scopedBranchOptions[0]?.id || ''))?.id || '';
  }, [branchOptions, scopedBranchOptions]);

  useEffect(() => {
    if (operationType !== 'transfer') {
      if (scopedBranchOptions.length === 0) {
        if (branchId) setBranchId('');
        return;
      }
      if (!scopedBranchOptions.some(branch => branch.id === branchId)) {
        setBranchId(scopedBranchOptions[0].id);
      }
    }
  }, [branchId, operationType, scopedBranchOptions]);

  useEffect(() => {
    if (operationType === 'transfer') {
      if (transferFromBranchOptions.length === 0) {
        if (fromBranchId) setFromBranchId('');
        return;
      }
      if (!transferFromBranchOptions.some(branch => branch.id === fromBranchId)) {
        setFromBranchId(transferFromBranchOptions[0].id);
      }
    }
  }, [fromBranchId, operationType, transferFromBranchOptions]);

  useEffect(() => {
    if (operationType === 'transfer') {
      if (transferToBranchOptions.length === 0) {
        if (toBranchId) setToBranchId('');
        return;
      }
      if (!transferToBranchOptions.some(branch => branch.id === toBranchId)) {
        setToBranchId(transferToBranchOptions[0].id);
      }
    }
  }, [operationType, toBranchId, transferToBranchOptions]);

  useEffect(() => {
    if (!branchId && scopedBranchOptions[0]?.id) setBranchId(scopedBranchOptions[0].id);
    if (!fromBranchId && scopedBranchOptions[0]?.id) {
      setFromBranchId(scopedBranchOptions[0].id || '');
    }
    if (!toBranchId && transferToBranchOptions[0]?.id) {
      setToBranchId(transferToBranchOptions[0].id || '');
    }
  }, [branchId, fromBranchId, scopedBranchOptions, toBranchId, transferToBranchOptions]);

  useEffect(() => {
    setVariantId('');
    setCost('');
    setRequestedAmount('');
    setAdjustmentType('increase');
    setSupplier('');
    setTransactionTitle('');
    setReason('');
    setRemark('');
    if (operationType === 'transfer') {
      setFromBranchId(defaultBranchIdRef.current);
      setToBranchId(defaultTransferToBranchIdRef.current);
    } else {
      setBranchId(defaultBranchIdRef.current);
    }
  }, [normalizedArea, operationType]);

  useEffect(() => {
    async function run() {
      const shouldLoad = selectedTrackType === 'serialized' && (operationType === 'transfer' || (operationType === 'adjustment' && adjustmentType === 'decrease'));
      if (!shouldLoad || !productId || !(operationType === 'transfer' ? fromBranchId : branchId)) {
        setSerializedUnits([]);
        return;
      }
      setSerializedLoading(true);
      try {
        const result = await productUnitsApi.listProductUnits({
          productId,
          variantId,
          branchId: operationType === 'transfer' ? fromBranchId : branchId,
          inventoryType: operationType === 'transfer' ? inventoryTypeForBranch(fromBranchId) : normalizedArea,
          status: 'in_stock',
          query: serializedUnitsQuery,
          pageSize: 50
        });
        setSerializedUnits(prev => {
          const selectedIds = new Set(prev.filter(unit => unit.selected).map(unit => unit._id));
          const basketIds = new Set(items.flatMap((line) => (Array.isArray(line.unitIds) ? line.unitIds : []).map(String)));
          return (Array.isArray(result?.rows) ? result.rows : [])
            .filter((unit) => !basketIds.has(String(unit._id)))
            .map(unit => ({ ...unit, selected: selectedIds.has(unit._id) }));
        });
      } catch (e) {
        toast.show(String(e?.message || t('Failed to load serialized units')), { type: 'error' });
        setSerializedUnits([]);
      } finally {
        setSerializedLoading(false);
      }
    }
    run();
  }, [adjustmentType, branchId, fromBranchId, inventoryTypeForBranch, normalizedArea, operationType, productId, selectedTrackType, serializedUnitsQuery, toast, variantId, t]);

  useEffect(() => {
    const basketIds = new Set(items.flatMap((line) => (Array.isArray(line.unitIds) ? line.unitIds : []).map(String)));
    if (basketIds.size === 0) return;
    setSerializedUnits((prev) => {
      const next = prev.filter((unit) => !basketIds.has(String(unit._id)));
      return next.length === prev.length ? prev : next;
    });
  }, [items]);

  const loadOperations = useCallback(async (options = {}) => {
    if (operations.length === 0) setLoading(true);
    try {
      if (operationType === 'transfer') {
        const counterpartArea = normalizedArea === 'warehouse' ? 'wholesale' : 'warehouse';
        const [primaryWorkflowResult, counterpartWorkflowResult, retailTransferRows] = await Promise.all([
          wholesaleApi.listOperations({
            operationType,
            status: statusFilter,
            operationArea: normalizedArea,
            force: !!options.force
          }),
          wholesaleApi.listOperations({
            operationType,
            status: statusFilter,
            operationArea: counterpartArea,
            force: !!options.force
          }),
          transfersApi.listRequests({ status: statusFilter, limit: 500 })
        ]);
        const rawWorkflowRows = [
          ...(Array.isArray(primaryWorkflowResult) ? primaryWorkflowResult : (Array.isArray(primaryWorkflowResult?.rows) ? primaryWorkflowResult.rows : [])),
          ...(Array.isArray(counterpartWorkflowResult) ? counterpartWorkflowResult : (Array.isArray(counterpartWorkflowResult?.rows) ? counterpartWorkflowResult.rows : []))
        ];
        const workflowRows = rawWorkflowRows
          .filter((row) => {
            const fromInventory = String(row?.fromInventoryType || row?.operationArea || '').toLowerCase();
            const toInventory = String(row?.toInventoryType || row?.operationArea || '').toLowerCase();
            return fromInventory === normalizedArea || toInventory === normalizedArea;
          })
          .filter((row, index, collection) => (
            collection.findIndex((entry) => String(entry?._id || entry?.clientId || '') === String(row?._id || row?.clientId || '')) === index
          ));
        const inboundRetailTransfers = (Array.isArray(retailTransferRows) ? retailTransferRows : [])
          .filter((row) => {
            const fromInventory = inventoryTypeForBranch(row.from || row.fromBranchId);
            const toInventory = inventoryTypeForBranch(row.to || row.toBranchId);
            return fromInventory === normalizedArea || toInventory === normalizedArea;
          })
          .map((row) => ({
            ...row,
            approvalMode: 'legacy_transfer',
            operationType: 'transfer',
            fromBranchId: row.from,
            toBranchId: row.to,
            fromInventoryType: inventoryTypeForBranch(row.from),
            toInventoryType: inventoryTypeForBranch(row.to),
            initiatedByName: row.initiatorName || row.initiatedByName || '',
            initiatedByRole: row.initiatorRole || row.initiatedByRole || '',
            cost: 0,
            requestedAmount: 0
          }));
        const combined = [...workflowRows, ...inboundRetailTransfers]
          .sort((a, b) => new Date(b.updatedAt || b.createdAt || 0).getTime() - new Date(a.updatedAt || a.createdAt || 0).getTime());
        // #region debug-point C:transfer-merge
        fetch('http://127.0.0.1:7777/event', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: 'transfer-visibility-value', runId: 'pre-fix', hypothesisId: 'C', location: 'WholesaleOperationsPage.js:loadOperations:transfer-merge', msg: '[DEBUG] Transfer page merged workflow and legacy rows', data: { normalizedArea, statusFilter, workflowCount: workflowRows.length, inboundRetailCount: inboundRetailTransfers.length, combinedCount: combined.length, workflowRows: workflowRows.slice(0, 20).map((row) => ({ id: String(row?._id || row?.clientId || ''), status: String(row?.status || ''), operationArea: String(row?.operationArea || ''), fromBranchId: String(row?.fromBranchId || row?.from || ''), toBranchId: String(row?.toBranchId || row?.to || ''), approvalMode: String(row?.approvalMode || '') })), inboundRetailRows: inboundRetailTransfers.slice(0, 20).map((row) => ({ id: String(row?._id || row?.clientId || ''), status: String(row?.status || ''), fromBranchId: String(row?.fromBranchId || ''), toBranchId: String(row?.toBranchId || ''), approvalMode: String(row?.approvalMode || '') })) }, ts: Date.now() }) }).catch(() => {});
        // #endregion
        setOperations(combined);
        setTotal(combined.length);
      } else {
        const workflowResult = await wholesaleApi.listOperations({
          operationType,
          status: statusFilter,
          operationArea: normalizedArea,
          force: !!options.force
        });
        const workflowRows = Array.isArray(workflowResult)
          ? workflowResult
          : (Array.isArray(workflowResult?.rows) ? workflowResult.rows : []);
        const scopedRows = workflowRows.filter((row) => {
          if (operationType === 'purchase' || operationType === 'adjustment' || operationType === 'refund') {
            return String(row.operationArea || normalizedArea).toLowerCase() === normalizedArea;
          }
          return true;
        });
        setOperations(scopedRows);
        setTotal(scopedRows.length);
      }
    } catch (e) {
      const msg = String(e?.message || '');
      if (!/404|not found/i.test(msg)) {
        toast.show(msg || t('Failed to load wholesale operations'), { type: 'error' });
      }
      setOperations([]);
      setTotal(0);
    } finally {
      setLoading(false);
    }
  }, [inventoryTypeForBranch, normalizedArea, operationType, operations.length, statusFilter, toast, t]);

  useEffect(() => {
    loadOperations();
  }, [loadOperations]);
  useEffect(() => {
    setPage(1);
  }, [normalizedArea, operationType, statusFilter]);

  const filteredOperations = useMemo(() => {
    return operations.filter((row) => {
      if (!matchesFilterText(getOperationSearchValues(row, products, branchNameById), trackingQuery)) {
        return false;
      }
      return matchesDateField(row, trackingDateField, trackingDateFrom, trackingDateTo);
    });
  }, [branchNameById, operations, products, trackingDateField, trackingDateFrom, trackingDateTo, trackingQuery]);

  useEffect(() => {
    setPage(1);
  }, [trackingQuery, trackingDateField, trackingDateFrom, trackingDateTo]);

  const totalPages = Math.max(1, Math.ceil(filteredOperations.length / pageSize));
  const pageRows = useMemo(
    () => filteredOperations.slice((page - 1) * pageSize, (page - 1) * pageSize + pageSize),
    [filteredOperations, page, pageSize]
  );
  const selectedAdjustmentLabel = useMemo(
    () => summarizeAdjustmentType(selectedRow, reviewItems, t),
    [reviewItems, selectedRow, t]
  );

  function resetForm() {
    setProductId('');
    setProductQuery('');
    setVariantId('');
    setQty(1);
    setPackName('');
    setCost('');
    setRequestedAmount('');
    setAdjustmentType('increase');
    setSupplier('');
    setReason('');
    setRemark('');
    setShelfIds([]);
    setItems([]);
    setSerializedUnits([]);
    setSerializedUnitsQuery('');
    setSerializedEntriesText('');
    setSerializedScanInput('');
  }

  function maskCostValue(value) {
    return canViewCost ? formatCurrency(Number(value || 0), settings) : '****';
  }

  function appendSerializedEntry(value) {
    const text = String(value || '').trim();
    if (!text) return;
    const nextLines = String(serializedEntriesText || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (nextLines.some(line => {
      const first = line.split(/[,\t|]/).map(part => part.trim()).filter(Boolean)[0] || '';
      return first === text;
    })) {
      toast.show(t('This IMEI is already in the entry list'), { type: 'error' });
      return;
    }
    setSerializedEntriesText(prev => prev ? `${prev}\n${text}` : text);
    setSerializedScanInput('');
    if (serializedBatchMode) {
      setTimeout(() => {
        try { serializedScanInputRef.current?.focus(); } catch {}
      }, 0);
    }
  }

  function openReview(row) {
    setSelectedRow(row);
    setReviewConflict(null);
    setDecisionRemark('');
    setReviewItems(
      Array.isArray(row.items) && row.items.length > 0
        ? row.items.map((item, index) => ({
            lineId: item.lineId || `${index + 1}`,
            productId: item.productId,
            variantId: item.variantId || '',
            qty: Number(item.qty || 0),
            unitIds: Array.isArray(item.unitIds) ? item.unitIds.map(String) : [],
            selectedUnits: Array.isArray(item.selectedUnits) ? item.selectedUnits.map(unit => ({ unitId: unit?.unitId || '', imei: unit?.imei || '', serialNumber: unit?.serialNumber || '' })) : [],
            serializedEntries: Array.isArray(item.serializedEntries) ? item.serializedEntries.map(entry => ({ imei: entry?.imei || '', serialNumber: entry?.serialNumber || '' })) : [],
            cost: Number(item.cost || 0),
            requestedAmount: Number(item.requestedAmount || 0),
            adjustmentType: item.adjustmentType || 'increase',
            supplier: item.supplier || '',
            reason: item.reason || '',
            remark: item.remark || '',
            status: normalizeReviewStatus(item.status)
          }))
        : [{
            lineId: '1',
            productId: row.productId,
            variantId: row.variantId || '',
            qty: Number(row.qty || 0),
            unitIds: Array.isArray(row.unitIds) ? row.unitIds.map(String) : [],
            selectedUnits: Array.isArray(row.selectedUnits) ? row.selectedUnits.map(unit => ({ unitId: unit?.unitId || '', imei: unit?.imei || '', serialNumber: unit?.serialNumber || '' })) : [],
            serializedEntries: Array.isArray(row.serializedEntries) ? row.serializedEntries.map(entry => ({ imei: entry?.imei || '', serialNumber: entry?.serialNumber || '' })) : [],
            cost: Number(row.cost || 0),
            requestedAmount: Number(row.requestedAmount || 0),
            adjustmentType: row.adjustmentType || 'increase',
            supplier: row.supplier || '',
            reason: row.reason || '',
            remark: row.remark || '',
            status: 'accepted'
          }]
    );
  }

  const hasManagerTransferReviewChanges = useMemo(() => {
    if (!selectedRow) return false;
    if (String(selectedRow.approvalMode || '').toLowerCase() !== 'workflow') return false;
    if (!['transfer', 'adjustment'].includes(String(selectedRow.operationType || '').toLowerCase())) return false;
    if (String(selectedRow.status || '').toLowerCase() !== 'pending_manager') return false;
    const originalSource = Array.isArray(selectedRow.items) && selectedRow.items.length > 0
      ? selectedRow.items
      : [{
          lineId: '1',
          productId: selectedRow.productId,
          variantId: selectedRow.variantId || '',
          qty: Number(selectedRow.qty || 0),
          unitIds: Array.isArray(selectedRow.unitIds) ? selectedRow.unitIds.map(String) : [],
          selectedUnits: Array.isArray(selectedRow.selectedUnits) ? selectedRow.selectedUnits : [],
          serializedEntries: Array.isArray(selectedRow.serializedEntries) ? selectedRow.serializedEntries : [],
          status: 'accepted'
        }];
    const original = normalizeReviewItemsForCompare(originalSource);
    const reviewed = normalizeReviewItemsForCompare(reviewItems);
    return JSON.stringify(original) !== JSON.stringify(reviewed);
  }, [reviewItems, selectedRow]);

  const canActOnSelectedRow = useMemo(() => {
    if (!selectedRow) return false;
    const canManagerThisRow = canManagerApprove && canCompleteManagerStageAsActor(
      { name: auth.user?.name, role: auth.role },
      directorApproverNameFromRow(selectedRow)
    );
    if (String(selectedRow.approvalMode || '').toLowerCase() === 'workflow') {
      return (selectedRow.status === 'pending_director' && canDirectorApprove) || (selectedRow.status === 'pending_manager' && canManagerThisRow);
    }
    const sourceBranch = String(selectedRow.from || selectedRow.fromBranchId || '');
    const destinationBranch = String(selectedRow.to || selectedRow.toBranchId || '');
    const canSeeDirectorStage = !allowedBranchIds || allowedBranchIds.has(sourceBranch) || allowedBranchIds.has(destinationBranch);
    const canSeeManagerStage = !allowedBranchIds || allowedBranchIds.has(destinationBranch);
    if (selectedRow.status === 'pending_director' || selectedRow.status === 'pending_approval') {
      return canDirectorApprove && canSeeDirectorStage;
    }
    if (selectedRow.status === 'pending_manager') {
      return canManagerThisRow && canSeeManagerStage;
    }
    return false;
  }, [allowedBranchIds, auth.role, auth.user?.name, canDirectorApprove, canManagerApprove, selectedRow]);

  async function reviewAction(type) {
    if (!selectedRow || reviewing) return;
    const remark = String(decisionRemark || '').trim();
    if (!remark) {
      toast.show(type === 'approve' ? t('Approval remark is required') : t('Rejection remark is required'), { type: 'error' });
      return;
    }
    setReviewing(true);
    try {
      const payload = {
        remark,
        reason: remark,
        approverName: auth.user?.name || auth.user?.username || 'unknown',
        approverRole: auth.role || ''
      };
      const affectedProductIds = Array.from(new Set(reviewItems.map(item => String(item.productId || '')).filter(Boolean)));
      const reviewedPayloadItems = reviewItems.map(item => ({ ...item, status: normalizeReviewStatus(item.status) }));
      let response = null;
      if (String(selectedRow.approvalMode || '').toLowerCase() === 'workflow') {
        // #region debug-point E:frontend-workflow-approval
        fetch('http://127.0.0.1:7777/event', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: 'warehouse-transfer-source-stock', runId: 'pre-fix', hypothesisId: 'E', location: 'WholesaleOperationsPage.js:reviewAction-workflow', msg: '[DEBUG] Frontend workflow approval triggered', data: { action: type, operationId: String(selectedRow?._id || selectedRow?.clientId || ''), approvalId: String(selectedRow?.approvalId || ''), status: String(selectedRow?.status || ''), operationArea: String(selectedRow?.operationArea || ''), operationType: String(selectedRow?.operationType || ''), fromBranchId: String(selectedRow?.fromBranchId || ''), toBranchId: String(selectedRow?.toBranchId || ''), fromInventoryType: String(selectedRow?.fromInventoryType || ''), toInventoryType: String(selectedRow?.toInventoryType || ''), itemCount: reviewedPayloadItems.length, user: String(auth.user?.name || auth.user?.username || '') }, ts: Date.now() }) }).catch(() => {});
        // #endregion
        if (type === 'approve') {
          response = await wholesaleApi.approveOperation(selectedRow, {
            ...payload,
            items: reviewedPayloadItems,
            resubmitToDirector: hasManagerTransferReviewChanges
          });
        } else {
          await wholesaleApi.rejectOperation(selectedRow, payload);
        }
      } else if (type === 'approve') {
        // #region debug-point E:frontend-legacy-approval
        fetch('http://127.0.0.1:7777/event', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: 'warehouse-transfer-source-stock', runId: 'pre-fix', hypothesisId: 'E', location: 'WholesaleOperationsPage.js:reviewAction-legacy', msg: '[DEBUG] Frontend legacy approval triggered', data: { action: type, operationId: String(selectedRow?._id || selectedRow?.clientId || ''), status: String(selectedRow?.status || ''), operationArea: String(selectedRow?.operationArea || ''), operationType: String(selectedRow?.operationType || ''), fromBranchId: String(selectedRow?.fromBranchId || selectedRow?.from || ''), toBranchId: String(selectedRow?.toBranchId || selectedRow?.to || ''), fromInventoryType: String(selectedRow?.fromInventoryType || ''), toInventoryType: String(selectedRow?.toInventoryType || ''), itemCount: reviewedPayloadItems.length, user: String(auth.user?.name || auth.user?.username || '') }, ts: Date.now() }) }).catch(() => {});
        // #endregion
        response = await transfersApi.approve({
          id: selectedRow._id || selectedRow.clientId,
          ...payload,
          items: reviewedPayloadItems
        });
      } else {
        await transfersApi.reject({
          id: selectedRow._id || selectedRow.clientId,
          ...payload
        });
      }
      const nextStatus = String(response?.status || '').toLowerCase();
      if (type === 'approve') {
        if (String(selectedRow.approvalMode || '').toLowerCase() !== 'workflow') {
          if (nextStatus === 'pending_manager') {
            toast.show(t('Director approval recorded. Waiting for destination branch manager approval.'), { type: 'success' });
          } else {
            toast.show(t('Transfer approved and stock updated'), { type: 'success' });
          }
        } else if (nextStatus === 'pending_director') {
          toast.show(t('Changes resubmitted for director approval'), { type: 'success' });
        } else if (nextStatus === 'pending_manager') {
          toast.show(t('Director approval recorded. Waiting for manager approval.'), { type: 'success' });
        } else {
          toast.show(t('Request updated'), { type: 'success' });
        }
      } else {
        toast.show(t('Request rejected'), { type: 'success' });
      }
      setOperations(prev => prev.filter(item => String(item._id || item.clientId) !== String(selectedRow._id || selectedRow.clientId)));
      setSelectedRow(null);
      setReviewConflict(null);
      setDecisionRemark('');
      void loadOperations({ force: true });
      if (type === 'approve' && nextStatus === 'approved') {
        void refreshAffectedProducts(dispatch, affectedProductIds);
      }
    } catch (e) {
      const msg = String(e?.message || '');
      if (/404|not found/i.test(msg)) {
        void loadOperations({ force: true });
        setSelectedRow(null);
        setReviewConflict(null);
        setDecisionRemark('');
        toast.show(t('Request was already processed. List refreshed.'), { type: 'warning' });
      } else {
        setReviewConflict(buildReviewConflict(e));
        toast.show(msg || t(`Failed to ${type} request`), { type: 'error' });
      }
    } finally {
      setReviewing(false);
    }
  }

  function itemNameFields(pid, vid, extra = {}) {
    const meta = getProductDisplayMeta(products, pid, vid, extra);
    return { name: meta.productName, productName: meta.productName, sku: meta.sku };
  }

  function focusProductSearch() {
    requestAnimationFrame(() => {
      try { productSearchInputRef.current?.focus(); } catch {}
    });
  }

  function focusQtyInput() {
    requestAnimationFrame(() => {
      try {
        qtyInputRef.current?.focus();
        qtyInputRef.current?.select();
      } catch {}
    });
  }

  function addSerializedUnitToBasket(unit, productHint) {
    const pid = String(unit?.productId || productHint?.id || productId || '');
    const vid = String(unit?.variantId || '');
    const names = itemNameFields(pid, vid, productHint || {});
    let duplicate = false;
    let added = false;
    setItems((prev) => {
      const result = mergeSerializedUnitLine(prev, {
        productId: pid,
        variantId: vid,
        unit,
        names,
        extra: {
          cost: Number(cost || 0),
          requestedAmount: Number(requestedAmount || 0),
          adjustmentType,
          supplier: supplier.trim(),
          reason: reason.trim(),
          remark: remark.trim(),
          status: 'accepted'
        }
      });
      duplicate = result.duplicate;
      added = result.added;
      return result.items;
    });
    if (duplicate) {
      toast.show(t('This serialized unit is already in the transfer list'), { type: 'warning' });
      return false;
    }
    if (added) {
      setSerializedUnits((prev) => prev.filter((row) => String(row._id) !== String(unit?._id || unit?.unitId || '')));
      setSerializedUnitsQuery('');
      toast.show(t('Added {name} to transfer', { name: names.productName || pid }), { type: 'success' });
    }
    return added;
  }

  async function handleProductScan(rawCode) {
    const code = String(rawCode || '').trim();
    if (!code || productScanBusyRef.current) return;
    productScanBusyRef.current = true;
    try {
      const loadedUnit = findLoadedSerializedUnit(serializedUnits, code);
      if (loadedUnit && (operationType === 'transfer' || usesSerializedSelection)) {
        addSerializedUnitToBasket(loadedUnit, selectedProduct);
        setProductQuery('');
        focusProductSearch();
        return;
      }
      const scanned = findProductByScanCode(products, code);
      const uniqueMatch = !scanned.product && filteredProducts.length === 1 ? filteredProducts[0] : null;
      const product = scanned.product || uniqueMatch;
      if (product) {
        const track = productTrackType(product);
        setProductId(product.id);
        setVariantId(scanned.variantId || '');
        setPackName('');
        setProductQuery('');
        if (track === 'quantity') {
          setQty(1);
          focusQtyInput();
        } else {
          focusProductSearch();
          if (operationType === 'transfer') {
            toast.show(t('Scan an IMEI or serial to add this unit'), { type: 'info' });
          }
        }
        return;
      }
      try {
        const lookedUp = await productUnitsApi.lookupProductUnit(code);
        if (!lookedUp) throw new Error('not found');
        const sourceId = operationType === 'transfer' ? fromBranchId : branchId;
        if (String(lookedUp.branchId || '') !== String(sourceId || '')) {
          toast.show(t('Serialized item is not at the selected source branch'), { type: 'error' });
          return;
        }
        const expectedType = operationType === 'transfer'
          ? inventoryTypeForBranch(fromBranchId)
          : (inventoryTypeForBranch(branchId) || normalizedArea);
        if (String(lookedUp.inventoryType || 'retail') !== String(expectedType || 'retail')) {
          toast.show(t('Serialized item is not in this inventory'), { type: 'error' });
          return;
        }
        if (!['in_stock', 'reserved'].includes(String(lookedUp.status || ''))) {
          toast.show(t('Serialized item is not available'), { type: 'error' });
          return;
        }
        setProductId(String(lookedUp.productId || ''));
        setVariantId(String(lookedUp.variantId || ''));
        setProductQuery('');
        if (operationType === 'transfer' || usesSerializedSelection) {
          addSerializedUnitToBasket(lookedUp);
        }
        focusProductSearch();
      } catch {
        toast.show(t('No product or serialized unit matched this scan'), { type: 'error' });
      }
    } finally {
      productScanBusyRef.current = false;
    }
  }

  async function addCurrentItem() {
    if (createBlockedMessage) {
      toast.show(createBlockedMessage, { type: 'error' });
      return;
    }
    if (operationType === 'purchase' && selectedProduct) {
      const shelfOk = await confirmAdditionalShelf(selectedProduct.name, selectedProduct.shelfIds, shelfIds, shelves);
      if (!shelfOk) return;
    }
    if (!productId) {
      toast.show(t('Select a product'), { type: 'error' });
      return;
    }
    if (!Number.isFinite(Number(qty)) || Number(qty) <= 0) {
      toast.show(t('Quantity must be greater than zero'), { type: 'error' });
      return;
    }
    if (quantityIsCapped && Number(qty) > maxEntry) {
      toast.show(t('Quantity cannot exceed available stock ({count})', { count: selectedPack ? `${maxEntry} ${selectedPack.name}` : remainingAvailable }), { type: 'error' });
      return;
    }
    if (usesSerializedSelection && serializedUnits.filter(unit => unit.selected).length !== Number(qty)) {
      toast.show(operationType === 'transfer' ? t('Select the exact serialized units to transfer') : t('Select the exact serialized units to remove'), { type: 'error' });
      return;
    }
    if (selectedTrackType === 'serialized' && !usesSerializedSelection && serializedEntries.length !== Number(qty)) {
      toast.show(t('Enter the exact serialized units to add'), { type: 'error' });
      return;
    }
    setItems(prev => [...prev, withItemNames(products, {
      lineId: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
      productId,
      variantId: variantId || '',
      qty: pieceQuantity,
      entryLabel: selectedPack ? `${Number(qty)} ${selectedPack.name}` : '',
      unitIds: usesSerializedSelection ? serializedUnits.filter(unit => unit.selected).map(unit => unit._id) : [],
      selectedUnits: usesSerializedSelection ? serializedUnits.filter(unit => unit.selected).map(unit => ({ unitId: unit._id, imei: unit.imei || '', serialNumber: unit.serialNumber || '' })) : [],
      serializedEntries: selectedTrackType === 'serialized' && !usesSerializedSelection ? serializedEntries : [],
      cost: Number(cost || 0),
      requestedAmount: Number(requestedAmount || 0),
      adjustmentType,
      supplier: supplier.trim(),
      reason: reason.trim(),
      remark: remark.trim(),
      shelfIds: operationType === 'purchase' ? normalizeShelfIds(shelfIds) : [],
      status: 'accepted'
    })]);
    setVariantId('');
    setShelfIds([]);
    setQty(1);
    setPackName('');
    setCost('');
    setRequestedAmount('');
    setAdjustmentType('increase');
    setSupplier('');
    setReason('');
    setRemark('');
    setSerializedEntriesText('');
    setSerializedScanInput('');
  }

  function removeItem(lineId) {
    setItems(prev => prev.filter(item => item.lineId !== lineId));
  }

  async function submit() {
    if (saving) return;
    if (createBlockedMessage) {
      toast.show(createBlockedMessage, { type: 'error' });
      return;
    }
    const nextItems = items.length > 0 ? items : null;
    if (!nextItems && !productId) {
      toast.show(t('Select a product'), { type: 'error' });
      return;
    }
    if (!nextItems && (!Number.isFinite(Number(qty)) || Number(qty) <= 0)) {
      toast.show(t('Quantity must be greater than zero'), { type: 'error' });
      return;
    }
    if (!nextItems && operationType === 'purchase' && selectedProduct) {
      const shelfOk = await confirmAdditionalShelf(selectedProduct.name, selectedProduct.shelfIds, shelfIds, shelves);
      if (!shelfOk) return;
    }
    if (!nextItems && quantityIsCapped && Number(qty) > maxEntry) {
      toast.show(t('Quantity cannot exceed available stock ({count})', { count: selectedPack ? `${maxEntry} ${selectedPack.name}` : remainingAvailable }), { type: 'error' });
      return;
    }
    if (!nextItems && !reason.trim()) {
      toast.show(t('Reason is required'), { type: 'error' });
      return;
    }
    if (operationType === 'transfer') {
      if (!fromBranchId || !toBranchId) {
        toast.show(t('Select both source and destination branches'), { type: 'error' });
        return;
      }
      if (fromBranchId === toBranchId) {
        toast.show(t('Source and destination branches must be different'), { type: 'error' });
        return;
      }
      if (!nextItems && usesSerializedSelection && serializedUnits.filter(unit => unit.selected).length !== Number(qty)) {
        toast.show(operationType === 'transfer' ? t('Select the exact serialized units to transfer') : t('Select the exact serialized units to remove'), { type: 'error' });
        return;
      }
    } else if (!branchId) {
      toast.show(t('Select a branch'), { type: 'error' });
      return;
    }
    if (!nextItems && selectedTrackType === 'serialized' && !usesSerializedSelection && serializedEntries.length !== Number(qty)) {
      toast.show(t('Enter the exact serialized units to add'), { type: 'error' });
      return;
    }

    let supplierName = supplier.trim();
    if (operationType === 'purchase' && supplierName) {
      try {
        const ensuredSupplier = await ensureSupplierByName({ name: supplierName, suppliers, dispatch, offlineBackupAllowed });
        supplierName = ensuredSupplier?.name || supplierName;
      } catch (e) {
        toast.show(String(e?.message || t('Failed to save supplier')), { type: 'error' });
        return;
      }
    }

    const clientId = `${normalizedArea}-${operationType}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const payload = {
      clientId,
      operationArea: normalizedArea,
      operationType,
      productId: nextItems ? nextItems[0]?.productId : productId,
      variantId: nextItems ? (nextItems[0]?.variantId || undefined) : (variantId || undefined),
      qty: nextItems ? Number(nextItems.reduce((sum, item) => sum + Number(item.qty || 0), 0)) : pieceQuantity,
      cost: Number(cost || 0),
      requestedAmount: Number(requestedAmount || 0),
      adjustmentType,
      supplier: supplierName,
      transactionTitle: transactionTitle.trim() || '',
      reason: reason.trim(),
      remark: remark.trim(),
      branchId: operationType === 'transfer' ? undefined : branchId,
      fromBranchId: operationType === 'transfer' ? fromBranchId : undefined,
      toBranchId: operationType === 'transfer' ? toBranchId : undefined,
      fromInventoryType: operationType === 'transfer' ? inventoryTypeForBranch(fromBranchId) : normalizedArea,
      toInventoryType: operationType === 'transfer' ? inventoryTypeForBranch(toBranchId) : normalizedArea,
      productName: nextItems
        ? (nextItems[0]?.productName || nextItems[0]?.name || '')
        : getProductDisplayMeta(products, productId, variantId).productName,
      items: (nextItems || [withItemNames(products, {
        lineId: '1',
        productId,
        variantId: variantId || '',
        qty: pieceQuantity,
        unitIds: usesSerializedSelection ? serializedUnits.filter(unit => unit.selected).map(unit => unit._id) : [],
        selectedUnits: usesSerializedSelection ? serializedUnits.filter(unit => unit.selected).map(unit => ({ unitId: unit._id, imei: unit.imei || '', serialNumber: unit.serialNumber || '' })) : [],
        serializedEntries: selectedTrackType === 'serialized' && !usesSerializedSelection ? serializedEntries : [],
        cost: Number(cost || 0),
        requestedAmount: Number(requestedAmount || 0),
        remark: remark.trim(),
        reason: reason.trim(),
        adjustmentType,
        supplier: supplier.trim(),
        shelfIds: operationType === 'purchase' ? normalizeShelfIds(shelfIds) : [],
        status: 'accepted'
      })]).map((item) => withItemNames(products, item))
    };

    const optimistic = {
      ...payload,
      _id: clientId,
      initiatedByName: auth.user?.name || 'unknown',
      initiatedByRole: auth.role || '',
      status: 'pending_director',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    setSaving(true);
    if (!navigator.onLine) {
      if (!offlineBackupAllowed) {
        toast.show(t('Offline: connect internet and try again.'), { type: 'error' });
        setSaving(false);
        return;
      }
      try {
        await enqueueHttp({ collection: 'wholesaleoperations', label: `${t('Wholesale')} ${t(operationType === 'purchase' ? 'Purchase' : operationType === 'transfer' ? 'Transfer' : operationType === 'adjustment' ? 'Adjustment' : 'Refund')}`, path: '/api/wholesale/operations', method: 'POST', body: payload });
        setOperations(prev => [optimistic, ...prev]);
        resetForm();
        setIsCreateOpen(false);
        toast.show(t('Saved offline. Will sync when online.'), { type: 'success' });
      } catch (e) {
        toast.show(String(e?.message || t('Failed to save offline')), { type: 'error' });
      } finally {
        setSaving(false);
      }
      return;
    }

    try {
      const response = await wholesaleApi.createOperation(payload);
      setOperations(prev => [response?.operation || optimistic, ...prev]);
      resetForm();
      setIsCreateOpen(false);
      toast.show(`${normalizedArea === 'warehouse' ? t('Warehouse') : t('Distribution')} ${t('request submitted for director approval')}`, { type: 'success' });
    } catch (e) {
      toast.show(String(e?.message || t('Failed to submit wholesale request')), { type: 'error' });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div style={{ padding: 16, display: 'grid', gap: 12 }}>
      <div className="page-header">
        <div>
          <h1 style={{ margin: 0 }}>{normalizedArea === 'warehouse' ? t('Warehouse Operations') : t('Distribution Operations')}</h1>
          <div className="page-subtitle-compact">
            {normalizedArea === 'warehouse'
              ? t('Initiate warehouse purchases, transfers, adjustments, and refund restocks through the 2-step approval workflow.')
              : t('Initiate distribution purchases, transfers, adjustments, and refund restocks through the 2-step approval workflow.')}
          </div>
        </div>
        <div className="page-header-actions">
          <OfflineQueueIndicator collection="wholesaleoperations" label={`${normalizedArea === 'warehouse' ? t('Warehouse') : t('Distribution')} ${t('queued')}`} />
          <button className="btn btn-primary" onClick={() => setIsCreateOpen(true)} disabled={!canCreateRequest || !!createBlockedMessage}>
            {t('New Request')}
          </button>
        </div>
      </div>

      <div className="card" style={{ display: 'grid', gap: 12 }}>
        <h2 className="section-title" style={{ margin: 0 }}>{labelForArea(normalizedArea, operationType, t)}</h2>
        <div className="section-note">
          {operationType === 'purchase'
            ? (normalizedArea === 'warehouse' ? t('Open the request modal to initiate a new warehouse purchase and then track director and manager approvals below.') : t('Open the request modal to initiate a new distribution purchase and then track director and manager approvals below.'))
            : operationType === 'transfer'
              ? (normalizedArea === 'warehouse' ? t('Open the request modal to initiate a new warehouse transfer and then track director and manager approvals below.') : t('Open the request modal to initiate a new distribution transfer and then track director and manager approvals below.'))
              : operationType === 'adjustment'
                ? (normalizedArea === 'warehouse' ? t('Open the request modal to initiate a new warehouse adjustment and then track director and manager approvals below.') : t('Open the request modal to initiate a new distribution adjustment and then track director and manager approvals below.'))
                : t('Open the request modal to initiate a new request and then track director and manager approvals below.')}
        </div>
        {createBlockedMessage ? (
          <div style={{ color: '#92400e', background: '#fffbeb', border: '1px solid #fde68a', borderRadius: 12, padding: 12, fontWeight: 600 }}>
            {createBlockedMessage}
          </div>
        ) : null}
      </div>

      <div className="card" style={{ display: 'grid', gap: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <h2 className="section-title" style={{ margin: 0 }}>{t('Request Tracking')}</h2>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <button className={statusFilter === 'pending_director' ? 'btn btn-primary' : 'btn'} onClick={() => setStatusFilter('pending_director')}>{t('Pending Director')}</button>
            <button className={statusFilter === 'pending_manager' ? 'btn btn-primary' : 'btn'} onClick={() => setStatusFilter('pending_manager')}>{t('Pending Manager')}</button>
            <button className={statusFilter === 'approved' ? 'btn btn-primary' : 'btn'} onClick={() => setStatusFilter('approved')}>{t('Approved')}</button>
            <button className={statusFilter === 'rejected' ? 'btn btn-primary' : 'btn'} onClick={() => setStatusFilter('rejected')}>{t('Rejected')}</button>
            <button className="btn" onClick={loadOperations} disabled={loading}>{loading ? t('Refreshing…') : t('Refresh')}</button>
          </div>
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
          <div style={{ color: '#64748b', fontSize: 13 }}>{t('Showing {shown} of {total} requests', { shown: filteredOperations.length, total })}</div>
          <div style={{ display: 'flex', gap: 6 }}>
            <button className="btn" onClick={() => setPage(p => Math.max(1, p - 1))} disabled={loading || page <= 1}>{t('Previous')}</button>
            <button className="btn" onClick={() => setPage(p => Math.min(totalPages, p + 1))} disabled={loading || page >= totalPages}>{t('Next')}</button>
          </div>
        </div>

        <div className="record-filters">
          <label>
            <div className="field-label">{t('Search Product')}</div>
            <input className="input" value={trackingQuery} onChange={e => setTrackingQuery(e.target.value)} placeholder={t('Search product, title, branch, supplier, or remark')} />
          </label>
          <label>
            <div className="field-label">{t('Date Type')}</div>
            <select className="select" value={trackingDateField} onChange={e => setTrackingDateField(e.target.value)}>
              <option value="created">{t('Initiated Date')}</option>
              <option value="director">{t('Director Approval Date')}</option>
              <option value="manager">{t('Manager Approval Date')}</option>
              <option value="decision">{t('Final Decision Date')}</option>
            </select>
          </label>
          <label>
            <div className="field-label">{t('From')}</div>
            <input className="input" type="date" value={trackingDateFrom} onChange={e => setTrackingDateFrom(e.target.value)} />
          </label>
          <label>
            <div className="field-label">{t('To')}</div>
            <input className="input" type="date" value={trackingDateTo} onChange={e => setTrackingDateTo(e.target.value)} />
          </label>
        </div>

        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th align="left">{t('Product')}</th>
                <th align="left">{t('Route')}</th>
                <th align="left">{t('Qty')}</th>
                <th align="left">{t('Value')}</th>
                <th align="left">{t('Status')}</th>
                <th align="left">{t('Initiator')}</th>
                <th align="left">{t('Initiated Date')}</th>
                <th align="left">{t('Director Approval Date')}</th>
                <th align="left">{t('Manager Approval Date')}</th>
              </tr>
            </thead>
            <tbody>
              {loading && filteredOperations.length === 0 && <tr><td colSpan="9" style={{ padding: 12, color: '#64748b' }}><LoadingDots label={t('Loading wholesale operations')} /></td></tr>}
              {!loading && pageRows.map(row => {
                const meta = getProductDisplayMeta(products, row.productId, row.variantId, row);
                const rowAdjustmentLabel = String(row.operationType || '').toLowerCase() === 'adjustment'
                  ? summarizeAdjustmentType(row, Array.isArray(row.items) ? row.items : [], t)
                  : '';
                const route = row.operationType === 'transfer'
                  ? `${branchNameById.get(row.fromBranchId || row.from) || row.fromBranchId || row.from || '—'} ${t(String(row.fromInventoryType || 'retail'))} → ${branchNameById.get(row.toBranchId || row.to) || row.toBranchId || row.to || '—'} ${t(String(row.toInventoryType || 'retail'))}`
                  : `${branchNameById.get(row.branchId) || row.branchId || '—'} • ${t(String(row.toInventoryType || row.fromInventoryType || 'wholesale'))}`;
                const value = computeOperationValue(row);
                const title = String(row.transactionTitle || '').trim() || (Array.isArray(row.items) && row.items.length > 1 ? `${meta.productName || row.productId} +${row.items.length - 1} ${t('more')}` : (meta.productName || row.productId));
                const canManagerThisRow = canManagerApprove && canCompleteManagerStageAsActor(
                  { name: auth.user?.name, role: auth.role },
                  directorApproverNameFromRow(row)
                );
                const rowCanAct = String(row.approvalMode || '').toLowerCase() === 'workflow'
                  ? ((String(row.status || '') === 'pending_director' && canDirectorApprove) || (String(row.status || '') === 'pending_manager' && canManagerThisRow))
                  : (((String(row.status || '') === 'pending_director' || String(row.status || '') === 'pending_approval') && canDirectorApprove && (!allowedBranchIds || allowedBranchIds.has(String(row.from || row.fromBranchId || '')) || allowedBranchIds.has(String(row.to || row.toBranchId || ''))))
                    || (String(row.status || '') === 'pending_manager' && canManagerThisRow && (!allowedBranchIds || allowedBranchIds.has(String(row.to || row.toBranchId || '')))));
                return (
                  <tr key={row._id || row.clientId} onClick={() => openReview(row)} style={{ cursor: 'pointer' }}>
                    <td>
                      <div>{title}</div>
                      {rowAdjustmentLabel && (
                        <div style={{ marginTop: 6 }}>
                          <span style={{ display: 'inline-flex', alignItems: 'center', padding: '2px 10px', borderRadius: 999, fontSize: 12, fontWeight: 700, ...getAdjustmentTypePillStyle(rowAdjustmentLabel) }}>
                            {rowAdjustmentLabel}
                          </span>
                        </div>
                      )}
                      {meta.secondaryLabel ? <div style={{ marginTop: 4, color: '#64748b', fontSize: 12 }}>{meta.secondaryLabel}</div> : null}
                    </td>
                    <td>{route}</td>
                    <td>{Number(row.qty || 0)}</td>
                    <td>{value > 0 ? maskCostValue(value) : '—'}</td>
                    <td>{rowCanAct ? row.status : `${row.status} • ${t('Tracking')}`}</td>
                    <td>{row.initiatedByName || '—'} {row.initiatedByRole ? `(${row.initiatedByRole})` : ''}</td>
                    <td>{formatDateTime(row.createdAt || row.created_at)}</td>
                    <td>{formatDateTime(row.directorApproved_at || row.directorApprovedAt)}</td>
                    <td>{formatDateTime(row.managerApproved_at || row.managerApprovedAt)}</td>
                  </tr>
                );
              })}
              {!loading && filteredOperations.length === 0 && <tr><td colSpan="9" style={{ padding: 12, color: '#64748b' }}>{normalizedArea === 'warehouse' ? t('No warehouse requests yet') : t('No distribution requests yet')}</td></tr>}
            </tbody>
          </table>
        </div>
      </div>

      {isCreateOpen && (
        <Modal
          title={labelForArea(normalizedArea, operationType, t) || t('Stock Request')}
          onClose={() => setIsCreateOpen(false)}
          footer={(
            <>
              <button className="btn" onClick={() => setIsCreateOpen(false)} disabled={saving}>{t('Close')}</button>
              <button className="btn" onClick={addCurrentItem} disabled={saving || !canCreateRequest || !!createBlockedMessage}>{t('Add To List')}</button>
              <button className="btn btn-primary" onClick={submit} disabled={saving || !canCreateRequest || !!createBlockedMessage}>
                {saving ? t('Saving…') : t('Submit For Approval')}
              </button>
            </>
          )}
        >
          {createBlockedMessage ? (
            <div style={{ marginBottom: 12, color: '#92400e', background: '#fffbeb', border: '1px solid #fde68a', borderRadius: 12, padding: 12, fontWeight: 600 }}>
              {createBlockedMessage}
            </div>
          ) : null}
          {selectedProduct && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, fontSize: 12, color: '#94a3b8', marginBottom: 12 }}>
              <div>
                {t('Retail')}: <strong>{formatCurrency(Number((selectedVariant || selectedProduct).retailPrice || selectedProduct.retailPrice || selectedProduct.price || 0), settings)}</strong>
              </div>
              <div>
                {t('Distribution')}: <strong>{formatCurrency(Number((selectedVariant || selectedProduct).wholesalePrice || selectedProduct.wholesalePrice || selectedProduct.price || 0), settings)}</strong>
              </div>
              <div>
                {t('Agent')}: <strong>{formatCurrency(Number((selectedVariant || selectedProduct).agentPrice || selectedProduct.agentPrice || selectedProduct.price || 0), settings)}</strong>
              </div>
            </div>
          )}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 }}>
            <div style={{ gridColumn: '1 / -1' }}>
              <ProductLiveSearchField
                label={t('Product')}
                query={productQuery}
                inputRef={productSearchInputRef}
                onQueryChange={(value) => {
                  setProductQuery(value);
                  if (String(value || '').trim()) {
                    setProductId('');
                    setVariantId('');
                    setPackName('');
                  }
                }}
                products={filteredProducts}
                allProducts={products}
                selectedProductId={productId}
                onSelect={(product) => {
                  setProductId(product.id);
                  setVariantId('');
                  setPackName('');
                  setProductQuery('');
                  if (productTrackType(product) === 'quantity') focusQtyInput();
                  else focusProductSearch();
                }}
                onSubmit={handleProductScan}
              />
            </div>

            {(selectedProduct?.variants || []).length > 0 ? (
              <label>
                <div style={{ marginBottom: 6, color: '#94a3b8' }}>{t('Variant')}</div>
                <select className="select" value={variantId} onChange={e => setVariantId(e.target.value)} style={{ width: '100%' }}>
                  <option value="">{t('Base')}</option>
                  {(selectedProduct?.variants || []).map(variant => <option key={variant.id} value={variant.id}>{variant.label}</option>)}
                </select>
              </label>
            ) : null}

            {operationType === 'transfer' ? (
              <>
                <label>
                  <div style={{ marginBottom: 6, color: '#94a3b8' }}>{t('From Branch')}</div>
                  <select className="select" value={fromBranchId} onChange={e => setFromBranchId(e.target.value)} style={{ width: '100%' }}>
                    {groupedTransferFromOptions.map((group) => (
                      <optgroup key={group.key} label={t(group.label)}>
                        {group.items.map((branch) => (
                          <option key={branch.id} value={branch.id}>{formatBranchInventoryLabel(branch)}</option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                </label>
                <label>
                  <div style={{ marginBottom: 6, color: '#94a3b8' }}>{t('To Branch')}</div>
                  <select className="select" value={toBranchId} onChange={e => setToBranchId(e.target.value)} style={{ width: '100%' }}>
                    {groupedTransferToOptions.map((group) => (
                      <optgroup key={`to-${group.key}`} label={t(group.label)}>
                        {group.items.map((branch) => (
                          <option key={branch.id} value={branch.id}>{formatBranchInventoryLabel(branch)}</option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                </label>
              </>
            ) : (
              <label>
                <div style={{ marginBottom: 6, color: '#94a3b8' }}>{t('Branch')}</div>
                <select className="select" value={branchId} onChange={e => setBranchId(e.target.value)} style={{ width: '100%' }}>
                  {scopedBranchOptions.map(branch => <option key={branch.id} value={branch.id}>{branch.name}</option>)}
                </select>
              </label>
            )}

            {operationType === 'transfer' && selectedTrackType !== 'serialized' && (selectedProduct?.packs || []).some((pack) => Number(pack.quantity) > 1) && (
              <label>
                <div style={{ marginBottom: 6, color: '#94a3b8' }}>{t('Count as')}</div>
                <select className="select" value={packName} onChange={(e) => setPackName(e.target.value)} style={{ width: '100%' }}>
                  <option value="">{t('Individual pieces')}</option>
                  {(selectedProduct.packs || []).filter((pack) => Number(pack.quantity) > 1).map((pack) => (
                    <option key={pack.name} value={pack.name}>{pack.name} ({pack.quantity} {t('pieces')})</option>
                  ))}
                </select>
              </label>
            )}
            <label>
              <div style={{ marginBottom: 6, color: '#94a3b8' }}>{selectedPack ? `${t('How many')} ${selectedPack.name}` : t('Quantity')}</div>
              <input
                ref={qtyInputRef}
                className="input"
                type="number"
                min={quantityDisabled ? '0' : '1'}
                max={quantityIsCapped ? String(maxEntry) : undefined}
                value={qty}
                onChange={(e) => {
                  const next = Number(e.target.value);
                  if (quantityIsCapped) {
                    setQty(clampAvailableQuantity(next, maxEntry));
                    return;
                  }
                  setQty(Number.isFinite(next) ? Math.max(0, next) : 0);
                }}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter') return;
                  e.preventDefault();
                  addCurrentItem();
                }}
                disabled={quantityDisabled}
                placeholder={selectedPack ? selectedPack.name : t('Pieces')}
              />
              {selectedPack && Number(qty) > 0 ? (
                <div style={{ marginTop: 4, color: '#0f172a', fontSize: 12, fontWeight: 700 }}>
                  {Number(qty)} {selectedPack.name} = {pieceQuantity} {t('pieces')}
                </div>
              ) : null}
              {quantityIsCapped ? (
                <div style={{ marginTop: 4, color: maxEntry > 0 ? '#64748b' : '#b91c1c', fontSize: 12 }}>
                  {maxEntry > 0
                    ? (selectedPack
                      ? `${t('Available')}: ${remainingAvailable} ${t('pieces')} (${maxEntry} ${selectedPack.name})`
                      : t('Available: {count}', { count: remainingAvailable }))
                    : (selectedProduct ? t('No stock available at this branch') : t('Select a product to enter quantity'))}
                </div>
              ) : null}
            </label>

            {usesSerializedSelection && (
              <div style={{ gridColumn: '1 / -1', display: 'grid', gap: 8 }}>
                <div style={{ color: '#94a3b8' }}>{t('Serialized Units')}</div>
                <input
                  className="input"
                  placeholder={t('Scan IMEI or serial and press Enter')}
                  value={serializedUnitsQuery}
                  onChange={e => setSerializedUnitsQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter') return;
                    e.preventDefault();
                    handleProductScan(e.currentTarget.value || serializedUnitsQuery);
                  }}
                />
                <div style={{ color: '#64748b', fontSize: 12 }}>
                  {t('Selected: {count}', { count: serializedUnits.filter(unit => unit.selected).length })}
                </div>
                <div className="table-wrap" style={{ maxHeight: 220 }}>
                  <table className="table">
                    <thead>
                      <tr>
                        <th align="left"></th>
                        <th align="left">{t('IMEI')}</th>
                        <th align="left">{t('Serial')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {serializedUnits.map(unit => (
                        <tr key={unit._id}>
                          <td>
                            <input
                              type="checkbox"
                              checked={!!unit.selected}
                              onChange={e => setSerializedUnits(prev => {
                                const next = prev.map(row => row._id === unit._id ? { ...row, selected: e.target.checked } : row);
                                const selectedCount = next.filter(row => row.selected).length;
                                setQty(selectedCount || 1);
                                return next;
                              })}
                            />
                          </td>
                          <td>{unit.imei || '—'}</td>
                          <td>{unit.serialNumber || '—'}</td>
                        </tr>
                      ))}
                      {!serializedLoading && serializedUnits.length === 0 && <tr><td colSpan="3" style={{ padding: 12, color: '#64748b' }}>{t('No available serialized units')}</td></tr>}
                      {serializedLoading && <tr><td colSpan="3" style={{ padding: 12, color: '#64748b' }}>{t('Loading serialized units…')}</td></tr>}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {selectedTrackType === 'serialized' && !usesSerializedSelection && (
              <div style={{ gridColumn: '1 / -1', display: 'grid', gap: 8 }}>
                <div style={{ color: '#94a3b8' }}>{t('IMEI / Serial Numbers')}</div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button type="button" className={serializedBatchMode ? 'btn btn-primary' : 'btn'} onClick={() => { setSerializedBatchMode(v => !v); setTimeout(() => { try { serializedScanInputRef.current?.focus(); } catch {} }, 0); }}>
                    {serializedBatchMode ? t('Batch Mode On') : t('Batch Mode Off')}
                  </button>
                  <button type="button" className="btn" onClick={() => setSerializedCameraOpen(true)}>
                    {t('Camera Scan')}
                  </button>
                </div>
                <input
                  ref={serializedScanInputRef}
                  className="input"
                  autoFocus
                  placeholder={t('Scan IMEI barcode or type and press Enter')}
                  value={serializedScanInput}
                  onChange={e => setSerializedScanInput(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      appendSerializedEntry(serializedScanInput);
                    }
                  }}
                  style={{ color: '#111827', background: '#ffffff' }}
                />
                <textarea className="input" rows={6} value={serializedEntriesText} onChange={e => setSerializedEntriesText(e.target.value)} placeholder={t('One per line\nIMEI123456789\nIMEI987654321,SN-0002')} style={{ color: '#111827', background: '#ffffff' }} />
                <div style={{ color: '#64748b', fontSize: 12 }}>
                  {t('Quantity updates automatically from scanned/entered IMEI values. Current entries: {count}', { count: serializedEntries.length })}
                </div>
              </div>
            )}

            {operationType === 'adjustment' ? (
              <label>
                <div style={{ marginBottom: 6, color: '#94a3b8' }}>{t('Adjustment Type')}</div>
                <select className="select" value={adjustmentType} onChange={e => setAdjustmentType(e.target.value)} style={{ width: '100%' }}>
                  <option value="increase">{t('Increase')}</option>
                  <option value="decrease">{t('Decrease')}</option>
                </select>
              </label>
            ) : (
              <label>
                <div style={{ marginBottom: 6, color: '#94a3b8' }}>{operationType === 'refund' ? t('Refund Amount') : t('Cost')}</div>
                <input
                  className="input"
                  type={canViewCost ? 'number' : 'text'}
                  min={canViewCost ? '0' : undefined}
                  step={canViewCost ? '0.01' : undefined}
                  value={canViewCost ? (operationType === 'refund' ? requestedAmount : cost) : '****'}
                  onChange={e => {
                    if (!canViewCost) return;
                    if (operationType === 'refund') setRequestedAmount(e.target.value);
                    else setCost(e.target.value);
                  }}
                  readOnly={!canViewCost}
                  disabled={!canViewCost}
                />
              </label>
            )}

            {(operationType === 'purchase' || operationType === 'refund') && (
              <label>
                <div style={{ marginBottom: 6, color: '#94a3b8' }}>{t('Supplier')}</div>
                <input className="input" value={supplier} onChange={e => setSupplier(e.target.value)} placeholder={t('Supplier or source')} list="suppliers-list" />
                <SuppliersDatalist />
              </label>
            )}

            {operationType === 'purchase' && (
              <div style={{ gridColumn: '1 / -1' }}>
                <ShelfAssignField
                  shelves={shelves}
                  value={shelfIds}
                  onChange={setShelfIds}
                  onCreate={createShelf}
                  label={t('Shelf / Storage Location')}
                  hint={selectedProduct
                    ? `${t('Current shelf')}: ${shelfLabelText(selectedProduct.shelfIds, shelves, t('Unassigned'))}. ${t('Keep the current shelves to retain them, or change the selection. Shelf assignment does not track a separate shelf quantity.')}`
                    : t('Optional. Select the product first to see its current shelf.')}
                />
              </div>
            )}

            <label style={{ gridColumn: '1 / -1' }}>
              <div style={{ marginBottom: 6, color: '#94a3b8' }}>{t('Transaction Title')}</div>
              <input className="input" value={transactionTitle} onChange={e => setTransactionTitle(e.target.value)} placeholder={operationType === 'purchase' ? t('Optional purchase title for grouped items') : operationType === 'transfer' ? t('Optional transfer title for grouped items') : operationType === 'adjustment' ? t('Optional adjustment title for grouped items') : t('Optional refund title for grouped items')} />
            </label>

            <label style={{ gridColumn: '1 / -1' }}>
              <div style={{ marginBottom: 6, color: '#94a3b8' }}>{t('Reason')}</div>
              <input className="input" value={reason} onChange={e => setReason(e.target.value)} placeholder={normalizedArea === 'warehouse' ? t('Why this warehouse operation is needed') : t('Why this distribution operation is needed')} />
            </label>

            <label style={{ gridColumn: '1 / -1' }}>
              <div style={{ marginBottom: 6, color: '#94a3b8' }}>{t('Remark')}</div>
              <input className="input" value={remark} onChange={e => setRemark(e.target.value)} placeholder={t('Additional details for approvers')} />
            </label>
          </div>
          <div style={{ marginTop: 12 }}>
            <div style={{ marginBottom: 6, color: '#94a3b8' }}>{t('Items In This Request')}</div>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th align="left">{t('Product')}</th>
                    <th align="left">{t('Qty')}</th>
                    <th align="left">{t('Units')}</th>
                    <th align="left">{t('Remark')}</th>
                    <th align="left"></th>
                  </tr>
                </thead>
                <tbody>
                  {items.map(item => {
                    const meta = getProductDisplayMeta(products, item.productId, item.variantId, item);
                    return (
                      <tr key={item.lineId}>
                        <td>
                          <div style={{ color: '#111827' }}>{meta.productName || item.productId}</div>
                          {meta.secondaryLabel ? <div style={{ marginTop: 4, color: '#64748b', fontSize: 12 }}>{meta.secondaryLabel}</div> : null}
                          {Array.isArray(item.selectedUnits) && item.selectedUnits.length > 0 && (
                            <div style={{ marginTop: 4, color: '#111827', fontSize: 12 }}>
                              {item.selectedUnits.map(unit => unit.imei || unit.serialNumber || unit.unitId).filter(Boolean).join(', ')}
                            </div>
                          )}
                          {Array.isArray(item.serializedEntries) && item.serializedEntries.length > 0 && (
                            <div style={{ marginTop: 4, color: '#111827', fontSize: 12 }}>
                              {item.serializedEntries.map(unit => unit.imei || unit.serialNumber).filter(Boolean).join(', ')}
                            </div>
                          )}
                        </td>
                        <td>{item.entryLabel ? `${item.entryLabel} (${item.qty} ${t('pieces')})` : item.qty}</td>
                        <td>{Array.isArray(item.unitIds) && item.unitIds.length > 0 ? item.unitIds.length : (Array.isArray(item.serializedEntries) && item.serializedEntries.length > 0 ? item.serializedEntries.length : '—')}</td>
                        <td>{item.reason || item.remark || '—'}</td>
                        <td><button className="btn" onClick={() => removeItem(item.lineId)}>{t('Remove')}</button></td>
                      </tr>
                    );
                  })}
                  {items.length === 0 && <tr><td colSpan="5" style={{ padding: 12, color: '#64748b' }}>{t('No items added yet. You can still submit a single item directly.')}</td></tr>}
                </tbody>
              </table>
            </div>
          </div>
        </Modal>
      )}
      <BarcodeScannerModal
        title={t('Scan IMEI Barcode')}
        open={serializedCameraOpen}
        onClose={() => setSerializedCameraOpen(false)}
        onDetected={(value) => {
          appendSerializedEntry(value);
          setSerializedCameraOpen(false);
        }}
      />

      {selectedRow && (
        <Modal
          title={t('Request Review')}
          onClose={() => { if (!reviewing) { setSelectedRow(null); setReviewConflict(null); setDecisionRemark(''); } }}
          footer={(
            <>
              <button className="btn" onClick={() => { setSelectedRow(null); setReviewConflict(null); setDecisionRemark(''); }} disabled={reviewing}>{t('Close')}</button>
              {canActOnSelectedRow && (
                <>
                  <button className="btn" onClick={() => reviewAction('reject')} disabled={reviewing}>{reviewing ? t('Working…') : t('Reject')}</button>
                  <button className="btn btn-primary" onClick={() => reviewAction('approve')} disabled={reviewing}>{reviewing ? t('Working…') : (String(selectedRow.approvalMode || '').toLowerCase() === 'workflow' && hasManagerTransferReviewChanges) ? t('Resubmit') : t('Approve')}</button>
                </>
              )}
            </>
          )}
        >
          <div style={{ display: 'grid', gap: 12 }}>
            {String(selectedRow.operationType || '').toLowerCase() === 'adjustment' && (
              <div style={{
                padding: 12,
                borderRadius: 12,
                background: String(selectedAdjustmentLabel).toLowerCase().includes('decrease') ? '#fef2f2' : String(selectedAdjustmentLabel).toLowerCase().includes('mixed') ? '#fffbeb' : '#ecfdf5',
                border: String(selectedAdjustmentLabel).toLowerCase().includes('decrease') ? '1px solid #fecaca' : String(selectedAdjustmentLabel).toLowerCase().includes('mixed') ? '1px solid #fde68a' : '1px solid #a7f3d0',
                color: String(selectedAdjustmentLabel).toLowerCase().includes('decrease') ? '#b91c1c' : String(selectedAdjustmentLabel).toLowerCase().includes('mixed') ? '#92400e' : '#047857'
              }}>
                <div style={{ fontSize: 12, fontWeight: 700, opacity: 0.8 }}>{t('Adjustment Type')}</div>
                <div style={{ fontSize: 20, fontWeight: 800, marginTop: 4 }}>{selectedAdjustmentLabel}</div>
              </div>
            )}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 }}>
              <div><div style={{ color: '#94a3b8', fontSize: 12 }}>{t('Status')}</div><strong>{selectedRow.status}</strong></div>
              <div><div style={{ color: '#94a3b8', fontSize: 12 }}>{t('Title')}</div><strong>{selectedRow.transactionTitle || '—'}</strong></div>
              <div><div style={{ color: '#94a3b8', fontSize: 12 }}>{t('Initiator')}</div><strong>{(selectedRow.initiatedByName || selectedRow.initiatorName) ? `${selectedRow.initiatedByName || selectedRow.initiatorName}${(selectedRow.initiatedByRole || selectedRow.initiatorRole) ? ` (${selectedRow.initiatedByRole || selectedRow.initiatorRole})` : ''}` : '—'}</strong></div>
              <div><div style={{ color: '#94a3b8', fontSize: 12 }}>{t('Director Approver')}</div><strong>{selectedRow.directorApprovedByName ? `${selectedRow.directorApprovedByName}${selectedRow.directorApprovedByRole ? ` (${selectedRow.directorApprovedByRole})` : ''}` : '—'}</strong></div>
              <div><div style={{ color: '#94a3b8', fontSize: 12 }}>{t('Manager Approver')}</div><strong>{selectedRow.managerApprovedByName ? `${selectedRow.managerApprovedByName}${selectedRow.managerApprovedByRole ? ` (${selectedRow.managerApprovedByRole})` : ''}` : '—'}</strong></div>
              <div><div style={{ color: '#94a3b8', fontSize: 12 }}>{t('Quantity')}</div><strong>{Number(selectedRow.qty || selectedRow.baseUnits || 0)}</strong></div>
              <div><div style={{ color: '#94a3b8', fontSize: 12 }}>{t('Value')}</div><strong>{maskCostValue(computeOperationValue(selectedRow))}</strong></div>
              <div><div style={{ color: '#94a3b8', fontSize: 12 }}>{t('Source')}</div><strong>{branchNameById.get(selectedRow.fromBranchId || selectedRow.from || selectedRow.branchId) || selectedRow.fromBranchId || selectedRow.from || selectedRow.branchId || '—'}</strong></div>
              <div><div style={{ color: '#94a3b8', fontSize: 12 }}>{t('Destination')}</div><strong>{branchNameById.get(selectedRow.toBranchId || selectedRow.to) || selectedRow.toBranchId || selectedRow.to || '—'}</strong></div>
              <div><div style={{ color: '#94a3b8', fontSize: 12 }}>{t('From Inventory')}</div><strong>{t(selectedRow.fromInventoryType || 'retail')}</strong></div>
              <div><div style={{ color: '#94a3b8', fontSize: 12 }}>{t('To Inventory')}</div><strong>{t(selectedRow.toInventoryType || selectedRow.fromInventoryType || 'wholesale')}</strong></div>
              <div><div style={{ color: '#94a3b8', fontSize: 12 }}>{t('Initiated Date')}</div><strong>{formatDateTime(selectedRow.createdAt || selectedRow.created_at)}</strong></div>
              <div><div style={{ color: '#94a3b8', fontSize: 12 }}>{t('Director Approval Date')}</div><strong>{formatDateTime(selectedRow.directorApproved_at || selectedRow.directorApprovedAt)}</strong></div>
              <div><div style={{ color: '#94a3b8', fontSize: 12 }}>{t('Manager Approval Date')}</div><strong>{formatDateTime(selectedRow.managerApproved_at || selectedRow.managerApprovedAt)}</strong></div>
            </div>
            <div><div style={{ color: '#94a3b8', fontSize: 12 }}>{t('Reason')}</div><strong>{selectedRow.reason || '—'}</strong></div>
            <div><div style={{ color: '#94a3b8', fontSize: 12 }}>{t('Remark')}</div><strong>{selectedRow.remark || selectedRow.approvalRemark || selectedRow.rejectionRemark || '—'}</strong></div>
            {reviewConflict && (
              <div style={{ gridColumn: '1 / -1', padding: 12, borderRadius: 10, background: '#fef2f2', border: '1px solid #fecaca', color: '#991b1b' }}>
                <div style={{ fontWeight: 700 }}>{reviewConflict.message || t('Some items are no longer available for transfer')}</div>
                {reviewConflict.unavailableUnitCodes.length > 0 && (
                  <div style={{ marginTop: 6, fontSize: 13 }}>
                    {t('Unavailable serials')}: {reviewConflict.unavailableUnitCodes.join(', ')}
                  </div>
                )}
                {reviewConflict.availableQty != null && (
                  <div style={{ marginTop: 6, fontSize: 13 }}>
                    {t('Available now')}: {reviewConflict.availableQty}
                    {reviewConflict.lockedQty != null ? ` • ${t('Locked')}: ${reviewConflict.lockedQty}` : ''}
                    {reviewConflict.currentStock != null ? ` • ${t('Current stock')}: ${reviewConflict.currentStock}` : ''}
                  </div>
                )}
              </div>
            )}
            {/* #region debug-point D:value-breakdown */}
            {(() => { fetch('http://127.0.0.1:7777/event', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: 'transfer-visibility-value', runId: 'pre-fix', hypothesisId: 'D', location: 'WholesaleOperationsPage.js:selectedRow:value-breakdown', msg: '[DEBUG] Transfer review value breakdown computed', data: { id: String(selectedRow?._id || selectedRow?.clientId || ''), operationType: String(selectedRow?.operationType || ''), qty: Number(selectedRow?.qty || 0), rowCost: Number(selectedRow?.cost || 0), requestedAmount: Number(selectedRow?.requestedAmount || 0), computedValue: computeOperationValue(selectedRow), items: (Array.isArray(selectedRow?.items) ? selectedRow.items : []).map((item) => ({ lineId: String(item?.lineId || ''), productId: String(item?.productId || ''), qty: Number(item?.qty || 0), cost: Number(item?.cost || 0), subtotal: Number(item?.qty || 0) * Number(item?.cost || 0) })).slice(0, 20) }, ts: Date.now() }) }).catch(() => {}); return null; })()}
            {/* #endregion */}
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th align="left">{t('Product')}</th>
                    <th align="left">{t('Category')}</th>
                    {String(selectedRow.operationType || '').toLowerCase() === 'adjustment' && <th align="left">{t('Adjustment Type')}</th>}
                    <th align="left">{t('Qty')}</th>
                    <th align="left">{t('Units')}</th>
                    <th align="left">{t('Status')}</th>
                    <th align="left">{t('Reason')}</th>
                    <th align="left">{t('Remark')}</th>
                  </tr>
                </thead>
                <tbody>
                  {reviewItems.map((item, index) => {
                    const meta = getProductDisplayMeta(products, item.productId, item.variantId, item);
                    const productMissing = !meta.product && String(item.productId || '').trim().length > 0;
                    const itemConflict = getItemConflictState(item, reviewConflict);
                    return (
                      <tr key={item.lineId || index} style={(itemConflict.hasConflict || productMissing) ? { background: '#fef2f2' } : undefined}>
                        <td>
                          <div style={{ color: productMissing ? '#b91c1c' : '#111827' }}>
                            {meta.productName || item.productId}
                            {productMissing ? ` (${t('missing product')})` : ''}
                          </div>
                          {productMissing ? (
                            <div style={{ marginTop: 4, color: '#b91c1c', fontSize: 12, fontWeight: 700 }}>
                              {t('Cancel this line, then Resubmit or Approve')}
                            </div>
                          ) : null}
                          {meta.secondaryLabel ? <div style={{ marginTop: 4, color: '#64748b', fontSize: 12 }}>{meta.secondaryLabel}</div> : null}
                          {itemConflict.selectedUnits.length > 0 && (
                            <div style={{ marginTop: 4, fontSize: 12, display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                              {itemConflict.selectedUnits.map((unit, unitIndex) => (
                                <span
                                  key={`${unit.unitId || unit.imei || unit.serialNumber || unitIndex}`}
                                  style={unit.isConflict ? { color: '#b91c1c', fontWeight: 700 } : { color: '#111827' }}
                                >
                                  {unit.imei || unit.serialNumber || unit.unitId}
                                </span>
                              ))}
                            </div>
                          )}
                          {itemConflict.hasConflict && itemConflict.selectedUnits.length === 0 && itemConflict.unitIdConflicts > 0 && (
                            <div style={{ marginTop: 4, color: '#b91c1c', fontSize: 12, fontWeight: 700 }}>
                              {t('{count} selected serial(s) are no longer available', { count: itemConflict.unitIdConflicts })}
                            </div>
                          )}
                        </td>
                        <td>{categoryForProduct(products, item.productId, item.variantId, meta.productName)}</td>
                        {String(selectedRow.operationType || '').toLowerCase() === 'adjustment' && <td>{formatAdjustmentTypeLabel(item.adjustmentType || selectedRow.adjustmentType || 'increase', t)}</td>}
                        <td>
                          <input className="input" type="number" min="0" value={item.qty} onChange={e => setReviewItems(prev => prev.map((row, rowIndex) => rowIndex === index ? { ...row, qty: Number(e.target.value) || 0 } : row))} style={{ width: 90, color: '#111827' }} disabled={(Array.isArray(item.unitIds) && item.unitIds.length > 0) || (Array.isArray(item.serializedEntries) && item.serializedEntries.length > 0) || !canActOnSelectedRow || reviewing} />
                        </td>
                        <td style={{ color: '#111827' }}>{Array.isArray(item.unitIds) && item.unitIds.length > 0 ? item.unitIds.length : (Array.isArray(item.serializedEntries) && item.serializedEntries.length > 0 ? item.serializedEntries.length : '—')}</td>
                        <td>
                          <select className="select" value={normalizeReviewStatus(item.status)} onChange={e => setReviewItems(prev => prev.map((row, rowIndex) => rowIndex === index ? { ...row, status: e.target.value } : row))} style={{ color: '#111827' }} disabled={!canActOnSelectedRow || reviewing}>
                            <option value="accepted">{t('Accepted')}</option>
                            <option value="cancelled">{t('Cancelled')}</option>
                          </select>
                        </td>
                        <td style={{ color: '#111827' }}>{item.reason || item.remark || '—'}</td>
                        <td style={{ color: '#111827' }}>{item.remark || '—'}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <label>
              <div style={{ marginBottom: 6, color: '#94a3b8' }}>{t('Approval / Rejection Remark')}</div>
              <textarea className="input" value={decisionRemark} onChange={e => setDecisionRemark(e.target.value)} rows={4} style={{ width: '100%', resize: 'vertical' }} />
            </label>
          </div>
        </Modal>
      )}
    </div>
  );
}

export default WholesaleOperationsPage;

function SuppliersDatalist() {
  const list = useSelector(s => s.suppliers?.suppliers || []);
  return (
    <datalist id="suppliers-list">
      {list.map((supplier) => <option key={supplier.id || supplier._id || supplier.name} value={supplier.name} />)}
    </datalist>
  );
}
