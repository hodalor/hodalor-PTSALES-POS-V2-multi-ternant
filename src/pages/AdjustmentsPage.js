import { useDispatch, useSelector } from 'react-redux';
import { useEffect, useMemo, useRef, useState } from 'react';
import { adjustStock } from '../store/productsSlice';
import { useToast } from '../components/ToastProvider';
import BranchSelect from '../components/BranchSelect';
import { exportCsv, exportTablePdf } from '../utils/exporters';
import { sortByLatest } from '../utils/sortByLatest';
import * as adjustmentsApi from '../api/adjustments';
import * as productUnitsApi from '../api/productUnits';
import * as auditsApi from '../api/audits';
import { enqueueHttp, isOfflineBackupEnabled } from '../offline/offlineBackup';
import OfflineQueueIndicator from '../components/OfflineQueueIndicator';
import Modal from '../components/Modal';
import { promptDialog } from '../utils/dialogs';
import BarcodeScannerModal from '../components/BarcodeScannerModal';
import ProductLiveSearchField from '../components/ProductLiveSearchField';
import { removeEntries as removeAuditEntries } from '../store/auditSlice';
import InlineSpinner from '../components/InlineSpinner';
import { refreshAffectedProducts } from '../utils/inventoryRefresh';
import LoadingDots from '../components/LoadingDots';
import { useAppLanguage } from '../utils/localization';
import { formatDateTime, getOperationSearchValues, getProductDisplayMeta, matchesDateField, matchesFilterText, withItemNames } from '../utils/inventoryFilters';
import { canCompleteManagerStageAsActor, directorApproverNameFromRow } from '../utils/approvalAuth';
import { clampAvailableQuantity, getProductStockAtBranch, getReservedLineQuantity } from '../utils/branchStock';

function inventoryTypeForBranch(branches, targetBranchId) {
  const branch = Array.isArray(branches)
    ? branches.find((item) => String(item.id) === String(targetBranchId))
    : null;
  const kind = String(branch?.branchType || 'retail').toLowerCase();
  return kind === 'warehouse' ? 'warehouse' : kind === 'wholesale' ? 'wholesale' : 'retail';
}

function isRetailBranch(branch) {
  const kind = String(branch?.branchType || 'retail').toLowerCase();
  return kind !== 'warehouse' && kind !== 'wholesale';
}

function getAdjustmentDisplay(entry) {
  const rawDelta = Number(entry?.delta || 0);
  const type = String(entry?.adjustmentType || (rawDelta < 0 ? 'decrease' : 'increase'));
  const quantity = Math.abs(Number(entry?.quantity || rawDelta || 0));
  return {
    type,
    typeLabel: type === 'decrease' ? 'Decrease' : 'Increase',
    quantity,
    delta: rawDelta
  };
}

