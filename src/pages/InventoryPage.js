import { useDispatch, useSelector } from 'react-redux';
import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { setStock } from '../store/productsSlice';
import { addAudit } from '../store/auditSlice';
import BranchSelect from '../components/BranchSelect';
import * as stockApi from '../api/stock';
import { loadSerializedUnitCounts, resolveSerializedStockCount, subscribeSerializedUnitCounts } from '../api/productUnits';
import { formatCurrency } from '../utils/currency';
import { useToast } from '../components/ToastProvider';
import { enqueueHttp, isOfflineBackupEnabled } from '../offline/offlineBackup';
import OfflineQueueIndicator from '../components/OfflineQueueIndicator';
import { getAllowedPriceTiers, getDisplayPrice, getDisplayPriceRange, getPriceTierLabel } from '../utils/priceVisibility';
import { refreshAffectedProducts } from '../utils/inventoryRefresh';
import { exportCsv, exportTablePdf } from '../utils/exporters';
import Modal from '../components/Modal';
import FilterSearchSelect from '../components/FilterSearchSelect';
import { useAppLanguage } from '../utils/localization';
import { getBranchStock, getProductStockWithVariants, getTotalStock } from '../utils/branchStock';
import { getProductBrand, getProductSearchText } from '../utils/productSearch';
import { describePackStock } from '../utils/packs';
import { costLotGroups, stockCostValue } from '../utils/costLots';

function branchTypeBadgeStyle(branchType = 'retail') {
  const kind = String(branchType || 'retail').toLowerCase();
  if (kind === 'warehouse') return { background: '#ede9fe', color: '#6d28d9' };
  if (kind === 'wholesale') return { background: '#dbeafe', color: '#1d4ed8' };
  return { background: '#dcfce7', color: '#166534' };
}

function shouldShowBranchTypeBadge(branchType = 'retail') {
  return String(branchType || 'retail').toLowerCase() !== 'retail';
}

function normalizeInventoryType(value = 'retail') {
  const kind = String(value || 'retail').toLowerCase();
  if (kind === 'all') return 'all';
  if (kind === 'warehouse') return 'warehouse';
  if (kind === 'wholesale' || kind === 'distribution') return 'wholesale';
  return 'retail';
}

const COMBINED_INVENTORY_TYPES = ['retail', 'wholesale', 'warehouse'];

function serializedDisplayCount(productId, variantId, branchId, inventoryType, fallback) {
  return resolveSerializedStockCount({
    productId,
    variantId,
    branchId,
    inventoryType,
    fallback
  });
}

function unitWord(name, qty) {
  const raw = String(name || '').trim() || 'piece';
  if (Math.abs(Number(qty)) === 1) return raw;
  if (/s$/i.test(raw)) return raw;
  return `${raw}s`;
}

function CostGroups({ product, branchId, inventoryType, unitName, settings, branches = [], compact = false }) {
  const { t } = useAppLanguage();
  const groups = costLotGroups(product, { branchId, inventoryType });
  if (groups.length === 0) {
    if (compact) return null;
    return <div style={{ marginTop: 6, color: '#64748b', fontSize: 13 }}>{t('All of this stock is still on one cost. A later purchase or transfer at a different cost will show here as newer stock.')}</div>;
  }
  if (compact && groups.length < 2) return null;
  const branchName = (id) => {
    const match = branches.find((branch) => String(branch.id) === String(id));
    return match?.code || match?.name || '';
  };
  return (
    <div style={{ display: 'grid', gap: 4, marginTop: compact ? 0 : 6 }}>
      {groups.map((group, index) => (
        <div key={`${group.branchId}-${group.inventoryType}-${group.unitCost}-${index}`} style={{ color: '#334155', fontSize: 12, fontWeight: 700 }}>
          {t(group.label)}: {group.qty} {unitWord(unitName, group.qty)} {t('at')} {formatCurrency(group.unitCost, settings)}
          {!compact && (String(branchId) === 'all' || String(branchId) === '') && branchName(group.branchId) ? ` · ${branchName(group.branchId)}` : ''}
          {!compact && inventoryType === 'all' ? ` · ${group.inventoryType === 'wholesale' ? t('Distribution') : group.inventoryType === 'warehouse' ? t('Warehouse') : t('Retail')}` : ''}
        </div>
      ))}
    </div>
  );
}

