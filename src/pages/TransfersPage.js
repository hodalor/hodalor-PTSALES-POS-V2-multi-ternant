import { useDispatch, useSelector } from 'react-redux';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useToast } from '../components/ToastProvider';
import BranchSelect from '../components/BranchSelect';
import { exportCsv, exportTablePdf } from '../utils/exporters';
import { sortByLatest } from '../utils/sortByLatest';
import * as transfersApi from '../api/transfers';
import * as wholesaleApi from '../api/wholesale';
import * as productUnitsApi from '../api/productUnits';
import * as auditsApi from '../api/audits';
import * as branchesApi from '../api/branches';
import { enqueueHttp, isOfflineBackupEnabled } from '../offline/offlineBackup';
import OfflineQueueIndicator from '../components/OfflineQueueIndicator';
import Modal from '../components/Modal';
import ProductLiveSearchField from '../components/ProductLiveSearchField';
import { approveTransfer, createTransferRequest, rejectTransfer, setTransferRequests } from '../store/transfersSlice';
import { removeEntries as removeAuditEntries } from '../store/auditSlice';
import InlineSpinner from '../components/InlineSpinner';
import { refreshAffectedProducts } from '../utils/inventoryRefresh';
import LoadingDots from '../components/LoadingDots';
import { useAppLanguage } from '../utils/localization';
import { formatDateTime, getOperationSearchValues, getProductDisplayMeta, matchesDateField, matchesFilterText, withItemNames } from '../utils/inventoryFilters';
import { findLoadedSerializedUnit, findProductByScanCode, mergeSerializedUnitLine, productTrackType } from '../utils/transferScan';
import { canCompleteManagerStageAsActor, directorApproverNameFromRow } from '../utils/approvalAuth';
import { normalizeBranchType } from '../utils/branchTypes';
import { clampAvailableQuantity, getProductStockAtBranch, getReservedLineQuantity } from '../utils/branchStock';