function AdjustmentsPage() {
  const products = useSelector(s => s.products.products);
  const branches = useSelector(s => s.branches.branches);
  const audit = useSelector(s => s.audit.entries);
  const currentBranchId = useSelector(s => s.settings.currentBranchId);
  const settings = useSelector(s => s.settings);
  const auth = useSelector(s => s.auth);
  const [productId, setProductId] = useState('');
  const [productQuery, setProductQuery] = useState('');
  const [variantId, setVariantId] = useState('');
  const [branchId, setBranchId] = useState(currentBranchId);
  const [quantity, setQuantity] = useState(0);
  const [packName, setPackName] = useState('');
  const [adjustmentType, setAdjustmentType] = useState('increase');
  const [delta, setDelta] = useState(0);
  const [serializedAdjustmentMode, setSerializedAdjustmentMode] = useState('increase');
  const [serializedEntriesText, setSerializedEntriesText] = useState('');
  const [serializedScanInput, setSerializedScanInput] = useState('');
  const [serializedBatchMode, setSerializedBatchMode] = useState(true);
  const [serializedCameraOpen, setSerializedCameraOpen] = useState(false);
  const [serializedUnits, setSerializedUnits] = useState([]);
  const [serializedUnitsQuery, setSerializedUnitsQuery] = useState('');
  const [serializedLoading, setSerializedLoading] = useState(false);
  const [reason, setReason] = useState('');
  const [remark, setRemark] = useState('');
  const [transactionTitle, setTransactionTitle] = useState('');
  const [savingAdjust, setSavingAdjust] = useState(false);
  const [tab, setTab] = useState('initiate');
  const [openModal, setOpenModal] = useState(false);
  const [items, setItems] = useState([]);
  const [statusFilter, setStatusFilter] = useState('pending_director');
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState(null);
  const [detail, setDetail] = useState(null);
  const [recordRequestRows, setRecordRequestRows] = useState([]);
  const dispatch = useDispatch();
  const toast = useToast();
  const { t } = useAppLanguage();
  const serializedScanInputRef = useRef(null);
  const offlineBackupAllowed = isOfflineBackupEnabled(settings);

  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [periodMode, setPeriodMode] = useState('range');
  const [fActor, setFActor] = useState('');
  const [fBranch, setFBranch] = useState(currentBranchId);
  const [recordQuery, setRecordQuery] = useState('');
  const [approvalQuery, setApprovalQuery] = useState('');
  const [approvalDateField, setApprovalDateField] = useState('created');
  const [approvalDateFrom, setApprovalDateFrom] = useState('');
  const [approvalDateTo, setApprovalDateTo] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const roleLower = String(auth.role || '').toLowerCase();
  const grants = Array.isArray(auth.grants) ? auth.grants : [];
  const assigned = auth.user?.assignedBranches || 'all';
  function has(g) {
    if (!g) return false;
    if (roleLower === 'superadmin') return true;
    return grants.includes(g);
  }
  const canAdjust = (['admin','manager','inventory staff'].includes(roleLower)) || has('add_adjustments');
  const canApprove = (['admin','manager','director','superadmin'].includes(roleLower)) || has('approve_adjustments') || has('approve_retail_director') || has('approve_retail_manager');
  const canDirectorApprove = (['admin','director','superadmin'].includes(roleLower)) || has('approve_retail_director');
  const canManagerApprove = (['admin','manager','superadmin'].includes(roleLower)) || has('approve_retail_manager') || has('approve_adjustments');
  const canDeleteRecords = roleLower === 'superadmin';
  const [selectedRecordIds, setSelectedRecordIds] = useState([]);
  const [bulkAction, setBulkAction] = useState('');
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const selectedProduct = useMemo(
    () => products.find((p) => String(p.id) === String(productId)) || null,
    [productId, products]
  );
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
  const selectedPack = (selectedProduct?.packs || []).find((pack) => pack.name === packName) || null;
  const packFactor = selectedTrackType === 'serialized' || !selectedPack ? 1 : Math.max(1, Math.floor(Number(selectedPack.quantity) || 1));
  const pieceQuantity = Math.abs(Number(quantity) || 0) * packFactor;
  const effectiveDelta = selectedTrackType === 'serialized'
    ? Number(delta || 0)
    : (adjustmentType === 'decrease' ? -pieceQuantity : pieceQuantity);
  const serializedEntries = useMemo(() => String(serializedEntriesText || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(line => {
    const parts = line.split(/[,\t|]/).map(part => part.trim()).filter(Boolean);
    return { imei: parts[0] || '', serialNumber: parts[1] || parts[0] || '' };
  }), [serializedEntriesText]);

  const byId = useMemo(() => {
    const map = new Map();
    branches.forEach(b => map.set(b.id, b.name || b.code || b.id));
    return map;
  }, [branches]);
  const branchOptions = useMemo(() => {
    if (roleLower === 'superadmin' || roleLower === 'admin' || assigned === 'all') return branches;
    const ids = new Set(Array.isArray(assigned) ? assigned : [assigned]);
    return branches.filter((branch) => ids.has(branch.id));
  }, [assigned, branches, roleLower]);
  const retailBranches = useMemo(
    () => branchOptions.filter((branch) => isRetailBranch(branch)),
    [branchOptions]
  );
  const createBranchId = useMemo(() => {
    const hasSelectedRetailBranch = retailBranches.some((branch) => String(branch.id) === String(branchId));
    return hasSelectedRetailBranch ? String(branchId || '') : String(retailBranches[0]?.id || '');
  }, [branchId, retailBranches]);
  function selectAdjustmentBranch(nextId) {
    const next = String(nextId || '');
    setBranchId(next);
    if (next) setFBranch(next);
  }
  const availableStock = getProductStockAtBranch(selectedProduct, {
    variantId,
    branchId: createBranchId,
    inventoryType: inventoryTypeForBranch(branches, createBranchId)
  });
  const remainingAvailable = Math.max(0, availableStock - getReservedLineQuantity(items, productId, variantId));
  const maxEntry = packFactor > 1 ? Math.floor(remainingAvailable / packFactor) : remainingAvailable;
  const quantityIsCapped = selectedTrackType !== 'serialized' && adjustmentType === 'decrease';
  const quantityDisabled = selectedTrackType === 'serialized' || (quantityIsCapped && maxEntry <= 0);
  useEffect(() => {
    if (!quantityIsCapped) return;
    setQuantity((prev) => {
      if (maxEntry > 0 && Number(prev || 0) < 1) return 1;
      return clampAvailableQuantity(prev, maxEntry);
    });
  }, [quantityIsCapped, maxEntry]);
  useEffect(() => {
    if (!createBranchId) return;
    if (String(branchId || '') !== String(createBranchId)) setBranchId(createBranchId);
    if (!fBranch || !retailBranches.some((branch) => String(branch.id) === String(fBranch))) {
      setFBranch(createBranchId);
    }
  }, [branchId, createBranchId, fBranch, retailBranches]);
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const rows = await adjustmentsApi.listRequests({ all: true });
        if (alive) setRecordRequestRows(Array.isArray(rows) ? rows : []);
      } catch {
        if (alive) setRecordRequestRows([]);
      }
    })();
    return () => { alive = false; };
  }, []);
  useEffect(() => {
    if (!openModal) return;
    setProductId('');
    setProductQuery('');
    setVariantId('');
    setTransactionTitle('');
    setReason('');
    setRemark('');
  }, [openModal]);
  useEffect(() => {
    if (!openModal) return;
    if (String(branchId || '') !== String(createBranchId || '')) {
      setBranchId(createBranchId);
    }
  }, [openModal, branchId, createBranchId]);
  const auditRows = useMemo(() => {
    const baseRows = audit.filter(e => e.actionType === 'stock_adjust' || e.actionType === 'stock_damage_remove');
    const fromTs = periodMode === 'all_time' ? 0 : (dateFrom ? new Date(dateFrom).getTime() : 0);
    const toTs = periodMode === 'all_time' ? Number.MAX_SAFE_INTEGER : (dateTo ? new Date(dateTo).getTime() : Number.MAX_SAFE_INTEGER);
    return sortByLatest(baseRows.filter(e => {
      const ts = new Date(e.ts).getTime();
      if (ts < fromTs || ts > toTs) return false;
      if (fActor && e.actor !== fActor) return false;
      if (fBranch && (e.branchId || (e.details || {}).branchId) !== fBranch) return false;
      if (!matchesFilterText([(e.details || {}).product, (e.details || {}).variant, e.remark, e.actor, byId.get(e.branchId || (e.details || {}).branchId)], recordQuery)) return false;
      return true;
    }).map(e => {
      const d = e.details || {};
      const delta = e.actionType === 'stock_adjust' ? (Number(d.delta) || 0) : -Math.abs(Number(d.qty) || 0);
      return {
        id: e.id || e._id,
        _id: e._id || e.id,
        ts: e.ts,
        actor: e.actor,
        product: d.product || '',
        variant: d.variant || '',
        branchId: e.branchId || d.branchId || '',
        delta,
        type: e.actionType === 'stock_adjust' ? 'Adjust' : 'Damage/Expired',
        remark: e.remark || ''
      };
    }), (row) => row?.ts);
  }, [audit, byId, dateFrom, dateTo, fActor, fBranch, periodMode, recordQuery]);
  const requestRows = useMemo(() => {
    const fromTs = periodMode === 'all_time' ? 0 : (dateFrom ? new Date(dateFrom).getTime() : 0);
    const toTs = periodMode === 'all_time' ? Number.MAX_SAFE_INTEGER : (dateTo ? new Date(dateTo).getTime() : Number.MAX_SAFE_INTEGER);
    return sortByLatest((Array.isArray(recordRequestRows) ? recordRequestRows : [])
      .filter((row) => ['approved', 'rejected'].includes(String(row.status || '').toLowerCase()))
      .map((row) => {
        const product = products.find((p) => String(p.id) === String(row.productId));
        const variant = row.variantId ? ((product?.variants || []).find((v) => String(v.id) === String(row.variantId))?.label || row.variantId) : '';
        const ts = row.approved_at || row.rejected_at || row.updatedAt || row.createdAt || new Date().toISOString();
        const delta = Number(row.delta || (Array.isArray(row.items) ? row.items.reduce((sum, item) => sum + Number(item.delta || 0), 0) : 0));
        return {
          id: row._id || row.clientId || `${row.productId}-${ts}`,
          _id: row._id || row.clientId || `${row.productId}-${ts}`,
          ts,
          actor: row.approverName || row.initiatorName || '',
          product: row.transactionTitle || product?.name || row.productId || '',
          variant,
          branchId: row.branchId || '',
          delta,
          type: String(row.status || '').toLowerCase() === 'rejected' ? 'Rejected' : 'Adjust',
          remark: row.approvalRemark || row.managerApprovalRemark || row.rejectionRemark || row.remark || '',
          source: row
        };
      })
      .filter((row) => {
        const ts = new Date(row.ts).getTime();
        if (ts < fromTs || ts > toTs) return false;
        if (fActor && row.actor !== fActor) return false;
        if (fBranch && row.branchId !== fBranch) return false;
        if (!matchesFilterText([...getOperationSearchValues(row, products, byId), row.product, row.variant, row.remark, row.actor, byId.get(row.branchId)], recordQuery)) return false;
        return true;
      }), (row) => row?.ts);
  }, [recordRequestRows, byId, dateFrom, dateTo, fActor, fBranch, periodMode, products, recordQuery]);
  const rows = useMemo(() => {
    if (auditRows.length === 0) return requestRows;
    const merged = auditRows.map((auditRow) => {
      const match = requestRows.find((row) =>
        String(auditRow.branchId || '') === String(row.branchId || '')
        && String(auditRow.product || '').trim().toLowerCase() === String(row.product || '').trim().toLowerCase()
        && Number(auditRow.delta || 0) === Number(row.delta || 0)
        && Math.abs(new Date(auditRow.ts).getTime() - new Date(row.ts).getTime()) < 5 * 60 * 1000
      );
      return match ? { ...auditRow, source: match.source, product: match.product || auditRow.product } : auditRow;
    });
    requestRows.forEach((row) => {
      const duplicate = merged.some((auditRow) => auditRow.source && auditRow.source === row.source);
      if (!duplicate) merged.push(row);
    });
    return merged.slice().sort((a, b) => new Date(b.ts).getTime() - new Date(a.ts).getTime());
  }, [auditRows, requestRows]);

  function openRecordDetail(row) {
    if (row?.source) {
      setDetail(row.source);
      return;
    }
    const named = String(row?.product || '').trim().toLowerCase();
    const product = products.find((entry) => String(entry?.name || '').trim().toLowerCase() === named) || null;
    const delta = Number(row?.delta || 0);
    setDetail({
      status: String(row?.type || '').toLowerCase() === 'rejected' ? 'rejected' : 'approved',
      transactionTitle: row?.product || 'Adjustment',
      productId: product?.id || product?._id || '',
      productName: row?.product || '',
      branchId: row?.branchId || '',
      delta,
      remark: row?.remark || '',
      initiatorName: row?.actor || '',
      createdAt: row?.ts,
      items: [{
        productId: product?.id || product?._id || '',
        productName: row?.product || '',
        name: row?.product || '',
        variantLabel: row?.variant || '',
        delta,
        quantity: Math.abs(delta),
        adjustmentType: delta < 0 ? 'decrease' : 'increase',
        category: product?.category || '',
        status: 'accepted'
      }]
    });
  }
  const actors = useMemo(() => Array.from(new Set(rows.map(e => e.actor).filter(Boolean))).sort(), [rows]);
  const summary = useMemo(() => ({
    records: rows.length,
    totalDelta: rows.reduce((sum, row) => sum + Math.abs(Number(row.delta || 0)), 0),
    increaseCount: rows.filter((row) => Number(row.delta || 0) > 0).length,
    decreaseCount: rows.filter((row) => Number(row.delta || 0) < 0).length,
    products: new Set(rows.map((row) => String(row.product || row.details?.product || '').trim()).filter(Boolean)).size
  }), [rows]);

  useEffect(() => {
    if (selectedTrackType !== 'serialized') {
      setSerializedUnits([]);
      setSerializedUnitsQuery('');
      return;
    }
    if (serializedAdjustmentMode === 'increase') {
      setDelta(Math.max(0, serializedEntries.length));
      return;
    }
    let alive = true;
    async function run() {
      if (!productId || !branchId) {
        if (alive) setSerializedUnits([]);
        return;
      }
      setSerializedLoading(true);
      try {
        const result = await productUnitsApi.listProductUnits({
          productId,
          variantId,
          branchId,
          inventoryType: inventoryTypeForBranch(branches, branchId),
          status: 'in_stock',
          query: serializedUnitsQuery,
          pageSize: 50
        });
        if (!alive) return;
        setSerializedUnits(prev => {
          const selectedIds = new Set(prev.filter(unit => unit.selected).map(unit => unit._id));
          const rows = (Array.isArray(result?.rows) ? result.rows : []).map(unit => ({ ...unit, selected: selectedIds.has(unit._id) }));
          setDelta(-rows.filter(unit => unit.selected).length);
          return rows;
        });
      } catch (e) {
        if (!alive) return;
      toast.show(String(e?.message || t('Failed to load serialized units')), { type: 'error' });
        setSerializedUnits([]);
      } finally {
        if (alive) setSerializedLoading(false);
      }
    }
    run();
    return () => { alive = false; };
  }, [branchId, branches, productId, selectedTrackType, serializedAdjustmentMode, serializedEntries.length, serializedUnitsQuery, toast, variantId, t]);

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

  async function deleteSelectedRecords() {
    const ids = selectedRecordIds.filter(Boolean);
    if (ids.length === 0) return;
    const { confirmDialog } = await import('../utils/dialogs');
    const ok = await confirmDialog(`Delete ${ids.length} selected adjustment record(s)? They will go to Super Bin.`);
    if (!ok) return;
    try {
      setBulkDeleting(true);
      await auditsApi.removeMany(ids);
      dispatch(removeAuditEntries(ids));
      setSelectedRecordIds([]);
      setBulkAction('');
      toast.show('Adjustment records moved to Super Bin', { type: 'success' });
    } catch (e) {
      toast.show(String(e?.message || 'Failed to delete adjustment records'), { type: 'error' });
    } finally {
      setBulkDeleting(false);
    }
  }

  function onExportCsv() {
    const headers = [
      { key: 'ts', label: t('Timestamp'), value: r => new Date(r.ts).toLocaleString() },
      { key: 'actor', label: t('Actor') },
      { key: 'product', label: t('Product') },
      { key: 'variant', label: t('Variant') },
      { key: 'branch', label: t('Branch'), value: r => byId.get(r.branchId) || r.branchId || '' },
      { key: 'delta', label: t('Delta') },
      { key: 'type', label: t('Type') },
      { key: 'remark', label: t('Remark') }
    ];
    exportCsv('adjustments.csv', headers, rows);
  }
  function onExportPdf() {
    const headers = [
      { key: 'ts', label: t('Timestamp'), value: r => new Date(r.ts).toLocaleString() },
      { key: 'actor', label: t('Actor') },
      { key: 'product', label: t('Product') },
      { key: 'variant', label: t('Variant') },
      { key: 'branch', label: t('Branch'), value: r => byId.get(r.branchId) || r.branchId || '' },
      { key: 'delta', label: t('Delta') },
      { key: 'type', label: t('Type') },
      { key: 'remark', label: t('Remark') }
    ];
    exportTablePdf(t('Adjustments'), headers, rows);
  }

  async function adjust() {
    if (savingAdjust) return;
    if (!canAdjust) {
      toast.show(t('Not authorized to adjust stock'), { type: 'error' });
      return false;
    }
    const nextItems = items.length > 0 ? items : null;
    const clientId = `adjust-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const payload = {
      productId: nextItems ? nextItems[0]?.productId : productId,
      branchId: createBranchId,
      delta: nextItems ? nextItems.reduce((sum, item) => sum + Number(item.delta || 0), 0) : Number(effectiveDelta),
      actor: auth.user?.name || 'unknown',
      variantId: nextItems ? (nextItems[0]?.variantId || undefined) : (variantId || undefined),
      transactionTitle: transactionTitle.trim() || '',
      reason: reason.trim(),
      remark,
      initiatorName: auth.user?.name || 'unknown',
      initiatorRole: auth.role || '',
      clientId,
      productName: nextItems
        ? (nextItems[0]?.productName || nextItems[0]?.name || '')
        : getProductDisplayMeta(products, productId, variantId).productName,
      items: (nextItems || [withItemNames(products, {
        lineId: '1',
        productId,
        variantId: variantId || '',
        delta: Number(effectiveDelta),
        quantity: Math.abs(Number(effectiveDelta) || 0),
        adjustmentType: selectedTrackType === 'serialized' ? serializedAdjustmentMode : adjustmentType,
        reason: reason.trim(),
        unitIds: selectedTrackType === 'serialized' && serializedAdjustmentMode === 'decrease' ? serializedUnits.filter(unit => unit.selected).map(unit => unit._id) : [],
        selectedUnits: selectedTrackType === 'serialized' && serializedAdjustmentMode === 'decrease' ? serializedUnits.filter(unit => unit.selected).map(unit => ({ unitId: unit._id, imei: unit.imei || '', serialNumber: unit.serialNumber || '' })) : [],
        serializedEntries: selectedTrackType === 'serialized' && serializedAdjustmentMode === 'increase' ? serializedEntries : [],
        remark: remark.trim(),
        status: 'accepted'
      })]).map((item) => withItemNames(products, item))
    };
    if (!nextItems && !productId) {
      toast.show(t('Select a product'), { type: 'error' });
      return false;
    }
    if (!nextItems && (!Number.isFinite(Number(quantity)) || Number(quantity) <= 0) && selectedTrackType !== 'serialized') {
      toast.show(t('Quantity must be greater than zero'), { type: 'error' });
      return false;
    }
    if (!nextItems && !createBranchId) {
      toast.show(t('Select a branch'), { type: 'error' });
      return false;
    }
    if (!nextItems && !reason.trim()) {
      toast.show(t('Reason is required'), { type: 'error' });
      return false;
    }
    if (!nextItems && selectedTrackType === 'serialized' && serializedAdjustmentMode === 'increase' && serializedEntries.length <= 0) {
      toast.show(t('Scan or enter IMEI numbers to add serialized stock'), { type: 'error' });
      return false;
    }
    if (!nextItems && selectedTrackType === 'serialized' && serializedAdjustmentMode === 'decrease' && serializedUnits.filter(unit => unit.selected).length <= 0) {
      toast.show(t('Select serialized units to remove'), { type: 'error' });
      return false;
    }
    if (!nextItems && Number(effectiveDelta) < 0) {
      const toRemove = Math.abs(Number(effectiveDelta));
      if (toRemove > remainingAvailable) {
        toast.show(t('Cannot remove more than available stock ({count})', { count: remainingAvailable }), { type: 'error' });
        return false;
      }
    }
    if (!remark || !remark.trim()) {
      toast.show(t('Remark is required for adjustments'), { type: 'error' });
      return false;
    }
    setSavingAdjust(true);
    if (!navigator.onLine) {
      if (!offlineBackupAllowed) {
        toast.show(t('Offline: cannot submit request'), { type: 'error' });
        setSavingAdjust(false);
        return false;
      }
      try {
        await enqueueHttp({ collection: 'adjustmentrequests', label: 'Adjustment request', path: '/api/adjustments/requests', method: 'POST', body: payload });
      } catch (e) {
        toast.show(String(e?.message || t('Failed to save offline')), { type: 'error' });
        setSavingAdjust(false);
        return false;
      }
    } else {
      try {
        await adjustmentsApi.createRequest(payload);
      } catch (e) {
        toast.show(String(e?.message || t('Failed to submit request')), { type: 'error' });
        setSavingAdjust(false);
        return false;
      }
    }
    setQuantity(0);
    setPackName('');
    setDelta(0);
    setAdjustmentType('increase');
    setSerializedAdjustmentMode('increase');
    setVariantId('');
    setReason('');
    setRemark('');
    setTransactionTitle('');
    setItems([]);
    setSerializedEntriesText('');
    setSerializedScanInput('');
    setSerializedUnits([]);
    toast.show(navigator.onLine ? t('Adjustment request submitted for approval') : t('Saved offline. Will sync when online.'), { type: 'success' });
    setSavingAdjust(false);
    return true;
  }

  function addCurrentItem() {
    if (!productId) {
      toast.show(t('Select a product'), { type: 'error' });
      return;
    }
    if ((!Number.isFinite(Number(quantity)) || Number(quantity) <= 0) && selectedTrackType !== 'serialized') {
      toast.show(t('Quantity must be greater than zero'), { type: 'error' });
      return;
    }
    if (quantityIsCapped && Number(quantity) > maxEntry) {
      toast.show(t('Quantity cannot exceed available stock ({count})', { count: selectedPack ? `${maxEntry} ${selectedPack.name}` : remainingAvailable }), { type: 'error' });
      return;
    }
    if (!createBranchId) {
      toast.show(t('Select a branch'), { type: 'error' });
      return;
    }
    if (!reason.trim()) {
      toast.show(t('Reason is required'), { type: 'error' });
      return;
    }
    if (selectedTrackType === 'serialized' && serializedAdjustmentMode === 'increase' && serializedEntries.length <= 0) {
      toast.show(t('Scan or enter IMEI numbers to add serialized stock'), { type: 'error' });
      return;
    }
    if (selectedTrackType === 'serialized' && serializedAdjustmentMode === 'decrease' && serializedUnits.filter(unit => unit.selected).length <= 0) {
      toast.show(t('Select serialized units to remove'), { type: 'error' });
      return;
    }
    setItems(prev => [...prev, withItemNames(products, {
      lineId: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
      productId,
      variantId: variantId || '',
      delta: Number(effectiveDelta),
      quantity: Math.abs(Number(effectiveDelta) || 0),
      adjustmentType: selectedTrackType === 'serialized' ? serializedAdjustmentMode : adjustmentType,
      reason: reason.trim(),
      unitIds: selectedTrackType === 'serialized' && serializedAdjustmentMode === 'decrease' ? serializedUnits.filter(unit => unit.selected).map(unit => unit._id) : [],
      selectedUnits: selectedTrackType === 'serialized' && serializedAdjustmentMode === 'decrease' ? serializedUnits.filter(unit => unit.selected).map(unit => ({ unitId: unit._id, imei: unit.imei || '', serialNumber: unit.serialNumber || '' })) : [],
      serializedEntries: selectedTrackType === 'serialized' && serializedAdjustmentMode === 'increase' ? serializedEntries : [],
      remark: remark.trim(),
      status: 'accepted'
    })]);
    setQuantity(0);
    setPackName('');
    setDelta(0);
    setAdjustmentType('increase');
    setSerializedAdjustmentMode('increase');
    setVariantId('');
    setReason('');
    setSerializedEntriesText('');
    setSerializedScanInput('');
    setSerializedUnits([]);
  }

  function removeItem(lineId) {
    setItems(prev => prev.filter(item => item.lineId !== lineId));
  }

  return (
    <div className="sales-page-shell">
      <div className="sales-header">
        <div className="sales-header-copy">
          <div className="ui-eyebrow">{t('Stock Operations')}</div>
          <h1 className="sales-title">{t('Adjustments')}</h1>
          <p className="sales-subtitle">{t('Record inventory corrections with a clearer approval flow for retail, distribution, and serialized stock.')}</p>
        </div>
        <div className="sales-header-actions">
          {tab === 'initiate' && (
            <button className="btn btn-primary" onClick={() => setOpenModal(true)}>
              <svg viewBox="0 0 24 24" fill="none"><path d="M12 6v12M6 12h12" stroke="currentColor" strokeWidth="2"/></svg>
              {t('Add Adjustment')}
            </button>
          )}
          <OfflineQueueIndicator collection="adjustmentrequests" label={t('Adjustments queued')} />
        </div>
      </div>
      <div className="sales-tabbar">
        <button className={tab === 'initiate' ? 'btn btn-primary' : 'btn'} onClick={() => setTab('initiate')}>{t('Initiate')}</button>
        <button className={tab === 'approvals' ? 'btn btn-primary' : 'btn'} onClick={() => setTab('approvals')} disabled={!canApprove}>{t('Approvals')}</button>
      </div>
      <div className="sales-summary-grid">
        <div className="sales-summary-card" style={{ '--accent': '#2563eb' }}><div className="sales-summary-label">{t('Adjustment Records')}</div><div className="sales-summary-value">{summary.records}</div></div>
        <div className="sales-summary-card" style={{ '--accent': '#0f766e' }}><div className="sales-summary-label">{t('Total Units Adjusted')}</div><div className="sales-summary-value">{summary.totalDelta}</div></div>
        <div className="sales-summary-card" style={{ '--accent': '#7c3aed' }}><div className="sales-summary-label">{t('Increases')}</div><div className="sales-summary-value">{summary.increaseCount}</div></div>
        <div className="sales-summary-card" style={{ '--accent': '#dc2626' }}><div className="sales-summary-label">{t('Decreases')}</div><div className="sales-summary-value">{summary.decreaseCount}</div></div>
        <div className="sales-summary-card" style={{ '--accent': '#06b6d4' }}><div className="sales-summary-label">{t('Products')}</div><div className="sales-summary-value">{summary.products}</div></div>
      </div>
      {openModal && (
        <Modal title={t('Add Adjustment')} onClose={() => setOpenModal(false)} footer={
          <>
            <button className="btn" onClick={() => setOpenModal(false)}>{t('Cancel')}</button>
            <button className="btn" onClick={addCurrentItem}>{t('Add To List')}</button>
            <button className="btn btn-primary" onClick={async () => { const ok = await adjust(); if (ok) setOpenModal(false); }} disabled={!canAdjust || savingAdjust}>
              <svg viewBox="0 0 24 24" fill="none"><path d="M12 6v12M6 12h12" stroke="currentColor" strokeWidth="2"/></svg>
              {savingAdjust ? t('Saving…') : t('Submit For Approval')}
            </button>
          </>
        }>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 }}>
            <div style={{ gridColumn: '1 / -1' }}>
              <ProductLiveSearchField
                label={t('Product')}
                query={productQuery}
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
                }}
              />
            </div>
            {(selectedProduct?.variants || []).length > 0 && (
              <label>
                <div className="field-label">{t('Variant')}</div>
                <select className="select" value={variantId} onChange={e => setVariantId(e.target.value)} style={{ minWidth: 180 }}>
                  <option value="">{t('Base')}</option>
                  {(selectedProduct?.variants || []).map(v => (
                    <option key={v.id} value={v.id}>{v.label}</option>
                  ))}
                </select>
              </label>
            )}
            <label>
              <div className="field-label">{t('Branch')}</div>
              <select className="select" value={createBranchId} onChange={e => selectAdjustmentBranch(e.target.value)} style={{ width: '100%' }}>
                {retailBranches.map(branch => <option key={branch.id} value={branch.id}>{branch.name}</option>)}
              </select>
            </label>
            {selectedTrackType !== 'serialized' ? (
              <>
                {(selectedProduct?.packs || []).some((pack) => Number(pack.quantity) > 1) && (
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
                    className="input"
                    type="number"
                    min={quantityDisabled ? '0' : '1'}
                    max={quantityIsCapped ? String(maxEntry) : undefined}
                    step="1"
                    value={quantity}
                    onChange={(e) => {
                      const next = Number(e.target.value);
                      if (quantityIsCapped) {
                        setQuantity(clampAvailableQuantity(next, maxEntry));
                        return;
                      }
                      setQuantity(Number.isFinite(next) ? Math.max(0, next) : 0);
                    }}
                    placeholder={selectedPack ? selectedPack.name : t('Pieces')}
                    disabled={quantityDisabled}
                  />
                  {selectedPack && Number(quantity) > 0 ? (
                    <div style={{ marginTop: 4, color: '#0f172a', fontSize: 12, fontWeight: 700 }}>
                      {Number(quantity)} {selectedPack.name} = {pieceQuantity} {t('pieces')}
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
                <label>
                  <div className="field-label">{t('Adjustment Type')}</div>
                  <select className="select" value={adjustmentType} onChange={e => setAdjustmentType(e.target.value)}>
                    <option value="increase">{t('Increase')}</option>
                    <option value="decrease">{t('Decrease')}</option>
                  </select>
                </label>
              </>
            ) : (
              <label>
                <div className="field-label">{t('Delta')}</div>
                <input className="input" type="number" value={delta} readOnly disabled />
              </label>
            )}
            {selectedTrackType === 'serialized' && (
              <div style={{ gridColumn: '1 / -1', display: 'grid', gap: 8 }}>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button type="button" className={serializedAdjustmentMode === 'increase' ? 'btn btn-primary' : 'btn'} onClick={() => { setSerializedAdjustmentMode('increase'); setSerializedUnits([]); }}>
                    Add Units
                  </button>
                  <button type="button" className={serializedAdjustmentMode === 'decrease' ? 'btn btn-primary' : 'btn'} onClick={() => { setSerializedAdjustmentMode('decrease'); setSerializedEntriesText(''); setSerializedScanInput(''); }}>
                    Remove Units
                  </button>
                </div>
                {serializedAdjustmentMode === 'increase' ? (
                  <>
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
                    <div style={{ color: '#64748b', fontSize: 12 }}>{t('Delta updates automatically from scanned/entered IMEI values. Current entries: {count}', { count: serializedEntries.length })}</div>
                  </>
                ) : (
                  <>
                    <input className="input" placeholder={t('Search IMEI or serial number')} value={serializedUnitsQuery} onChange={e => setSerializedUnitsQuery(e.target.value)} style={{ color: '#111827', background: '#ffffff' }} />
                    <div style={{ color: '#64748b', fontSize: 12 }}>{t('Selected: {count}', { count: serializedUnits.filter(unit => unit.selected).length })}</div>
                    <div className="table-wrap" style={{ maxHeight: 260 }}>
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
                                    setDelta(-next.filter(row => row.selected).length);
                                    return next;
                                  })}
                                />
                              </td>
                              <td style={{ color: '#111827' }}>{unit.imei || '—'}</td>
                              <td style={{ color: '#111827' }}>{unit.serialNumber || '—'}</td>
                            </tr>
                          ))}
                          {!serializedLoading && serializedUnits.length === 0 && <tr><td colSpan="3" style={{ padding: 12, color: '#64748b' }}>{t('No available serialized units')}</td></tr>}
                          {serializedLoading && <tr><td colSpan="3" style={{ padding: 12, color: '#64748b' }}>{t('Loading serialized units…')}</td></tr>}
                        </tbody>
                      </table>
                    </div>
                  </>
                )}
              </div>
            )}
            <label style={{ gridColumn: '1 / -1' }}>
              <div className="field-label">{t('Transaction Title')}</div>
              <input className="input" value={transactionTitle} onChange={e => setTransactionTitle(e.target.value)} placeholder={t('Optional bulk adjustment title')} />
            </label>
            <label style={{ gridColumn: '1 / -1' }}>
              <div className="field-label">{t('Reason')}</div>
              <input className="input" value={reason} onChange={e => setReason(e.target.value)} placeholder={t('Reason for adjustment')} />
            </label>
            <label style={{ gridColumn: '1 / -1' }}>
              <div className="field-label">{t('Remark (required)')}</div>
              <input className="input" value={remark} onChange={e => setRemark(e.target.value)} placeholder={t('Reason or note')} />
            </label>
          </div>
          <div style={{ marginTop: 12 }}>
            <div className="field-label">{t('Items In This Request')}</div>
            <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th align="left">{t('Product')}</th>
                  <th align="left">{t('Adjustment Type')}</th>
                  <th align="left">{t('Quantity')}</th>
                  <th align="left"></th>
                </tr>
              </thead>
              <tbody>
                {items.map(item => {
                  const meta = getProductDisplayMeta(products, item.productId, item.variantId, item);
                  const adjustment = getAdjustmentDisplay(item);
                  return (
                    <tr key={item.lineId}>
                      <td>
                        <div>{meta.productName || item.productId}</div>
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
                      <td>{adjustment.typeLabel}</td>
                      <td>{adjustment.quantity}</td>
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
      <BarcodeScannerModal
        title={t('Scan IMEI Barcode')}
        open={serializedCameraOpen}
        onClose={() => setSerializedCameraOpen(false)}
        onDetected={(value) => {
          appendSerializedEntry(value);
          setSerializedCameraOpen(false);
        }}
      />
      {tab === 'approvals' && (
        <ApprovalsSection
          canApprove={canApprove}
          canDirectorApprove={canDirectorApprove}
          canManagerApprove={canManagerApprove}
          statusFilter={statusFilter}
          setStatusFilter={setStatusFilter}
          loading={loading}
          setLoading={setLoading}
          products={products}
          branches={branches}
          byId={byId}
          setDetail={setDetail}
          busyId={busyId}
          setBusyId={setBusyId}
          toast={toast}
          auth={auth}
          dispatch={dispatch}
          approvalQuery={approvalQuery}
          setApprovalQuery={setApprovalQuery}
          approvalDateField={approvalDateField}
          setApprovalDateField={setApprovalDateField}
          approvalDateFrom={approvalDateFrom}
          setApprovalDateFrom={setApprovalDateFrom}
          approvalDateTo={approvalDateTo}
          setApprovalDateTo={setApprovalDateTo}
          fBranch={fBranch}
          retailBranches={retailBranches}
          onBranchChange={selectAdjustmentBranch}
        />
      )}
      <div className="sales-section-card">
        <div className="card-scroll-x">
        <div className="record-filters">
          <label>
            <div className="field-label">Period</div>
            <select className="select" value={periodMode} onChange={e => setPeriodMode(e.target.value)}>
              <option value="range">{t('Custom Range')}</option>
              <option value="all_time">{t('All Time')}</option>
            </select>
          </label>
          <label>
            <div className="field-label">From</div>
            <input className="input" type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)} disabled={periodMode === 'all_time'} />
          </label>
          <label>
            <div className="field-label">To</div>
            <input className="input" type="date" value={dateTo} onChange={e => setDateTo(e.target.value)} disabled={periodMode === 'all_time'} />
          </label>
          <label>
            <div className="field-label">Actor</div>
            <select className="select" value={fActor} onChange={e => setFActor(e.target.value)}>
              <option value="">All</option>
              {actors.map(a => <option key={a} value={a}>{a}</option>)}
            </select>
          </label>
          <label>
            <div className="field-label">Branch</div>
            <BranchSelect value={fBranch} onChange={selectAdjustmentBranch} overrideBranches={retailBranches} />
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
                  <option value="">Actions</option>
                  <option value="delete">Delete Selected</option>
                </select>
                <button className="btn" disabled={bulkDeleting || bulkAction !== 'delete' || selectedRecordIds.length === 0} onClick={() => void deleteSelectedRecords()}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    {bulkDeleting && <InlineSpinner />}
                    {bulkDeleting ? 'Deleting…' : 'Apply'}
                  </span>
                </button>
              </>
            )}
          </div>
        </div>
        </div>
        <div className="sales-section-head">
          <div>
            <h2 className="sales-section-title">{t('Recent Adjustments')}</h2>
            <p className="sales-section-note">{t('Click a row to see the products in that adjustment and each product category.')}</p>
          </div>
        </div>
        <div className="sales-table-meta">
          <div className="sales-results-note">{`${rows.length} ${t('record')}${rows.length === 1 ? '' : 's'}`}</div>
        </div>
        <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th align="left">Timestamp</th>
              <th align="left">Actor</th>
              <th align="left">Product</th>
              <th align="left">Variant / Attribute</th>
              <th align="left">Branch</th>
              <th align="left">Adjustment Type</th>
              <th align="left">Quantity</th>
              <th align="left">Type</th>
              <th align="left">Remark</th>
              {canDeleteRecords && (
                <th align="left">
                  <input
                    type="checkbox"
                    disabled={bulkDeleting}
                    checked={rows.length > 0 && rows.every(entry => selectedRecordIds.includes(String(entry._id || entry.id || '')))}
                    onChange={e => setSelectedRecordIds(e.target.checked ? rows.map(entry => String(entry._id || entry.id || '')).filter(Boolean) : [])}
                  />
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {rows.slice((page-1)*pageSize, (page-1)*pageSize + pageSize).map(r => {
            const adjustment = getAdjustmentDisplay(r);
              return (
              <tr key={r.id} style={{ cursor: 'pointer', ...(bulkDeleting && selectedRecordIds.includes(String(r._id || r.id || '')) ? { opacity: 0.55 } : {}) }} onClick={() => openRecordDetail(r)}>
                <td>{new Date(r.ts).toLocaleString()}</td>
                <td>{r.actor}</td>
                <td>{r.product || '—'}</td>
                <td>{r.variant || '—'}</td>
                <td>{byId.get(r.branchId) || r.branchId || '—'}</td>
                <td>{adjustment.typeLabel}</td>
                <td>{adjustment.quantity}</td>
                <td>{r.type}</td>
                <td>{r.remark || '—'}</td>
                {canDeleteRecords && (
                  <td>
                    <input
                      type="checkbox"
                      disabled={bulkDeleting}
                      checked={selectedRecordIds.includes(String(r._id || r.id || ''))}
                      onClick={(evt) => evt.stopPropagation()}
                      onChange={evt => setSelectedRecordIds(prev => evt.target.checked ? [...new Set([...prev, String(r._id || r.id || '')])] : prev.filter(id => id !== String(r._id || r.id || '')))}
                    />
                  </td>
                )}
              </tr>
            )})}
            {rows.length === 0 && (
              <tr><td colSpan={canDeleteRecords ? 10 : 9} style={{ padding: 12, color: '#64748b' }}>No adjustment records yet</td></tr>
            )}
          </tbody>
        </table>
        </div>
        <div className="sales-pagination">
          <div className="sales-row-actions">
            <button className="btn" onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page <= 1}>Prev</button>
            <span className="sales-results-note">Page {page} of {Math.max(1, Math.ceil(rows.length / pageSize))}</span>
            <button className="btn" onClick={() => setPage(p => Math.min(Math.max(1, Math.ceil(rows.length / pageSize)), p + 1))} disabled={page >= Math.max(1, Math.ceil(rows.length / pageSize))}>Next</button>
          </div>
          <label>
            <span className="field-label" style={{ marginBottom: 0, marginRight: 6 }}>Rows</span>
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
        <Modal title="Adjustment Request" onClose={() => setDetail(null)}>
          <RequestDetail detail={detail} products={products} byId={byId} />
        </Modal>
      )}
    </div>
  );
}

function normalizeAdjustmentReviewStatus(value) {
  return String(value || '').toLowerCase() === 'cancelled' ? 'cancelled' : 'accepted';
}

function normalizeAdjustmentReviewItemsForCompare(items = []) {
  return (Array.isArray(items) ? items : []).map((item, index) => {
    const type = String(item?.adjustmentType || (Number(item?.delta || 0) < 0 ? 'decrease' : 'increase')).toLowerCase() === 'decrease'
      ? 'decrease'
      : 'increase';
    const quantity = Math.abs(Number(item?.quantity || item?.delta || 0));
    return {
      lineId: String(item?.lineId || `${index + 1}`),
      productId: String(item?.productId || ''),
      variantId: String(item?.variantId || ''),
      quantity,
      adjustmentType: type,
      delta: type === 'decrease' ? -quantity : quantity,
      unitIds: Array.isArray(item?.unitIds) ? item.unitIds.map(String).filter(Boolean) : [],
      status: normalizeAdjustmentReviewStatus(item?.status)
    };
  });
}

function seedAdjustmentReviewItems(row = {}) {
  if (Array.isArray(row.items) && row.items.length > 0) {
    return row.items.map((item, index) => {
      const type = String(item?.adjustmentType || (Number(item?.delta || 0) < 0 ? 'decrease' : 'increase')).toLowerCase() === 'decrease'
        ? 'decrease'
        : 'increase';
      const quantity = Math.abs(Number(item?.quantity || item?.delta || 0));
      return {
        lineId: item.lineId || `${index + 1}`,
        productId: item.productId,
        variantId: item.variantId || '',
        name: item.name || item.productName || '',
        productName: item.productName || item.name || '',
        sku: item.sku || '',
        quantity,
        adjustmentType: type,
        delta: type === 'decrease' ? -quantity : quantity,
        unitIds: Array.isArray(item.unitIds) ? item.unitIds.map(String) : [],
        selectedUnits: Array.isArray(item.selectedUnits) ? item.selectedUnits : [],
        serializedEntries: Array.isArray(item.serializedEntries) ? item.serializedEntries : [],
        remark: item.remark || '',
        status: normalizeAdjustmentReviewStatus(item.status)
      };
    });
  }
  const type = String(row?.adjustmentType || (Number(row?.delta || 0) < 0 ? 'decrease' : 'increase')).toLowerCase() === 'decrease'
    ? 'decrease'
    : 'increase';
  const quantity = Math.abs(Number(row?.quantity || row?.delta || 0));
  return [{
    lineId: '1',
    productId: row.productId,
    variantId: row.variantId || '',
    name: row.productName || row.name || '',
    productName: row.productName || row.name || '',
    sku: row.sku || '',
    quantity,
    adjustmentType: type,
    delta: type === 'decrease' ? -quantity : quantity,
    unitIds: Array.isArray(row.unitIds) ? row.unitIds.map(String) : [],
    selectedUnits: Array.isArray(row.selectedUnits) ? row.selectedUnits : [],
    serializedEntries: Array.isArray(row.serializedEntries) ? row.serializedEntries : [],
    remark: row.remark || '',
    status: 'accepted'
  }];
}

function ApprovalsSection({ canApprove, canDirectorApprove, canManagerApprove, statusFilter, setStatusFilter, loading, setLoading, products, branches, byId, setDetail, busyId, setBusyId, toast, auth, dispatch, approvalQuery, setApprovalQuery, approvalDateField, setApprovalDateField, approvalDateFrom, setApprovalDateFrom, approvalDateTo, setApprovalDateTo, fBranch, retailBranches, onBranchChange }) {
  const [requests, setRequests] = useState([]);
  const [reloadAt, setReloadAt] = useState(0);
  const [reviewRow, setReviewRow] = useState(null);
  const [reviewItems, setReviewItems] = useState([]);
  const [decisionRemark, setDecisionRemark] = useState('');
  useEffect(() => {
    let alive = true;
    (async () => {
      setLoading(true);
      try {
        let rows = await adjustmentsApi.listRequests({ status: statusFilter, all: true });
        if ((!Array.isArray(rows) || rows.length === 0) && (statusFilter === 'pending_director' || statusFilter === 'pending_manager' || statusFilter === 'approved' || statusFilter === 'rejected')) {
          const all = await adjustmentsApi.listRequests({ all: true });
          const wanted = statusFilter === 'pending_director' ? ['pending', 'pending_approval', 'pending_director'] : [statusFilter];
          rows = Array.isArray(all) ? all.filter(r => wanted.includes(String(r.status || ''))) : [];
        }
        if (alive) {
          const nextRows = Array.isArray(rows) ? rows : [];
          setRequests(nextRows);
        }
      } catch (e) {
        if (alive) {
          setRequests([]);
          try { toast.show(String(e?.message || 'Failed to load requests'), { type: 'error' }); } catch {}
        }
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => { alive = false; };
  }, [statusFilter, setLoading, reloadAt, toast]);
  const filteredRequests = useMemo(() => {
    return requests.filter((row) => {
      if (fBranch && String(row.branchId || '') !== String(fBranch)) return false;
      if (!matchesFilterText(getOperationSearchValues(row, products, byId), approvalQuery)) {
        return false;
      }
      return matchesDateField(row, approvalDateField, approvalDateFrom, approvalDateTo);
    });
  }, [approvalDateField, approvalDateFrom, approvalDateTo, approvalQuery, byId, fBranch, products, requests]);
  const hasManagerReviewChanges = useMemo(() => {
    if (!reviewRow) return false;
    if (String(reviewRow.status || '').toLowerCase() !== 'pending_manager') return false;
    const original = normalizeAdjustmentReviewItemsForCompare(seedAdjustmentReviewItems(reviewRow));
    const reviewed = normalizeAdjustmentReviewItemsForCompare(reviewItems);
    return JSON.stringify(original) !== JSON.stringify(reviewed);
  }, [reviewItems, reviewRow]);
  function openReview(row) {
    setReviewRow(row);
    setReviewItems(seedAdjustmentReviewItems(row));
    setDecisionRemark('');
    setDetail(null);
  }
  function closeReview() {
    if (busyId) return;
    setReviewRow(null);
    setReviewItems([]);
    setDecisionRemark('');
  }
  async function approve(r = reviewRow, options = {}) {
    const target = r || reviewRow;
    if (!target) return;
    if (!canApprove) { toast.show('Not authorized to approve adjustments', { type: 'error' }); return; }
    if (String(target.status || '') === 'pending_director' && !canDirectorApprove) { toast.show('Director approval required', { type: 'error' }); return; }
    if (String(target.status || '') === 'pending_manager' && !canManagerApprove) { toast.show('Manager approval required', { type: 'error' }); return; }
    if (String(target.status || '') === 'pending_manager' && !canCompleteManagerStageAsActor({ name: auth.user?.name, role: auth.role }, directorApproverNameFromRow(target))) {
      toast.show('Manager approval must be a different user from the director approver', { type: 'error' });
      return;
    }
    const id = target._id || target.clientId;
    const activeItems = (options.items || (reviewRow && String(reviewRow._id || reviewRow.clientId) === String(id) ? reviewItems : seedAdjustmentReviewItems(target)))
      .map((item) => {
        const type = String(item?.adjustmentType || (Number(item?.delta || 0) < 0 ? 'decrease' : 'increase')).toLowerCase() === 'decrease'
          ? 'decrease'
          : 'increase';
        const quantity = Math.abs(Number(item?.quantity || item?.delta || 0));
        return {
          ...item,
          adjustmentType: type,
          quantity,
          delta: type === 'decrease' ? -quantity : quantity,
          status: normalizeAdjustmentReviewStatus(item.status)
        };
      });
    const acceptedCount = activeItems.filter((item) => item.status !== 'cancelled' && Number(item.delta || 0) !== 0).length;
    if (acceptedCount <= 0) {
      toast.show('Keep at least one accepted item with quantity greater than zero', { type: 'error' });
      return;
    }
    try {
      const remark = String(options.remark || decisionRemark || '').trim() || String(await promptDialog('Enter remark for approval (required)') || '').trim();
      if (!remark) { toast.show('Remark is required', { type: 'error' }); return; }
      const shouldResubmit = String(target.status || '') === 'pending_manager' && (
        options.resubmitToDirector === true
        || (reviewRow && String(reviewRow._id || reviewRow.clientId) === String(id) && hasManagerReviewChanges)
      );
      setBusyId(id);
      if (!navigator.onLine) {
        await enqueueHttp({
          collection: 'adjustmentrequests',
          label: shouldResubmit ? 'Adjustment resubmit' : 'Adjustment approve',
          path: '/api/adjustments/approve',
          method: 'POST',
          body: {
            id,
            approverName: auth.user?.name || 'unknown',
            approverRole: auth.role || '',
            remark,
            items: activeItems,
            resubmitToDirector: shouldResubmit
          }
        });
        toast.show(shouldResubmit ? 'Adjustment resubmit queued offline' : 'Adjustment approval queued offline', { type: 'success' });
        closeReview();
        setReloadAt(Date.now());
        return;
      }
      const response = await adjustmentsApi.approve({
        id,
        approverName: auth.user?.name || 'unknown',
        approverRole: auth.role || '',
        remark,
        items: activeItems,
        resubmitToDirector: shouldResubmit
      });
      const next = response?.request || response;
      const nextStatus = String(next?.status || '');
      setBusyId(null);
      if (nextStatus === 'pending_director') {
        toast.show('Changes resubmitted for director approval', { type: 'success' });
        setRequests(prev => prev.map(x => String(x._id || x.clientId) === String(id) ? { ...x, ...next } : x));
        setStatusFilter('pending_director');
        setReloadAt(Date.now());
        closeReview();
        return;
      }
      if (nextStatus === 'approved') {
        const approvedItems = Array.isArray(next?.items) && next.items.length > 0 ? next.items : activeItems;
        approvedItems.forEach((item) => {
          if (String(item?.status || '').toLowerCase() === 'cancelled') return;
          dispatch(adjustStock({
            productId: item.productId,
            variantId: item.variantId || undefined,
            branchId: next.branchId || target.branchId,
            delta: Number(item.delta || 0),
            inventoryType: inventoryTypeForBranch(branches, next.branchId || target.branchId)
          }));
        });
        void refreshAffectedProducts(dispatch, Array.from(new Set(approvedItems.map((item) => item?.productId).filter(Boolean))));
        toast.show('Adjustment approved and stock updated', { type: 'success' });
        setRequests(prev => prev.map(x => String(x._id || x.clientId) === String(id) ? { ...x, ...next } : x));
        setStatusFilter('approved');
        setReloadAt(Date.now());
        closeReview();
        return;
      }
      toast.show('Director approval recorded. Waiting for manager approval.', { type: 'success' });
      setRequests(prev => prev.map(x => String(x._id || x.clientId) === String(id) ? { ...x, ...next } : x));
      setStatusFilter('pending_manager');
      setReloadAt(Date.now());
      closeReview();
    } catch (e) {
      const message = String(e?.message || 'Failed to approve');
      setBusyId(null);
      if (/timed out/i.test(message)) {
        setReloadAt(Date.now());
        toast.show('Approval is still processing. Refreshing status now.', { type: 'warning' });
      } else {
        toast.show(message, { type: 'error' });
      }
    } finally { setBusyId(null); }
  }
  async function reject(r = reviewRow) {
    const target = r || reviewRow;
    if (!target) return;
    if (!canApprove) { toast.show('Not authorized to reject adjustments', { type: 'error' }); return; }
    const id = target._id || target.clientId;
    try {
      const remark = String(decisionRemark || '').trim() || String(await promptDialog('Enter reason for rejection (required)') || '').trim();
      if (!remark) { toast.show('Remark is required', { type: 'error' }); return; }
      setBusyId(id);
      if (!navigator.onLine) {
        await enqueueHttp({ collection: 'adjustmentrequests', label: 'Adjustment reject', path: '/api/adjustments/reject', method: 'POST', body: { id, approverName: auth.user?.name || 'unknown', approverRole: auth.role || '', remark } });
      } else {
        await adjustmentsApi.reject({ id, approverName: auth.user?.name || 'unknown', approverRole: auth.role || '', remark });
      }
      toast.show('Adjustment rejected', { type: 'success' });
      setRequests(prev => {
        return prev.map(x => String(x._id || x.clientId) === String(id) ? { ...x, status: 'rejected', approverName: auth.user?.name || 'unknown', approverRole: auth.role || '', rejectionRemark: remark, rejected_at: new Date().toISOString() } : x);
      });
      setStatusFilter('rejected');
      setReloadAt(Date.now());
      closeReview();
    } catch (e) {
      toast.show(String(e?.message || 'Failed to reject'), { type: 'error' });
    } finally { setBusyId(null); }
  }
  const canActOnReview = useMemo(() => {
    if (!reviewRow) return false;
    const status = String(reviewRow.status || '');
    if (!['pending_approval', 'pending_director', 'pending_manager'].includes(status)) return false;
    if (status === 'pending_director' || status === 'pending_approval') return canDirectorApprove;
    return canManagerApprove && canCompleteManagerStageAsActor({ name: auth.user?.name, role: auth.role }, directorApproverNameFromRow(reviewRow));
  }, [auth.role, auth.user?.name, canDirectorApprove, canManagerApprove, reviewRow]);
  return (
    <div className="sales-section-card">
      <div className="approval-toolbar">
        <div>
          <h2 className="sales-section-title">Approvals</h2>
          <p className="sales-section-note">Click a row to open the adjustment and see each product with its category.</p>
        </div>
        <div className="card-scroll-x">
        <div className="sales-tabbar">
          <button className={statusFilter === 'pending_director' ? 'btn btn-primary' : 'btn'} onClick={() => setStatusFilter('pending_director')}>Pending Director</button>
          <button className={statusFilter === 'pending_manager' ? 'btn btn-primary' : 'btn'} onClick={() => setStatusFilter('pending_manager')}>Pending Manager</button>
          <button className={statusFilter === 'approved' ? 'btn btn-primary' : 'btn'} onClick={() => setStatusFilter('approved')}>Approved</button>
          <button className={statusFilter === 'rejected' ? 'btn btn-primary' : 'btn'} onClick={() => setStatusFilter('rejected')}>Rejected</button>
          <button className="btn" onClick={() => setReloadAt(Date.now())} disabled={loading}>{loading ? 'Refreshing…' : 'Refresh'}</button>
        </div>
        </div>
      </div>
      <div className="sales-filter-card" style={{ marginTop: 12, marginBottom: 12 }}>
      <div className="record-filters">
        <label>
          <div className="field-label">Search Product</div>
          <input className="input" value={approvalQuery} onChange={e => setApprovalQuery(e.target.value)} placeholder="Search product, branch, or remark" />
        </label>
        <label>
          <div className="field-label">Date Type</div>
          <select className="select" value={approvalDateField} onChange={e => setApprovalDateField(e.target.value)}>
            <option value="created">Initiated Date</option>
            <option value="director">Director Approval Date</option>
            <option value="manager">Manager Approval Date</option>
            <option value="decision">Final Decision Date</option>
          </select>
        </label>
        <label>
          <div className="field-label">From</div>
          <input className="input" type="date" value={approvalDateFrom} onChange={e => setApprovalDateFrom(e.target.value)} />
        </label>
        <label>
          <div className="field-label">To</div>
          <input className="input" type="date" value={approvalDateTo} onChange={e => setApprovalDateTo(e.target.value)} />
        </label>
        <label>
          <div className="field-label">Branch</div>
          <select className="select" value={fBranch || ''} onChange={e => onBranchChange && onBranchChange(e.target.value)}>
            {(Array.isArray(retailBranches) ? retailBranches : []).map(branch => (
              <option key={branch.id} value={branch.id}>{branch.name}</option>
            ))}
          </select>
        </label>
      </div>
      </div>
      <div className="sales-table-meta">
        <div className="sales-results-note">
          {loading ? 'Loading adjustments' : `${filteredRequests.length} request${filteredRequests.length === 1 ? '' : 's'}`}
        </div>
      </div>
      <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th align="left">Product</th>
            <th align="left">Branch</th>
            <th align="left">Adjustment Type</th>
            <th align="left">Quantity</th>
            <th align="left">Initiated Date</th>
            <th align="left">Director Approval Date</th>
            <th align="left">Manager Approval Date</th>
            <th align="left"></th>
          </tr>
        </thead>
        <tbody>
          {loading && <tr><td colSpan="8" style={{ padding: 12, color: '#64748b' }}><LoadingDots label="Loading adjustments" /></td></tr>}
          {!loading && filteredRequests.map(r => {
            const meta = getProductDisplayMeta(products, r.productId, r.variantId, r);
            const adjustment = getAdjustmentDisplay(r);
            const title = String(r.transactionTitle || '').trim() || (Array.isArray(r.items) && r.items.length > 1 ? `${meta.productName || r.productId} +${r.items.length - 1} more` : (meta.productName || r.productId));
            return (
              <tr key={r._id || r.clientId} style={{ cursor: 'pointer' }} onClick={() => (['pending_approval', 'pending_director', 'pending_manager'].includes(String(r.status || '')) ? openReview(r) : setDetail(r))}>
                <td>
                  <div>{title}</div>
                  {meta.secondaryLabel ? <div style={{ marginTop: 4, color: '#64748b', fontSize: 12 }}>{meta.secondaryLabel}</div> : null}
                </td>
                <td>{byId.get(r.branchId) || r.branchId}</td>
                <td>{adjustment.typeLabel}</td>
                <td>{adjustment.quantity}</td>
                <td>{formatDateTime(r.createdAt || r.created_at)}</td>
                <td>{formatDateTime(r.directorApproved_at || r.directorApprovedAt)}</td>
                <td>{formatDateTime(r.managerApproved_at || r.managerApprovedAt)}</td>
                <td>
                  {['pending_approval', 'pending_director', 'pending_manager'].includes(String(r.status || '')) ? (
                    <div className="approval-row-actions">
                      <button className="btn btn-primary btn-compact" onClick={(e) => { e.stopPropagation(); openReview(r); }} disabled={busyId === (r._id || r.clientId)}>{busyId === (r._id || r.clientId) ? 'Working…' : 'Review'}</button>
                      <button className="btn btn-compact" onClick={(e) => { e.stopPropagation(); openReview(r); }} disabled={!canApprove || busyId === (r._id || r.clientId)}>Open</button>
                    </div>
                  ) : (
                    <span className={`status-badge ${r.status === 'approved' ? 'success' : 'danger'}`}>{r.status}</span>
                  )}
                </td>
              </tr>
            );
          })}
          {!loading && filteredRequests.length === 0 && <tr><td colSpan="8" style={{ padding: 12, color: '#64748b' }}>No items</td></tr>}
        </tbody>
      </table>
      </div>
      {reviewRow && (
        <Modal
          title="Adjustment Review"
          onClose={closeReview}
          footer={(
            <>
              <button className="btn" onClick={closeReview} disabled={!!busyId}>Close</button>
              {canActOnReview && (
                <>
                  <button className="btn" onClick={() => reject(reviewRow)} disabled={!!busyId}>{busyId ? 'Working…' : 'Reject'}</button>
                  <button className="btn btn-primary" onClick={() => approve(reviewRow, { remark: decisionRemark })} disabled={!!busyId}>
                    {busyId ? 'Working…' : (hasManagerReviewChanges ? 'Resubmit' : (String(reviewRow.status || '') === 'pending_manager' ? 'Manager Approve' : 'Director Approve'))}
                  </button>
                </>
              )}
            </>
          )}
        >
          <div style={{ display: 'grid', gap: 12 }}>
            <div style={{ color: '#64748b', fontSize: 13 }}>
              Cancel missing or wrong lines. If a manager changes the list, it returns to director approval (same as transfers).
            </div>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th align="left">Product</th>
                    <th align="left">Category</th>
                    <th align="left">Adjustment Type</th>
                    <th align="left">Quantity</th>
                    <th align="left">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {reviewItems.map((item, index) => {
                    const itemMeta = getProductDisplayMeta(products, item.productId, item.variantId, item);
                    const productMissing = !itemMeta.product && String(item.productId || '').trim().length > 0;
                    const serializedLocked = (Array.isArray(item.unitIds) && item.unitIds.length > 0)
                      || (Array.isArray(item.serializedEntries) && item.serializedEntries.length > 0);
                    return (
                      <tr key={item.lineId || index} style={productMissing ? { background: '#fef2f2' } : undefined}>
                        <td>
                          <div style={{ color: productMissing ? '#b91c1c' : '#111827' }}>
                            {itemMeta.productName || item.productId}
                            {productMissing ? ' (missing product)' : ''}
                          </div>
                          {productMissing ? (
                            <div style={{ marginTop: 4, color: '#b91c1c', fontSize: 12, fontWeight: 700 }}>
                              Cancel this line, then Resubmit or Approve
                            </div>
                          ) : null}
                          {itemMeta.secondaryLabel ? <div style={{ marginTop: 4, color: '#64748b', fontSize: 12 }}>{itemMeta.secondaryLabel}</div> : null}
                        </td>
                        <td>{String(item.category || itemMeta.product?.category || 'Uncategorized').trim() || 'Uncategorized'}</td>
                        <td>{String(item.adjustmentType || '').toLowerCase() === 'decrease' ? 'Decrease' : 'Increase'}</td>
                        <td>
                          <input
                            className="input"
                            type="number"
                            min="0"
                            value={item.quantity}
                            disabled={!canActOnReview || !!busyId || serializedLocked}
                            onChange={(e) => {
                              const quantity = Math.max(0, Number(e.target.value) || 0);
                              const type = String(item.adjustmentType || 'increase').toLowerCase() === 'decrease' ? 'decrease' : 'increase';
                              setReviewItems((prev) => prev.map((row, rowIndex) => (
                                rowIndex === index
                                  ? { ...row, quantity, delta: type === 'decrease' ? -quantity : quantity }
                                  : row
                              )));
                            }}
                            style={{ width: 90, color: '#111827' }}
                          />
                        </td>
                        <td>
                          <select
                            className="select"
                            value={normalizeAdjustmentReviewStatus(item.status)}
                            disabled={!canActOnReview || !!busyId}
                            onChange={(e) => setReviewItems((prev) => prev.map((row, rowIndex) => (
                              rowIndex === index ? { ...row, status: e.target.value } : row
                            )))}
                            style={{ color: '#111827' }}
                          >
                            <option value="accepted">Accepted</option>
                            <option value="cancelled">Cancelled</option>
                          </select>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <label>
              <div style={{ marginBottom: 6, color: '#94a3b8' }}>Approval / Rejection Remark</div>
              <textarea className="input" value={decisionRemark} onChange={(e) => setDecisionRemark(e.target.value)} rows={4} style={{ width: '100%', resize: 'vertical' }} />
            </label>
          </div>
        </Modal>
      )}
    </div>
  );
}

function RequestDetail({ detail, products, byId }) {
  const meta = getProductDisplayMeta(products, detail.productId, detail.variantId, detail);
  const adjustment = getAdjustmentDisplay(detail);
  const itemAdjustmentTypes = Array.isArray(detail.items)
    ? Array.from(new Set(detail.items.map((item) => getAdjustmentDisplay(item).type)))
    : [];
  const reviewTypeLabel = itemAdjustmentTypes.length > 1
    ? 'Mixed Adjustment'
    : (itemAdjustmentTypes[0] === 'decrease' ? 'Decrease Stock' : itemAdjustmentTypes[0] === 'increase' ? 'Increase Stock' : (adjustment.type === 'decrease' ? 'Decrease Stock' : 'Increase Stock'));
  const reviewTypeStyle = String(reviewTypeLabel).toLowerCase().includes('decrease')
    ? { background: '#fef2f2', border: '1px solid #fecaca', color: '#b91c1c' }
    : String(reviewTypeLabel).toLowerCase().includes('mixed')
      ? { background: '#fffbeb', border: '1px solid #fde68a', color: '#92400e' }
      : { background: '#ecfdf5', border: '1px solid #a7f3d0', color: '#047857' };
  return (
    <div className="operation-detail-stack">
      <div className="operation-detail-banner" style={reviewTypeStyle}>
        <div className="operation-detail-banner-title">Adjustment Review Type</div>
        <div className="operation-detail-banner-value">{reviewTypeLabel}</div>
        <div className="operation-detail-banner-note">
          {reviewTypeLabel === 'Mixed Adjustment'
            ? 'This request contains both increase and decrease adjustment lines.'
            : reviewTypeLabel === 'Decrease Stock'
              ? 'Approving this request will reduce stock for the affected item(s).'
              : 'Approving this request will increase stock for the affected item(s).'}
        </div>
      </div>
      <div className="operation-detail-meta">
        <div className="operation-detail-box"><div className="detail-label">Status</div><div className="detail-value"><span className={`status-badge ${detail.status === 'approved' ? 'success' : detail.status === 'rejected' ? 'danger' : 'warning'}`}>{detail.status}</span></div></div>
        <div className="operation-detail-box"><div className="detail-label">Title</div><div className="detail-value">{detail.transactionTitle || '—'}</div></div>
        <div className="operation-detail-box"><div className="detail-label">Product</div><div className="detail-value">{meta.productName || detail.productId}</div></div>
        <div className="operation-detail-box"><div className="detail-label">Category</div><div className="detail-value">{String(meta.product?.category || 'Uncategorized').trim() || 'Uncategorized'}</div></div>
        {meta.secondaryLabel ? <div className="operation-detail-box"><div className="detail-label">Variant / Attribute</div><div className="detail-value">{meta.secondaryLabel}</div></div> : null}
        <div className="operation-detail-box"><div className="detail-label">Branch</div><div className="detail-value">{byId.get(detail.branchId) || detail.branchId}</div></div>
        <div className="operation-detail-box"><div className="detail-label">Adjustment Type</div><div className="detail-value">{adjustment.typeLabel}</div></div>
        <div className="operation-detail-box"><div className="detail-label">Quantity</div><div className="detail-value">{adjustment.quantity}</div></div>
        <div className="operation-detail-box"><div className="detail-label">Initiator</div><div className="detail-value">{detail.initiatorName} {detail.initiatorRole ? `(${detail.initiatorRole})` : ''}</div></div>
        <div className="operation-detail-box"><div className="detail-label">Initiation Remark</div><div className="detail-value">{detail.remark || '—'}</div></div>
        <div className="operation-detail-box"><div className="detail-label">Approver</div><div className="detail-value">{detail.approverName ? `${detail.approverName}${detail.approverRole ? ` (${detail.approverRole})` : ''}` : '—'}</div></div>
        {detail.status === 'approved' && <div className="operation-detail-box"><div className="detail-label">Approval Remark</div><div className="detail-value">{detail.approvalRemark || '—'}</div></div>}
        {detail.status === 'rejected' && <div className="operation-detail-box"><div className="detail-label">Rejection Remark</div><div className="detail-value">{detail.rejectionRemark || '—'}</div></div>}
        <div className="operation-detail-box"><div className="detail-label">Created</div><div className="detail-value">{detail.createdAt ? new Date(detail.createdAt).toLocaleString() : '—'}</div></div>
        <div className="operation-detail-box"><div className="detail-label">Director Approval Date</div><div className="detail-value">{formatDateTime(detail.directorApproved_at || detail.directorApprovedAt)}</div></div>
        <div className="operation-detail-box"><div className="detail-label">Manager Approval Date</div><div className="detail-value">{formatDateTime(detail.managerApproved_at || detail.managerApprovedAt)}</div></div>
        <div className="operation-detail-box"><div className="detail-label">Updated</div><div className="detail-value">{detail.updatedAt ? new Date(detail.updatedAt).toLocaleString() : '—'}</div></div>
      </div>
      {Array.isArray(detail.items) && detail.items.length > 0 && (
        <div className="operation-detail-box">
          <div className="field-label">Request Items</div>
          <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th align="left">Product</th>
                <th align="left">Category</th>
                <th align="left">Adjustment Type</th>
                <th align="left">Quantity</th>
                <th align="left">Status</th>
              </tr>
            </thead>
            <tbody>
              {detail.items.map((item, index) => {
                const itemMeta = getProductDisplayMeta(products, item.productId, item.variantId, item);
                const itemAdjustment = getAdjustmentDisplay(item);
                return (
                  <tr key={item.lineId || index}>
                    <td>
                      <div>{itemMeta.productName || item.productId}</div>
                      {itemMeta.secondaryLabel ? <div style={{ marginTop: 4, color: '#64748b', fontSize: 12 }}>{itemMeta.secondaryLabel}</div> : null}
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
                    <td>{String(item.category || itemMeta.product?.category || 'Uncategorized').trim() || 'Uncategorized'}</td>
                    <td>{itemAdjustment.typeLabel}</td>
                    <td>{itemAdjustment.quantity}</td>
                    <td>{item.status || 'accepted'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          </div>
        </div>
      )}
    </div>
  );
}

export default AdjustmentsPage;