function InventoryPage() {
  const products = useSelector(s => s.products.products);
  const branches = useSelector(s => s.branches.branches);
  const currentBranchId = useSelector(s => s.settings.currentBranchId);
  const settings = useSelector(s => s.settings);
  const auth = useSelector(s => s.auth);
  const offlineBackupAllowed = isOfflineBackupEnabled(settings);
  const allowManualStockEdit = false;
  const [branchId, setBranchId] = useState(currentBranchId);
  const [viewInventoryType, setViewInventoryType] = useState('all');
  const [modalId, setModalId] = useState(null);
  const [openVariantsFor, setOpenVariantsFor] = useState(null);
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [brandFilter, setBrandFilter] = useState('all');
  const [trackTypeFilter, setTrackTypeFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [exportOpen, setExportOpen] = useState(false);
  const [exportFormat, setExportFormat] = useState('pdf');
  const [exportIncludeVariants, setExportIncludeVariants] = useState(true);
  const [exportFieldKeys, setExportFieldKeys] = useState([]);
  const [serializedCountVersion, setSerializedCountVersion] = useState(0);
  const dispatch = useDispatch();
  const toast = useToast();
  const { t } = useAppLanguage();
  const visiblePriceTiers = useMemo(() => getAllowedPriceTiers(auth), [auth]);
  const normalizedBranchId = String(branchId || '').trim().toLowerCase();
  const isAllBranches = normalizedBranchId === '' || normalizedBranchId === 'all';
  const isCombinedInventoryView = isAllBranches && viewInventoryType === 'all';
  const countCompleteStock = isCombinedInventoryView || !isAllBranches;
  const inventoryTypeLabel = useMemo(() => (
    viewInventoryType === 'all'
      ? t('All Inventory Types')
      : viewInventoryType === 'wholesale'
        ? t('Distribution')
        : viewInventoryType === 'warehouse'
          ? t('Warehouse')
          : t('Retail')
  ), [t, viewInventoryType]);
  const inventoryPriceTierLabel = useMemo(() => (
    viewInventoryType === 'all'
      ? t('Combined')
      : getPriceTierLabel(viewInventoryType === 'wholesale' ? 'wholesale' : viewInventoryType === 'warehouse' ? 'warehouse' : 'retail')
  ), [t, viewInventoryType]);

  const branch = useMemo(() => (isAllBranches ? null : (branches.find(b => b.id === branchId) || branches[0])), [branches, branchId, isAllBranches]);
  const inventoryTypeLocked = !isAllBranches && !!branch;
  const categoryOptions = useMemo(() => (
    Array.from(new Set(products.map((p) => String(p.category || '').trim()).filter(Boolean)))
      .sort((a, b) => a.localeCompare(b))
      .map((item) => ({ value: item, label: item }))
  ), [products]);
  const categoryScopedRows = useMemo(() => (
    categoryFilter === 'all'
      ? products
      : products.filter((p) => String(p.category || '').trim() === String(categoryFilter))
  ), [categoryFilter, products]);
  const brandOptions = useMemo(() => (
    Array.from(new Set(categoryScopedRows.map((p) => String(getProductBrand(p) || '').trim()).filter(Boolean)))
      .sort((a, b) => a.localeCompare(b))
      .map((item) => ({ value: item, label: item }))
  ), [categoryScopedRows]);
  const trackTypeOptions = useMemo(() => ([
    { value: 'quantity', label: t('Quantity') },
    { value: 'serialized', label: t('Serialized') }
  ]), [t]);
  const rows = useMemo(() => {
    const term = String(search || '').trim().toLowerCase();
    return products.filter((p) => {
      if (categoryFilter !== 'all' && String(p.category || '').trim() !== String(categoryFilter)) return false;
      if (brandFilter !== 'all' && String(getProductBrand(p) || '').trim() !== String(brandFilter)) return false;
      if (trackTypeFilter !== 'all' && String(p.trackType || 'quantity').trim() !== String(trackTypeFilter)) return false;
      if (term) {
        const hay = getProductSearchText(p);
        if (!hay.includes(term)) return false;
      }
      return true;
    });
  }, [brandFilter, categoryFilter, products, search, trackTypeFilter]);
  useEffect(() => { setBranchId(currentBranchId); }, [currentBranchId]);
  useEffect(() => {
    const unsubscribe = subscribeSerializedUnitCounts(() => setSerializedCountVersion((version) => version + 1));
    loadSerializedUnitCounts();
    return unsubscribe;
  }, []);
  useEffect(() => {
    if (isAllBranches) return;
    const selectedBranch = branches.find((item) => String(item.id) === String(branchId));
    if (!selectedBranch) return;
    const nextType = normalizeInventoryType(selectedBranch.branchType);
    setViewInventoryType((prev) => prev === nextType ? prev : nextType);
  }, [branches, branchId, isAllBranches]);
  useEffect(() => {
    if (!isAllBranches) return;
    setViewInventoryType('all');
  }, [isAllBranches]);
  useEffect(() => {
    if (isAllBranches) return;
    if (viewInventoryType !== 'all') return;
    const fallbackType = branch ? normalizeInventoryType(branch.branchType) : 'retail';
    setViewInventoryType(fallbackType);
  }, [branch, isAllBranches, viewInventoryType]);
  useEffect(() => {
    if (categoryFilter !== 'all' && !categoryOptions.some((item) => item.value === categoryFilter)) setCategoryFilter('all');
  }, [categoryOptions, categoryFilter]);
  useEffect(() => {
    if (brandFilter !== 'all' && !brandOptions.some((item) => String(item.value) === String(brandFilter))) setBrandFilter('all');
  }, [brandFilter, brandOptions]);
  const selected = useMemo(() => rows.find(p => p.id === modalId) || null, [rows, modalId]);

  const getStockForProductByType = useCallback((product, targetBranchId = branchId, inventoryType = viewInventoryType) => {
    void serializedCountVersion;
    if (String(product?.trackType || 'quantity') !== 'serialized') {
      return getProductStockWithVariants(product, targetBranchId, inventoryType);
    }
    if (!targetBranchId || String(targetBranchId) === 'all') return getTotalStock(product, inventoryType);
    const numeric = getBranchStock(product, targetBranchId, inventoryType);
    return serializedDisplayCount(product?.id || product?._id || '', '', targetBranchId, inventoryType, numeric);
  }, [branchId, serializedCountVersion, viewInventoryType]);

  const getStockForProduct = useCallback((product, targetBranchId = branchId) => {
    if (isCombinedInventoryView || (!isAllBranches && targetBranchId && String(targetBranchId) !== 'all')) {
      return COMBINED_INVENTORY_TYPES.reduce((sum, inventoryType) => sum + getStockForProductByType(product, targetBranchId, inventoryType), 0);
    }
    return getStockForProductByType(product, targetBranchId, viewInventoryType);
  }, [branchId, getStockForProductByType, isAllBranches, isCombinedInventoryView, viewInventoryType]);

  const getSalePriceByType = useCallback((product, inventoryType = viewInventoryType) => {
    return Number(
      inventoryType === 'warehouse'
        ? (product.warehousePrice != null ? product.warehousePrice : 0)
        : inventoryType === 'wholesale'
          ? (product.wholesalePrice != null ? product.wholesalePrice : product.price || 0)
          : (product.retailPrice != null ? product.retailPrice : product.price || 0)
    );
  }, [viewInventoryType]);

  const getExpectedUnitRevenueByType = useCallback((product, inventoryType = viewInventoryType) => {
    const salePrice = getSalePriceByType(product, inventoryType);
    const unitCost = Number(product?.costPrice || 0);
    return Math.max(unitCost, salePrice);
  }, [getSalePriceByType, viewInventoryType]);

  const formatCombinedPriceDisplay = useCallback((entity) => {
    const priceValues = COMBINED_INVENTORY_TYPES
      .map((inventoryType) => getSalePriceByType(entity, inventoryType))
      .filter((value) => Number.isFinite(value) && value > 0);
    if (priceValues.length === 0) return formatCurrency(0, settings);
    const minPrice = Math.min(...priceValues);
    const maxPrice = Math.max(...priceValues);
    return minPrice === maxPrice
      ? formatCurrency(minPrice, settings)
      : `${formatCurrency(minPrice, settings)} - ${formatCurrency(maxPrice, settings)}`;
  }, [getSalePriceByType, settings]);

  const formatEntityPriceDisplay = useCallback((entity, tier) => {
    const range = getDisplayPriceRange(entity, tier);
    if (!range) return formatCurrency(getDisplayPrice(entity, tier), settings);
    return range.isRange
      ? `${formatCurrency(range.min, settings)} - ${formatCurrency(range.max, settings)}`
      : formatCurrency(range.min, settings);
  }, [settings]);

  const summary = useMemo(() => {
    const stockTotals = rows.map((p) => getStockForProduct(p, branchId));
    const totalStock = stockTotals.reduce((sum, qty) => sum + (Number(qty) || 0), 0);
    const costOf = (p, inventoryType, qty) => stockCostValue(p, {
      branchId,
      inventoryType,
      qty,
      fallbackUnitCost: p.costPrice
    }).value;
    const costOfProductType = (p, inventoryType) => {
      const parentQty = getProductStockWithVariants({ ...p, variants: [] }, branchId, inventoryType);
      let value = costOf(p, inventoryType, parentQty);
      for (const variant of (Array.isArray(p.variants) ? p.variants : [])) {
        const variantQty = getProductStockWithVariants({ ...variant, variants: [] }, branchId, inventoryType);
        value += stockCostValue(p, {
          branchId,
          inventoryType,
          variantId: variant.id || '',
          qty: variantQty,
          fallbackUnitCost: variant.costPrice != null ? variant.costPrice : p.costPrice
        }).value;
      }
      return value;
    };
    const totalCost = rows.reduce((sum, p) => {
      if (countCompleteStock) {
        return sum + COMBINED_INVENTORY_TYPES.reduce((typeSum, inventoryType) => (
          typeSum + costOfProductType(p, inventoryType)
        ), 0);
      }
      return sum + costOfProductType(p, viewInventoryType);
    }, 0);
    const expectedRevenue = rows.reduce((sum, p) => {
      if (countCompleteStock) {
        return sum + COMBINED_INVENTORY_TYPES.reduce((typeSum, inventoryType) => (
          typeSum + (getExpectedUnitRevenueByType(p, inventoryType) * getStockForProductByType(p, branchId, inventoryType))
        ), 0);
      }
      return sum + (getExpectedUnitRevenueByType(p, viewInventoryType) * getStockForProduct(p, branchId));
    }, 0);
    const expectedProfit = rows.reduce((sum, p) => {
      if (countCompleteStock) {
        return sum + COMBINED_INVENTORY_TYPES.reduce((typeSum, inventoryType) => {
          const qty = getStockForProductByType(p, branchId, inventoryType);
          const revenue = getExpectedUnitRevenueByType(p, inventoryType) * qty;
          return typeSum + Math.max(0, revenue - costOfProductType(p, inventoryType));
        }, 0);
      }
      const qty = getStockForProduct(p, branchId);
      const revenue = getExpectedUnitRevenueByType(p, viewInventoryType) * qty;
      return sum + Math.max(0, revenue - costOfProductType(p, viewInventoryType));
    }, 0);
    return {
      categories: new Set(rows.map((p) => String(p.category || 'Uncategorized'))).size,
      totalItems: rows.length,
      totalStock,
      totalCost,
      expectedRevenue,
      expectedProfit
    };
  }, [rows, branchId, countCompleteStock, getExpectedUnitRevenueByType, getStockForProduct, getStockForProductByType, viewInventoryType]);

  const getEntityStockByType = useCallback((entity, targetBranchId = branchId, inventoryType = viewInventoryType) => {
    void serializedCountVersion;
    if (!targetBranchId || String(targetBranchId) === 'all') return getTotalStock(entity, inventoryType);
    const numeric = getBranchStock(entity, targetBranchId, inventoryType);
    const parentProductId = entity?.productId || entity?.id || entity?._id || '';
    const variantId = entity?.productId ? (entity?.id || entity?.variantId || '') : '';
    const trackType = String(entity?.trackType || entity?.parentTrackType || 'quantity');
    if (trackType !== 'serialized') return numeric;
    return serializedDisplayCount(parentProductId, variantId, targetBranchId, inventoryType, numeric);
  }, [branchId, serializedCountVersion, viewInventoryType]);

  const getEntityStock = useCallback((entity, targetBranchId = branchId) => {
    if (isCombinedInventoryView || (!isAllBranches && targetBranchId && String(targetBranchId) !== 'all')) {
      return COMBINED_INVENTORY_TYPES.reduce((sum, inventoryType) => sum + getEntityStockByType(entity, targetBranchId, inventoryType), 0);
    }
    return getEntityStockByType(entity, targetBranchId, viewInventoryType);
  }, [branchId, getEntityStockByType, isAllBranches, isCombinedInventoryView, viewInventoryType]);

  const getEntitySalePriceByType = useCallback((entity, parent = null, inventoryType = viewInventoryType) => {
    const source = entity || parent || {};
    if (inventoryType === 'warehouse') return Number(source.warehousePrice != null ? source.warehousePrice : (parent?.warehousePrice != null ? parent.warehousePrice : 0));
    if (inventoryType === 'wholesale') return Number(source.wholesalePrice != null ? source.wholesalePrice : (parent?.wholesalePrice != null ? parent.wholesalePrice : source.price || parent?.price || 0));
    return Number(source.retailPrice != null ? source.retailPrice : (parent?.retailPrice != null ? parent.retailPrice : source.price || parent?.price || 0));
  }, [viewInventoryType]);

  const exportRows = useMemo(() => {
    const branchLabel = isAllBranches ? 'All Branches' : (branch?.name || branch?.code || branchId || '');
    const branchCode = isAllBranches ? 'ALL' : (branch?.code || '');
    const branchType = isAllBranches ? 'all' : String(branch?.branchType || 'retail');
    return rows.flatMap((product) => {
      const productRow = {
        name: product.name || '',
        variant: '',
        category: product.category || 'Uncategorized',
        sku: product.sku || '',
        barcode: product.barcode || '',
        branch: branchLabel,
        branchCode,
        branchType,
        inventoryType: inventoryTypeLabel,
        priceTier: inventoryPriceTierLabel,
        stock: getEntityStock(product, branchId),
        costPrice: stockCostValue(product, {
          branchId,
          inventoryType: viewInventoryType === 'all' ? 'all' : viewInventoryType,
          qty: getEntityStock(product, branchId),
          fallbackUnitCost: product.costPrice
        }).unitCost,
        salePrice: isCombinedInventoryView ? formatCombinedPriceDisplay(product) : getEntitySalePriceByType(product, null, viewInventoryType),
        lowStock: Number(product.lowStock ?? 0)
      };
      if (!exportIncludeVariants || !Array.isArray(product.variants) || product.variants.length === 0) return [productRow];
      const variantRows = product.variants.map((variant) => ({
        ...productRow,
        name: product.name || '',
        variant: variant.label || '',
        sku: variant.sku || product.sku || '',
        barcode: variant.barcode || product.barcode || '',
        stock: getEntityStock({ ...variant, productId: product.id || product._id || '', variantId: variant.id || '', parentTrackType: product.trackType }, branchId),
        costPrice: stockCostValue(product, {
          branchId,
          inventoryType: viewInventoryType === 'all' ? 'all' : viewInventoryType,
          variantId: variant.id || '',
          qty: getEntityStock({ ...variant, productId: product.id || product._id || '', variantId: variant.id || '', parentTrackType: product.trackType }, branchId),
          fallbackUnitCost: variant.costPrice != null ? variant.costPrice : product.costPrice
        }).unitCost,
        salePrice: isCombinedInventoryView ? formatCombinedPriceDisplay({ ...product, ...variant }) : getEntitySalePriceByType(variant, product, viewInventoryType)
      }));
      return [productRow, ...variantRows];
    });
  }, [branch, branchId, exportIncludeVariants, formatCombinedPriceDisplay, getEntitySalePriceByType, getEntityStock, inventoryPriceTierLabel, inventoryTypeLabel, isAllBranches, isCombinedInventoryView, rows, viewInventoryType]);

  const exportHeaders = useMemo(() => [
    { key: 'name', label: 'Product' },
    { key: 'variant', label: 'Variant' },
    { key: 'category', label: 'Category' },
    { key: 'sku', label: 'SKU' },
    { key: 'barcode', label: 'Barcode' },
    { key: 'branch', label: 'Branch' },
    { key: 'branchCode', label: 'Branch Code' },
    { key: 'branchType', label: 'Branch Type' },
    { key: 'inventoryType', label: 'Inventory Type' },
    { key: 'priceTier', label: 'Price Tier' },
    { key: 'stock', label: 'Stock' },
    { key: 'costPrice', label: 'Cost Price' },
    { key: 'salePrice', label: 'Sale Price' },
    { key: 'lowStock', label: 'Low Stock Threshold' }
  ], []);
  useEffect(() => {
    setExportFieldKeys((prev) => {
      const nextDefault = exportHeaders.map((h) => h.key);
      if (!Array.isArray(prev) || prev.length === 0) return nextDefault;
      const allowed = new Set(nextDefault);
      const filtered = prev.filter((key) => allowed.has(key));
      return filtered.length > 0 ? filtered : nextDefault;
    });
  }, [exportHeaders]);
  const selectedExportHeaders = useMemo(() => {
    const selected = new Set(exportFieldKeys);
    return exportHeaders.filter((header) => selected.has(header.key));
  }, [exportFieldKeys, exportHeaders]);

  function exportInventory(format) {
    if (selectedExportHeaders.length === 0) {
      toast.show(t('Select at least one field to export'), { type: 'error' });
      return;
    }
    const branchPart = isAllBranches ? 'all-branches' : (branch?.code || branch?.name || branchId || 'branch');
    const categoryPart = categoryFilter === 'all' ? 'all-categories' : String(categoryFilter).replace(/\s+/g, '-').toLowerCase();
    const scope = isAllBranches ? 'All Branches' : (branch?.name || branch?.code || branchId || 'Branch');
    const category = categoryFilter === 'all' ? t('All Categories') : categoryFilter;
    const exportedAt = new Date().toLocaleString();
    if (format === 'csv') {
      exportCsv(`inventory-${viewInventoryType}-${branchPart}-${categoryPart}.csv`, selectedExportHeaders, exportRows);
      setExportOpen(false);
      return;
    }
    exportTablePdf(`${t('Inventory')} - ${inventoryTypeLabel} - ${scope} - ${category}`, selectedExportHeaders, exportRows, {
      letterhead: {
        logoUrl: settings?.clientLogoUrl || '/clientlogo512.png',
        companyName: settings?.receiptBrandName || settings?.clientAppName || settings?.appName || 'BYZNOVA POS',
        branch: scope,
        phone: settings?.businessPhone || '',
        address: settings?.invoiceCompanyAddress || ''
      },
      meta: [
        { label: t('Price Tier'), value: inventoryPriceTierLabel },
        { label: t('Exported At'), value: exportedAt },
        { label: t('Generated By'), value: auth.user?.name || 'unknown' },
        { label: t('Category'), value: category },
        { label: t('Variant Rows'), value: exportIncludeVariants ? t('Included') : t('Products only') },
        { label: t('Fields'), value: selectedExportHeaders.map((h) => h.label).join(', ') }
      ]
    });
    setExportOpen(false);
  }

  function setStockWithAudit(p, variantId, bId, quantity) {
    if (viewInventoryType === 'all') {
      toast.show(t('Combined inventory view is read-only. Choose Retail, Distribution, or Warehouse to inspect a single inventory type.'), { type: 'warning' });
      return;
    }
    if (String(p.trackType || 'quantity') === 'serialized') {
      toast.show(t('Serialized stock changes only through IMEI or serial unit actions'), { type: 'warning' });
      return;
    }
    if (!allowManualStockEdit) {
      toast.show(t('Manual stock editing is disabled'), { type: 'warning' });
      return;
    }
    const stockField = viewInventoryType === 'warehouse'
      ? 'warehouseStockByBranch'
      : viewInventoryType === 'wholesale'
        ? 'wholesaleStockByBranch'
        : 'stockByBranch';
    const oldQty = variantId
      ? ((p.variants?.find(v => v.id === variantId)?.[stockField] || {})[bId] || 0)
      : ((p[stockField] || {})[bId] || 0);
    const delta = Number(quantity) - Number(oldQty);
    if (!navigator.onLine && !offlineBackupAllowed) {
      toast.show(t('Offline: cannot save stock changes'), { type: 'error' });
      return;
    }
    dispatch(setStock({ productId: p.id, variantId: variantId || undefined, branchId: bId, quantity: Number(quantity), inventoryType: viewInventoryType, syncPending: true }));
    dispatch(addAudit({
      actor: auth.user?.name || 'unknown',
      actionType: 'stock_set_manual',
      details: { product: p.name, variant: (p.variants || []).find(v => v.id === variantId)?.label || '', quantity: Number(quantity), delta, branchId: bId },
      branchId: bId,
      offline: !navigator.onLine
    }));
    const payload = {
      productId: p.id,
      branchId: bId,
      quantity: Number(quantity),
      actor: auth.user?.name || 'unknown',
      variantId: variantId || undefined,
      inventoryType: viewInventoryType
    };
    if (!navigator.onLine) {
      enqueueHttp({ collection: 'audits', label: 'Stock set', path: '/api/stock/set', method: 'POST', body: payload })
        .catch(() => {
          dispatch(setStock({ productId: p.id, variantId: variantId || undefined, branchId: bId, quantity: Number(oldQty), inventoryType: viewInventoryType, syncPending: false }));
          toast.show(t('Failed to save offline'), { type: 'error' });
        });
      return;
    }
    stockApi.setStock(payload)
      .then(() => { void refreshAffectedProducts(dispatch, [p.id]); })
      .catch((e) => {
        dispatch(setStock({ productId: p.id, variantId: variantId || undefined, branchId: bId, quantity: Number(oldQty), inventoryType: viewInventoryType, syncPending: false }));
        toast.show(String(e?.message || t('Failed to save stock')), { type: 'error' });
      });
  }

  return (
    <div className="page-shell">
      <div className="page-header">
        <div>
          <h1 style={{ margin: 0 }}>{t('Inventory')}</h1>
          <div className="page-subtitle-compact">{t('Search stock quickly by branch, category, brand, SKU, barcode, and active inventory type.')}</div>
        </div>
        <div className="page-header-actions">
          <button className="btn" onClick={() => setExportOpen(true)}>
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none"><path d="M12 3v12m0 0l-3-3m3 3l3-3" stroke="currentColor" strokeWidth="2"/><path d="M5 21h14" stroke="currentColor" strokeWidth="2"/></svg>
            {t('Export')}
          </button>
          <OfflineQueueIndicator collection="audits" label={t('Stock queued')} />
        </div>
      </div>
      <div className="card" style={{ marginBottom: 12 }}>
        <div className="inventory-toolbar-inline">
          <label style={{ margin: 0 }}>
            <div className="field-label">{t('Branch')}</div>
            <BranchSelect value={branchId} onChange={setBranchId} includeAll allLabel={t('All Branches')} style={{ minWidth: 180 }} />
          </label>
          <label style={{ margin: 0 }}>
            <div className="field-label">{t('Search')}</div>
            <input className="input inventory-toolbar-search" value={search} onChange={e => setSearch(e.target.value)} placeholder={t('Name, brand, SKU, barcode')} />
          </label>
          <label style={{ margin: 0 }}>
            <div className="field-label">{t('Category')}</div>
            <FilterSearchSelect value={categoryFilter} onChange={setCategoryFilter} options={categoryOptions} allLabel={t('All Categories')} searchPlaceholder={t('Type category')} />
          </label>
          <label style={{ margin: 0 }}>
            <div className="field-label">{t('Brand')}</div>
            <FilterSearchSelect value={brandFilter} onChange={setBrandFilter} options={brandOptions} allLabel={t('All Brands')} searchPlaceholder={t('Type brand')} />
          </label>
          <label style={{ margin: 0 }}>
            <div className="field-label">{t('Type')}</div>
            <FilterSearchSelect value={trackTypeFilter} onChange={setTrackTypeFilter} options={trackTypeOptions} allLabel={t('All Types')} searchPlaceholder={t('Type product type')} />
          </label>
          {!isAllBranches && branch && shouldShowBranchTypeBadge(branch.branchType) && (
            <div className="inventory-branch-badge" style={{ display: 'flex', alignItems: 'center' }}>
              <span style={{ display: 'inline-flex', padding: '2px 8px', borderRadius: 999, fontSize: 12, fontWeight: 700, ...branchTypeBadgeStyle(branch.branchType) }}>
                {String(branch.branchType || 'retail')}
              </span>
            </div>
          )}
        </div>
        <div className="filter-actions filter-actions-end" style={{ marginTop: 12 }}>
            {isAllBranches && (
              <button
                className={viewInventoryType === 'all' ? 'btn btn-primary' : 'btn'}
                onClick={() => !inventoryTypeLocked && setViewInventoryType('all')}
                disabled={inventoryTypeLocked}
                title={t('Show combined stock across retail, distribution, and warehouse')}
              >
                {t('All')}
              </button>
            )}
            <button
              className={viewInventoryType === 'retail' ? 'btn btn-primary' : 'btn'}
              onClick={() => !inventoryTypeLocked && setViewInventoryType('retail')}
              disabled={inventoryTypeLocked}
              title={inventoryTypeLocked ? `${t('Locked to')} ${inventoryTypeLabel} ${t('for')} ${branch?.name || branch?.code || t('selected branch')}` : t('Show retail stock')}
            >
              {t('Retail')}
            </button>
            <button
              className={viewInventoryType === 'wholesale' ? 'btn btn-primary' : 'btn'}
              onClick={() => !inventoryTypeLocked && setViewInventoryType('wholesale')}
              disabled={inventoryTypeLocked}
              title={inventoryTypeLocked ? `${t('Locked to')} ${inventoryTypeLabel} ${t('for')} ${branch?.name || branch?.code || t('selected branch')}` : t('Show distribution stock')}
            >
              {t('Distribution')}
            </button>
            <button
              className={viewInventoryType === 'warehouse' ? 'btn btn-primary' : 'btn'}
              onClick={() => !inventoryTypeLocked && setViewInventoryType('warehouse')}
              disabled={inventoryTypeLocked}
              title={inventoryTypeLocked ? `${t('Locked to')} ${inventoryTypeLabel} ${t('for')} ${branch?.name || branch?.code || t('selected branch')}` : t('Show warehouse stock')}
            >
              {t('Warehouse')}
            </button>
            {inventoryTypeLocked ? (
              <span style={{ color: '#64748b', fontSize: 12 }}>
                {t('Showing all stock at')} <strong>{branch?.name || branch?.code || t('selected branch')}</strong>
              </span>
            ) : null}
        </div>
      </div>
      <div className="stats-grid">
        <div className="card stat-card"><div className="stat-label">{t('Categories')}</div><div className="stat-value">{summary.categories}</div></div>
        <div className="card stat-card"><div className="stat-label">{t('Total Items')}</div><div className="stat-value">{summary.totalItems}</div></div>
        <div className="card stat-card"><div className="stat-label">{t('Total Stock')}</div><div className="stat-value">{summary.totalStock}</div></div>
        <div className="card stat-card"><div className="stat-label">{t('Total Cost')}</div><div className="stat-value-compact">{formatCurrency(summary.totalCost, settings)}</div></div>
        <div className="card stat-card"><div className="stat-label">{t('Expected Revenue')}</div><div className="stat-value-compact">{formatCurrency(summary.expectedRevenue, settings)}</div></div>
        <div className="card stat-card"><div className="stat-label">{t('Expected Profit')}</div><div className="stat-value-compact">{formatCurrency(summary.expectedProfit, settings)}</div></div>
      </div>
      {exportOpen && (
        <Modal
          title={t('Export Inventory')}
          variant="light"
          onClose={() => setExportOpen(false)}
          footer={(
            <>
              <button className="btn" onClick={() => setExportOpen(false)}>{t('Cancel')}</button>
              <button className="btn btn-primary" onClick={() => exportInventory(exportFormat)}>{t('Export')}</button>
            </>
          )}
        >
          <div style={{ display: 'grid', gap: 14 }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 }}>
              <label>
                <div className="field-label">{t('Format')}</div>
                <select className="select" value={exportFormat} onChange={(e) => setExportFormat(e.target.value)}>
                  <option value="pdf">PDF</option>
                  <option value="csv">CSV</option>
                </select>
              </label>
              <label style={{ display: 'grid', alignContent: 'end' }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                  <input type="checkbox" checked={exportIncludeVariants} onChange={(e) => setExportIncludeVariants(e.target.checked)} />
                  {t('Include variant rows separately')}
                </span>
              </label>
            </div>
            <div className="card" style={{ padding: 12, display: 'grid', gap: 10, background: '#fff', boxShadow: 'none' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <strong>Fields To Export</strong>
                <div style={{ display: 'inline-flex', gap: 6 }}>
                  <button type="button" className="btn" onClick={() => setExportFieldKeys(exportHeaders.map((h) => h.key))}>Select All</button>
                  <button type="button" className="btn" onClick={() => setExportFieldKeys([])}>Clear</button>
                </div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10 }}>
                {exportHeaders.map((header) => (
                  <label key={header.key} style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                    <input
                      type="checkbox"
                      checked={exportFieldKeys.includes(header.key)}
                      onChange={(e) => {
                        setExportFieldKeys((prev) => {
                          const set = new Set(prev);
                          if (e.target.checked) set.add(header.key);
                          else set.delete(header.key);
                          return exportHeaders.map((item) => item.key).filter((key) => set.has(key));
                        });
                      }}
                    />
                    <span>{header.label}</span>
                  </label>
                ))}
              </div>
            </div>
            <div className="card" style={{ padding: 12, display: 'grid', gap: 6, background: '#f8fafc', boxShadow: 'none' }}>
              <div><strong>Branch:</strong> {isAllBranches ? 'All Branches' : (branch?.name || branch?.code || branchId || 'Branch')}</div>
              <div><strong>Category:</strong> {categoryFilter === 'all' ? 'All Categories' : categoryFilter}</div>
              <div><strong>Inventory Type:</strong> {inventoryTypeLabel}</div>
              <div><strong>Price Tier:</strong> {inventoryPriceTierLabel}</div>
              <div><strong>Rows To Export:</strong> {exportRows.length}</div>
              <div><strong>Selected Fields:</strong> {selectedExportHeaders.length}</div>
            </div>
          </div>
        </Modal>
      )}
      <div className="card">
        <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th align="left">Product</th>
              <th align="left">SKU</th>
              <th align="left">Price</th>
              <th align="left">Barcode</th>
              <th align="left">Stock ({!isAllBranches || viewInventoryType === 'all' ? 'All Inventory Types' : viewInventoryType === 'wholesale' ? 'Distribution' : viewInventoryType === 'warehouse' ? 'Warehouse' : 'Retail'} – {isAllBranches ? 'All Branches' : (branch?.code || branch?.name)})</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(p => {
              const low = p.lowStock ?? 0;
              const cur = getStockForProduct(p, branchId);
              const hasVariants = Array.isArray(p.variants) && p.variants.length > 0;
              return (
                <Fragment key={p.id}>
                  <tr onClick={() => setModalId(p.id)} style={{ cursor: 'pointer' }}>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                        {p.image ? (
                          <img src={p.image} alt={p.name} style={{ width: 36, height: 36, objectFit: 'cover', borderRadius: 8, border: '1px solid #e2e8f0' }} />
                        ) : (
                          <div className="thumb-placeholder" style={{ width: 36, height: 36, fontSize: 10 }}>
                            ---
                          </div>
                        )}
                        <div style={{ minWidth: 0 }}>
                          <div>{p.name}</div>
                          <div style={{ color: '#64748b', fontSize: 12 }}>{getProductBrand(p) || '—'} • {p.sku || '—'}</div>
                        </div>
                      </div>
                    </td>
                    <td><code style={{ fontSize: 12 }}>{p.sku || '—'}</code></td>
                    <td>{isCombinedInventoryView ? formatCombinedPriceDisplay(p) : formatEntityPriceDisplay(p, viewInventoryType === 'warehouse' ? 'warehouse' : viewInventoryType === 'wholesale' ? 'wholesale' : 'retail')}</td>
                    <td><code style={{ fontSize: 12 }}>{p.barcode || '—'}</code></td>
                    <td onClick={e => e.stopPropagation()}>
                      {hasVariants ? (
                        <button className="btn" onClick={() => setOpenVariantsFor(o => o === p.id ? null : p.id)}>Variants</button>
                      ) : (
                        <div style={{ display: 'grid', gap: 4 }}>
                          {describePackStock(cur, p.packs, p.baseUnitName || 'piece') ? (
                            <div style={{ color: '#334155', fontSize: 12, fontWeight: 700 }}>{describePackStock(cur, p.packs, p.baseUnitName || 'piece')}</div>
                          ) : null}
                          <CostGroups
                            product={p}
                            branchId={branchId}
                            inventoryType={viewInventoryType === 'all' ? 'all' : viewInventoryType}
                            unitName={p.baseUnitName || t('piece')}
                            settings={settings}
                            compact
                          />
                          <input
                            className="input"
                            type="number"
                            min="0"
                            value={cur}
                            onChange={e => setStockWithAudit(p, null, branchId, Number(e.target.value))}
                            style={{
                              width: 100,
                              borderColor: low > 0 && cur <= low ? '#ef4444' : undefined,
                              color: low > 0 && cur <= low ? '#b91c1c' : undefined
                            }}
                            disabled
                          />
                          {String(p.trackType || 'quantity') === 'serialized' && <small style={{ color: '#64748b' }}>Serialized units only</small>}
                        </div>
                      )}
                    </td>
                  </tr>
                  {(openVariantsFor === p.id && hasVariants) && (
                    <tr style={{ background: '#fbfdff' }}>
                      <td colSpan="5">
                        <div style={{ display: 'grid', gap: 6 }}>
                          {p.variants.map(v => (
                            <div key={v.id} style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 8, alignItems: 'center' }}>
                              <div><strong>{v.label}</strong> <span style={{ color: '#64748b' }}>{v.sku || ''}</span></div>
                          <input
                                className="input"
                                type="number"
                                min="0"
                                value={getEntityStock({ ...v, productId: p.id || p._id || '', variantId: v.id || '', parentTrackType: p.trackType }, branchId)}
                                onChange={e => setStockWithAudit(p, v.id, branchId, Number(e.target.value))}
                                style={{ width: 120 }}
                                disabled
                              />
                            </div>
                          ))}
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
            {rows.length === 0 ? <tr><td colSpan="5" style={{ padding: 12, color: '#64748b' }}>No inventory items match the current filters.</td></tr> : null}
          </tbody>
        </table>
        </div>
      </div>
      {selected && (
        <div role="dialog" aria-modal="true" style={{ position: 'fixed', inset: 0, background: 'rgba(2,6,23,0.6)', display: 'grid', placeItems: 'center', zIndex: 1000 }} onClick={() => setModalId(null)}>
          <div className="card" style={{ width: 920, maxWidth: '96vw', maxHeight: '88vh', overflowY: 'auto' }} onClick={e => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h2 style={{ margin: 0 }}>{selected.name}</h2>
              <button className="btn" onClick={() => setModalId(null)}>
                <svg viewBox="0 0 24 24" fill="none"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="2"/></svg>
                Close
              </button>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(120px, 140px) 1fr', gap: 12, marginTop: 12, alignItems: 'start' }}>
              <div>{selected.image ? <img src={selected.image} alt={selected.name} className="thumb" /> : <div style={{ color: '#94a3b8' }}>No image</div>}</div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 8 }}>
                <div><strong>SKU:</strong> {selected.sku}</div>
                <div><strong>Brand:</strong> {getProductBrand(selected) || '—'}</div>
                <div><strong>Category:</strong> {selected.category || '—'}</div>
                <div><strong>Track Type:</strong> {String(selected.trackType || 'quantity') === 'serialized' ? 'Serialized' : 'Quantity'}</div>
                <div><strong>Manual Stock Edit:</strong> {String(selected.trackType || 'quantity') === 'serialized' ? 'Disabled for serialized items' : 'Disabled'}</div>
                {visiblePriceTiers.map(tier => (
                  <div key={tier}><strong>{getPriceTierLabel(tier)}:</strong> {formatEntityPriceDisplay(selected, tier)}</div>
                ))}
                <div><strong>Barcode:</strong> <code style={{ fontSize: 12 }}>{selected.barcode || '—'}</code></div>
                <div><strong>Low Stock:</strong> {selected.lowStock ?? 0}</div>
                <div><strong>{String(selected.trackType || 'quantity') === 'serialized' ? 'Serialized Retail Units' : 'Total Retail Across Branches'}:</strong> {getProductStockWithVariants(selected, 'all', 'retail')}</div>
                <div><strong>{String(selected.trackType || 'quantity') === 'serialized' ? 'Serialized Distribution Units' : 'Total Distribution Across Branches'}:</strong> {getProductStockWithVariants(selected, 'all', 'wholesale')}</div>
                <div><strong>{String(selected.trackType || 'quantity') === 'serialized' ? 'Serialized Warehouse Units' : 'Total Warehouse Across Branches'}:</strong> {getProductStockWithVariants(selected, 'all', 'warehouse')}</div>
                <div style={{ gridColumn: '1 / -1', marginTop: 8 }}>
                  <strong>{t('Stock by cost')}</strong>
                  <div style={{ color: '#64748b', fontSize: 12, marginTop: 4 }}>{t('Older stock keeps the cost it arrived with. Newer stock is listed separately.')}</div>
                  <CostGroups
                    product={selected}
                    branchId={isAllBranches ? 'all' : branchId}
                    inventoryType={viewInventoryType === 'all' ? 'all' : viewInventoryType}
                    unitName={selected.baseUnitName || t('piece')}
                    settings={settings}
                    branches={branches}
                  />
                </div>
                <div style={{ gridColumn: '1 / -1', marginTop: 8 }}>
                  <strong>Branch Breakdown</strong>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 10, marginTop: 6 }}>
                    {branches.map(b => (
                        <div key={b.id} style={{ border: '1px solid #e2e8f0', borderRadius: 12, padding: 10, display: 'grid', gap: 8 }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'start' }}>
                            <div style={{ minWidth: 0 }}>
                              <div style={{ fontWeight: 700 }}>{b.code || b.name}</div>
                              <div style={{ color: '#64748b', fontSize: 12 }}>{b.name || b.code}</div>
                            </div>
                            {shouldShowBranchTypeBadge(b.branchType) ? (
                              <span style={{ display: 'inline-flex', width: 'fit-content', padding: '2px 8px', borderRadius: 999, fontSize: 11, fontWeight: 700, ...branchTypeBadgeStyle(b.branchType) }}>
                                {String(b.branchType || 'retail')}
                              </span>
                            ) : null}
                          </div>
                          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 8 }}>
                            <label style={{ minWidth: 0 }}>
                              <div style={{ color: '#64748b', fontSize: 11, marginBottom: 4 }}>Retail</div>
                              <input
                                className="input"
                                type="number"
                                min="0"
                                value={String(selected.trackType || 'quantity') === 'serialized' ? serializedDisplayCount(selected.id || selected._id || '', '', b.id || '', 'retail', Number(selected.stockByBranch?.[b.id] || 0)) : (selected.stockByBranch?.[b.id] || 0)}
                                onChange={e => setStockWithAudit(selected, null, b.id, Number(e.target.value))}
                                style={{ width: '100%' }}
                                disabled
                              />
                            </label>
                            <label style={{ minWidth: 0 }}>
                              <div style={{ color: '#64748b', fontSize: 11, marginBottom: 4 }}>Distribution</div>
                              <input
                                className="input"
                                type="number"
                                min="0"
                                value={String(selected.trackType || 'quantity') === 'serialized' ? serializedDisplayCount(selected.id || selected._id || '', '', b.id || '', 'wholesale', Number(selected.wholesaleStockByBranch?.[b.id] || 0)) : (selected.wholesaleStockByBranch?.[b.id] || 0)}
                                onChange={e => setStockWithAudit(selected, null, b.id, Number(e.target.value))}
                                style={{ width: '100%' }}
                                disabled
                              />
                            </label>
                            <label style={{ minWidth: 0 }}>
                              <div style={{ color: '#64748b', fontSize: 11, marginBottom: 4 }}>Warehouse</div>
                              <input
                                className="input"
                                type="number"
                                min="0"
                                value={String(selected.trackType || 'quantity') === 'serialized' ? serializedDisplayCount(selected.id || selected._id || '', '', b.id || '', 'warehouse', Number(selected.warehouseStockByBranch?.[b.id] || 0)) : (selected.warehouseStockByBranch?.[b.id] || 0)}
                                onChange={e => setStockWithAudit(selected, null, b.id, Number(e.target.value))}
                                style={{ width: '100%' }}
                                disabled
                              />
                            </label>
                          </div>
                      </div>
                    ))}
                  </div>
                </div>
                {(Array.isArray(selected.variants) && selected.variants.length > 0) && (
                  <div style={{ gridColumn: '1 / -1', marginTop: 8 }}>
                    <strong>Variants (current branch)</strong>
                    {shouldShowBranchTypeBadge(branch?.branchType) ? (
                      <div style={{ marginTop: 4, marginBottom: 6 }}>
                        <span style={{ display: 'inline-flex', padding: '2px 8px', borderRadius: 999, fontSize: 12, fontWeight: 700, ...branchTypeBadgeStyle(branch?.branchType) }}>
                          {String(branch?.branchType || 'retail')}
                        </span>
                      </div>
                    ) : null}
                    <div style={{ display: 'grid', gap: 6, marginTop: 6 }}>
                      {selected.variants.map(v => (
                        <div key={v.id} style={{ display: 'grid', gridTemplateColumns: 'minmax(180px, 2fr) repeat(3, minmax(90px, 1fr))', gap: 8, alignItems: 'center' }}>
                          <div><strong>{v.label}</strong> <span style={{ color: '#64748b' }}>{v.sku || ''}</span></div>
                          <input
                            className="input"
                            type="number"
                            min="0"
                            value={getEntityStock({ ...v, productId: selected.id || selected._id || '', variantId: v.id || '', parentTrackType: selected.trackType, stockByBranch: v.stockByBranch, wholesaleStockByBranch: v.wholesaleStockByBranch, warehouseStockByBranch: v.warehouseStockByBranch }, branchId)}
                            onChange={e => setStockWithAudit(selected, v.id, branchId, Number(e.target.value))}
                            style={{ width: 100 }}
                            disabled
                          />
                          <input
                            className="input"
                            type="number"
                            min="0"
                            value={String(selected.trackType || 'quantity') === 'serialized' ? serializedDisplayCount(selected.id || selected._id || '', v.id || '', branchId, 'wholesale', Number(v.wholesaleStockByBranch?.[branchId] || 0)) : (v.wholesaleStockByBranch?.[branchId] || 0)}
                            onChange={e => setStockWithAudit(selected, v.id, branchId, Number(e.target.value))}
                            style={{ width: 100 }}
                            disabled
                          />
                          <input
                            className="input"
                            type="number"
                            min="0"
                            value={getEntityStock({ ...v, productId: selected.id || selected._id || '', variantId: v.id || '', parentTrackType: selected.trackType, stockByBranch: v.stockByBranch, wholesaleStockByBranch: v.wholesaleStockByBranch, warehouseStockByBranch: v.warehouseStockByBranch }, branchId)}
                            onChange={e => setStockWithAudit(selected, v.id, branchId, Number(e.target.value))}
                            style={{ width: 100 }}
                            disabled
                          />
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default InventoryPage;