function normalizeTransferReviewStatus(value) {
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

function normalizeTransferReviewItemsForCompare(items = []) {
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
    status: normalizeTransferReviewStatus(item?.status)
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
  const selectedUnits = (Array.isArray(item?.selectedUnits) ? item.selectedUnits : []).map((unit) => {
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

function TransfersPage() {
  const products = useSelector(s => s.products.products);
  const branches = useSelector(s => s.branches.branches);
  const currentBranchId = useSelector(s => s.settings.currentBranchId);
  const settings = useSelector(s => s.settings);
  const auth = useSelector(s => s.auth);
  const audit = useSelector(s => s.audit.entries);
  const [productId, setProductId] = useState('');
  const [productQuery, setProductQuery] = useState('');
  const [variantId, setVariantId] = useState('');
  const [fromId, setFromId] = useState(currentBranchId || branches[0]?.id || '');
  const [toId, setToId] = useState(branches.find(b => b.id !== currentBranchId)?.id || branches[1]?.id || branches[0]?.id || '');
  const [qty, setQty] = useState(1);
  const [packName, setPackName] = useState('');
  const [transactionTitle, setTransactionTitle] = useState('');
  const [requestRemark, setRequestRemark] = useState('');
  const [saving, setSaving] = useState(false);
  const [fActor, setFActor] = useState('');
  const [fFrom, setFFrom] = useState(currentBranchId || '');
  const [fTo, setFTo] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [periodMode, setPeriodMode] = useState('range');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [tab, setTab] = useState('initiate');
  const [openModal, setOpenModal] = useState(false);
  const [items, setItems] = useState([]);
  const [serializedUnits, setSerializedUnits] = useState([]);
  const [serializedUnitsQuery, setSerializedUnitsQuery] = useState('');
  const [serializedLoading, setSerializedLoading] = useState(false);
  const [loading, setLoading] = useState(false);
  const [statusFilter, setStatusFilter] = useState('pending_director');
  const [recordQuery, setRecordQuery] = useState('');
  const [approvalQuery, setApprovalQuery] = useState('');
  const [approvalDateField, setApprovalDateField] = useState('created');
  const [approvalDateFrom, setApprovalDateFrom] = useState('');
  const [approvalDateTo, setApprovalDateTo] = useState('');
  const [detail, setDetail] = useState(null);
  const [busyId, setBusyId] = useState(null);
  const [reviewItems, setReviewItems] = useState([]);
  const [reviewConflict, setReviewConflict] = useState(null);
  const [decisionRemark, setDecisionRemark] = useState('');
  const [reviewing, setReviewing] = useState(false);
  const [auditDetail, setAuditDetail] = useState(null);
  const [wholesaleInbound, setWholesaleInbound] = useState([]);
  const [resolvedBranchNames, setResolvedBranchNames] = useState({});
  const dispatch = useDispatch();
  const toast = useToast();
  const productSearchInputRef = useRef(null);
  const qtyInputRef = useRef(null);
  const productScanBusyRef = useRef(false);
  const { t } = useAppLanguage();
  const offlineBackupAllowed = isOfflineBackupEnabled(settings);

  const roleLower = String(auth.role || '').toLowerCase();
  const grants = useMemo(() => (Array.isArray(auth.grants) ? auth.grants : []), [auth.grants]);
  const branchTypeById = useMemo(() => {
    const map = new Map();
    branches.forEach(branch => map.set(String(branch.id), String(branch.branchType || 'retail').toLowerCase()));
    return map;
  }, [branches]);
  const inventoryTypeForBranch = useCallback((branchId) => {
    return normalizeBranchType(branchTypeById.get(String(branchId)) || 'retail');
  }, [branchTypeById]);
  const hasWorkflowBranches = useMemo(
    () => branches.some((branch) => {
      const kind = normalizeBranchType(branch?.branchType);
      return kind === 'warehouse' || kind === 'wholesale';
    }),
    [branches]
  );
  const has = useCallback((g) => {
    if (!g) return false;
    if (roleLower === 'superadmin') return true;
    return grants.includes(g);
  }, [grants, roleLower]);
  const canTransfer = (['admin','manager','inventory staff'].includes(roleLower)) || has('add_transfers');
  const canApprove = (['admin','manager','director','superadmin'].includes(roleLower)) || has('approve_transfers') || has('approve_retail_director') || has('approve_retail_manager');
  const canWorkflowDirector = useCallback((row = {}) => {
    if (roleLower === 'superadmin' || roleLower === 'admin' || roleLower === 'director') return true;
    const toInventory = String(row?.toInventoryType || inventoryTypeForBranch(row?.to) || 'retail').toLowerCase();
    if (toInventory === 'warehouse') return has('approve_warehouse_director');
    if (toInventory === 'wholesale') return has('approve_distribution_director');
    return has('approve_retail_director');
  }, [has, inventoryTypeForBranch, roleLower]);
  const canWorkflowManager = useCallback((row = {}) => {
    if (roleLower === 'superadmin' || roleLower === 'admin' || roleLower === 'manager') {
      return canCompleteManagerStageAsActor({ name: auth.user?.name, role: auth.role }, directorApproverNameFromRow(row));
    }
    const toInventory = String(row?.toInventoryType || inventoryTypeForBranch(row?.to) || 'retail').toLowerCase();
    const hasManagerGrant = toInventory === 'warehouse'
      ? has('approve_warehouse_manager')
      : toInventory === 'wholesale'
        ? has('approve_distribution_manager')
        : (has('approve_retail_manager') || has('approve_transfers'));
    return hasManagerGrant && canCompleteManagerStageAsActor({ name: auth.user?.name, role: auth.role }, directorApproverNameFromRow(row));
  }, [auth.role, auth.user?.name, has, inventoryTypeForBranch, roleLower]);
  const canDeleteRecords = roleLower === 'superadmin';
  const [selectedRecordIds, setSelectedRecordIds] = useState([]);
  const [bulkAction, setBulkAction] = useState('');
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const assigned = auth.user?.assignedBranches || 'all';
  const accessibleBranchOptions = useMemo(() => {
    if (roleLower === 'superadmin' || roleLower === 'admin' || assigned === 'all') return branches;
    const ids = new Set(Array.isArray(assigned) ? assigned : [assigned]);
    return branches.filter(b => ids.has(b.id));
  }, [roleLower, assigned, branches]);
  const retailFromBranchOptions = useMemo(
    () => accessibleBranchOptions.filter((branch) => {
      const kind = normalizeBranchType(branch?.branchType);
      return kind === 'retail' || kind === 'warehouse';
    }),
    [accessibleBranchOptions]
  );
  const destinationBranchOptions = useMemo(
    () => branches.filter((branch) => String(branch.id) !== String(fromId || '')),
    [branches, fromId]
  );
  const allBranchFilterOptions = useMemo(
    () => branches.slice().sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''))),
    [branches]
  );

  const byId = useMemo(() => {
    const map = new Map();
    branches.forEach(b => map.set(b.id, b.name));
    Object.entries(resolvedBranchNames || {}).forEach(([id, name]) => {
      const key = String(id || '').trim();
      if (!key) return;
      const label = String(name || '').trim();
      if (!label) return;
      if (!map.has(key)) map.set(key, label);
    });
    return map;
  }, [branches, resolvedBranchNames]);
  const selectedProduct = useMemo(() => products.find(p => p.id === productId) || null, [productId, products]);
  useEffect(() => {
    if (!retailFromBranchOptions.some((branch) => String(branch.id) === String(fromId || ''))) {
      setFromId(retailFromBranchOptions[0]?.id || '');
    }
  }, [fromId, retailFromBranchOptions]);
  function selectTransferFromBranch(nextId) {
    const next = String(nextId || '');
    setFromId(next);
    if (next) setFFrom(next);
  }
  function selectTransferFromFilter(nextId) {
    const next = String(nextId || '');
    setFFrom(next);
    if (next && retailFromBranchOptions.some((branch) => String(branch.id) === next)) setFromId(next);
  }
  useEffect(() => {
    if (!fromId || !fFrom) return;
    if (!allBranchFilterOptions.some((branch) => String(branch.id) === String(fFrom))) {
      setFFrom(fromId);
    }
  }, [allBranchFilterOptions, fFrom, fromId]);
  useEffect(() => {
    if (!destinationBranchOptions.some((branch) => String(branch.id) === String(toId || '')) || String(toId || '') === String(fromId || '')) {
      const nextTo = destinationBranchOptions[0]?.id || '';
      setToId(nextTo);
    }
  }, [destinationBranchOptions, fromId, toId]);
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
  const selectedTrackType = String(selectedProduct?.trackType || 'quantity');
  const availableStock = getProductStockAtBranch(selectedProduct, {
    variantId,
    branchId: fromId,
    inventoryType: inventoryTypeForBranch(fromId)
  });
  const remainingAvailable = Math.max(0, availableStock - getReservedLineQuantity(items, productId, variantId));
  const selectedPack = (selectedProduct?.packs || []).find((pack) => pack.name === packName) || null;
  const packFactor = selectedTrackType === 'serialized' || !selectedPack ? 1 : Math.max(1, Math.floor(Number(selectedPack.quantity) || 1));
  const pieceQuantity = Math.abs(Number(qty) || 0) * packFactor;
  const maxEntry = packFactor > 1 ? Math.floor(remainingAvailable / packFactor) : remainingAvailable;
  const quantityIsCapped = selectedTrackType !== 'serialized';
  const quantityDisabled = selectedTrackType === 'serialized' || maxEntry <= 0;
  const selectedSerializedUnits = useMemo(() => serializedUnits.filter(unit => unit.selected).map(unit => ({ unitId: unit._id, imei: unit.imei || '', serialNumber: unit.serialNumber || '' })), [serializedUnits]);
  useEffect(() => {
    if (!quantityIsCapped) return;
    setQty((prev) => {
      if (maxEntry > 0 && Number(prev || 0) < 1) return 1;
      return clampAvailableQuantity(prev, maxEntry);
    });
  }, [quantityIsCapped, maxEntry]);
  useEffect(() => {
    if (!openModal) return;
    setProductId('');
    setProductQuery('');
    setVariantId('');
    setPackName('');
    setTransactionTitle('');
  }, [openModal]);
  const baseTransfers = useMemo(() => audit.filter(e => e.actionType === 'stock_transfer'), [audit]);
  const actors = useMemo(() => Array.from(new Set(baseTransfers.map(e => e.actor).filter(Boolean))).sort(), [baseTransfers]);
  const transfers = useMemo(() => {
    const fromTs = periodMode === 'all_time' ? 0 : (dateFrom ? new Date(dateFrom).getTime() : 0);
    const toTs = periodMode === 'all_time' ? Number.MAX_SAFE_INTEGER : (dateTo ? new Date(dateTo).getTime() : Number.MAX_SAFE_INTEGER);
    return sortByLatest(baseTransfers.filter(e => {
      const ts = new Date(e.ts).getTime();
      if (ts < fromTs || ts > toTs) return false;
      if (fActor && e.actor !== fActor) return false;
      const d = e.details || {};
      if (fFrom && d.from !== fFrom) return false;
      if (fTo && d.to !== fTo) return false;
      if (!matchesFilterText([d.product, d.variant, e.remark, e.actor, byId.get(d.from), byId.get(d.to)], recordQuery)) return false;
      return true;
    }), (row) => row?.ts);
  }, [baseTransfers, byId, dateFrom, dateTo, fActor, fFrom, fTo, periodMode, recordQuery]);

  function onExportCsv() {
    const headers = [
      { key: 'ts', label: t('Timestamp'), value: e => new Date(e.ts).toLocaleString() },
      { key: 'actor', label: t('Actor') },
      { key: 'product', label: t('Product'), value: e => (e.details || {}).product || '' },
      { key: 'from', label: t('From'), value: e => byId.get((e.details || {}).from) || (e.details || {}).from || '' },
      { key: 'to', label: t('To'), value: e => byId.get((e.details || {}).to) || (e.details || {}).to || '' },
      { key: 'qty', label: t('Qty'), value: e => (e.details || {}).qty ?? '' },
      { key: 'remark', label: t('Remark'), value: e => e.remark || '' }
    ];
    exportCsv('transfers.csv', headers, transfers);
  }
  function onExportPdf() {
    const headers = [
      { key: 'ts', label: t('Timestamp'), value: e => new Date(e.ts).toLocaleString() },
      { key: 'actor', label: t('Actor') },
      { key: 'product', label: t('Product'), value: e => (e.details || {}).product || '' },
      { key: 'route', label: t('From → To'), value: e => {
        const d = e.details || {}; return `${byId.get(d.from) || d.from || '—'} → ${byId.get(d.to) || d.to || '—'}`;
      }},
      { key: 'qty', label: t('Qty'), value: e => (e.details || {}).qty ?? '' },
      { key: 'remark', label: t('Remark'), value: e => e.remark || '' }
    ];
    exportTablePdf(t('Transfers'), headers, transfers);
  }

  async function transfer() {
    if (saving) return;
    if (!canTransfer) {
      toast.show(t('Not authorized to initiate transfer'), { type: 'error' });
      return;
    }
    const nextItems = items.length > 0 ? items : null;
    if (!nextItems && (!productId || !fromId || !toId || fromId === toId || qty <= 0)) {
      toast.show(t('Check product, branches and quantity'), { type: 'error' });
      return;
    }
    if (!nextItems && quantityIsCapped && Number(qty) > maxEntry) {
      toast.show(t('Quantity cannot exceed available stock ({count})', { count: selectedPack ? `${maxEntry} ${selectedPack.name}` : remainingAvailable }), { type: 'error' });
      return;
    }
    if (!nextItems && selectedTrackType === 'serialized' && serializedUnits.filter(unit => unit.selected).length !== Number(qty)) {
      toast.show(t('Select the exact serialized units to transfer'), { type: 'error' });
      return;
    }
    const remark = String(requestRemark || '').trim();
    if (!remark) {
      toast.show(t('Remark is required for transfers'), { type: 'error' });
      return;
    }
    setSaving(true);
    const clientId = `transfer-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const namedItems = (nextItems || [withItemNames(products, {
      lineId: '1',
      productId,
      variantId: variantId || '',
      qty: pieceQuantity,
      unitIds: selectedTrackType === 'serialized' ? serializedUnits.filter(unit => unit.selected).map(unit => unit._id) : [],
      selectedUnits: selectedTrackType === 'serialized' ? selectedSerializedUnits : [],
      remark,
      status: 'accepted'
    })]).map((item) => withItemNames(products, item));
    const payload = {
      productId: namedItems[0]?.productId || productId,
      productName: namedItems[0]?.productName || namedItems[0]?.name || '',
      from: fromId,
      to: toId,
      qty: namedItems.reduce((sum, item) => sum + Number(item.qty || 0), 0),
      transactionTitle: transactionTitle.trim() || '',
      remark,
      variantId: namedItems[0]?.variantId || undefined,
      initiatorName: auth.user?.name || 'unknown',
      initiatorRole: auth.role || '',
      clientId,
      items: namedItems
    };
    if (!navigator.onLine) {
      if (!offlineBackupAllowed) {
        toast.show(t('Offline: cannot submit transfer request'), { type: 'error' });
        setSaving(false);
        return;
      }
      try {
        await enqueueHttp({ collection: 'transferrequests', label: t('Transfer request'), path: '/api/transfers/requests', method: 'POST', body: payload });
      } catch (e) {
        toast.show(String(e?.message || t('Failed to save offline')), { type: 'error' });
        setSaving(false);
        return;
      }
    } else {
      try {
        await transfersApi.createRequest(payload);
      } catch (e) {
        toast.show(String(e?.message || t('Failed to submit request')), { type: 'error' });
        setSaving(false);
        return;
      }
    }
    dispatch(createTransferRequest({
      productId: namedItems[0]?.productId || productId,
      productName: namedItems[0]?.productName || namedItems[0]?.name || '',
      variantId: namedItems[0]?.variantId || null,
      from: fromId,
      to: toId,
      qty: namedItems.reduce((sum, item) => sum + Number(item.qty || 0), 0),
      transactionTitle: transactionTitle.trim() || '',
      remark,
      initiatorName: auth.user?.name || 'unknown',
      initiatorRole: auth.role || '',
      status: 'pending_director',
      clientId,
      created_at: new Date().toISOString(),
      items: namedItems
    }));
    setQty(1);
    setPackName('');
    setVariantId('');
    setTransactionTitle('');
    setRequestRemark('');
    setItems([]);
    setSerializedUnits([]);
    setSerializedUnitsQuery('');
    toast.show(navigator.onLine ? t('Transfer request submitted for approval') : t('Saved offline. Will sync when online.'), { type: 'success' });
    setOpenModal(false);
    setSaving(false);
  }

  async function deleteSelectedRecords() {
    const ids = selectedRecordIds.filter(Boolean);
    if (ids.length === 0) return;
    const { confirmDialog } = await import('../utils/dialogs');
    const ok = await confirmDialog(t('Delete {count} selected transfer record(s)?', { count: ids.length }));
    if (!ok) return;
    try {
      setBulkDeleting(true);
      await auditsApi.removeMany(ids);
      dispatch(removeAuditEntries(ids));
      setSelectedRecordIds([]);
      setBulkAction('');
      toast.show(t('Transfer records deleted'), { type: 'success' });
    } catch (e) {
      toast.show(String(e?.message || t('Failed to delete transfer records')), { type: 'error' });
    } finally {
      setBulkDeleting(false);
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
        extra: { remark: '', status: 'accepted' }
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
      if (loadedUnit) {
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
          toast.show(t('Scan an IMEI or serial to add this unit'), { type: 'info' });
        }
        return;
      }
      try {
        const lookedUp = await productUnitsApi.lookupProductUnit(code);
        if (!lookedUp) throw new Error('not found');
        if (String(lookedUp.branchId || '') !== String(fromId || '')) {
          toast.show(t('Serialized item is not at the selected source branch'), { type: 'error' });
          return;
        }
        const expectedType = inventoryTypeForBranch(fromId);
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
        addSerializedUnitToBasket(lookedUp);
        focusProductSearch();
      } catch {
        toast.show(t('No product or serialized unit matched this scan'), { type: 'error' });
      }
    } finally {
      productScanBusyRef.current = false;
    }
  }

  function addCurrentItem() {
    if (!productId || !fromId || !toId || fromId === toId || qty <= 0) {
      toast.show(t('Check product, branches and quantity'), { type: 'error' });
      return;
    }
    if (quantityIsCapped && Number(qty) > maxEntry) {
      toast.show(t('Quantity cannot exceed available stock ({count})', { count: selectedPack ? `${maxEntry} ${selectedPack.name}` : remainingAvailable }), { type: 'error' });
      return;
    }
    if (selectedTrackType === 'serialized' && serializedUnits.filter(unit => unit.selected).length !== Number(qty)) {
      toast.show(t('Select the exact serialized units to transfer'), { type: 'error' });
      return;
    }
    setItems(prev => [...prev, withItemNames(products, {
      lineId: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
      productId,
      variantId: variantId || '',
      qty: pieceQuantity,
      entryLabel: selectedPack ? `${Number(qty)} ${selectedPack.name}` : '',
      unitIds: selectedTrackType === 'serialized' ? serializedUnits.filter(unit => unit.selected).map(unit => unit._id) : [],
      selectedUnits: selectedTrackType === 'serialized' ? selectedSerializedUnits : [],
      remark: '',
      status: 'accepted'
    })]);
    setQty(1);
    setPackName('');
    setVariantId('');
    setSerializedUnits([]);
    setSerializedUnitsQuery('');
  }

  function removeItem(lineId) {
    setItems(prev => prev.filter(item => item.lineId !== lineId));
  }

  function openDetail(row) {
    setDetail(row);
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
            remark: item.remark || '',
            reason: item.reason || '',
            status: normalizeTransferReviewStatus(item.status)
          }))
        : [{
            lineId: '1',
            productId: row.productId,
            variantId: row.variantId || '',
            qty: Number(row.qty || row.baseUnits || 0),
            unitIds: Array.isArray(row.unitIds) ? row.unitIds.map(String) : [],
            selectedUnits: Array.isArray(row.selectedUnits) ? row.selectedUnits.map(unit => ({ unitId: unit?.unitId || '', imei: unit?.imei || '', serialNumber: unit?.serialNumber || '' })) : [],
            remark: row.remark || '',
            reason: row.reason || '',
            status: 'accepted'
          }]
    );
  }

  const requests = useSelector(s => s.transfers?.requests || []);
  const allowedBranches = useMemo(() => {
    if (roleLower === 'superadmin' || roleLower === 'admin' || assigned === 'all') return null;
    return new Set(Array.isArray(assigned) ? assigned : [assigned]);
  }, [roleLower, assigned]);
  const canActOnRetailRequest = useCallback((row) => {
    if (!row) return false;
    const status = String(row.status || '').toLowerCase();
    const sourceBranch = String(row.from || row.fromBranchId || '');
    const destinationBranch = String(row.to || row.toBranchId || '');
    const canSeeDirectorStage = !allowedBranches || allowedBranches.has(sourceBranch) || allowedBranches.has(destinationBranch);
    const canSeeManagerStage = !allowedBranches || allowedBranches.has(destinationBranch);
    if (status === 'pending_approval' || status === 'pending_director') {
      return canWorkflowDirector(row) && canSeeDirectorStage;
    }
    if (status === 'pending_manager') {
      return canWorkflowManager(row) && canSeeManagerStage;
    }
    return false;
  }, [allowedBranches, canWorkflowDirector, canWorkflowManager]);
  const pendingRequests = useMemo(() => {
    const legacy = requests.filter(r => {
      const s = r.status === 'pending_approval' ? 'pending_director' : r.status;
      if (s !== statusFilter) return false;
      if (allowedBranches && !allowedBranches.has(r.to) && !allowedBranches.has(r.from)) return false;
      if (fFrom && String(r.from || r.fromBranchId || '') !== String(fFrom)) return false;
      if (fTo && String(r.to || r.toBranchId || '') !== String(fTo)) return false;
      return true;
    });
    const workflow = wholesaleInbound.filter(r => {
      const rawStatus = String(r.status || '').toLowerCase();
      if (rawStatus !== statusFilter) return false;
      const fromBranch = r.fromBranchId || r.from;
      const toBranch = r.toBranchId || r.to;
      if (allowedBranches && !allowedBranches.has(toBranch)) return false;
      if (fFrom && String(fromBranch || '') !== String(fFrom)) return false;
      if (fTo && String(toBranch || '') !== String(fTo)) return false;
      return true;
    });
    return [...workflow, ...legacy];
  }, [requests, wholesaleInbound, statusFilter, allowedBranches, fFrom, fTo]);

  useEffect(() => {
    let alive = true;
    async function run() {
      const needs = new Set();
      const addId = (value) => {
        const id = String(value || '').trim();
        if (!id) return;
        if (byId.has(id)) return;
        if (resolvedBranchNames && resolvedBranchNames[id]) return;
        needs.add(id);
      };
      pendingRequests.forEach((row) => {
        addId(row?.fromBranchId || row?.from);
        addId(row?.toBranchId || row?.to);
      });
      transfers.forEach((row) => {
        const d = row?.details || {};
        addId(d.from);
        addId(d.to);
      });
      const ids = Array.from(needs);
      if (ids.length === 0) return;
      try {
        const result = await branchesApi.resolveNames(ids);
        const items = Array.isArray(result?.items) ? result.items : [];
        if (!alive || items.length === 0) return;
        setResolvedBranchNames((prev) => {
          const next = { ...(prev || {}) };
          items.forEach((item) => {
            const id = String(item?.id || '').trim();
            if (!id) return;
            const name = String(item?.name || '').trim();
            if (name) next[id] = item?.deleted ? `${name} (Deleted)` : name;
          });
          return next;
        });
      } catch {}
    }
    run();
    return () => { alive = false; };
  }, [byId, pendingRequests, resolvedBranchNames, transfers]);
  const filteredPendingRequests = useMemo(() => {
    return pendingRequests.filter((row) => {
      if (!matchesFilterText(getOperationSearchValues(row, products, byId), approvalQuery)) {
        return false;
      }
      return matchesDateField(row, approvalDateField, approvalDateFrom, approvalDateTo);
    });
  }, [approvalDateField, approvalDateFrom, approvalDateTo, approvalQuery, byId, pendingRequests, products]);
  const summary = useMemo(() => {
    const transferQty = transfers.reduce((sum, row) => sum + (Number(row.details?.qty || 0) || 0), 0);
    const uniqueProducts = new Set(transfers.map((row) => String(row.details?.product || '').trim()).filter(Boolean)).size;
    const uniqueRoutes = new Set(transfers.map((row) => `${row.details?.from || ''}->${row.details?.to || ''}`).filter((value) => value !== '->')).size;
    return {
      historyCount: transfers.length,
      transferQty,
      uniqueProducts,
      uniqueRoutes,
      pendingApprovals: pendingRequests.length
    };
  }, [transfers, pendingRequests]);

  const canActOnDetail = useMemo(() => {
    if (!detail) return false;
    return String(detail.approvalMode || '') === 'workflow'
      ? ((String(detail.status || '') === 'pending_director' && canWorkflowDirector(detail)) || (String(detail.status || '') === 'pending_manager' && canWorkflowManager(detail)))
      : canApprove && ((String(detail.status || '') === 'pending_director' && canWorkflowDirector(detail)) || (String(detail.status || '') === 'pending_manager' && canWorkflowManager(detail)) || String(detail.status || '') === 'pending_approval');
  }, [canApprove, canWorkflowDirector, canWorkflowManager, detail]);

  const hasWorkflowManagerReviewChanges = useMemo(() => {
    if (!detail) return false;
    if (String(detail.approvalMode || '').toLowerCase() !== 'workflow') return false;
    if (String(detail.status || '').toLowerCase() !== 'pending_manager') return false;
    const originalSource = Array.isArray(detail.items) && detail.items.length > 0
      ? detail.items
      : [{
          lineId: '1',
          productId: detail.productId,
          variantId: detail.variantId || '',
          qty: Number(detail.qty || detail.baseUnits || 0),
          unitIds: Array.isArray(detail.unitIds) ? detail.unitIds.map(String) : [],
          selectedUnits: Array.isArray(detail.selectedUnits) ? detail.selectedUnits : [],
          status: 'accepted'
        }];
    return JSON.stringify(normalizeTransferReviewItemsForCompare(originalSource)) !== JSON.stringify(normalizeTransferReviewItemsForCompare(reviewItems));
  }, [detail, reviewItems]);

  useEffect(() => {
    async function run() {
      if (selectedTrackType !== 'serialized' || !productId || !fromId) {
        setSerializedUnits([]);
        return;
      }
      setSerializedLoading(true);
      try {
        const result = await productUnitsApi.listProductUnits({
          productId,
          variantId,
          branchId: fromId,
          inventoryType: inventoryTypeForBranch(fromId),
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
  }, [fromId, productId, selectedTrackType, serializedUnitsQuery, toast, variantId, inventoryTypeForBranch, t]);

  useEffect(() => {
    const basketIds = new Set(items.flatMap((line) => (Array.isArray(line.unitIds) ? line.unitIds : []).map(String)));
    if (basketIds.size === 0) return;
    setSerializedUnits((prev) => {
      const next = prev.filter((unit) => !basketIds.has(String(unit._id)));
      return next.length === prev.length ? prev : next;
    });
  }, [items]);

  const reloadApprovals = useCallback(async () => {
    try {
      const rows = await transfersApi.listRequests({ status: statusFilter, limit: 200 });
      dispatch(setTransferRequests(Array.isArray(rows) ? rows : []));
    } catch {}
    if (!hasWorkflowBranches) {
      setWholesaleInbound([]);
      return;
    }
    try {
      const rows = await wholesaleApi.listOperations({
        operationType: 'transfer',
        status: statusFilter
      });
      const filtered = Array.isArray(rows)
        ? rows.filter(row => String(row.toInventoryType || '').toLowerCase() === 'retail')
        : [];
      setWholesaleInbound(filtered);
    } catch (e) {
      if (Number(e?.status) === 403) setWholesaleInbound([]);
    }
  }, [dispatch, hasWorkflowBranches, statusFilter]);

  useEffect(() => {
    let alive = true;
    async function load() {
      if (tab !== 'approvals') return;
      if (requests.length === 0 && wholesaleInbound.length === 0) setLoading(true);
      try {
        const rows = await transfersApi.listRequests({ status: statusFilter, limit: 200 });
        if (alive) dispatch(setTransferRequests(Array.isArray(rows) ? rows : []));
      } catch {}
      try {
        if (!hasWorkflowBranches) {
          if (alive) setWholesaleInbound([]);
        } else {
          const rows = await wholesaleApi.listOperations({
            operationType: 'transfer',
            status: statusFilter
          });
          if (alive) {
            const filtered = Array.isArray(rows)
              ? rows.filter(row => String(row.toInventoryType || '').toLowerCase() === 'retail')
              : [];
            setWholesaleInbound(filtered);
          }
        }
      } catch (e) {
        if (alive && Number(e?.status) === 403) setWholesaleInbound([]);
      }
      if (alive) setLoading(false);
    }
    load();
    return () => { alive = false; };
  }, [tab, statusFilter, dispatch, hasWorkflowBranches, requests.length, wholesaleInbound.length]);

  async function reviewAction(type) {
    if (!detail || reviewing) return;
    const isWorkflow = String(detail.approvalMode || '') === 'workflow';
    const allowed = isWorkflow
      ? ((String(detail.status || '') === 'pending_director' && canWorkflowDirector(detail)) || (String(detail.status || '') === 'pending_manager' && canWorkflowManager(detail)))
      : canActOnRetailRequest(detail);
    if (!allowed) {
      toast.show(type === 'approve' ? t('Not authorized to approve transfers') : t('Not authorized to reject transfers'), { type: 'error' });
      return;
    }
    const remark = String(decisionRemark || '').trim();
    if (!remark) {
      toast.show(type === 'approve' ? t('Approval remark is required') : t('Rejection remark is required'), { type: 'error' });
      return;
    }
    const reviewedPayloadItems = reviewItems.map(item => ({ ...item, status: normalizeTransferReviewStatus(item.status) }));
    const affectedProductIds = Array.from(new Set(reviewItems.map(item => String(item.productId || '')).filter(Boolean)));
    const id = detail._id || detail.clientId;
    setReviewing(true);
    setBusyId(id);
    try {
      if (type === 'approve') {
        if (!navigator.onLine && !isWorkflow) {
          await enqueueHttp({
            collection: 'transferrequests',
            label: t('Transfer approve'),
            path: '/api/transfers/approve',
            method: 'POST',
            body: { id, approverName: auth.user?.name || 'unknown', approverRole: auth.role || '', remark, items: reviewedPayloadItems }
          });
          dispatch(approveTransfer({ id, approverName: auth.user?.name || 'unknown', approverRole: auth.role || '', remark, nextStatus: 'pending_manager' }));
          toast.show(t('Transfer approval queued offline'), { type: 'success' });
        } else if (isWorkflow) {
          const response = await wholesaleApi.approveOperation(detail, {
            approverName: auth.user?.name || 'unknown',
            approverRole: auth.role || '',
            remark,
            reason: remark,
            items: reviewedPayloadItems,
            resubmitToDirector: hasWorkflowManagerReviewChanges
          });
          const nextStatus = String(response?.status || '').toLowerCase();
          if (nextStatus === 'pending_director') {
            toast.show(t('Transfer changes resubmitted for director approval'), { type: 'success' });
          } else if (nextStatus === 'pending_manager') {
            toast.show(t('Director approval recorded. Waiting for manager approval.'), { type: 'success' });
          } else {
            toast.show(t('Transfer approved and stock updated'), { type: 'success' });
            void refreshAffectedProducts(dispatch, affectedProductIds);
          }
        } else {
          const response = await transfersApi.approve({
            id,
            approverName: auth.user?.name || 'unknown',
            approverRole: auth.role || '',
            remark,
            items: reviewedPayloadItems
          });
          const nextStatus = String(response?.status || '');
          dispatch(approveTransfer({ id, approverName: auth.user?.name || 'unknown', approverRole: auth.role || '', remark, nextStatus }));
          if (nextStatus === 'approved') {
            void refreshAffectedProducts(dispatch, affectedProductIds);
            toast.show(t('Transfer approved and stock updated'), { type: 'success' });
          } else {
            toast.show(t('Director approval recorded. Waiting for manager approval.'), { type: 'success' });
          }
        }
      } else {
        if (!navigator.onLine && !isWorkflow) {
          await enqueueHttp({
            collection: 'transferrequests',
            label: t('Transfer reject'),
            path: '/api/transfers/reject',
            method: 'POST',
            body: { id, approverName: auth.user?.name || 'unknown', approverRole: auth.role || '', remark }
          });
        } else if (isWorkflow) {
          await wholesaleApi.rejectOperation(detail, { approverName: auth.user?.name || 'unknown', approverRole: auth.role || '', remark, reason: remark });
        } else {
          await transfersApi.reject({ id, approverName: auth.user?.name || 'unknown', approverRole: auth.role || '', remark });
        }
        if (!isWorkflow) dispatch(rejectTransfer({ id, approverName: auth.user?.name || 'unknown', approverRole: auth.role || '', remark }));
        toast.show(t('Transfer rejected'), { type: 'success' });
      }
      setDetail(null);
      setReviewConflict(null);
      setDecisionRemark('');
      await reloadApprovals();
    } catch (e) {
      setReviewConflict(buildReviewConflict(e));
      toast.show(String(e?.message || (type === 'approve' ? t('Failed to approve') : t('Failed to reject'))), { type: 'error' });
    } finally {
      setReviewing(false);
      setBusyId(null);
    }
  }

  return (
    <div className="sales-page-shell">
      <div className="sales-header">
        <div className="sales-header-copy">
          <div className="ui-eyebrow">{t('Stock Operations')}</div>
          <h1 className="sales-title">{t('Transfers')}</h1>
          <p className="sales-subtitle">{t('Move stock between branches with clearer routing, approvals, and inventory segregation.')}</p>
        </div>
        <div className="sales-header-actions">
          {tab === 'initiate' && (
            <button className="btn btn-primary" onClick={() => setOpenModal(true)}>
              <svg viewBox="0 0 24 24" fill="none"><path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="2"/></svg>
              {t('Add Transfer')}
            </button>
          )}
          <OfflineQueueIndicator collection="transferrequests" label={t('Transfers queued')} />
        </div>
      </div>
      <div className="sales-tabbar">
        <button className={tab === 'initiate' ? 'btn btn-primary' : 'btn'} onClick={() => setTab('initiate')}>{t('Initiate')}</button>
        <button className={tab === 'approvals' ? 'btn btn-primary' : 'btn'} onClick={() => setTab('approvals')} disabled={!canApprove}>{t('Approvals')}</button>
      </div>
      <div className="sales-summary-grid">
        <div className="sales-summary-card" style={{ '--accent': '#2563eb' }}><div className="sales-summary-label">{t('Transfer Records')}</div><div className="sales-summary-value">{summary.historyCount}</div></div>
        <div className="sales-summary-card" style={{ '--accent': '#0f766e' }}><div className="sales-summary-label">{t('Units Moved')}</div><div className="sales-summary-value">{summary.transferQty}</div></div>
        <div className="sales-summary-card" style={{ '--accent': '#7c3aed' }}><div className="sales-summary-label">{t('Products')}</div><div className="sales-summary-value">{summary.uniqueProducts}</div></div>
        <div className="sales-summary-card" style={{ '--accent': '#06b6d4' }}><div className="sales-summary-label">{t('Routes')}</div><div className="sales-summary-value">{summary.uniqueRoutes}</div></div>
        <div className="sales-summary-card" style={{ '--accent': '#f59e0b' }}><div className="sales-summary-label">{t('Pending Approvals')}</div><div className="sales-summary-value">{summary.pendingApprovals}</div></div>
      </div>
      {openModal && (
        <Modal title={t('Retail Transfer')} onClose={() => setOpenModal(false)} footer={
          <>
            <button className="btn" onClick={() => setOpenModal(false)}>{t('Close')}</button>
            <button className="btn" onClick={addCurrentItem} disabled={!canTransfer || saving}>{t('Add To List')}</button>
            <button className="btn btn-primary" onClick={transfer} disabled={!canTransfer || saving}>
              <svg viewBox="0 0 24 24" fill="none"><path d="M7 7h10M7 17h10M7 7l-3 3m3-3l-3-3M17 17l3 3m-3-3l3-3" stroke="currentColor" strokeWidth="2"/></svg>
              {saving ? t('Saving…') : t('Submit For Approval')}
            </button>
          </>
        }>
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
            {(products.find(p => p.id === productId)?.variants || []).length > 0 && (
              <label>
                <div className="field-label">{t('Variant')}</div>
                <select className="select" value={variantId} onChange={e => setVariantId(e.target.value)} style={{ minWidth: 180 }}>
                  <option value="">{t('Base')}</option>
                  {(products.find(p => p.id === productId)?.variants || []).map(v => (
                    <option key={v.id} value={v.id}>{v.label}</option>
                  ))}
                </select>
              </label>
            )}
            <label>
              <div className="field-label">{t('From Branch')}</div>
              <BranchSelect value={fromId} onChange={selectTransferFromBranch} overrideBranches={retailFromBranchOptions} enforceRole={false} groupByType showTypeLabel />
            </label>
            <label>
              <div className="field-label">{t('To Branch')}</div>
              <BranchSelect value={toId} onChange={setToId} overrideBranches={destinationBranchOptions} enforceRole={false} groupByType showTypeLabel />
            </label>
            {selectedTrackType !== 'serialized' && (selectedProduct?.packs || []).some((pack) => Number(pack.quantity) > 1) && (
              <label>
                <div className="field-label">{t('Count as')}</div>
                <select className="select" value={packName} onChange={(e) => setPackName(e.target.value)}>
                  <option value="">{t('Individual pieces')}</option>
                  {(selectedProduct.packs || []).filter((pack) => Number(pack.quantity) > 1).map((pack) => (
                    <option key={pack.name} value={pack.name}>{pack.name} ({pack.quantity} {t('pieces')})</option>
                  ))}
                </select>
              </label>
            )}
            <label>
              <div className="field-label">{selectedPack ? `${t('How many')} ${selectedPack.name}` : t('Quantity')}</div>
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
            <label style={{ gridColumn: '1 / -1' }}>
              <div className="field-label">{t('Transaction Title')}</div>
              <input className="input" value={transactionTitle} onChange={e => setTransactionTitle(e.target.value)} placeholder={t('Optional transfer title for grouped items')} />
            </label>
            <label style={{ gridColumn: '1 / -1' }}>
              <div className="field-label">{t('Remark')}</div>
              <input className="input" value={requestRemark} onChange={e => setRequestRemark(e.target.value)} placeholder={t('Additional details for approvers')} />
            </label>
          </div>
          {selectedTrackType === 'serialized' && (
            <div style={{ marginTop: 12, display: 'grid', gap: 8 }}>
              <div className="field-label" style={{ marginBottom: 0 }}>{t('Serialized Units')}</div>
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
              <div style={{ color: '#64748b', fontSize: 12 }}>{t('Selected: {count}', { count: serializedUnits.filter(unit => unit.selected).length })}</div>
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
          <div style={{ marginTop: 12 }}>
            <div className="field-label">{t('Items In This Request')}</div>
            <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th align="left">{t('Product')}</th>
                  <th align="left">{t('Qty')}</th>
                  <th align="left">{t('Units')}</th>
                  <th align="left"></th>
                </tr>
              </thead>
              <tbody>
                {items.map(item => {
                  const meta = getProductDisplayMeta(products, item.productId, item.variantId, item);
                  return (
                    <tr key={item.lineId}>
                      <td>
                        <div>{meta.productName || item.productId}</div>
                        {meta.secondaryLabel ? <div style={{ marginTop: 4, color: '#64748b', fontSize: 12 }}>{meta.secondaryLabel}</div> : null}
                      </td>
                      <td>{item.entryLabel ? `${item.entryLabel} (${item.qty} ${t('pieces')})` : item.qty}</td>
                      <td>{Array.isArray(item.unitIds) && item.unitIds.length > 0 ? item.unitIds.length : '—'}</td>
                      <td><button className="btn" onClick={() => removeItem(item.lineId)}>{t('Remove')}</button></td>
                    </tr>
                  );
                })}
                {items.length === 0 && <tr><td colSpan="4" style={{ padding: 12, color: '#64748b' }}>{t('No items added yet. You can still submit a single item.')}</td></tr>}
              </tbody>
            </table>
            </div>
          </div>
        </Modal>
      )}
      {tab === 'approvals' && (
        <div className="sales-section-card">
          <div className="approval-toolbar">
            <div>
              <h2 className="sales-section-title">{t('Approvals')}</h2>
              <p className="sales-section-note">{t('Review transfer routes, quantities, and branch destinations before approval.')}</p>
            </div>
            <div className="card-scroll-x">
            <div className="sales-tabbar">
              <button className={statusFilter === 'pending_director' ? 'btn btn-primary' : 'btn'} onClick={() => setStatusFilter('pending_director')}>{t('Pending Director')}</button>
              <button className={statusFilter === 'pending_manager' ? 'btn btn-primary' : 'btn'} onClick={() => setStatusFilter('pending_manager')}>{t('Pending Manager')}</button>
              <button className={statusFilter === 'approved' ? 'btn btn-primary' : 'btn'} onClick={() => setStatusFilter('approved')}>{t('Approved')}</button>
              <button className={statusFilter === 'rejected' ? 'btn btn-primary' : 'btn'} onClick={() => setStatusFilter('rejected')}>{t('Rejected')}</button>
            </div>
            </div>
          </div>
          <div className="sales-filter-card" style={{ marginTop: 12, marginBottom: 12 }}>
          <div className="record-filters">
            <label>
              <div className="field-label">{t('Search Product')}</div>
              <input className="input" value={approvalQuery} onChange={e => setApprovalQuery(e.target.value)} placeholder={t('Search product, title, branch, or remark')} />
            </label>
            <label>
              <div className="field-label">{t('Date Type')}</div>
              <select className="select" value={approvalDateField} onChange={e => setApprovalDateField(e.target.value)}>
                <option value="created">{t('Initiated Date')}</option>
                <option value="director">{t('Director Approval Date')}</option>
                <option value="manager">{t('Manager Approval Date')}</option>
                <option value="decision">{t('Final Decision Date')}</option>
              </select>
            </label>
            <label>
              <div className="field-label">{t('From')}</div>
              <input className="input" type="date" value={approvalDateFrom} onChange={e => setApprovalDateFrom(e.target.value)} />
            </label>
            <label>
              <div className="field-label">{t('To')}</div>
              <input className="input" type="date" value={approvalDateTo} onChange={e => setApprovalDateTo(e.target.value)} />
            </label>
            <label>
              <div className="field-label">{t('From Branch')}</div>
              <select className="select" value={fFrom} onChange={e => selectTransferFromFilter(e.target.value)}>
                <option value="">{t('All')}</option>
                {allBranchFilterOptions.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
            </label>
            <label>
              <div className="field-label">{t('To Branch')}</div>
              <select className="select" value={fTo} onChange={e => setFTo(e.target.value)}>
                <option value="">{t('All')}</option>
                {allBranchFilterOptions.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
            </label>
          </div>
          </div>
          <div className="sales-table-meta">
            <div className="sales-results-note">
              {loading ? t('Loading transfers') : `${filteredPendingRequests.length} ${t('request')}${filteredPendingRequests.length === 1 ? '' : 's'}`}
            </div>
          </div>
          <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th align="left">{t('Product')}</th>
                <th align="left">{t('From')}</th>
                <th align="left">{t('To')}</th>
                <th align="left">{t('Qty')}</th>
                <th align="left">{t('Initiated Date')}</th>
                <th align="left">{t('Director Approval Date')}</th>
                <th align="left">{t('Manager Approval Date')}</th>
                <th align="left"></th>
              </tr>
            </thead>
            <tbody>
              {loading && filteredPendingRequests.length === 0 && <tr><td colSpan="8" style={{ padding: 12, color: '#64748b' }}><LoadingDots label={t('Loading transfers')} /></td></tr>}
              {!loading && filteredPendingRequests.map(r => {
                const meta = getProductDisplayMeta(products, r.productId, r.variantId, r);
                const fromKey = String(r.fromBranchId || r.from || '').trim();
                const toKey = String(r.toBranchId || r.to || '').trim();
                const fromLabel = String(r.fromName || r.fromBranchName || '').trim() || byId.get(fromKey) || (fromKey ? 'Deleted branch' : '—');
                const toLabel = String(r.toName || r.toBranchName || '').trim() || byId.get(toKey) || (toKey ? 'Deleted branch' : '—');
                const qtyValue = Number(r.qty || r.baseUnits || 0);
                const transferKind = String(r.approvalMode || '') === 'workflow'
                  ? (String(r.fromInventoryType || '').toLowerCase() === 'wholesale' || String(r.toInventoryType || '').toLowerCase() === 'wholesale'
                    ? t('Wholesale Incoming')
                    : t('Retail Transfer'))
                  : t('Retail Transfer');
                const title = String(r.transactionTitle || '').trim() || (Array.isArray(r.items) && r.items.length > 1 ? `${meta.productName || r.productId} +${r.items.length - 1} ${t('more')}` : (meta.productName || r.productId));
                const canAct = String(r.approvalMode || '') === 'workflow'
                  ? ((String(r.status || '') === 'pending_director' && canWorkflowDirector(r)) || (String(r.status || '') === 'pending_manager' && canWorkflowManager(r)))
                  : canActOnRetailRequest(r);
                return (
                  <tr key={r._id || r.clientId} style={{ cursor: 'pointer' }} onClick={() => openDetail(r)}>
                    <td>
                      <div>{title}</div>
                      {meta.secondaryLabel ? <div style={{ marginTop: 4, color: '#64748b', fontSize: 12 }}>{meta.secondaryLabel}</div> : null}
                    </td>
                    <td>
                      <div style={{ display: 'grid', gap: 4 }}>
                        <span>{fromLabel}{r.fromInventoryType ? ` (${t(r.fromInventoryType)})` : ''}</span>
                        <span style={{ display: 'inline-flex', width: 'fit-content', padding: '2px 8px', borderRadius: 999, background: transferKind === t('Wholesale Incoming') ? '#dbeafe' : '#dcfce7', color: transferKind === t('Wholesale Incoming') ? '#1d4ed8' : '#166534', fontSize: 11, fontWeight: 700 }}>
                          {transferKind}
                        </span>
                      </div>
                    </td>
                    <td>{toLabel}{r.toInventoryType ? ` (${t(r.toInventoryType)})` : ''}</td>
                    <td>{qtyValue}</td>
                    <td>{formatDateTime(r.createdAt || r.created_at)}</td>
                    <td>{formatDateTime(r.directorApproved_at || r.directorApprovedAt)}</td>
                    <td>{formatDateTime(r.managerApproved_at || r.managerApprovedAt)}</td>
                    <td>
                      {(r.status === 'pending_approval' || r.status === 'pending_manager' || r.status === 'pending_director') ? (
                        <div className="approval-row-actions">
                          <button className="btn btn-primary btn-compact" onClick={(e) => { e.stopPropagation(); openDetail(r); }} disabled={!canAct || busyId === (r._id || r.clientId)}>{busyId === (r._id || r.clientId) ? t('Working…') : t('Review')}</button>
                        </div>
                      ) : (
                        <span className={`status-badge ${r.status === 'approved' ? 'success' : 'danger'}`}>{r.status}</span>
                      )}
                    </td>
                  </tr>
                );
              })}
              {!loading && filteredPendingRequests.length === 0 && <tr><td colSpan="8" style={{ padding: 12, color: '#64748b' }}>{t('No items')}</td></tr>}
            </tbody>
          </table>
          </div>
        </div>
      )}
      <div className="sales-section-card">
        <div className="card-scroll-x">
        <div className="record-filters">
          <label>
            <div className="field-label">{t('Period')}</div>
            <select className="select" value={periodMode} onChange={e => setPeriodMode(e.target.value)}>
              <option value="range">{t('Custom Range')}</option>
              <option value="all_time">{t('All Time')}</option>
            </select>
          </label>
          <label>
            <div className="field-label">{t('From')}</div>
            <input className="input" type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)} disabled={periodMode === 'all_time'} />
          </label>
          <label>
            <div className="field-label">{t('To')}</div>
            <input className="input" type="date" value={dateTo} onChange={e => setDateTo(e.target.value)} disabled={periodMode === 'all_time'} />
          </label>
          <label>
            <div className="field-label">{t('Actor')}</div>
            <select className="select" value={fActor} onChange={e => setFActor(e.target.value)}>
              <option value="">{t('All')}</option>
              {actors.map(a => <option key={a} value={a}>{a}</option>)}
            </select>
          </label>
          <label>
            <div className="field-label">{t('From Branch')}</div>
            <select className="select" value={fFrom} onChange={e => selectTransferFromFilter(e.target.value)}>
              <option value="">{t('All')}</option>
              {allBranchFilterOptions.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </label>
          <label>
            <div className="field-label">{t('To Branch')}</div>
            <select className="select" value={fTo} onChange={e => setFTo(e.target.value)}>
              <option value="">{t('All')}</option>
              {allBranchFilterOptions.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </label>
          <label>
            <div className="field-label">{t('Search Product')}</div>
            <input className="input" value={recordQuery} onChange={e => setRecordQuery(e.target.value)} placeholder={t('Search product, branch, actor, or remark')} />
          </label>
          <div className="record-filters-actions">
            <button className="btn" onClick={onExportCsv}>{t('Export CSV')}</button>
            <button className="btn" onClick={onExportPdf}>{t('Export PDF')}</button>
            {canDeleteRecords && (
              <>
                <select className="select" value={bulkAction} onChange={e => setBulkAction(e.target.value)} style={{ width: 180 }} disabled={bulkDeleting}>
                  <option value="">{t('Actions')}</option>
                  <option value="delete">{t('Delete Selected')}</option>
                </select>
                <button className="btn" disabled={bulkDeleting || bulkAction !== 'delete' || selectedRecordIds.length === 0} onClick={() => void deleteSelectedRecords()}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    {bulkDeleting && <InlineSpinner />}
                    {bulkDeleting ? t('Deleting…') : t('Apply')}
                  </span>
                </button>
              </>
            )}
          </div>
        </div>
        </div>
        <div className="sales-section-head">
          <div>
            <h2 className="sales-section-title">{t('Recent Transfers')}</h2>
            <p className="sales-section-note">{t('Filter transfer history, export records, and clean up selected entries from one place.')}</p>
          </div>
        </div>
        <div className="sales-table-meta">
          <div className="sales-results-note">{`${transfers.length} ${t('record')}${transfers.length === 1 ? '' : 's'}`}</div>
        </div>
        <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th align="left">{t('Timestamp')}</th>
              <th align="left">{t('Actor')}</th>
              <th align="left">{t('Product')}</th>
              <th align="left">{t('From → To')}</th>
              <th align="left">{t('Qty')}</th>
              <th align="left">{t('Remark')}</th>
              {canDeleteRecords && (
                <th align="left">
                  <input
                    type="checkbox"
                    disabled={bulkDeleting}
                    checked={transfers.length > 0 && transfers.every(entry => selectedRecordIds.includes(String(entry._id || entry.id || '')))}
                    onChange={e => setSelectedRecordIds(e.target.checked ? transfers.map(entry => String(entry._id || entry.id || '')).filter(Boolean) : [])}
                  />
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {transfers.slice((page-1)*pageSize, (page-1)*pageSize + pageSize).map(e => {
              const d = e.details || {};
              const fromName = byId.get(d.from) || (d.from ? 'Deleted branch' : '—');
              const toName = byId.get(d.to) || (d.to ? 'Deleted branch' : '—');
              return (
                <tr key={e.id} style={{ cursor: bulkDeleting ? 'default' : 'pointer', opacity: bulkDeleting && selectedRecordIds.includes(String(e._id || e.id || '')) ? 0.55 : 1 }} onClick={() => { if (!bulkDeleting) setAuditDetail(e); }}>
                  <td>{new Date(e.ts).toLocaleString()}</td>
                  <td>{e.actor}</td>
                  <td>
                    <div>{getProductDisplayMeta(products, d.productId, d.variantId, d).productName || d.product || '—'}</div>
                    {getProductDisplayMeta(products, d.productId, d.variantId, d).secondaryLabel ? (
                      <div style={{ marginTop: 4, color: '#64748b', fontSize: 12 }}>{getProductDisplayMeta(products, d.productId, d.variantId, d).secondaryLabel}</div>
                    ) : null}
                  </td>
                  <td>{fromName} → {toName}</td>
                  <td>{d.qty ?? '—'}</td>
                  <td>{e.remark || '—'}</td>
                  {canDeleteRecords && (
                    <td>
                      <input
                        type="checkbox"
                        disabled={bulkDeleting}
                        checked={selectedRecordIds.includes(String(e._id || e.id || ''))}
                        onClick={evt => evt.stopPropagation()}
                        onChange={evt => setSelectedRecordIds(prev => evt.target.checked ? [...new Set([...prev, String(e._id || e.id || '')])] : prev.filter(id => id !== String(e._id || e.id || '')))}
                      />
                    </td>
                  )}
                </tr>
              );
            })}
            {transfers.length === 0 && (
              <tr><td colSpan={canDeleteRecords ? 7 : 6} style={{ padding: 12, color: '#64748b' }}>{t('No transfers yet')}</td></tr>
            )}
          </tbody>
        </table>
        </div>
        <div className="sales-pagination">
          <div className="sales-row-actions">
            <button className="btn" onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page <= 1}>{t('Prev')}</button>
            <span className="sales-results-note">{t('Page')} {page} {t('of')} {Math.max(1, Math.ceil(transfers.length / pageSize))}</span>
            <button className="btn" onClick={() => setPage(p => Math.min(Math.max(1, Math.ceil(transfers.length / pageSize)), p + 1))} disabled={page >= Math.max(1, Math.ceil(transfers.length / pageSize))}>{t('Next')}</button>
          </div>
          <label>
            <span className="field-label" style={{ marginBottom: 0, marginRight: 6 }}>{t('Rows')}</span>
            <select className="select" value={pageSize} onChange={e => { setPageSize(Number(e.target.value)); setPage(1); }}>
              <option value={10}>10</option>
              <option value={25}>25</option>
              <option value={50}>50</option>
              <option value={100}>100</option>
            </select>
          </label>
        </div>
      </div>
      {detail && (
        <Modal title={canActOnDetail ? t('Request Review') : t('Transfer Details')} onClose={() => { if (!reviewing) { setDetail(null); setReviewConflict(null); setDecisionRemark(''); } }} footer={
          <>
            <button className="btn" onClick={() => { setDetail(null); setReviewConflict(null); setDecisionRemark(''); }} disabled={reviewing}>{t('Close')}</button>
            {canActOnDetail && (
              <>
                <button className="btn" onClick={() => reviewAction('reject')} disabled={reviewing}>{reviewing ? t('Working…') : t('Reject')}</button>
                <button className="btn btn-primary" onClick={() => reviewAction('approve')} disabled={reviewing}>{reviewing ? t('Working…') : hasWorkflowManagerReviewChanges ? t('Resubmit') : t('Approve')}</button>
              </>
            )}
          </>
        }>
          <div className="operation-detail-stack">
            <div className="operation-detail-meta">
              <div className="operation-detail-box"><div className="detail-label">{t('Status')}</div><div className="detail-value"><span className={`status-badge ${detail.status === 'approved' ? 'success' : detail.status === 'rejected' ? 'danger' : 'warning'}`}>{detail.status}</span></div></div>
              <div className="operation-detail-box"><div className="detail-label">{t('Title')}</div><div className="detail-value">{detail.transactionTitle || '—'}</div></div>
              <div className="operation-detail-box"><div className="detail-label">{t('Product')}</div><div className="detail-value">{getProductDisplayMeta(products, detail.productId, detail.variantId, detail).productName || detail.productId}</div></div>
              <div className="operation-detail-box"><div className="detail-label">{t('Category')}</div><div className="detail-value">{categoryForProduct(products, detail.productId, detail.variantId, detail.productName || detail.name)}</div></div>
              {getProductDisplayMeta(products, detail.productId, detail.variantId, detail).secondaryLabel ? <div className="operation-detail-box"><div className="detail-label">{t('Variant / Attribute')}</div><div className="detail-value">{getProductDisplayMeta(products, detail.productId, detail.variantId, detail).secondaryLabel}</div></div> : null}
              <div className="operation-detail-box"><div className="detail-label">{t('From')}</div><div className="detail-value">{byId.get(detail.fromBranchId || detail.from) || detail.fromBranchId || detail.from}</div></div>
              <div className="operation-detail-box"><div className="detail-label">{t('To')}</div><div className="detail-value">{byId.get(detail.toBranchId || detail.to) || detail.toBranchId || detail.to}</div></div>
              <div className="operation-detail-box"><div className="detail-label">{t('From Inventory')}</div><div className="detail-value">{t(detail.fromInventoryType || 'retail')}</div></div>
              <div className="operation-detail-box"><div className="detail-label">{t('To Inventory')}</div><div className="detail-value">{t(detail.toInventoryType || detail.fromInventoryType || 'retail')}</div></div>
              <div className="operation-detail-box"><div className="detail-label">{t('Qty')}</div><div className="detail-value">{detail.qty || detail.baseUnits}</div></div>
              <div className="operation-detail-box"><div className="detail-label">{t('Initiator')}</div><div className="detail-value">{detail.initiatedByName || detail.initiatorName} {(detail.initiatedByRole || detail.initiatorRole) ? `(${detail.initiatedByRole || detail.initiatorRole})` : ''}</div></div>
              <div className="operation-detail-box"><div className="detail-label">{t('Initiation Remark')}</div><div className="detail-value">{detail.remark || '—'}</div></div>
              <div className="operation-detail-box"><div className="detail-label">{t('Director Approver')}</div><div className="detail-value">{(detail.directorApproverName || detail.directorApprovedByName) ? `${detail.directorApproverName || detail.directorApprovedByName}${(detail.directorApproverRole || detail.directorApprovedByRole) ? ` (${detail.directorApproverRole || detail.directorApprovedByRole})` : ''}` : '—'}</div></div>
              <div className="operation-detail-box"><div className="detail-label">{t('Manager Approver')}</div><div className="detail-value">{(detail.managerApproverName || detail.managerApprovedByName || detail.approverName) ? `${detail.managerApproverName || detail.managerApprovedByName || detail.approverName}${(detail.managerApproverRole || detail.managerApprovedByRole || detail.approverRole) ? ` (${detail.managerApproverRole || detail.managerApprovedByRole || detail.approverRole})` : ''}` : '—'}</div></div>
              {detail.status === 'approved' && <div className="operation-detail-box"><div className="detail-label">{t('Approval Remark')}</div><div className="detail-value">{detail.approvalRemark || '—'}</div></div>}
              {detail.status === 'rejected' && <div className="operation-detail-box"><div className="detail-label">{t('Rejection Remark')}</div><div className="detail-value">{detail.rejectionRemark || '—'}</div></div>}
              <div className="operation-detail-box"><div className="detail-label">{t('Created')}</div><div className="detail-value">{detail.createdAt ? new Date(detail.createdAt).toLocaleString() : '—'}</div></div>
              <div className="operation-detail-box"><div className="detail-label">{t('Director Approval Date')}</div><div className="detail-value">{formatDateTime(detail.directorApproved_at || detail.directorApprovedAt)}</div></div>
              <div className="operation-detail-box"><div className="detail-label">{t('Manager Approval Date')}</div><div className="detail-value">{formatDateTime(detail.managerApproved_at || detail.managerApprovedAt)}</div></div>
              <div className="operation-detail-box"><div className="detail-label">{t('Updated')}</div><div className="detail-value">{detail.updatedAt ? new Date(detail.updatedAt).toLocaleString() : '—'}</div></div>
            </div>
          {reviewConflict && (
            <div className="operation-detail-box" style={{ background: '#fef2f2', borderColor: '#fecaca', color: '#991b1b' }}>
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
          {Array.isArray(reviewItems) && reviewItems.length > 0 && (
            <div className="operation-detail-box">
              <div className="field-label">{t('Request Items')}</div>
              <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th align="left">{t('Product')}</th>
                    <th align="left">{t('Category')}</th>
                    <th align="left">{t('Qty')}</th>
                    <th align="left">{t('Units')}</th>
                    <th align="left">{t('Status')}</th>
                    <th align="left">{t('Reason')}</th>
                  </tr>
                </thead>
                <tbody>
                  {reviewItems.map((item, index) => {
                    const meta = getProductDisplayMeta(products, item.productId, item.variantId, item);
                    const itemConflict = getItemConflictState(item, reviewConflict);
                    return (
                      <tr key={item.lineId || index} style={itemConflict.hasConflict ? { background: '#fef2f2' } : undefined}>
                        <td>
                          <div>{meta.productName || item.productId}</div>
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
                        <td>
                          {canActOnDetail ? (
                            <input
                              className="input"
                              type="number"
                              min="0"
                              value={item.qty}
                              onChange={e => setReviewItems(prev => prev.map((row, rowIndex) => rowIndex === index ? { ...row, qty: Number(e.target.value) || 0 } : row))}
                              style={{ width: 90, color: '#111827' }}
                              disabled={(Array.isArray(item.unitIds) && item.unitIds.length > 0) || !canActOnDetail || reviewing}
                            />
                          ) : item.qty}
                        </td>
                        <td>{Array.isArray(item.unitIds) && item.unitIds.length > 0 ? item.unitIds.length : '—'}</td>
                        <td>
                          {canActOnDetail ? (
                            <select
                              className="select"
                              value={normalizeTransferReviewStatus(item.status)}
                              onChange={e => setReviewItems(prev => prev.map((row, rowIndex) => rowIndex === index ? { ...row, status: e.target.value } : row))}
                              style={{ color: '#111827' }}
                              disabled={!canActOnDetail || reviewing}
                            >
                              <option value="accepted">{t('Accepted')}</option>
                              <option value="cancelled">{t('Cancelled')}</option>
                            </select>
                          ) : (item.status || t('accepted'))}
                        </td>
                        <td>{item.reason || item.remark || '—'}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              </div>
            </div>
          )}
          {canActOnDetail && (
            <label className="operation-detail-box" style={{ display: 'block' }}>
              <div style={{ marginBottom: 6, color: '#94a3b8' }}>{t('Approval / Rejection Remark')}</div>
              <textarea className="input" value={decisionRemark} onChange={e => setDecisionRemark(e.target.value)} rows={4} style={{ width: '100%', resize: 'vertical' }} />
            </label>
          )}
          </div>
        </Modal>
      )}
      {auditDetail && (
        <Modal title={t('Transfer Record')} onClose={() => setAuditDetail(null)}>
          <div className="detail-grid">
            <div className="detail-field"><div className="detail-label">{t('Timestamp')}</div><div className="detail-value">{auditDetail.ts ? new Date(auditDetail.ts).toLocaleString() : '—'}</div></div>
            <div className="detail-field"><div className="detail-label">{t('Actor')}</div><div className="detail-value">{auditDetail.actor || '—'}</div></div>
            <div className="detail-field"><div className="detail-label">{t('Product')}</div><div className="detail-value">{(auditDetail.details || {}).product || '—'}</div></div>
            <div className="detail-field"><div className="detail-label">{t('Category')}</div><div className="detail-value">{categoryForProduct(products, (auditDetail.details || {}).productId, (auditDetail.details || {}).variantId, (auditDetail.details || {}).product)}</div></div>
            {(auditDetail.details || {}).variant ? <div className="detail-field"><div className="detail-label">{t('Variant')}</div><div className="detail-value">{(auditDetail.details || {}).variant}</div></div> : null}
            <div className="detail-field"><div className="detail-label">{t('From')}</div><div className="detail-value">{byId.get((auditDetail.details || {}).from) || (auditDetail.details || {}).from || '—'}</div></div>
            <div className="detail-field"><div className="detail-label">{t('To')}</div><div className="detail-value">{byId.get((auditDetail.details || {}).to) || (auditDetail.details || {}).to || '—'}</div></div>
            <div className="detail-field"><div className="detail-label">{t('Qty')}</div><div className="detail-value">{(auditDetail.details || {}).qty ?? '—'}</div></div>
            <div className="detail-field detail-field-full"><div className="detail-label">{t('Remark')}</div><div className="detail-value">{auditDetail.remark || '—'}</div></div>
          </div>
        </Modal>
      )}
    </div>
  );
}

export default TransfersPage;
