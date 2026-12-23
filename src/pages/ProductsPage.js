import { useDispatch, useSelector } from 'react-redux';
import { addProduct, updateProduct, removeProduct, mergeProducts, setStock } from '../store/productsSlice';
import { useEffect, useMemo, useRef, useState } from 'react';
import { formatCurrency } from '../utils/currency';
import { addAudit } from '../store/auditSlice';
import { useToast } from '../components/ToastProvider';
import { confirmDialog, promptDialog } from '../utils/dialogs';
import { productSpec } from '../utils/productSpec';
import * as productsApi from '../api/products';
import * as stockApi from '../api/stock';
import * as productUnitsApi from '../api/productUnits';
import { loadSerializedUnitCounts, resolveSerializedStockCount, subscribeSerializedUnitCounts } from '../api/productUnits';
import * as settingsApi from '../api/settings';
import Modal from '../components/Modal';
import TenantLimitUpgradeModal from '../components/TenantLimitUpgradeModal';
import BarcodeScannerModal from '../components/BarcodeScannerModal';
import { enqueueHttp, isOfflineBackupEnabled } from '../offline/offlineBackup';
import OfflineQueueIndicator from '../components/OfflineQueueIndicator';
import { getAllowedPriceTiers, getDisplayPrice, getDisplayPriceRange, getPreferredPriceTier } from '../utils/priceVisibility';
import { setAllSettings } from '../store/settingsSlice';
import { refreshAffectedProducts } from '../utils/inventoryRefresh';
import { describePackStock, resolvePackRows } from '../utils/packs';
import { getBranchStock } from '../utils/branchStock';
import { useAppLanguage } from '../utils/localization';
import { calculateTaxAmountFromPercent, calculateTaxPercentFromAmount, normalizeTaxConfig } from '../utils/productTax';
import { getProductBrand, getProductSearchText } from '../utils/productSearch';
import { exportCsv, exportTablePdf } from '../utils/exporters';
import * as storageLocationsApi from '../api/storageLocations';
import ShelfAssignField from '../components/ShelfAssignField';
import { confirmAdditionalShelf, normalizeShelfIds, shelfLabelText } from '../utils/shelves';

function stripInventoryMapsForProductUpdate(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  const next = { ...payload };
  delete next.stockByBranch;
  delete next.wholesaleStockByBranch;
  delete next.warehouseStockByBranch;
  if (Array.isArray(next.variants)) {
    next.variants = next.variants.map((variant) => {
      if (!variant || typeof variant !== 'object') return variant;
      const cleanVariant = { ...variant };
      delete cleanVariant.stockByBranch;
      delete cleanVariant.wholesaleStockByBranch;
      delete cleanVariant.warehouseStockByBranch;
      return cleanVariant;
    });
  }
  return next;
}

function createVariantDraft(overrides = {}) {
  return {
    label: '',
    sku: '',
    image: '',
    price: '',
    wholesalePrice: '',
    warehousePrice: '',
    agentPrice: '',
    taxRatePercent: '',
    taxAmount: '',
    wholesaleTaxRatePercent: '',
    wholesaleTaxAmount: '',
    warehouseTaxRatePercent: '',
    warehouseTaxAmount: '',
    agentTaxRatePercent: '',
    agentTaxAmount: '',
    costPrice: '',
    quantity: '',
    ...overrides
  };
}

function hasValue(value) {
  return value !== null && value !== undefined && String(value).trim() !== '';
}

function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function formatTaxInput(value, digits = 2) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return '';
  return String(Number(numeric.toFixed(digits)));
}

function syncTaxFieldsFromPercent(taxRatePercentValue, salePriceValue) {
  const raw = String(taxRatePercentValue ?? '').trim();
  if (!raw) return { taxRatePercent: '', taxAmount: '' };
  const taxRatePercent = formatTaxInput(Number(raw), 4);
  const taxAmount = formatTaxInput(calculateTaxAmountFromPercent(raw, salePriceValue), 2);
  return { taxRatePercent, taxAmount };
}

function syncTaxFieldsFromAmount(taxAmountValue, salePriceValue) {
  const raw = String(taxAmountValue ?? '').trim();
  if (!raw) return { taxRatePercent: '', taxAmount: '' };
  const taxAmount = formatTaxInput(Number(raw), 2);
  const taxRatePercent = formatTaxInput(calculateTaxPercentFromAmount(raw, salePriceValue), 4);
  return { taxRatePercent, taxAmount };
}

function getTaxFieldNamesForPriceField(priceField = 'price') {
  if (priceField === 'wholesalePrice') {
    return { taxRatePercentField: 'wholesaleTaxRatePercent', taxAmountField: 'wholesaleTaxAmount' };
  }
  if (priceField === 'warehousePrice') {
    return { taxRatePercentField: 'warehouseTaxRatePercent', taxAmountField: 'warehouseTaxAmount' };
  }
  if (priceField === 'agentPrice') {
    return { taxRatePercentField: 'agentTaxRatePercent', taxAmountField: 'agentTaxAmount' };
  }
  return { taxRatePercentField: 'taxRatePercent', taxAmountField: 'taxAmount' };
}

function syncScopedTaxFieldsFromPercent(taxRatePercentValue, salePriceValue, priceField = 'price') {
  const { taxRatePercentField, taxAmountField } = getTaxFieldNamesForPriceField(priceField);
  const synced = syncTaxFieldsFromPercent(taxRatePercentValue, salePriceValue);
  return {
    [taxRatePercentField]: synced.taxRatePercent,
    [taxAmountField]: synced.taxAmount
  };
}

function syncScopedTaxFieldsFromAmount(taxAmountValue, salePriceValue, priceField = 'price') {
  const { taxRatePercentField, taxAmountField } = getTaxFieldNamesForPriceField(priceField);
  const synced = syncTaxFieldsFromAmount(taxAmountValue, salePriceValue);
  return {
    [taxRatePercentField]: synced.taxRatePercent,
    [taxAmountField]: synced.taxAmount
  };
}

function syncVariantTierTaxFromPrice(row = {}, priceField = 'price', nextPriceValue) {
  const { taxRatePercentField, taxAmountField } = getTaxFieldNamesForPriceField(priceField);
  if (String(row[taxRatePercentField] || '').trim()) {
    return {
      ...row,
      ...syncScopedTaxFieldsFromPercent(row[taxRatePercentField], nextPriceValue, priceField),
      [priceField]: nextPriceValue
    };
  }
  if (String(row[taxAmountField] || '').trim()) {
    return {
      ...row,
      ...syncScopedTaxFieldsFromAmount(row[taxAmountField], nextPriceValue, priceField),
      [priceField]: nextPriceValue
    };
  }
  return { ...row, [priceField]: nextPriceValue };
}

function getTierTaxDraft(source = {}) {
  const normalized = normalizeTaxConfig(source, {
    retail: source?.retailPrice != null ? source.retailPrice : source?.price,
    wholesale: source?.wholesalePrice != null ? source.wholesalePrice : (source?.retailPrice != null ? source.retailPrice : source?.price),
    warehouse: source?.warehousePrice,
    agent: source?.agentPrice != null ? source.agentPrice : source?.wholesalePrice
  });
  return {
    taxRatePercent: formatTaxInput(normalized.retailTaxRatePercent, 4),
    taxAmount: formatTaxInput(normalized.retailTaxAmount, 2),
    wholesaleTaxRatePercent: formatTaxInput(normalized.wholesaleTaxRatePercent, 4),
    wholesaleTaxAmount: formatTaxInput(normalized.wholesaleTaxAmount, 2),
    warehouseTaxRatePercent: formatTaxInput(normalized.warehouseTaxRatePercent, 4),
    warehouseTaxAmount: formatTaxInput(normalized.warehouseTaxAmount, 2),
    agentTaxRatePercent: formatTaxInput(normalized.agentTaxRatePercent, 4),
    agentTaxAmount: formatTaxInput(normalized.agentTaxAmount, 2)
  };
}

function getProductPricingValidationMessage({
  price,
  wholesalePrice,
  warehousePrice,
  agentPrice,
  costPrice,
  variants
}) {
  const retailSellingPrice = toFiniteNumber(price, 0);
  const unitCostPrice = toFiniteNumber(costPrice, 0);
  if (unitCostPrice > 0 && retailSellingPrice > 0 && unitCostPrice > retailSellingPrice) {
    return 'Cost price cannot be greater than retail selling price';
  }
  if (unitCostPrice > 0 && hasValue(wholesalePrice)) {
    const wholesaleSellingPrice = toFiniteNumber(wholesalePrice, 0);
    if (wholesaleSellingPrice > 0 && unitCostPrice > wholesaleSellingPrice) {
      return 'Cost price cannot be greater than wholesale selling price';
    }
  }
  if (unitCostPrice > 0 && hasValue(warehousePrice)) {
    const warehouseSellingPrice = toFiniteNumber(warehousePrice, 0);
    if (warehouseSellingPrice > 0 && unitCostPrice > warehouseSellingPrice) {
      return 'Cost price cannot be greater than warehouse selling price';
    }
  }
  if (unitCostPrice > 0 && hasValue(agentPrice)) {
    const agentSellingPrice = toFiniteNumber(agentPrice, 0);
    if (agentSellingPrice > 0 && unitCostPrice > agentSellingPrice) {
      return 'Cost price cannot be greater than agent selling price';
    }
  }
  for (let index = 0; index < (Array.isArray(variants) ? variants.length : 0); index += 1) {
    const variant = variants[index] || {};
    const isEmpty = !String(variant.label || '').trim()
      && !String(variant.sku || '').trim()
      && !String(variant.image || '').trim()
      && !hasValue(variant.price)
      && !hasValue(variant.wholesalePrice)
      && !hasValue(variant.warehousePrice)
      && !hasValue(variant.agentPrice)
      && !hasValue(variant.costPrice);
    if (isEmpty) continue;
    const variantCostPrice = hasValue(variant.costPrice) ? toFiniteNumber(variant.costPrice, 0) : unitCostPrice;
    const variantSellingPrice = hasValue(variant.price) ? toFiniteNumber(variant.price, 0) : retailSellingPrice;
    const variantWholesalePrice = hasValue(variant.wholesalePrice) ? toFiniteNumber(variant.wholesalePrice, 0) : toFiniteNumber(wholesalePrice, retailSellingPrice);
    const variantWarehousePrice = hasValue(variant.warehousePrice) ? toFiniteNumber(variant.warehousePrice, 0) : toFiniteNumber(warehousePrice, 0);
    const variantAgentPrice = hasValue(variant.agentPrice) ? toFiniteNumber(variant.agentPrice, 0) : toFiniteNumber(agentPrice, variantWholesalePrice);
    if (variantCostPrice > 0 && variantSellingPrice > 0 && variantCostPrice > variantSellingPrice) {
      const variantLabel = String(variant.label || '').trim();
      return variantLabel
        ? `Variant "${variantLabel}" cost price cannot be greater than its selling price`
        : `Variant #${index + 1} cost price cannot be greater than its selling price`;
    }
    if (variantCostPrice > 0 && variantWholesalePrice > 0 && variantCostPrice > variantWholesalePrice) {
      const variantLabel = String(variant.label || '').trim();
      return variantLabel
        ? `Variant "${variantLabel}" cost price cannot be greater than its distribution selling price`
        : `Variant #${index + 1} cost price cannot be greater than its distribution selling price`;
    }
    if (variantCostPrice > 0 && variantWarehousePrice > 0 && variantCostPrice > variantWarehousePrice) {
      const variantLabel = String(variant.label || '').trim();
      return variantLabel
        ? `Variant "${variantLabel}" cost price cannot be greater than its warehouse selling price`
        : `Variant #${index + 1} cost price cannot be greater than its warehouse selling price`;
    }
    if (variantCostPrice > 0 && variantAgentPrice > 0 && variantCostPrice > variantAgentPrice) {
      const variantLabel = String(variant.label || '').trim();
      return variantLabel
        ? `Variant "${variantLabel}" cost price cannot be greater than its agent selling price`
        : `Variant #${index + 1} cost price cannot be greater than its agent selling price`;
    }
  }
  return '';
}

function getInventoryStockField(inventoryType) {
  return inventoryType === 'warehouse'
    ? 'warehouseStockByBranch'
    : inventoryType === 'wholesale'
      ? 'wholesaleStockByBranch'
      : 'stockByBranch';
}

function getVariantQuantityForContext(variant, branchId, inventoryType) {
  const stockField = getInventoryStockField(inventoryType);
  return Number(variant?.[stockField]?.[branchId] || 0);
}

function buildVariantStockMaps(quantity, branchId, inventoryType) {
  const qty = Number(quantity || 0);
  const next = {
    stockByBranch: {},
    wholesaleStockByBranch: {},
    warehouseStockByBranch: {}
  };
  if (!branchId || !Number.isFinite(qty) || qty <= 0) return next;
  next[getInventoryStockField(inventoryType)] = { [branchId]: qty };
  return next;
}

function readImageFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    if (!file) {
      resolve('');
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      reject(new Error('Image is too large (max 2MB)'));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Failed to read image'));
    reader.readAsDataURL(file);
  });
}

function ProductsPage() {
  const dispatch = useDispatch();
  const products = useSelector(s => s.products.products);
  const branches = useSelector(s => s.branches.branches);
  const settings = useSelector(s => s.settings);
  const configuredCategories = useMemo(() => (Array.isArray(settings.categories) ? settings.categories : []), [settings.categories]);
  const availableCategories = useMemo(() => {
    const merged = [...configuredCategories, ...products.map(p => p.category).filter(Boolean)];
    const seen = new Set();
    return merged.filter((item) => {
      const key = String(item || '').trim().toLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }, [configuredCategories, products]);
  const categoryOptions = useMemo(() => (availableCategories.length > 0 ? availableCategories : ['General']), [availableCategories]);
  const currentBranchId = useSelector(s => s.settings.currentBranchId);
  const sales = useSelector(s => s.sales.sales);
  const currentBranch = branches.find(b => b.id === currentBranchId);
  const currentBranchLabel = (currentBranch?.code) || (currentBranch?.name) || currentBranchId;
  const currentInventoryType = useMemo(() => (
    String(currentBranch?.branchType || 'retail').toLowerCase() === 'warehouse'
      ? 'warehouse'
      : String(currentBranch?.branchType || 'retail').toLowerCase() === 'wholesale'
        ? 'wholesale'
        : 'retail'
  ), [currentBranch]);
  const auth = useSelector(s => s.auth);
  const roleLower = String(auth.role || '').toLowerCase();
  const grants = Array.isArray(auth.grants) ? auth.grants : [];
  function has(g) {
    if (!g) return false;
    if (roleLower === 'superadmin') return true;
    return grants.includes(g);
  }
  const canAddProducts = (['admin','manager'].includes(roleLower)) || has('add_products');
  const canEditProducts = (['admin','manager'].includes(roleLower)) || has('edit_products');
  const canManageSerializedUnits = (['admin','manager','inventory staff','superadmin'].includes(roleLower)) || has('add_purchases') || has('edit_products');
  const canExportProducts = (['admin','manager','superadmin'].includes(roleLower)) || has('export_products');
  const canEditStock = false;
  const offlineBackupAllowed = isOfflineBackupEnabled(settings);
  const visiblePriceTiers = useMemo(() => getAllowedPriceTiers(auth), [auth]);
  const primaryVisibleTier = useMemo(() => getPreferredPriceTier(visiblePriceTiers, 'retail'), [visiblePriceTiers]);

  const [modalMode, setModalMode] = useState('none'); // none, add, edit
  const [editingId, setEditingId] = useState(null);
  const [tab, setTab] = useState('catalog'); // catalog, reorder, expiry, profitability
  const [leadDays, setLeadDays] = useState(7);
  const [catalogQuery, setCatalogQuery] = useState('');
  const [catalogCategory, setCatalogCategory] = useState('all');
  const [catalogShelf, setCatalogShelf] = useState('all');
  const [catalogPage, setCatalogPage] = useState(1);
  const [catalogPageSize, setCatalogPageSize] = useState(25);
  const [selectedProductIds, setSelectedProductIds] = useState([]);
  const [shelves, setShelves] = useState([]);
  const [shelfIds, setShelfIds] = useState([]);
  const [bulkShelfIds, setBulkShelfIds] = useState([]);
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkSaving, setBulkSaving] = useState(false);
  const [limitUpgradeContext, setLimitUpgradeContext] = useState(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [exportFormat, setExportFormat] = useState('csv');
  const [exportIncludeVariants, setExportIncludeVariants] = useState(true);
  const [exportFieldKeys, setExportFieldKeys] = useState([]);

  // Unified form state
  const [name, setName] = useState('');
  const [brand, setBrand] = useState('');
  const [sku, setSku] = useState('');
  const [price, setPrice] = useState('');
  const [wholesalePrice, setWholesalePrice] = useState('');
  const [warehousePrice, setWarehousePrice] = useState('');
  const [agentPrice, setAgentPrice] = useState('');
  const [taxRatePercent, setTaxRatePercent] = useState('');
  const [taxAmount, setTaxAmount] = useState('');
  const [wholesaleTaxRatePercent, setWholesaleTaxRatePercent] = useState('');
  const [wholesaleTaxAmount, setWholesaleTaxAmount] = useState('');
  const [warehouseTaxRatePercent, setWarehouseTaxRatePercent] = useState('');
  const [warehouseTaxAmount, setWarehouseTaxAmount] = useState('');
  const [agentTaxRatePercent, setAgentTaxRatePercent] = useState('');
  const [agentTaxAmount, setAgentTaxAmount] = useState('');
  const [category, setCategory] = useState(configuredCategories[0] || '');
  const [newCategory, setNewCategory] = useState('');
  const [initialStock, setInitialStock] = useState(0);
  const [editStockQty, setEditStockQty] = useState(0);
  const [lowStock, setLowStock] = useState(0);
  const [wholesaleLowStock, setWholesaleLowStock] = useState(0);
  const [warehouseLowStock, setWarehouseLowStock] = useState(0);
  const [imagePreview, setImagePreview] = useState('');
  const [costPrice, setCostPrice] = useState('');
  const [expiryDate, setExpiryDate] = useState('');
  const [unitKind, setUnitKind] = useState('none');
  const [unitValue, setUnitValue] = useState('');
  const [unitSymbol, setUnitSymbol] = useState('');
  const [sizeLabel, setSizeLabel] = useState('');
  const [shoeSize, setShoeSize] = useState('');
  const [attrs, setAttrs] = useState([{ key: '', value: '' }]);
  const [packs, setPacks] = useState([{ name: '', quantity: '' }]);
  const [baseUnitName, setBaseUnitName] = useState('');
  const [variants, setVariants] = useState([createVariantDraft()]);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [pricingOpen, setPricingOpen] = useState(false);
  const [creditOpen, setCreditOpen] = useState(false);
  const [unitsOpen, setUnitsOpen] = useState(false);
  const [attrsOpen, setAttrsOpen] = useState(false);
  const [allowCredit, setAllowCredit] = useState(true);
  const [minimumCreditPercentage, setMinimumCreditPercentage] = useState('');
  const [trackType, setTrackType] = useState('quantity');
  const [productShape, setProductShape] = useState('quantity');
  const [initialStockUnit, setInitialStockUnit] = useState('');
  const [serializedModalProduct, setSerializedModalProduct] = useState(null);
  const [serializedCountVersion, setSerializedCountVersion] = useState(0);
  const [variantModalProduct, setVariantModalProduct] = useState(null);
  const [serializedEntriesText, setSerializedEntriesText] = useState('');
  const [serializedUnits, setSerializedUnits] = useState([]);
  const [serializedQuery, setSerializedQuery] = useState('');
  const [serializedVariantId, setSerializedVariantId] = useState('');
  const [loadingSerialized, setLoadingSerialized] = useState(false);
  const [serializedPage, setSerializedPage] = useState(1);
  const [serializedPageSize, setSerializedPageSize] = useState(25);
  const [serializedTotal, setSerializedTotal] = useState(0);
  const [serializedScanInput, setSerializedScanInput] = useState('');
  const [serializedBatchMode, setSerializedBatchMode] = useState(true);
  const [serializedCameraOpen, setSerializedCameraOpen] = useState(false);
  const serializedScanInputRef = useRef(null);
  
  const toast = useToast();
  const { t } = useAppLanguage();
  const [saving, setSaving] = useState(false);
  const packsSupported = productShape === 'quantity';
  const openingPacks = useMemo(() => {
    if (!packsSupported) return [];
    const resolved = resolvePackRows(packs);
    if (resolved.error) return [];
    return (resolved.packs || []).filter((pack) => Number(pack.quantity) > 1);
  }, [packs, packsSupported]);
  const openingPack = openingPacks.find((pack) => pack.name === initialStockUnit) || null;
  const openingFactor = openingPack ? Math.max(1, Math.floor(Number(openingPack.quantity) || 1)) : 1;
  const openingPieces = Math.abs(Number(initialStock) || 0) * openingFactor;
  const smallestUnitName = String(baseUnitName || '').trim();
  const editPackBreakdown = packsSupported ? describePackStock(editStockQty, openingPacks, smallestUnitName || 'piece') : '';
  useEffect(() => {
    if (initialStockUnit && !openingPacks.some((pack) => pack.name === initialStockUnit)) {
      setInitialStockUnit('');
    }
  }, [initialStockUnit, openingPacks]);
  function chooseProductShape(next) {
    setProductShape(next);
    setTrackType(next === 'serialized' ? 'serialized' : 'quantity');
    if (next !== 'quantity') {
      setInitialStock(0);
      setInitialStockUnit('');
    }
    if (next === 'serialized') {
      setVariants((prev) => prev.map((row) => ({ ...row, quantity: '' })));
    }
  }
  const serializedVariantOptions = useMemo(() => (
    Array.isArray(serializedModalProduct?.variants)
      ? serializedModalProduct.variants
        .filter((variant) => String(variant?.id || '').trim() && String(variant?.label || '').trim())
        .map((variant) => ({ id: String(variant.id), label: String(variant.label || variant.sku || variant.id) }))
      : []
  ), [serializedModalProduct]);
  const serializedVariantRequired = serializedVariantOptions.length > 0;
  const serializedVariantReady = !serializedVariantRequired || Boolean(String(serializedVariantId || '').trim());

  useEffect(() => {
    const unsubscribe = subscribeSerializedUnitCounts(() => setSerializedCountVersion((version) => version + 1));
    loadSerializedUnitCounts();
    return unsubscribe;
  }, []);

  function getDisplayStockValue(product, variant = null, branchId = currentBranchId, inventoryType = currentInventoryType) {
    void serializedCountVersion;
    const stockField = getInventoryStockField(inventoryType);
    const entity = variant || product;
    const numeric = Number(entity?.[stockField]?.[branchId] || 0);
    if (String(product?.trackType || 'quantity') !== 'serialized') return numeric;
    return resolveSerializedStockCount({
      productId: product?.id || product?._id || '',
      variantId: variant?.id || '',
      branchId,
      inventoryType,
      fallback: numeric
    });
  }

  const filteredCatalogProducts = useMemo(() => {
    const query = String(catalogQuery || '').trim().toLowerCase();
    return products.filter((p) => {
      if (catalogCategory !== 'all' && String(p.category || '') !== String(catalogCategory)) return false;
      const assigned = normalizeShelfIds(p.shelfIds);
      if (catalogShelf === 'unassigned' && assigned.length) return false;
      if (catalogShelf !== 'all' && catalogShelf !== 'unassigned' && !assigned.includes(String(catalogShelf))) return false;
      if (!query) return true;
      const hay = `${getProductSearchText(p)} ${productSpec(p) || ''}`.toLowerCase();
      return hay.includes(query);
    });
  }, [products, catalogCategory, catalogShelf, catalogQuery]);

  const catalogSummary = useMemo(() => {
    let withStock = 0;
    let serialized = 0;
    products.forEach((product) => {
      if (String(product?.trackType || 'quantity') === 'serialized') serialized += 1;
      const variants = Array.isArray(product?.variants) ? product.variants.filter((variant) => String(variant?.label || variant?.id || '').trim()) : [];
      const stocked = variants.length > 0
        ? variants.some((variant) => Number(getDisplayStockValue(product, variant)) > 0)
        : Number(getDisplayStockValue(product)) > 0;
      if (stocked) withStock += 1;
    });
    return {
      total: products.length,
      withStock,
      serialized,
      withoutStock: Math.max(0, products.length - withStock)
    };
  }, [products, currentBranchId, currentInventoryType]);

  const catalogPageCount = Math.max(1, Math.ceil(filteredCatalogProducts.length / catalogPageSize));
  const pagedCatalogProducts = filteredCatalogProducts.slice((catalogPage - 1) * catalogPageSize, catalogPage * catalogPageSize);

  useEffect(() => {
    setCatalogPage(1);
  }, [catalogQuery, catalogCategory, catalogShelf, catalogPageSize]);

  useEffect(() => {
    if (catalogPage > catalogPageCount) setCatalogPage(catalogPageCount);
  }, [catalogPage, catalogPageCount]);

  useEffect(() => {
    let ignore = false;
    storageLocationsApi.listStorageLocations({ includeInactive: true })
      .then((rows) => { if (!ignore) setShelves(Array.isArray(rows) ? rows : []); })
      .catch(() => { if (!ignore) setShelves([]); });
    return () => { ignore = true; };
  }, []);

  async function createShelf(name) {
    const created = await storageLocationsApi.createStorageLocation(name);
    setShelves((prev) => {
      const next = prev.filter((row) => String(row.id) !== String(created.id));
      return [...next, created];
    });
    return created;
  }

  async function applyBulkShelves(mode) {
    if (!canEditProducts) {
      toast.show(t('Not authorized to edit products'), { type: 'error' });
      return;
    }
    if (!selectedProductIds.length) {
      toast.show(t('Select products first'), { type: 'error' });
      return;
    }
    if (mode !== 'replace' && !bulkShelfIds.length) {
      toast.show(t('Choose a shelf'), { type: 'error' });
      return;
    }
    const chosen = products.filter((product) => selectedProductIds.includes(String(product.id || product._id || product.sku)));
    for (const product of chosen) {
      const ok = await confirmAdditionalShelf(product.name, product.shelfIds, mode === 'replace' ? bulkShelfIds : [...normalizeShelfIds(product.shelfIds), ...bulkShelfIds], shelves);
      if (!ok) return;
    }
    setBulkSaving(true);
    try {
      const result = await productsApi.assignShelves({ productIds: selectedProductIds, shelfIds: bulkShelfIds, mode });
      const updated = Array.isArray(result?.updated) ? result.updated : [];
      updated.forEach((row) => dispatch(updateProduct({ id: row.id, shelfIds: row.shelfIds })));
      setBulkOpen(false);
      setSelectedProductIds([]);
      toast.show(t('Shelf assignment saved'), { type: 'success' });
    } catch (e) {
      toast.show(String(e?.message || t('Could not assign shelves')), { type: 'error' });
    } finally {
      setBulkSaving(false);
    }
  }

  const productExportHeaders = useMemo(() => ([
    { key: 'name', label: 'Product' },
    { key: 'variant', label: 'Variant' },
    { key: 'image', label: 'Image', render: 'image' },
    { key: 'brand', label: 'Brand' },
    { key: 'sku', label: 'SKU' },
    { key: 'barcode', label: 'Barcode' },
    { key: 'spec', label: 'Spec' },
    { key: 'category', label: 'Category' },
    { key: 'shelf', label: 'Shelf' },
    { key: 'trackType', label: 'Track Type' },
    { key: 'retailPrice', label: 'Retail Price' },
    { key: 'wholesalePrice', label: 'Wholesale Price' },
    { key: 'warehousePrice', label: 'Warehouse Price' },
    { key: 'agentPrice', label: 'Agent Price' },
    { key: 'costPrice', label: 'Cost Price' },
    { key: 'currentStock', label: `Stock (${currentBranchLabel})` },
    { key: 'lowStock', label: 'Retail Low Stock' },
    { key: 'wholesaleLowStock', label: 'Distribution Low Stock' },
    { key: 'warehouseLowStock', label: 'Warehouse Low Stock' },
    { key: 'allowCredit', label: 'Allow Credit' },
    { key: 'minimumCreditPercentage', label: 'Minimum Credit %' }
  ]), [currentBranchLabel]);

  useEffect(() => {
    setExportFieldKeys((prev) => {
      const nextDefault = productExportHeaders.map((header) => header.key);
      if (!Array.isArray(prev) || prev.length === 0) return nextDefault;
      const allowed = new Set(nextDefault);
      const filtered = prev.filter((key) => allowed.has(key));
      return filtered.length > 0 ? filtered : nextDefault;
    });
  }, [productExportHeaders]);

  const selectedProductExportHeaders = useMemo(() => {
    const selected = new Set(exportFieldKeys);
    return productExportHeaders.filter((header) => selected.has(header.key));
  }, [exportFieldKeys, productExportHeaders]);

  const productExportRows = useMemo(() => filteredCatalogProducts.flatMap((product) => {
    const baseRow = {
      name: product.name || '',
      variant: '',
      image: product.image || '',
      brand: getProductBrand(product) || '',
      sku: product.sku || '',
      barcode: product.barcode || '',
      spec: productSpec(product) || '—',
      category: product.category || 'Uncategorized',
      shelf: shelfLabelText(product.shelfIds, shelves, 'Unassigned'),
      trackType: String(product.trackType || 'quantity'),
      retailPrice: Number(product.retailPrice != null ? product.retailPrice : product.price || 0),
      wholesalePrice: Number(product.wholesalePrice != null ? product.wholesalePrice : product.price || 0),
      warehousePrice: Number(product.warehousePrice != null ? product.warehousePrice : 0),
      agentPrice: Number(product.agentPrice != null ? product.agentPrice : product.price || 0),
      costPrice: Number(product.costPrice || 0),
      currentStock: getDisplayStockValue(product, null, currentBranchId, currentInventoryType),
      lowStock: Number(product.lowStock ?? 0),
      wholesaleLowStock: Number(product.wholesaleLowStock ?? product.lowStock ?? 0),
      warehouseLowStock: Number(product.warehouseLowStock ?? product.lowStock ?? 0),
      allowCredit: product.allowCredit !== false ? 'Yes' : 'No',
      minimumCreditPercentage: Number(product.minimumCreditPercentage || 0)
    };
    if (!exportIncludeVariants || !Array.isArray(product.variants) || product.variants.length === 0) return [baseRow];
    const variantRows = product.variants.map((variant) => ({
      ...baseRow,
      variant: variant.label || '',
      image: variant.image || product.image || '',
      sku: variant.sku || product.sku || '',
      barcode: variant.barcode || product.barcode || '',
      retailPrice: Number(variant.price != null ? variant.price : (product.retailPrice != null ? product.retailPrice : product.price || 0)),
      wholesalePrice: Number(variant.wholesalePrice != null ? variant.wholesalePrice : (product.wholesalePrice != null ? product.wholesalePrice : product.price || 0)),
      warehousePrice: Number(variant.warehousePrice != null ? variant.warehousePrice : (product.warehousePrice != null ? product.warehousePrice : 0)),
      agentPrice: Number(variant.agentPrice != null ? variant.agentPrice : (product.agentPrice != null ? product.agentPrice : product.price || 0)),
      costPrice: Number(variant.costPrice != null ? variant.costPrice : product.costPrice || 0),
      currentStock: getDisplayStockValue(product, variant, currentBranchId, currentInventoryType),
      trackType: String(variant.trackType || product.trackType || 'quantity')
    }));
    return [baseRow, ...variantRows];
  }), [currentBranchId, currentInventoryType, exportIncludeVariants, filteredCatalogProducts, shelves]);

  useEffect(() => {
    if (!category && categoryOptions.length > 0) setCategory(categoryOptions[0]);
  }, [category, categoryOptions]);

  function resetForm() {
    setName(''); setBrand(''); setSku(''); setPrice(''); setWholesalePrice(''); setWarehousePrice(''); setAgentPrice('');
    setTaxRatePercent(''); setTaxAmount(''); setWholesaleTaxRatePercent(''); setWholesaleTaxAmount(''); setWarehouseTaxRatePercent(''); setWarehouseTaxAmount(''); setAgentTaxRatePercent(''); setAgentTaxAmount('');
    setCategory(categoryOptions[0] || 'General'); setNewCategory('');
    setShelfIds([]);
    setInitialStock(0); setEditStockQty(0); setLowStock(0); setWholesaleLowStock(0); setWarehouseLowStock(0); setImagePreview('');
    setCostPrice(''); setExpiryDate('');
    setUnitKind('none'); setUnitValue(''); setUnitSymbol('');
    setSizeLabel(''); setShoeSize('');
    setAttrs([{ key: '', value: '' }]);
    setPacks([{ name: '', quantity: '' }]);
    setBaseUnitName('');
    setVariants([createVariantDraft()]);
    setAdvancedOpen(false);
    setPricingOpen(false);
    setCreditOpen(false);
    setUnitsOpen(false);
    setAttrsOpen(false);
    setAllowCredit(true);
    setMinimumCreditPercentage('');
    setTrackType('quantity');
    setProductShape('quantity');
    setInitialStockUnit('');
  }

  function populateForm(p) {
    const sb = p.stockByBranch || {};
    setEditStockQty(Number(sb?.[currentBranchId] || 0));
    setName(p.name);
    setBrand(getProductBrand(p));
    setSku(p.sku);
    setPrice(String(p.price || 0));
    setWholesalePrice(String(p.wholesalePrice != null ? p.wholesalePrice : (p.price || 0)));
    setWarehousePrice(String(p.warehousePrice != null ? p.warehousePrice : 0));
    setAgentPrice(String(p.agentPrice != null ? p.agentPrice : (p.price || 0)));
    const normalizedTaxDraft = getTierTaxDraft(p);
    setTaxRatePercent(normalizedTaxDraft.taxRatePercent);
    setTaxAmount(normalizedTaxDraft.taxAmount);
    setWholesaleTaxRatePercent(normalizedTaxDraft.wholesaleTaxRatePercent);
    setWholesaleTaxAmount(normalizedTaxDraft.wholesaleTaxAmount);
    setWarehouseTaxRatePercent(normalizedTaxDraft.warehouseTaxRatePercent);
    setWarehouseTaxAmount(normalizedTaxDraft.warehouseTaxAmount);
    setAgentTaxRatePercent(normalizedTaxDraft.agentTaxRatePercent);
    setAgentTaxAmount(normalizedTaxDraft.agentTaxAmount);
    setCostPrice(p.costPrice != null ? String(p.costPrice) : '');
    setExpiryDate(p.expiryDate ? String(p.expiryDate).slice(0, 10) : '');
    setCategory(p.category || '');
    setShelfIds(normalizeShelfIds(p.shelfIds));
    setLowStock(p.lowStock || 0);
    setWholesaleLowStock(p.wholesaleLowStock != null ? p.wholesaleLowStock : (p.lowStock || 0));
    setWarehouseLowStock(p.warehouseLowStock != null ? p.warehouseLowStock : (p.lowStock || 0));
    setImagePreview(p.image || '');
    setUnitKind(p.unitKind || 'none');
    setUnitValue(p.unitValue != null ? String(p.unitValue) : '');
    setUnitSymbol(p.unitSymbol || '');
    setSizeLabel(p.sizeLabel || '');
    setShoeSize(p.shoeSize || '');
    setAllowCredit(p.allowCredit !== false);
    setMinimumCreditPercentage(p.minimumCreditPercentage != null ? String(p.minimumCreditPercentage) : '');
    setTrackType(p.trackType || 'quantity');
    setProductShape(String(p.trackType || 'quantity') === 'serialized'
      ? 'serialized'
      : ((Array.isArray(p.variants) && p.variants.some((row) => String(row?.label || '').trim())) ? 'variants' : 'quantity'));
    setInitialStockUnit('');
    const hasPricing = (p.costPrice != null && String(p.costPrice) !== '' && Number(p.costPrice) > 0) || !!p.expiryDate || Number(p.wholesalePrice || 0) > 0 || Number(p.warehousePrice || 0) > 0 || Number(p.agentPrice || 0) > 0 || Object.values(normalizedTaxDraft).some((value) => Number(value || 0) > 0);
    const hasCredit = p.allowCredit === false || Number(p.minimumCreditPercentage || 0) > 0;
    const hasUnits = (p.unitKind && p.unitKind !== 'none') || p.unitValue != null || !!p.unitSymbol || !!p.sizeLabel || !!p.shoeSize;
    const hasAttrs = Array.isArray(p.attributes) && p.attributes.length > 0;
    const hasPacks = Array.isArray(p.packs) && p.packs.length > 0;
    const hasVars = Array.isArray(p.variants) && p.variants.length > 0;
    setAdvancedOpen(hasPricing || hasCredit || hasUnits || hasAttrs || hasPacks || hasVars);
    setPricingOpen(hasPricing);
    setCreditOpen(hasCredit);
    setUnitsOpen(hasUnits);
    setAttrsOpen(hasAttrs);
    setAttrs(hasAttrs ? p.attributes.map(a => ({ key: a.key, value: a.value })) : [{ key: '', value: '' }]);
    setBaseUnitName(p.baseUnitName || '');
    setPacks(hasPacks ? p.packs.map(pk => ({
      name: pk.name,
      quantity: String(pk.containsName ? (pk.containsCount || pk.quantity) : pk.quantity),
      containsName: pk.containsName || '',
      price: Number(pk.price) > 0 ? String(pk.price) : ''
    })) : [{ name: '', quantity: '', containsName: '', price: '' }]);
    setVariants(hasVars ? p.variants.map(v => createVariantDraft({
      id: v.id,
      label: v.label,
      sku: v.sku || '',
      image: v.image || '',
      price: v.price != null ? String(v.price) : '',
      wholesalePrice: v.wholesalePrice != null ? String(v.wholesalePrice) : String(p.wholesalePrice != null ? p.wholesalePrice : (p.price || 0)),
      warehousePrice: v.warehousePrice != null ? String(v.warehousePrice) : String(p.warehousePrice != null ? p.warehousePrice : 0),
      agentPrice: v.agentPrice != null ? String(v.agentPrice) : String(p.agentPrice != null ? p.agentPrice : (p.wholesalePrice != null ? p.wholesalePrice : (p.price || 0))),
      ...getTierTaxDraft({
        ...p,
        ...v,
        retailPrice: v.retailPrice != null ? v.retailPrice : (v.price != null ? v.price : (p.retailPrice != null ? p.retailPrice : (p.price || 0))),
        wholesalePrice: v.wholesalePrice != null ? v.wholesalePrice : (p.wholesalePrice != null ? p.wholesalePrice : (p.price || 0)),
        warehousePrice: v.warehousePrice != null ? v.warehousePrice : (p.warehousePrice != null ? p.warehousePrice : 0),
        agentPrice: v.agentPrice != null ? v.agentPrice : (p.agentPrice != null ? p.agentPrice : (p.wholesalePrice != null ? p.wholesalePrice : (p.price || 0)))
      }),
      costPrice: v.costPrice != null ? String(v.costPrice) : '',
      quantity: String(getVariantQuantityForContext(v, currentBranchId, currentInventoryType) || '')
    })) : [createVariantDraft()]);
  }

  function openAdd() {
    resetForm();
    setEditingId(null);
    setModalMode('add');
  }

  function startEdit(p) {
    if (!canEditProducts) { toast.show('Not authorized to edit products', { type: 'error' }); return; }
    setEditingId(p.id || p._id || p.sku);
    populateForm(p);
    setModalMode('edit');
  }

  function closeModal() {
    setModalMode('none');
    setEditingId(null);
  }

  async function openSerializedManager(product) {
    setSerializedModalProduct(product);
    setSerializedEntriesText('');
    setSerializedQuery('');
    setSerializedVariantId('');
    setSerializedScanInput('');
    setSerializedPage(1);
    setSerializedPageSize(25);
    await loadSerializedUnitsPage(product, '', 1, 25, '');
  }

  async function loadSerializedUnitsPage(product, queryValue = serializedQuery, pageValue = serializedPage, pageSizeValue = serializedPageSize, variantIdValue = serializedVariantId) {
    const variantOptions = Array.isArray(product?.variants)
      ? product.variants.filter((variant) => String(variant?.id || '').trim() && String(variant?.label || '').trim())
      : [];
    const effectiveVariantId = String(variantIdValue || '').trim();
    if (variantOptions.length > 0 && !effectiveVariantId) {
      setSerializedUnits([]);
      setSerializedTotal(0);
      return;
    }
    setLoadingSerialized(true);
    try {
      const inventoryType = String(currentBranch?.branchType || 'retail').toLowerCase() === 'warehouse'
        ? 'warehouse'
        : String(currentBranch?.branchType || 'retail').toLowerCase() === 'wholesale'
          ? 'wholesale'
          : 'retail';
      const result = await productUnitsApi.listProductUnits({
        productId: product?.id || product?._id || '',
        variantId: effectiveVariantId,
        branchId: currentBranchId,
        inventoryType,
        query: queryValue,
        page: pageValue,
        pageSize: pageSizeValue
      });
      setSerializedUnits(Array.isArray(result?.rows) ? result.rows : []);
      setSerializedTotal(Number(result?.total || 0));
      dispatch(setStock({
        productId: product?.id || product?._id || '',
        variantId: effectiveVariantId || undefined,
        branchId: currentBranchId,
        quantity: Number(result?.total || 0),
        inventoryType,
        syncPending: false
      }));
    } catch (e) {
      toast.show(String(e?.message || 'Failed to load serialized units'), { type: 'error' });
      setSerializedUnits([]);
      setSerializedTotal(0);
    } finally {
      setLoadingSerialized(false);
    }
  }

  async function saveSerializedEntries() {
    if (!serializedModalProduct) return;
    if (!canManageSerializedUnits) {
      toast.show('Not authorized to add serialized units', { type: 'error' });
      return;
    }
    const lines = String(serializedEntriesText || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (lines.length === 0) {
      toast.show('Enter IMEI or serial numbers', { type: 'error' });
      return;
    }
    setLoadingSerialized(true);
    try {
      const inventoryType = String(currentBranch?.branchType || 'retail').toLowerCase() === 'warehouse'
        ? 'warehouse'
        : String(currentBranch?.branchType || 'retail').toLowerCase() === 'wholesale'
          ? 'wholesale'
          : 'retail';
      const entries = lines.map(line => {
        const parts = line.split(/[,\t|]/).map(part => part.trim()).filter(Boolean);
        return { imei: parts[0] || '', serialNumber: parts[1] || parts[0] || '' };
      });
      await productUnitsApi.bulkCreateProductUnits({
        productId: serializedModalProduct.id || serializedModalProduct._id,
        variantId: serializedVariantId || '',
        branchId: currentBranchId,
        inventoryType,
        entries
      });
      await loadSerializedUnitsPage(serializedModalProduct, serializedQuery, serializedPage, serializedPageSize, serializedVariantId);
      setSerializedEntriesText('');
      setSerializedScanInput('');
      toast.show('Serialized units added', { type: 'success' });
    } catch (e) {
      toast.show(String(e?.message || 'Failed to add serialized units'), { type: 'error' });
    } finally {
      setLoadingSerialized(false);
    }
  }

  function appendSerializedEntry(value) {
    const text = String(value || '').trim();
    if (!text) return;
    setSerializedEntriesText(prev => prev ? `${prev}\n${text}` : text);
    setSerializedScanInput('');
    if (serializedBatchMode) {
      setTimeout(() => {
        try { serializedScanInputRef.current?.focus(); } catch {}
      }, 0);
    }
  }

  function copy(text) {
    try {
      navigator.clipboard.writeText(text);
    } catch {}
  }

  function openExportModal() {
    if (!canExportProducts) {
      toast.show('Not authorized to export products', { type: 'error' });
      return;
    }
    setExportFormat('csv');
    setExportOpen(true);
  }

  function exportProductsCatalog() {
    if (!canExportProducts) {
      toast.show('Not authorized to export products', { type: 'error' });
      return;
    }
    if (selectedProductExportHeaders.length === 0) {
      toast.show('Select at least one field to export', { type: 'error' });
      return;
    }
    if (productExportRows.length === 0) {
      toast.show('No products to export', { type: 'error' });
      return;
    }
    const categoryLabel = catalogCategory === 'all' ? 'all-categories' : String(catalogCategory || '').trim().toLowerCase().replace(/\s+/g, '-');
    if (exportFormat === 'csv') {
      exportCsv(`products-${categoryLabel}.csv`, selectedProductExportHeaders, productExportRows);
      setExportOpen(false);
      toast.show('Product export started as CSV', { type: 'success' });
      return;
    }
    exportTablePdf('Products Export', selectedProductExportHeaders, productExportRows, {
      letterhead: {
        companyName: settings.clientAppName || settings.receiptBrandName || settings.appName || 'BYZNOVA POS',
        branch: currentBranchLabel || 'Current Branch',
        phone: settings.phone || '',
        address: settings.address || ''
      },
      meta: [
        { label: 'Branch', value: currentBranchLabel || 'Current Branch' },
        { label: 'Category', value: catalogCategory === 'all' ? 'All Categories' : catalogCategory },
        { label: 'Variant Rows', value: exportIncludeVariants ? 'Included' : 'Products only' },
        { label: 'Fields', value: selectedProductExportHeaders.map((header) => header.label).join(', ') }
      ]
    });
    setExportOpen(false);
    toast.show('Product export started as PDF', { type: 'success' });
  }

  async function onFileChange(e) {
    const f = e.target.files?.[0];
    if (!f) { setImagePreview(''); return; }
    try {
      const value = await readImageFileAsDataUrl(f);
      setImagePreview(value);
    } catch (err) {
      toast.show(String(err?.message || 'Failed to load image'), { type: 'error' });
      e.target.value = '';
      setImagePreview('');
    }
  }

  async function onVariantFileChange(index, file) {
    if (!file) {
      setVariants(prev => prev.map((row, idx) => idx === index ? { ...row, image: '' } : row));
      return;
    }
    try {
      const value = await readImageFileAsDataUrl(file);
      setVariants(prev => prev.map((row, idx) => idx === index ? { ...row, image: value } : row));
    } catch (err) {
      toast.show(String(err?.message || 'Failed to load variant image'), { type: 'error' });
    }
  }

  async function save() {
    if (saving) return;
    const errors = [];
    if (!name.trim()) errors.push('Product name is required');
    if (!sku.trim()) errors.push('SKU is required');
    if (!price || Number(price) <= 0) errors.push('Price is required and must be > 0');

    const resolvedPacks = productShape === 'quantity' ? resolvePackRows(packs) : { packs: [] };
    if (resolvedPacks.error) errors.push(resolvedPacks.error);
    const chosenOpeningPack = (resolvedPacks.packs || []).find((pack) => pack.name === initialStockUnit) || null;
    const chosenOpeningFactor = chosenOpeningPack ? Math.max(1, Math.floor(Number(chosenOpeningPack.quantity) || 1)) : 1;
    const chosenOpeningPieces = productShape === 'quantity' ? (Math.abs(Number(initialStock) || 0) * chosenOpeningFactor) : 0;

    if (productShape !== 'quantity') for (let i = 0; i < variants.length; i++) {
        const v = variants[i];
        const hasLabel = v.label && v.label.trim();
        const hasPrice = v.price !== '' && v.price != null;
        const hasWholesalePrice = v.wholesalePrice !== '' && v.wholesalePrice != null;
        const hasWarehousePrice = v.warehousePrice !== '' && v.warehousePrice != null;
        const hasAgentPrice = v.agentPrice !== '' && v.agentPrice != null;
        const hasCostPrice = v.costPrice !== '' && v.costPrice != null;
        const isEmpty = !hasLabel && !v.sku && !v.image && !hasPrice && !hasWholesalePrice && !hasWarehousePrice && !hasAgentPrice && !hasCostPrice;
        if (isEmpty) continue;
        if (!hasLabel) errors.push(`Variant #${i+1}: Label is required (e.g. Size/Color)`);
    }

    const pricingValidationMessage = getProductPricingValidationMessage({
      price,
      wholesalePrice,
      warehousePrice,
      agentPrice,
      costPrice,
      variants: productShape === 'quantity' ? [] : variants
    });
    if (pricingValidationMessage) errors.push(pricingValidationMessage);

    if (errors.length > 0) {
        toast.show(errors[0], { type: 'error' });
        return;
    }
    const variantQuantityTotal = (variants || []).reduce((sum, row) => sum + (Number(row?.quantity || 0) || 0), 0);
    const isAddSerializedWithManualQty = modalMode === 'add'
      && trackType === 'serialized'
      && (Number(initialStock || 0) > 0 || variantQuantityTotal > 0);
    if (modalMode === 'edit') {
        const originalForShelf = products.find(p => (p.id || p._id || p.sku) === editingId);
        const shelfOk = await confirmAdditionalShelf(name.trim() || originalForShelf?.name, originalForShelf?.shelfIds, shelfIds, shelves);
        if (!shelfOk) return;
    }

    if (isAddSerializedWithManualQty) {
        toast.show('Serialized products must be stocked with IMEI/serial units after saving', { type: 'error' });
        return;
    }

    if (modalMode === 'add') {
        if (!canAddProducts) { toast.show('Not authorized to add products', { type: 'error' }); return; }
        setSaving(true);
        let newId = '';
        let qty = 0;
        let createdOk = false;
        try {
            const cleanAttrs = (attrs || []).filter(a => a.key && a.value).map(a => ({ key: a.key.trim(), value: a.value.trim() }));
            const normalizedBaseTax = normalizeTaxConfig({
              taxRatePercent,
              taxAmount,
              wholesaleTaxRatePercent,
              wholesaleTaxAmount,
              warehouseTaxRatePercent,
              warehouseTaxAmount,
              agentTaxRatePercent,
              agentTaxAmount
            }, {
              retail: price,
              wholesale: wholesalePrice || price || 0,
              warehouse: warehousePrice || 0,
              agent: agentPrice || warehousePrice || wholesalePrice || price || 0
            });
            qty = chosenOpeningPieces;
            const branchStock = currentBranchId && qty > 0
              ? (currentInventoryType === 'warehouse'
                  ? { warehouseStockByBranch: { [currentBranchId]: qty } }
                  : currentInventoryType === 'wholesale'
                    ? { wholesaleStockByBranch: { [currentBranchId]: qty } }
                    : { stockByBranch: { [currentBranchId]: qty } })
              : {};
            const payload = {
                name: name.trim(),
                brand: brand.trim(),
                sku: sku.trim(),
                trackType,
                price: Number(price),
                retailPrice: Number(price),
                wholesalePrice: Number(wholesalePrice || price || 0),
                warehousePrice: Number(warehousePrice || 0),
                agentPrice: Number(agentPrice || warehousePrice || wholesalePrice || price || 0),
                ...normalizedBaseTax,
                costPrice: Number(costPrice) || 0,
                expiryDate: expiryDate ? new Date(expiryDate).toISOString() : null,
                category,
                shelfIds: normalizeShelfIds(shelfIds),
                lowStock: Number(lowStock) || 0,
                wholesaleLowStock: Number(wholesaleLowStock) || 0,
                warehouseLowStock: Number(warehouseLowStock) || 0,
                image: imagePreview || null,
                allowCredit,
                minimumCreditPercentage: Math.max(0, Number(minimumCreditPercentage) || 0),
                unitKind,
                unitValue: unitKind === 'volume' || unitKind === 'mass' || unitKind === 'length' ? Number(unitValue) || null : null,
                unitSymbol: unitKind === 'volume' || unitKind === 'mass' || unitKind === 'length' ? unitSymbol : '',
                sizeLabel: unitKind === 'size' ? sizeLabel.trim() : '',
                shoeSize: unitKind === 'shoe' ? shoeSize.trim() : '',
                attributes: cleanAttrs,
                baseUnitName: productShape === 'quantity' ? smallestUnitName : '',
                packs: productShape === 'quantity' ? (resolvedPacks.packs || []) : [],
                variants: productShape === 'quantity' ? [] : (variants || []).filter(v => v.label).map(v => {
                  const stockMaps = trackType === 'serialized'
                    ? buildVariantStockMaps(0, '', currentInventoryType)
                    : buildVariantStockMaps(v.quantity, currentBranchId, currentInventoryType);
                  const normalizedVariantTax = normalizeTaxConfig(v, {
                    retail: v.price !== '' ? v.price : price,
                    wholesale: v.wholesalePrice !== '' ? v.wholesalePrice : (wholesalePrice || price || 0),
                    warehouse: v.warehousePrice !== '' ? v.warehousePrice : (warehousePrice || 0),
                    agent: v.agentPrice !== '' ? v.agentPrice : (agentPrice || warehousePrice || wholesalePrice || price || 0)
                  });
                  return {
                    id: crypto.randomUUID(),
                    label: v.label.trim(),
                    sku: v.sku?.trim() || '',
                    image: v.image || '',
                    price: v.price !== '' ? Number(v.price) : undefined,
                    wholesalePrice: v.wholesalePrice !== '' ? Number(v.wholesalePrice) : undefined,
                    warehousePrice: v.warehousePrice !== '' ? Number(v.warehousePrice) : undefined,
                    agentPrice: v.agentPrice !== '' ? Number(v.agentPrice) : undefined,
                    ...normalizedVariantTax,
                    costPrice: v.costPrice !== '' ? Number(v.costPrice) : undefined,
                    stockByBranch: stockMaps.stockByBranch,
                    wholesaleStockByBranch: stockMaps.wholesaleStockByBranch,
                    warehouseStockByBranch: stockMaps.warehouseStockByBranch
                  };
                }),
                initialStock: qty,
                initialBranchId: currentBranchId,
                initialInventoryType: currentInventoryType,
                ...branchStock
            };

            if (!navigator.onLine && !offlineBackupAllowed) {
                toast.show('Offline: connect internet and try again.', { type: 'error' });
                return;
            }

            const action = dispatch(addProduct({ ...payload, offline: !navigator.onLine }));
            newId = action?.payload?.id || '';
            const barcode = action?.payload?.barcode;
            const serverPayload = { id: newId, barcode, ...payload };
            if (!navigator.onLine) {
                try {
                    await enqueueHttp({ collection: 'products', label: 'Product', path: '/api/products', method: 'POST', body: serverPayload });
                } catch {
                    if (newId) dispatch(removeProduct(newId));
                    toast.show('Failed to save offline', { type: 'error' });
                    return;
                }
            } else {
                try {
                    const created = await productsApi.create(serverPayload);
                    if (created && newId) {
                        dispatch(updateProduct({ id: newId, ...created, offline: false, syncPending: true }));
                        dispatch(mergeProducts([created]));
                    }
                } catch (e) {
                    if (newId) dispatch(removeProduct(newId));
                    if (e?.data?.code === 'TENANT_PRODUCT_LIMIT_REACHED') {
                      setLimitUpgradeContext(e.data);
                    }
                    toast.show(String(e?.message || 'Failed to add product'), { type: 'error' });
                    return;
                }
            }
            createdOk = true;
        } finally {
            setSaving(false);
        }

        if (!createdOk) return;

        closeModal();
        toast.show(navigator.onLine ? 'Product added' : 'Saved offline. Will backup when online.', { type: 'success' });

        if (String(trackType || 'quantity') !== 'serialized' && newId && qty > 0) {
            dispatch(addAudit({
                actor: auth.user?.name || 'unknown',
                actionType: 'stock_set_initial',
                details: { product: name.trim(), quantity: qty, branchId: currentBranchId },
                branchId: currentBranchId,
                offline: !navigator.onLine
            }));
        }
        
        dispatch(addAudit({
            actor: auth.user?.name || 'unknown',
            actionType: 'product_add',
            details: { name: name.trim(), sku: sku.trim(), price: Number(price) },
            branchId: currentBranchId,
            offline: !navigator.onLine
        }));

    } else if (modalMode === 'edit') {
        if (!canEditProducts) { toast.show('Not authorized to edit products', { type: 'error' }); return; }
        if (!editingId) return;

        const original = products.find(p => (p.id || p._id || p.sku) === editingId);
        let remark = '';
        if (original && Number(original.price) !== Number(price)) {
            remark = await promptDialog('Enter remark for price change');
            if (!remark || !remark.trim()) { toast.show('Remark is required when changing price', { type: 'error' }); return; }
        }
        setSaving(true);

        const cleanAttrs = (attrs || []).filter(a => a.key && a.value).map(a => ({ key: a.key.trim(), value: a.value.trim() }));
        const normalizedBaseTax = normalizeTaxConfig({
          taxRatePercent,
          taxAmount,
          wholesaleTaxRatePercent,
          wholesaleTaxAmount,
          warehouseTaxRatePercent,
          warehouseTaxAmount,
          agentTaxRatePercent,
          agentTaxAmount
        }, {
          retail: price,
          wholesale: wholesalePrice || price || 0,
          warehouse: warehousePrice || 0,
          agent: agentPrice || warehousePrice || wholesalePrice || price || 0
        });
        const nextIdByIdx = new Map();
        const variantsLocal = productShape === 'quantity' ? [] : (variants || []).filter(v => v.label).map((v, idx) => {
            const id = v.id || nextIdByIdx.get(idx) || crypto.randomUUID();
            nextIdByIdx.set(idx, id);
            const prev = original?.variants?.find(x => x.id === id);
            const normalizedVariantTax = normalizeTaxConfig(v, {
              retail: v.price !== '' ? v.price : price,
              wholesale: v.wholesalePrice !== '' ? v.wholesalePrice : (wholesalePrice || price || 0),
              warehouse: v.warehousePrice !== '' ? v.warehousePrice : (warehousePrice || 0),
              agent: v.agentPrice !== '' ? v.agentPrice : (agentPrice || warehousePrice || wholesalePrice || price || 0)
            });
            return {
              id,
              label: v.label.trim(),
              sku: v.sku?.trim() || '',
              image: v.image || '',
              price: v.price !== '' ? Number(v.price) : undefined,
              wholesalePrice: v.wholesalePrice !== '' ? Number(v.wholesalePrice) : undefined,
              warehousePrice: v.warehousePrice !== '' ? Number(v.warehousePrice) : undefined,
              agentPrice: v.agentPrice !== '' ? Number(v.agentPrice) : undefined,
              ...normalizedVariantTax,
              costPrice: v.costPrice !== '' ? Number(v.costPrice) : undefined,
              stockByBranch: prev?.stockByBranch || {},
              wholesaleStockByBranch: prev?.wholesaleStockByBranch || {},
              warehouseStockByBranch: prev?.warehouseStockByBranch || {}
            };
        });
        const variantsServer = variantsLocal.map(({ stockByBranch, wholesaleStockByBranch, warehouseStockByBranch, ...rest }) => rest);
        const updatedBaseLocal = {
            name: name.trim(),
            brand: brand.trim(),
            sku: sku.trim(),
            trackType,
            price: Number(price),
            retailPrice: Number(price),
            wholesalePrice: Number(wholesalePrice || price || 0),
            warehousePrice: Number(warehousePrice || 0),
            agentPrice: Number(agentPrice || warehousePrice || wholesalePrice || price || 0),
            ...normalizedBaseTax,
            costPrice: Number(costPrice) || 0,
            expiryDate: expiryDate ? new Date(expiryDate).toISOString() : null,
            category,
            shelfIds: normalizeShelfIds(shelfIds),
            lowStock: Number(lowStock) || 0,
            wholesaleLowStock: Number(wholesaleLowStock) || 0,
            warehouseLowStock: Number(warehouseLowStock) || 0,
            image: imagePreview || null,
            allowCredit,
            minimumCreditPercentage: Math.max(0, Number(minimumCreditPercentage) || 0),
            unitKind,
            unitValue: (unitKind === 'volume' || unitKind === 'mass' || unitKind === 'length') ? (Number(unitValue) || null) : null,
            unitSymbol: (unitKind === 'volume' || unitKind === 'mass' || unitKind === 'length') ? unitSymbol : '',
            sizeLabel: unitKind === 'size' ? sizeLabel.trim() : '',
            shoeSize: unitKind === 'shoe' ? shoeSize.trim() : '',
            attributes: cleanAttrs,
            baseUnitName: productShape === 'quantity' ? smallestUnitName : '',
            packs: productShape === 'quantity' ? (resolvedPacks.packs || []) : [],
            variants: variantsLocal
        };
        const sameImage = String(imagePreview || '') === String(original?.image || '');
        const updatedBaseServer = stripInventoryMapsForProductUpdate({
            ...updatedBaseLocal,
            image: sameImage ? undefined : (imagePreview || null),
            variants: variantsServer
        });

        const localId = original?.id || original?._id || editingId;
        const updated = { id: localId, ...updatedBaseLocal };
        
        const serverId = original?._id || original?.id || null;
        if (!navigator.onLine && !offlineBackupAllowed) {
            toast.show('Offline: connect internet and try again.', { type: 'error' });
            setSaving(false); return;
        }
        if (serverId) {
            if (!navigator.onLine) {
                dispatch(updateProduct({ ...updated, offline: true }));
                try {
                    await enqueueHttp({ collection: 'products', label: 'Product update', path: `/api/products/${encodeURIComponent(serverId)}`, method: 'PUT', body: stripInventoryMapsForProductUpdate({ id: original?.id, ...updatedBaseServer }) });
                } catch {
                    toast.show('Failed to save offline', { type: 'error' });
                    setSaving(false); return;
                }
            } else {
                try {
                    await productsApi.update(serverId, stripInventoryMapsForProductUpdate({ id: original?.id, ...updatedBaseServer }));
                    dispatch(updateProduct(updated));
                } catch (e) {
                    toast.show(String(e?.message || 'Failed to update product'), { type: 'error' });
                    setSaving(false); return;
                }
            }
        } else {
            dispatch(updateProduct({ ...updated, offline: !navigator.onLine }));
        }
        if (canEditStock && original && productShape === 'quantity') {
            const pid = original.id || original._id || editingId;
            const stockField = currentInventoryType === 'warehouse'
              ? 'warehouseStockByBranch'
              : currentInventoryType === 'wholesale'
                ? 'wholesaleStockByBranch'
                : 'stockByBranch';
            const prev = Number(original?.[stockField]?.[currentBranchId] || 0);
            const next = Number(editStockQty) || 0;
            if (prev !== next) {
                if (!navigator.onLine) {
                    if (!offlineBackupAllowed) {
                        toast.show('Offline: cannot save stock. Connect internet and try again.', { type: 'error' });
                        setSaving(false); return;
                    }
                    dispatch(setStock({ productId: pid, branchId: currentBranchId, quantity: next, inventoryType: currentInventoryType, syncPending: true }));
                    try {
                        await enqueueHttp({ collection: 'audits', label: 'Stock set', path: '/api/stock/set', method: 'POST', body: { productId: original._id || original.id || pid, branchId: currentBranchId, quantity: next, actor: auth.user?.name || 'unknown', inventoryType: currentInventoryType } });
                    } catch {
                        dispatch(setStock({ productId: pid, branchId: currentBranchId, quantity: prev, inventoryType: currentInventoryType, syncPending: false }));
                        toast.show('Failed to save offline', { type: 'error' });
                        setSaving(false); return;
                    }
                } else {
                    dispatch(setStock({ productId: pid, branchId: currentBranchId, quantity: next, inventoryType: currentInventoryType, syncPending: true }));
                    stockApi.setStock({
                        productId: original._id || original.id || pid,
                        branchId: currentBranchId,
                        quantity: next,
                        actor: auth.user?.name || 'unknown',
                        inventoryType: currentInventoryType
                    }).then(() => {
                        void refreshAffectedProducts(dispatch, [pid]);
                    }).catch(() => {
                        dispatch(setStock({ productId: pid, branchId: currentBranchId, quantity: prev, inventoryType: currentInventoryType, syncPending: false }));
                        toast.show('Failed to save stock. Check your permission or connection.', { type: 'error' });
                    });
                }
            }
        }

        const changed = {};
        if (original) {
            if (original.name !== name.trim()) changed.name = { from: original.name, to: name.trim() };
            if ((getProductBrand(original) || '') !== brand.trim()) changed.brand = { from: getProductBrand(original) || '', to: brand.trim() };
            if (original.sku !== sku.trim()) changed.sku = { from: original.sku, to: sku.trim() };
            if (Number(original.price) !== Number(price)) changed.price = { from: Number(original.price), to: Number(price) };
            if (Number(original.wholesalePrice || original.price || 0) !== (Number(wholesalePrice || price) || 0)) changed.wholesalePrice = { from: Number(original.wholesalePrice || original.price || 0), to: Number(wholesalePrice || price) || 0 };
            if (Number(original.warehousePrice || 0) !== (Number(warehousePrice || 0) || 0)) changed.warehousePrice = { from: Number(original.warehousePrice || 0), to: Number(warehousePrice || 0) || 0 };
            if (Number(original.agentPrice || original.price || 0) !== (Number(agentPrice || warehousePrice || wholesalePrice || price) || 0)) changed.agentPrice = { from: Number(original.agentPrice || original.price || 0), to: Number(agentPrice || warehousePrice || wholesalePrice || price) || 0 };
            if ((original.category || '') !== category) changed.category = { from: original.category || '', to: category };
            if ((original.lowStock || 0) !== Number(lowStock)) changed.lowStock = { from: original.lowStock || 0, to: Number(lowStock) };
            if ((original.wholesaleLowStock ?? original.lowStock ?? 0) !== Number(wholesaleLowStock)) changed.wholesaleLowStock = { from: original.wholesaleLowStock ?? original.lowStock ?? 0, to: Number(wholesaleLowStock) };
            if ((original.warehouseLowStock ?? original.lowStock ?? 0) !== Number(warehouseLowStock)) changed.warehouseLowStock = { from: original.warehouseLowStock ?? original.lowStock ?? 0, to: Number(warehouseLowStock) };
            if (Number(original.costPrice || 0) !== (Number(costPrice) || 0)) changed.costPrice = { from: Number(original.costPrice || 0), to: Number(costPrice) || 0 };
            if ((original.allowCredit !== false) !== allowCredit) changed.allowCredit = { from: original.allowCredit !== false, to: allowCredit };
            if (Number(original.minimumCreditPercentage || 0) !== (Number(minimumCreditPercentage) || 0)) changed.minimumCreditPercentage = { from: Number(original.minimumCreditPercentage || 0), to: Number(minimumCreditPercentage) || 0 };
            const oldExp = original.expiryDate ? String(original.expiryDate).slice(0, 10) : '';
            if (oldExp !== (expiryDate || '')) changed.expiryDate = { from: oldExp, to: expiryDate || '' };
            if ((original.unitKind || 'none') !== unitKind) changed.unitKind = { from: original.unitKind || 'none', to: unitKind };
        }
        
        dispatch(addAudit({
            actor: auth.user?.name || 'unknown',
            actionType: 'product_update',
            details: { id: editingId, changed },
            remark,
            branchId: currentBranchId,
            offline: !navigator.onLine
        }));
        
        setSaving(false);
        closeModal();
        toast.show(navigator.onLine ? 'Product updated' : 'Saved offline. Will backup when online.', { type: 'success' });
    }
  }

  async function addCat() {
    const value = String(newCategory || '').trim();
    if (!value) return;
    if (categoryOptions.some(item => String(item).toLowerCase() === value.toLowerCase())) {
      setCategory(categoryOptions.find(item => String(item).toLowerCase() === value.toLowerCase()) || value);
      setNewCategory('');
      return;
    }
    const nextCategories = [...configuredCategories, value];
    dispatch(setAllSettings({ ...(settings || {}), categories: nextCategories }));
    setCategory(value);
    setNewCategory('');
    try {
      if (!navigator.onLine) {
        if (!offlineBackupAllowed) {
          toast.show('Offline: connect internet and try again.', { type: 'error' });
          return;
        }
        await enqueueHttp({ collection: 'settings', label: 'Category settings', path: '/api/settings', method: 'PUT', body: { categories: nextCategories } });
        toast.show('Category saved offline. Will backup when online.', { type: 'success' });
        return;
      }
      await settingsApi.save({ categories: nextCategories });
    } catch (e) {
      toast.show(String(e?.message || 'Failed to save category'), { type: 'error' });
    }
  }

  const unitSymbolOptions = useMemo(() => {
    if (unitKind === 'volume') return ['mL', 'L'];
    if (unitKind === 'mass') return ['mg', 'g', 'kg'];
    if (unitKind === 'length') return ['mm', 'cm', 'm', 'in'];
    return [];
  }, [unitKind]);

  const reorder = useMemo(() => {
    const fromTs = Date.now() - 14 * 24 * 3600 * 1000;
    const unitsByProduct = new Map();
    for (const s of sales) {
      const ts = new Date(s.created_at).getTime();
      if (ts < fromTs) continue;
      if (String(s.branchId || '') !== String(currentBranchId || '')) continue;
      for (const it of s.items || []) {
        const pid = String(it.productId || '');
        const qty = Number(it.qty) || 0;
        if (!pid || qty <= 0) continue;
        unitsByProduct.set(pid, (unitsByProduct.get(pid) || 0) + qty);
      }
    }
    const out = [];
    for (const p of products) {
      const cur = getBranchStock(p, currentBranchId, currentInventoryType);
      const avgDaily = (unitsByProduct.get(String(p.id)) || 0) / 14;
      const target = Math.ceil(avgDaily * Math.max(0, Number(leadDays) || 0) + (Number(p.lowStock) || 0));
      const suggest = Math.max(0, target - cur);
      const low = Number(p.lowStock) || 0;
      const daysCover = avgDaily > 0 ? Math.round((cur / avgDaily) * 10) / 10 : null;
      if (suggest > 0 || (low > 0 && cur <= low)) {
        out.push({ id: p.id, name: p.name, sku: p.sku, current: cur, lowStock: low, avgDaily: Math.round(avgDaily * 100) / 100, daysCover, suggest });
      }
    }
    return out.sort((a, b) => b.suggest - a.suggest).slice(0, 50);
  }, [products, sales, currentBranchId, currentInventoryType, leadDays, serializedCountVersion]);

  const expirySoon = useMemo(() => {
    const now = Date.now();
    const soonMs = 30 * 24 * 3600 * 1000;
    return products
      .filter(p => p.expiryDate)
      .map(p => ({ id: p.id, name: p.name, sku: p.sku, expiry: String(p.expiryDate).slice(0, 10), ts: new Date(p.expiryDate).getTime() }))
      .filter(x => x.ts >= now && x.ts <= now + soonMs)
      .sort((a, b) => a.ts - b.ts)
      .slice(0, 50);
  }, [products]);

  const productProfit = useMemo(() => {
    const fromTs = Date.now() - 30 * 24 * 3600 * 1000;
    const map = new Map();
    const productById = new Map(products.map((product) => [String(product.id || ''), product]));
    for (const s of sales) {
      const ts = new Date(s.created_at).getTime();
      if (ts < fromTs) continue;
      if (String(s.branchId || '') !== String(currentBranchId || '')) continue;
      for (const it of s.items || []) {
        const pid = String(it.productId || '');
        const variantId = String(it.variantId || '');
        const key = `${pid}:${variantId}`;
        if (!map.has(key)) map.set(key, { key, name: it.name || it.sku || '—', units: 0, revenue: 0, cost: 0, profit: 0, marginPct: 0 });
        const row = map.get(key);
        const qty = Number(it.qty) || 0;
        const price = Number(it.price) || 0;
        const product = productById.get(pid);
        const variant = Array.isArray(product?.variants)
          ? product.variants.find((entry) => String(entry.id || '') === variantId)
          : null;
        const fallbackCost = variant?.costPrice != null ? Number(variant.costPrice || 0) : Number(product?.costPrice || 0);
        const itemCost = it.costPrice != null ? Number(it.costPrice || 0) : fallbackCost;
        const unitCost = Number.isFinite(itemCost) ? itemCost : 0;
        row.units += qty;
        row.revenue += qty * price;
        row.cost += qty * unitCost;
        row.profit = row.revenue - row.cost;
        row.marginPct = row.revenue > 0 ? (row.profit / row.revenue) * 100 : 0;
      }
    }
    return Array.from(map.values()).sort((a, b) => b.profit - a.profit).slice(0, 20);
  }, [sales, products, currentBranchId]);

  return (
    <div className="page-shell">
      <div className="page-header">
        <div>
          <h1 style={{ margin: 0 }}>{t('Products')}</h1>
          <div className="page-subtitle-compact">{t('Manage catalog structure, pricing, stock signals, expiry, and profitability from one polished workspace.')}</div>
        </div>
        <div className="page-header-actions">
          <OfflineQueueIndicator collection="products" label={t('Products queued')} />
          <OfflineQueueIndicator collection="audits" label={t('Stock queued')} />
          <button className="btn" onClick={openExportModal} disabled={!canExportProducts || filteredCatalogProducts.length === 0}>
            <svg viewBox="0 0 24 24" fill="none"><path d="M12 3v12m0 0l-3-3m3 3l3-3" stroke="currentColor" strokeWidth="2"/><path d="M5 21h14" stroke="currentColor" strokeWidth="2"/></svg>
            {t('Export')}
          </button>
          {canAddProducts && (
            <button className="btn btn-primary" onClick={openAdd}>
              <svg viewBox="0 0 24 24" fill="none"><path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="2"/></svg>
              {t('Add Product')}
            </button>
          )}
        </div>
      </div>

      <div className="page-tabs">
        <button className={tab === 'catalog' ? 'btn btn-primary' : 'btn'} onClick={() => setTab('catalog')}>{t('Catalog')}</button>
        <button className={tab === 'reorder' ? 'btn btn-primary' : 'btn'} onClick={() => setTab('reorder')}>{t('Auto Reorder')}</button>
        <button className={tab === 'expiry' ? 'btn btn-primary' : 'btn'} onClick={() => setTab('expiry')}>{t('Expiry Alerts')}</button>
        <button className={tab === 'profitability' ? 'btn btn-primary' : 'btn'} onClick={() => setTab('profitability')}>{t('Profitability')}</button>
      </div>

      {exportOpen && (
        <Modal
          title={t('Export Products')}
          onClose={() => setExportOpen(false)}
          footer={(
            <>
              <button className="btn" onClick={() => setExportOpen(false)}>{t('Cancel')}</button>
              <button className="btn btn-primary" onClick={exportProductsCatalog}>{t('Export')}</button>
            </>
          )}
        >
          <div style={{ display: 'grid', gap: 14 }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 }}>
              <label>
                <div className="field-label">{t('Format')}</div>
                <select className="select" value={exportFormat} onChange={(e) => setExportFormat(e.target.value)}>
                  <option value="csv">CSV</option>
                  <option value="pdf">PDF</option>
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
                <strong>{t('Fields To Export')}</strong>
                <div style={{ display: 'inline-flex', gap: 6 }}>
                  <button type="button" className="btn" onClick={() => setExportFieldKeys(productExportHeaders.map((header) => header.key))}>{t('Select All')}</button>
                  <button type="button" className="btn" onClick={() => setExportFieldKeys([])}>{t('Clear')}</button>
                </div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10 }}>
                {productExportHeaders.map((header) => (
                  <label key={header.key} style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                    <input
                      type="checkbox"
                      checked={exportFieldKeys.includes(header.key)}
                      onChange={(e) => {
                        setExportFieldKeys((prev) => {
                          const set = new Set(prev);
                          if (e.target.checked) set.add(header.key);
                          else set.delete(header.key);
                          return productExportHeaders.map((item) => item.key).filter((key) => set.has(key));
                        });
                      }}
                    />
                    <span>{header.label}</span>
                  </label>
                ))}
              </div>
            </div>
            <div className="card" style={{ padding: 12, display: 'grid', gap: 6, background: '#f8fafc', boxShadow: 'none' }}>
              <div><strong>{t('Branch')}:</strong> {currentBranchLabel || t('Current Branch')}</div>
              <div><strong>{t('Category')}:</strong> {catalogCategory === 'all' ? t('All Categories') : catalogCategory}</div>
              <div><strong>{t('Rows To Export')}:</strong> {productExportRows.length}</div>
              <div><strong>{t('Selected Fields')}:</strong> {selectedProductExportHeaders.length}</div>
            </div>
          </div>
        </Modal>
      )}

      {tab === 'reorder' && (
        <div className="card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h2 className="section-title">{t('Auto Reorder Suggestions')}</h2>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className="section-note">{t('Lead days')}</span>
              <input className="input" type="number" min="0" max="60" value={leadDays} onChange={e => setLeadDays(Number(e.target.value))} style={{ width: 90 }} />
            </div>
          </div>
          <div className="section-note" style={{ marginBottom: 8 }}>{t('Based on last 14 days sales + low stock')} ({currentBranchLabel})</div>
          <table className="table">
            <thead>
              <tr>
                <th align="left">{t('Product')}</th>
                <th align="left">{t('SKU')}</th>
                <th align="left">{t('Current')}</th>
                <th align="left">{t('Low')}</th>
                <th align="left">{t('Avg/day')}</th>
                <th align="left">{t('Days cover')}</th>
                <th align="left">{t('Suggest')}</th>
              </tr>
            </thead>
            <tbody>
              {reorder.map(r => (
                <tr key={r.id}>
                  <td>{r.name}</td>
                  <td>{r.sku}</td>
                  <td>{r.current}</td>
                  <td>{r.lowStock}</td>
                  <td>{r.avgDaily}</td>
                  <td>{r.daysCover == null ? '—' : r.daysCover}</td>
                  <td style={{ fontWeight: 700 }}>{r.suggest}</td>
                </tr>
              ))}
              {reorder.length === 0 && <tr><td colSpan="7" style={{ padding: 12, color: '#64748b' }}>{t('No reorder suggestions')}</td></tr>}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'expiry' && (
        <div className="card">
          <h2 className="section-title">{t('Expiry Alerts (30 days)')}</h2>
          <table className="table">
            <thead>
              <tr>
                <th align="left">{t('Product')}</th>
                <th align="left">{t('SKU')}</th>
                <th align="left">{t('Expiry')}</th>
              </tr>
            </thead>
            <tbody>
              {expirySoon.map(x => (
                <tr key={x.id}>
                  <td>{x.name}</td>
                  <td>{x.sku}</td>
                  <td>{x.expiry}</td>
                </tr>
              ))}
              {expirySoon.length === 0 && <tr><td colSpan="3" style={{ padding: 12, color: '#64748b' }}>{t('No expiring products')}</td></tr>}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'profitability' && (
        <div className="card">
          <h2 className="section-title">{t('Product-level Profitability (Top 20)')}</h2>
          <div className="section-note" style={{ marginBottom: 8 }}>{t('Last 30 days. Profit requires cost price.')} ({currentBranchLabel})</div>
          <table className="table">
            <thead>
              <tr>
                <th align="left">{t('Product')}</th>
                <th align="left">{t('Units')}</th>
                <th align="left">{t('Revenue')}</th>
                <th align="left">{t('Profit')}</th>
                <th align="left">{t('Margin')}</th>
              </tr>
            </thead>
            <tbody>
              {productProfit.map(x => (
                <tr key={x.key}>
                  <td>{x.name}</td>
                  <td>{x.units}</td>
                  <td>{formatCurrency(x.revenue, settings)}</td>
                  <td>{formatCurrency(x.profit, settings)}</td>
                  <td>{`${Math.round((Number(x.marginPct) || 0) * 100) / 100}%`}</td>
                </tr>
              ))}
              {productProfit.length === 0 && <tr><td colSpan="5" style={{ padding: 12, color: '#64748b' }}>{t('No sales in range')}</td></tr>}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'catalog' && (
      <div className="card">
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 12, marginBottom: 12 }}>
          <div className="card stat-card"><div className="stat-label">{t('Total Products')}</div><div className="stat-value">{catalogSummary.total}</div></div>
          <div className="card stat-card"><div className="stat-label">{t('With Stock')}</div><div className="stat-value">{catalogSummary.withStock}</div></div>
          <div className="card stat-card"><div className="stat-label">{t('Serialized')}</div><div className="stat-value">{catalogSummary.serialized}</div></div>
          <div className="card stat-card"><div className="stat-label">{t('Without Stock')}</div><div className="stat-value">{catalogSummary.withoutStock}</div></div>
        </div>
        <h2 className="section-title">{t('Catalog')}</h2>
        <div style={{ display: 'grid', gridTemplateColumns: '1.4fr 1fr 1fr auto', gap: 12, marginBottom: 12 }}>
          <label>
            <div className="field-label">{t('Search')}</div>
            <input className="input" value={catalogQuery} onChange={(e) => setCatalogQuery(e.target.value)} placeholder={t('Name, brand, SKU, barcode, spec')} />
          </label>
          <label>
            <div className="field-label">{t('Category')}</div>
            <select className="select" value={catalogCategory} onChange={(e) => setCatalogCategory(e.target.value)}>
              <option value="all">{t('All Categories')}</option>
              {categoryOptions.map((item) => <option key={item} value={item}>{item}</option>)}
            </select>
          </label>
          <label>
            <div className="field-label">{t('Shelf')}</div>
            <select className="select" value={catalogShelf} onChange={(e) => setCatalogShelf(e.target.value)}>
              <option value="all">{t('All Shelves')}</option>
              <option value="unassigned">{t('Unassigned')}</option>
              {shelves.map((shelf) => <option key={shelf.id} value={shelf.id}>{shelf.name}{shelf.active === false ? ` (${t('Inactive')})` : ''}</option>)}
            </select>
          </label>
          {canEditProducts && (
            <button className="btn" type="button" onClick={() => { setBulkShelfIds([]); setBulkOpen(true); }} disabled={!selectedProductIds.length}>
              {t('Assign Shelf')} ({selectedProductIds.length})
            </button>
          )}
        </div>
        <div className="table-wrap">
        <table className="table products-catalog-table">
          <thead>
            <tr>
              <th align="left">
                <input
                  type="checkbox"
                  checked={pagedCatalogProducts.length > 0 && pagedCatalogProducts.every((product) => selectedProductIds.includes(String(product.id || product._id || product.sku)))}
                  onChange={(event) => {
                    const pageIds = pagedCatalogProducts.map((product) => String(product.id || product._id || product.sku));
                    setSelectedProductIds((prev) => event.target.checked ? Array.from(new Set([...prev, ...pageIds])) : prev.filter((id) => !pageIds.includes(id)));
                  }}
                />
              </th>
              <th align="left">{t('Image')}</th>
              <th align="left">{t('Name')}</th>
              <th align="left">{t('Brand')}</th>
              <th align="left">{t('SKU')}</th>
              <th align="left">{t('Spec')}</th>
              <th align="left">{t('Barcode')}</th>
              <th align="left">{t('Price')}</th>
              <th align="left">{t('Category')}</th>
              <th align="left">{t('Shelf')}</th>
              <th align="left">{t('Low')}</th>
              <th align="left">{t('Stock')} ({currentBranchLabel})</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {pagedCatalogProducts.map(p => (
              <tr key={p.id || p._id || p.sku}>
                <td>
                  <input
                    type="checkbox"
                    checked={selectedProductIds.includes(String(p.id || p._id || p.sku))}
                    onChange={(event) => {
                      const id = String(p.id || p._id || p.sku);
                      setSelectedProductIds((prev) => event.target.checked ? Array.from(new Set([...prev, id])) : prev.filter((item) => item !== id));
                    }}
                  />
                </td>
                <td>
                  {p.image ? <img src={p.image} alt={p.name} className="thumb" /> : <span style={{ color: '#94a3b8' }}>—</span>}
                </td>
                <td className="name-cell">{p.name}</td>
                <td>{getProductBrand(p) || '—'}</td>
                <td>{p.sku}</td>
                <td className="spec-cell"><span style={{ color: '#64748b' }}>{productSpec(p) || '—'}</span></td>
                <td>
                  {p.barcode ? (
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <code style={{ fontSize: 12, color: '#0f172a' }}>{p.barcode}</code>
                      <button className="btn btn-compact" onClick={() => copy(p.barcode)} title={t('Copy barcode')}>
                        <svg viewBox="0 0 24 24" fill="none"><path d="M9 9h11v11H9z" stroke="currentColor" strokeWidth="2"/><path d="M5 5h11v11" stroke="currentColor" strokeWidth="2"/></svg>
                        {t('Copy')}
                      </button>
                    </div>
                  ) : '-'}
                </td>
                <td className="price-cell">
                  {(() => {
                    const range = getDisplayPriceRange(p, primaryVisibleTier);
                    if (!range) return formatCurrency(getDisplayPrice(p, primaryVisibleTier), settings);
                    return range.isRange
                      ? `${formatCurrency(range.min, settings)} - ${formatCurrency(range.max, settings)}`
                      : formatCurrency(range.min, settings);
                  })()}
                </td>
                <td className="category-cell">{p.category || '-'}</td>
                <td>{shelfLabelText(p.shelfIds, shelves, t('Unassigned'))}</td>
                <td>{p.lowStock ?? 0}</td>
                <td>
                  {Array.isArray(p.variants) && p.variants.length > 0 ? (
                    <button className="btn btn-compact" onClick={() => {
                      setVariantModalProduct(p);
                    }}>{t('Variants')}</button>
                  ) : (
                  <input
                    className="input stock-input"
                    type="number"
                    min="0"
                    value={getDisplayStockValue(p, null, currentBranchId, currentInventoryType)}
                    onChange={e => {
                      if (String(p.trackType || 'quantity') === 'serialized') {
                        toast.show(t('Serialized stock changes only through IMEI or serial unit actions'), { type: 'warning' });
                        return;
                      }
                      if (!canEditStock) {
                        toast.show(t('Not authorized to edit stock'), { type: 'error' });
                        return;
                      }
                      const q = Number(e.target.value);
                      const pid = p.id || p._id || p.sku;
                      const prev = (currentInventoryType === 'warehouse' ? p.warehouseStockByBranch : currentInventoryType === 'wholesale' ? p.wholesaleStockByBranch : p.stockByBranch)?.[currentBranchId] || 0;
                      if (!navigator.onLine) {
                        if (!offlineBackupAllowed) {
                          toast.show(t('Offline: connect internet and try again.'), { type: 'error' });
                          return;
                        }
                        dispatch(setStock({ productId: pid, branchId: currentBranchId, quantity: q, inventoryType: currentInventoryType, syncPending: true }));
                        enqueueHttp({ collection: 'audits', label: 'Stock set', path: '/api/stock/set', method: 'POST', body: { productId: p.id || p._id || p.sku, branchId: currentBranchId, quantity: q, actor: auth.user?.name || 'unknown', inventoryType: currentInventoryType } })
                          .catch(() => {
                            dispatch(setStock({ productId: pid, branchId: currentBranchId, quantity: prev, inventoryType: currentInventoryType, syncPending: false }));
                            toast.show(t('Failed to save offline'), { type: 'error' });
                          });
                        return;
                      }
                      dispatch(setStock({ productId: pid, branchId: currentBranchId, quantity: q, inventoryType: currentInventoryType, syncPending: true }));
                      stockApi.setStock({
                        productId: p.id || p._id || p.sku,
                        branchId: currentBranchId,
                        quantity: q,
                        actor: auth.user?.name || 'unknown',
                        inventoryType: currentInventoryType
                      }).then(() => {
                        void refreshAffectedProducts(dispatch, [pid]);
                      }).catch(() => {
                        dispatch(setStock({ productId: pid, branchId: currentBranchId, quantity: prev, inventoryType: currentInventoryType, syncPending: false }));
                        toast.show(t('Failed to save stock. Check your permission or connection.'), { type: 'error' });
                      });
                    }}
                    disabled={!canEditStock || String(p.trackType || 'quantity') === 'serialized'}
                  />
                  )}
                </td>
                <td>
                  <div className="products-row-actions">
                  {canEditProducts && (
                  <button className="btn btn-compact" onClick={() => startEdit(p)}>
                    <svg viewBox="0 0 24 24" fill="none"><path d="M4 21h4l11-11-4-4L4 17v4z" stroke="currentColor" strokeWidth="2"/></svg>
                    {t('Edit')}
                  </button>
                  )}
                  {String(p.trackType || 'quantity') === 'serialized' && (
                  <button className="btn btn-compact" onClick={() => openSerializedManager(p)}>
                    {t('Units')}
                  </button>
                  )}
                  {(roleLower === 'admin' || roleLower === 'superadmin') && (
                  <button
                    className="btn btn-compact"
                    onClick={async () => {
                      const localKey = p.id || p._id || p.sku;
                      const serverKey = p._id || p.id;
                      const ok = await confirmDialog(`Remove product ${p.name || localKey}?`);
                      if (!ok) return;
                      const remark = await promptDialog('Enter remark for product deletion (required)');
                      if (!remark || !String(remark).trim()) {
                        toast.show(t('Remark is required before deleting a product'), { type: 'error' });
                        return;
                      }
                      (async () => {
                        if (!navigator.onLine) {
                          if (!offlineBackupAllowed) {
                            toast.show(t('Offline: connect internet and try again.'), { type: 'error' });
                            return;
                          }
                          dispatch(removeProduct(localKey));
                          try {
                            await enqueueHttp({ collection: 'products', label: 'Product delete', path: `/api/products/${encodeURIComponent(serverKey || localKey)}`, method: 'DELETE', body: { remark: String(remark).trim() } });
                            toast.show(t('Saved offline. Will backup when online.'), { type: 'success' });
                          } catch {
                            toast.show(t('Failed to save offline'), { type: 'error' });
                          }
                          return;
                        }
                        try {
                          if (serverKey) await productsApi.remove(serverKey, { remark: String(remark).trim() });
                          dispatch(removeProduct(localKey));
                        } catch (e) {
                          toast.show(String(e?.message || t('Failed to remove product on server')), { type: 'error' });
                        }
                      })();
                    }}
                  >
                    <svg viewBox="0 0 24 24" fill="none"><path d="M6 7h12M10 11v6M14 11v6M9 7l1-2h4l1 2M7 7l1 12h8l1-12" stroke="currentColor" strokeWidth="2"/></svg>
                    {t('Remove')}
                  </button>
                  )}
                  </div>
                </td>
              </tr>
            ))}
            {filteredCatalogProducts.length === 0 ? (
              <tr>
                <td colSpan="13" style={{ padding: 12, color: '#64748b' }}>{t('No products match the current search or filter.')}</td>
              </tr>
            ) : null}
          </tbody>
        </table>
        </div>
        <div className="sales-pagination">
          <div className="sales-row-actions">
            <button className="btn" type="button" onClick={() => setCatalogPage((page) => Math.max(1, page - 1))} disabled={catalogPage <= 1}>{t('Prev')}</button>
            <span className="sales-results-note">{t('Page')} {catalogPage} {t('of')} {catalogPageCount}</span>
            <button className="btn" type="button" onClick={() => setCatalogPage((page) => Math.min(catalogPageCount, page + 1))} disabled={catalogPage >= catalogPageCount}>{t('Next')}</button>
          </div>
          <label>
            <span className="field-label" style={{ marginBottom: 0, marginRight: 6 }}>{t('Rows')}</span>
            <select className="select" value={catalogPageSize} onChange={(e) => setCatalogPageSize(Number(e.target.value))}>
              <option value={25}>25</option>
              <option value={50}>50</option>
              <option value={100}>100</option>
            </select>
          </label>
        </div>
      </div>
      )}
      {variantModalProduct && (
        <Modal
          title={`${t('Variants')} • ${variantModalProduct.name}`}
          onClose={() => setVariantModalProduct(null)}
          footer={<button className="btn" onClick={() => setVariantModalProduct(null)}>{t('Close')}</button>}
        >
          <div style={{ display: 'grid', gap: 12 }}>
            <div className="section-note">
              {t('Update variant stock for the current branch only. Other products and other variants remain unchanged.')}
            </div>
            <div style={{ color: '#64748b', fontSize: 13 }}>
              {t('Branch')}: <strong>{currentBranchLabel}</strong>
            </div>
            <div style={{ display: 'grid', gap: 10 }}>
              {(variantModalProduct.variants || []).map((v) => (
                <div key={v.id} style={{ display: 'grid', gridTemplateColumns: '2fr 140px', gap: 12, alignItems: 'center' }}>
                  <div>
                    <strong>{v.label}</strong> <span style={{ color: '#64748b' }}>{v.sku || ''}</span>
                  </div>
                  <input
                    className="input"
                    type="number"
                    min="0"
                    value={getDisplayStockValue(variantModalProduct, v, currentBranchId, currentInventoryType)}
                    onChange={e => {
                      if (String(v.trackType || variantModalProduct.trackType || 'quantity') === 'serialized') {
                        toast.show(t('Serialized stock changes only through IMEI or serial unit actions'), { type: 'warning' });
                        return;
                      }
                      if (!canEditStock) {
                        toast.show(t('Not authorized to edit stock'), { type: 'error' });
                        return;
                      }
                      const q = Number(e.target.value);
                      const pid = variantModalProduct.id || variantModalProduct._id || variantModalProduct.sku;
                      const prev = (currentInventoryType === 'warehouse' ? v.warehouseStockByBranch : currentInventoryType === 'wholesale' ? v.wholesaleStockByBranch : v.stockByBranch)?.[currentBranchId] || 0;
                      if (!navigator.onLine) {
                        if (!offlineBackupAllowed) {
                          toast.show(t('Offline: connect internet and try again.'), { type: 'error' });
                          return;
                        }
                        dispatch(setStock({ productId: pid, variantId: v.id, branchId: currentBranchId, quantity: q, inventoryType: currentInventoryType, syncPending: true }));
                        enqueueHttp({ collection: 'audits', label: 'Variant stock set', path: '/api/stock/set', method: 'POST', body: { productId: pid, variantId: v.id, branchId: currentBranchId, quantity: q, actor: auth.user?.name || 'unknown', inventoryType: currentInventoryType } })
                          .then(() => {
                            setVariantModalProduct((current) => current ? {
                              ...current,
                              variants: (current.variants || []).map((item) => item.id === v.id ? {
                                ...item,
                                stockByBranch: currentInventoryType === 'retail' ? { ...(item.stockByBranch || {}), [currentBranchId]: q } : (item.stockByBranch || {}),
                                wholesaleStockByBranch: currentInventoryType === 'wholesale' ? { ...(item.wholesaleStockByBranch || {}), [currentBranchId]: q } : (item.wholesaleStockByBranch || {}),
                                warehouseStockByBranch: currentInventoryType === 'warehouse' ? { ...(item.warehouseStockByBranch || {}), [currentBranchId]: q } : (item.warehouseStockByBranch || {})
                              } : item)
                            } : current);
                          })
                          .catch(() => {
                            dispatch(setStock({ productId: pid, variantId: v.id, branchId: currentBranchId, quantity: prev, inventoryType: currentInventoryType, syncPending: false }));
                            toast.show(t('Failed to save offline'), { type: 'error' });
                          });
                        return;
                      }
                      dispatch(setStock({ productId: pid, variantId: v.id, branchId: currentBranchId, quantity: q, inventoryType: currentInventoryType, syncPending: true }));
                      stockApi.setStock({
                        productId: pid,
                        variantId: v.id,
                        branchId: currentBranchId,
                        quantity: q,
                        actor: auth.user?.name || 'unknown',
                        inventoryType: currentInventoryType
                      }).then(() => {
                        setVariantModalProduct((current) => current ? {
                          ...current,
                          variants: (current.variants || []).map((item) => item.id === v.id ? {
                            ...item,
                            stockByBranch: currentInventoryType === 'retail' ? { ...(item.stockByBranch || {}), [currentBranchId]: q } : (item.stockByBranch || {}),
                            wholesaleStockByBranch: currentInventoryType === 'wholesale' ? { ...(item.wholesaleStockByBranch || {}), [currentBranchId]: q } : (item.wholesaleStockByBranch || {}),
                            warehouseStockByBranch: currentInventoryType === 'warehouse' ? { ...(item.warehouseStockByBranch || {}), [currentBranchId]: q } : (item.warehouseStockByBranch || {})
                          } : item)
                        } : current);
                        void refreshAffectedProducts(dispatch, [pid]);
                      }).catch(() => {
                        dispatch(setStock({ productId: pid, variantId: v.id, branchId: currentBranchId, quantity: prev, inventoryType: currentInventoryType, syncPending: false }));
                        toast.show(t('Failed to save variant stock. Check your permission or connection.'), { type: 'error' });
                      });
                    }}
                    disabled={!canEditStock || String(v.trackType || variantModalProduct.trackType || 'quantity') === 'serialized'}
                  />
                </div>
              ))}
            </div>
          </div>
        </Modal>
      )}

      {modalMode !== 'none' && (
        <Modal
          title={modalMode === 'add' ? t('Add Product') : t('Edit Product')}
          onClose={() => { if (!saving) closeModal(); }}
          panelStyle={{ width: 'min(960px, 96vw)', maxWidth: '960px' }}
          bodyStyle={{ overflow: 'auto', maxHeight: 'calc(100vh - 220px)' }}
          footer={
            <>
              <button className="btn" onClick={closeModal} disabled={saving}>{t('Cancel')}</button>
              <button className="btn btn-primary" onClick={save} disabled={saving}>
                {saving ? t('Saving…') : (modalMode === 'add' ? t('Add Product') : t('Save Changes'))}
              </button>
            </>
          }
        >
          <div style={{ display: 'grid', gap: 16 }}>
            <section className="product-form-section">
              <div className="product-form-title">{t('How is this product stocked?')}</div>
              <div className="product-shape-grid">
                <button type="button" className={productShape === 'quantity' ? 'product-shape-option active' : 'product-shape-option'} onClick={() => chooseProductShape('quantity')}>
                  <strong>{t('Quantity')}</strong>
                  <span>{t('Sold by count. Packs and cartons can be added.')}</span>
                </button>
                <button type="button" className={productShape === 'variants' ? 'product-shape-option active' : 'product-shape-option'} onClick={() => chooseProductShape('variants')}>
                  <strong>{t('Variants')}</strong>
                  <span>{t('Each size, color, or part has its own stock. Packs are off.')}</span>
                </button>
                <button type="button" className={productShape === 'serialized' ? 'product-shape-option active' : 'product-shape-option'} onClick={() => chooseProductShape('serialized')}>
                  <strong>{t('Serialized')}</strong>
                  <span>{t('Each unit has an IMEI or serial. Packs and opening quantity are off.')}</span>
                </button>
              </div>
            </section>
            <section className="product-form-section">
              <div className="product-form-title">{t('Opening stock')}</div>
              {productShape === 'quantity' ? (
                <div className="product-form-grid">
                  {modalMode === 'add' ? (
                    <>
                      {openingPacks.length > 0 && (
                        <div>
                          <label className="label">{t('Count opening stock as')}</label>
                          <select className="select" value={initialStockUnit} onChange={(e) => setInitialStockUnit(e.target.value)} style={{ display: 'block', width: '100%' }}>
                            <option value="">{t('Individual pieces')}</option>
                            {openingPacks.map((pack) => (
                              <option key={pack.name} value={pack.name}>{pack.name} ({pack.quantity} {smallestUnitName || t('pieces')})</option>
                            ))}
                          </select>
                        </div>
                      )}
                      <div>
                        <label className="label">{openingPack ? `${t('How many')} ${openingPack.name}` : `${t('Initial Stock')} (${currentBranchLabel})`}</label>
                        <input className="input" type="number" min="0" value={initialStock} onChange={e => setInitialStock(Number(e.target.value))} style={{ display: 'block', width: '100%' }} />
                        {openingPack && Number(initialStock) > 0 ? (
                          <div style={{ marginTop: 4, color: '#0f172a', fontSize: 12, fontWeight: 700 }}>{Number(initialStock)} {openingPack.name} = {openingPieces} {smallestUnitName || t('pieces')}</div>
                        ) : (
                          <div style={{ marginTop: 4, color: '#64748b', fontSize: 12 }}>{openingPacks.length > 0 ? t('Enter the count in strips, packs, or cartons. The system turns that into the smallest unit.') : t('This number is the smallest unit. Add a strip, pack, or carton below if it arrives in a larger unit.')}</div>
                        )}
                      </div>
                    </>
                  ) : (
                    <div>
                      <label className="label">{t('Stock')} ({currentBranchLabel})</label>
                      <input className="input" type="number" min="0" value={editStockQty} onChange={e => setEditStockQty(Number(e.target.value))} style={{ display: 'block', width: '100%' }} disabled={!canEditStock} />
                      <div style={{ marginTop: 4, color: '#64748b', fontSize: 12 }}>
                        {editPackBreakdown ? `${t('Stored in pieces')}: ${editPackBreakdown}` : t('Stored in pieces.')}
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <div className="section-note">
                  {productShape === 'variants'
                    ? t('Stock is entered on each variant below. The product does not use packs or one opening quantity.')
                    : t('Stock is added later by IMEI or serial. Packs and an opening quantity do not apply.')}
                </div>
              )}
              <div className="product-form-grid">
                <div>
                  <label className="label">{t('Low Stock Alert')}</label>
                  <input className="input" type="number" min="0" value={lowStock} onChange={e => setLowStock(Number(e.target.value))} style={{ display: 'block', width: '100%' }} />
                </div>
                <div>
                  <label className="label">{t('Wholesale Low Stock Alert')}</label>
                  <input className="input" type="number" min="0" value={wholesaleLowStock} onChange={e => setWholesaleLowStock(Number(e.target.value))} style={{ display: 'block', width: '100%' }} />
                </div>
                <div>
                  <label className="label">{t('Warehouse Low Stock Alert')}</label>
                  <input className="input" type="number" min="0" value={warehouseLowStock} onChange={e => setWarehouseLowStock(Number(e.target.value))} style={{ display: 'block', width: '100%' }} />
                </div>
              </div>
            </section>
            <section className="product-form-section">
              <div className="product-form-title">{t('Product')}</div>
              <div className="product-form-grid">
                <div>
                    <label className="label">{t('Name')}</label>
                    <input className="input" placeholder={t('Name')} value={name} onChange={e => setName(e.target.value)} style={{ display: 'block', width: '100%' }} />
                </div>
                <div>
                    <label className="label">{t('Brand')}</label>
                    <input className="input" placeholder={t('Brand')} value={brand} onChange={e => setBrand(e.target.value)} style={{ display: 'block', width: '100%' }} />
                </div>
                <div>
                    <label className="label">{t('SKU')}</label>
                    <input className="input" placeholder={t('SKU')} value={sku} onChange={e => setSku(e.target.value)} style={{ display: 'block', width: '100%' }} />
                </div>
                <div>
                    <label className="label">{t('Category')}</label>
                    <select className="select" value={category} onChange={e => setCategory(e.target.value)} style={{ display: 'block', width: '100%' }}>
                        {categoryOptions.map(c => <option key={c} value={c}>{c}</option>)}
                    </select>
                </div>
                <div style={{ gridColumn: '1 / -1' }}>
                    <ShelfAssignField
                      shelves={shelves}
                      value={shelfIds}
                      onChange={setShelfIds}
                      onCreate={canEditProducts || canAddProducts ? createShelf : undefined}
                      label={t('Shelf / Storage Location')}
                      hint={t('Optional. Assigning a shelf does not change stock quantity.')}
                    />
                </div>
                <div>
                     <label className="label">{t('New Category')}</label>
                     <div style={{ display: 'flex', gap: 8 }}>
                        <input className="input" placeholder={t('New category')} value={newCategory} onChange={e => setNewCategory(e.target.value)} style={{ flex: 1 }} />
                        <button className="btn" type="button" onClick={addCat}>{t('Add')}</button>
                     </div>
                </div>
              </div>
            </section>
            <section className="product-form-section">
              <div className="product-form-title">{packsSupported ? t('Prices for one piece') : t('Prices')}</div>
              <div className="section-note">{packsSupported ? t('These prices are for one piece. A pack or carton can have its own selling price in Packs.') : t('Retail, wholesale, warehouse, and agent prices stay separate.')}</div>
              <div className="product-form-grid">
                {visiblePriceTiers.includes('retail') && (
                  <div>
                      <label className="label">{t('Retail Price')}</label>
                      <input className="input" placeholder={t('Retail selling price')} type="number" value={price} onChange={e => {
                        const nextPrice = e.target.value;
                        setPrice(nextPrice);
                        if (String(taxRatePercent || '').trim()) {
                          setTaxAmount(syncTaxFieldsFromPercent(taxRatePercent, nextPrice).taxAmount);
                        } else if (String(taxAmount || '').trim()) {
                          const synced = syncTaxFieldsFromAmount(taxAmount, nextPrice);
                          setTaxRatePercent(synced.taxRatePercent);
                          setTaxAmount(synced.taxAmount);
                        }
                      }} style={{ display: 'block', width: '100%', maxWidth: 220 }} />
                  </div>
                )}
                {visiblePriceTiers.includes('wholesale') && (
                  <div>
                      <label className="label">{t('Wholesale Price')}</label>
                      <input className="input" placeholder={t('Wholesale selling price')} type="number" value={wholesalePrice} onChange={e => {
                        const nextPrice = e.target.value;
                        setWholesalePrice(nextPrice);
                        if (String(wholesaleTaxRatePercent || '').trim()) {
                          setWholesaleTaxAmount(syncTaxFieldsFromPercent(wholesaleTaxRatePercent, nextPrice).taxAmount);
                        } else if (String(wholesaleTaxAmount || '').trim()) {
                          const synced = syncTaxFieldsFromAmount(wholesaleTaxAmount, nextPrice);
                          setWholesaleTaxRatePercent(synced.taxRatePercent);
                          setWholesaleTaxAmount(synced.taxAmount);
                        }
                      }}                       style={{ display: 'block', width: '100%' }} />
                  </div>
                )}
              <div>
                <label className="label">{t('Warehouse Price')}</label>
                <input className="input" placeholder={t('Warehouse selling price')} type="number" value={warehousePrice} onChange={e => {
                  const nextPrice = e.target.value;
                  setWarehousePrice(nextPrice);
                  if (String(warehouseTaxRatePercent || '').trim()) {
                    setWarehouseTaxAmount(syncTaxFieldsFromPercent(warehouseTaxRatePercent, nextPrice).taxAmount);
                  } else if (String(warehouseTaxAmount || '').trim()) {
                    const synced = syncTaxFieldsFromAmount(warehouseTaxAmount, nextPrice);
                    setWarehouseTaxRatePercent(synced.taxRatePercent);
                    setWarehouseTaxAmount(synced.taxAmount);
                  }
                }} style={{ display: 'block', width: '100%' }} />
              </div>
              {visiblePriceTiers.includes('agent') && (
                <div>
                  <label className="label">{t('Agent Price')}</label>
                  <input className="input" placeholder={t('Agent selling price')} type="number" value={agentPrice} onChange={e => {
                    const nextPrice = e.target.value;
                    setAgentPrice(nextPrice);
                    if (String(agentTaxRatePercent || '').trim()) {
                      setAgentTaxAmount(syncTaxFieldsFromPercent(agentTaxRatePercent, nextPrice).taxAmount);
                    } else if (String(agentTaxAmount || '').trim()) {
                      const synced = syncTaxFieldsFromAmount(agentTaxAmount, nextPrice);
                      setAgentTaxRatePercent(synced.taxRatePercent);
                      setAgentTaxAmount(synced.taxAmount);
                    }
                  }} style={{ display: 'block', width: '100%' }} />
                </div>
              )}
              <div>
                <label className="label">{t('Allow EasyBuy')}</label>
                <div style={{ display: 'flex', alignItems: 'center', minHeight: 42 }}>
                  <input type="checkbox" checked={allowCredit} onChange={e => setAllowCredit(e.target.checked)} />
                </div>
              </div>
              </div>
            </section>


            {packsSupported && (
            <section className="product-form-section">
              <div className="product-form-title">{t('Pack sizes')}</div>
              <div style={{ display: 'grid', gap: 8 }}>
                      <div className="section-note">
                        {t('Name the smallest unit, then name each larger one. A tablet can sit in a strip of 10, a strip in a pack, and a pack in a carton. Cotton can be a roll inside a pack. Use the names this shop uses. Stock is counted in the smallest unit, and a full pack stays whole until one unit is sold out of it.')}
                      </div>
                      <label>
                        <div className="label">{t('Smallest unit name')}</div>
                        <input className="input" placeholder={t('Tablet, roll, piece')} value={baseUnitName} onChange={e => setBaseUnitName(e.target.value)} />
                      </label>
                      {packs.map((row, idx) => {
                        const otherPacks = packs.filter((item, itemIndex) => itemIndex !== idx && String(item.name || '').trim());
                        const saved = (resolvePackRows(packs).packs || []).find((item) => item.name === String(row.name || '').trim());
                        const entered = Number(row.quantity || 0);
                        const piecePreview = row.containsName && saved ? saved.quantity : 0;
                        return (
                        <div key={idx} style={{ display: 'grid', gap: 6 }}>
                          <div style={{ display: 'grid', gridTemplateColumns: '1fr 170px 130px auto', gap: 8 }}>
                            <input className="input" placeholder={t('Name (e.g. Strip, Pack, Carton)')} value={row.name} onChange={e => {
                              const v = e.target.value;
                              setPacks(prev => prev.map((r, i) => i === idx ? { ...r, name: v } : r));
                            }} />
                            <select className="select" value={row.containsName || ''} onChange={e => {
                              const v = e.target.value;
                              setPacks(prev => prev.map((r, i) => i === idx ? { ...r, containsName: v } : r));
                            }}>
                              <option value="">{smallestUnitName || t('Pieces')}</option>
                              {otherPacks.map((item) => (
                                <option key={item.name} value={item.name}>{t('Made of')} {item.name}</option>
                              ))}
                            </select>
                            <input className="input" type="number" min="1" placeholder={row.containsName ? t('How many') : t('Pieces inside')} value={row.quantity} onChange={e => {
                              const v = e.target.value;
                              setPacks(prev => prev.map((r, i) => i === idx ? { ...r, quantity: v } : r));
                            }} />
                            <button className="btn" onClick={() => setPacks(prev => prev.filter((_, i) => i !== idx))}>{t('Remove')}</button>
                          </div>
                          <div style={{ display: 'grid', gridTemplateColumns: '180px 1fr', gap: 8, alignItems: 'center' }}>
                            <input className="input" type="number" min="0" step="0.01" placeholder={t('Selling price')} value={row.price || ''} onChange={e => {
                              const v = e.target.value;
                              setPacks(prev => prev.map((r, i) => i === idx ? { ...r, price: v } : r));
                            }} />
                            <div style={{ color: '#334155', fontSize: 12, fontWeight: 700 }}>
                              {piecePreview > 0 ? `${entered} ${row.containsName} = ${piecePreview} ${smallestUnitName || t('pieces')}. ` : ''}
                              {Number(row.price) > 0
                                ? t('This price is charged for one full pack. Stock still removes every piece inside it.')
                                : t('Leave the price empty to charge the piece price times the pieces inside.')}
                            </div>
                          </div>
                        </div>
                        );
                      })}
                      <button className="btn" onClick={() => setPacks(prev => [...prev, { name: '', quantity: '', containsName: '', price: '' }])}>{t('Add Pack')}</button>
              </div>
            </section>
            )}

            {productShape !== 'quantity' && (
            <section className="product-form-section">
              <div className="product-form-title">{t('Variants')}</div>
              <div className="section-note">
                {productShape === 'serialized'
                  ? t('Each option can have its own price. Stock is added by IMEI or serial, so packs and a shared opening quantity stay off.')
                  : t('Each size, color, or part has its own price and quantity. Packs stay off so stock is not counted twice.')}
              </div>
              <div style={{ display: 'grid', gap: 8 }}>
                      {variants.map((row, idx) => (
                            <div key={idx} className="variant-card" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 8, alignItems: 'start' }}>
                              <div style={{ display: 'grid', gap: 6 }}>
                                {row.image ? (
                                  <img src={row.image} alt={row.label || `variant-${idx + 1}`} style={{ width: 88, height: 88, objectFit: 'cover', borderRadius: 10, border: '1px solid #334155' }} />
                                ) : (
                                  <div className="thumb-placeholder" style={{ width: 88, height: 88, fontSize: 10 }}>---</div>
                                )}
                                <input type="file" accept="image/*" onChange={e => { void onVariantFileChange(idx, e.target.files?.[0] || null); }} style={{ width: '100%' }} />
                                {row.image ? (
                                  <button className="btn" type="button" onClick={() => setVariants(prev => prev.map((r, i) => i === idx ? { ...r, image: '' } : r))}>
                                    {t('Clear')}
                                  </button>
                                ) : null}
                              </div>
                              <input className="input" placeholder={t('Label (e.g. Red / XL / 1L)')} value={row.label} onChange={e => {
                                const v = e.target.value;
                                setVariants(prev => prev.map((r, i) => i === idx ? { ...r, label: v } : r));
                              }} style={{ width: '100%' }} />
                              <input className="input" placeholder={t('SKU (e.g. SKU-RED)')} value={row.sku} onChange={e => {
                                const v = e.target.value;
                                setVariants(prev => prev.map((r, i) => i === idx ? { ...r, sku: v } : r));
                              }} style={{ width: '100%' }} />
                              <input className="input" type="number" placeholder={t('Price (e.g. 25.00)')} value={row.price} onChange={e => {
                                const v = e.target.value;
                                setVariants(prev => prev.map((r, i) => i === idx ? syncVariantTierTaxFromPrice(r, 'price', v) : r));
                              }} style={{ width: '100%' }} />
                              <input className="input" type="number" placeholder={t('Distribution price')} value={row.wholesalePrice} onChange={e => {
                                const v = e.target.value;
                                setVariants(prev => prev.map((r, i) => i === idx ? syncVariantTierTaxFromPrice(r, 'wholesalePrice', v) : r));
                              }} style={{ width: '100%' }} />
                              <input className="input" type="number" placeholder={t('Warehouse price')} value={row.warehousePrice} onChange={e => {
                                const v = e.target.value;
                                setVariants(prev => prev.map((r, i) => i === idx ? syncVariantTierTaxFromPrice(r, 'warehousePrice', v) : r));
                              }} style={{ width: '100%' }} />
                              <input className="input" type="number" placeholder={t('Agent price')} value={row.agentPrice} onChange={e => {
                                const v = e.target.value;
                                setVariants(prev => prev.map((r, i) => i === idx ? syncVariantTierTaxFromPrice(r, 'agentPrice', v) : r));
                              }} style={{ width: '100%' }} />
                              <input className="input" type="number" min="0" max="100" step="0.0001" placeholder={t('Tax %')} value={row.taxRatePercent} onChange={e => {
                                const v = e.target.value;
                                setVariants(prev => prev.map((r, i) => i === idx ? { ...r, ...syncScopedTaxFieldsFromPercent(v, r.price, 'price') } : r));
                              }} style={{ width: '100%' }} />
                              <input className="input" type="number" min="0" step="0.01" placeholder={t('Tax amount')} value={row.taxAmount} onChange={e => {
                                const v = e.target.value;
                                setVariants(prev => prev.map((r, i) => i === idx ? { ...r, ...syncScopedTaxFieldsFromAmount(v, r.price, 'price') } : r));
                              }} style={{ width: '100%' }} />
                              <input className="input" type="number" min="0" max="100" step="0.0001" placeholder={t('Distribution tax %')} value={row.wholesaleTaxRatePercent} onChange={e => {
                                const v = e.target.value;
                                setVariants(prev => prev.map((r, i) => i === idx ? { ...r, ...syncScopedTaxFieldsFromPercent(v, r.wholesalePrice || wholesalePrice || price, 'wholesalePrice') } : r));
                              }} style={{ width: '100%' }} />
                              <input className="input" type="number" min="0" step="0.01" placeholder={t('Distribution tax amount')} value={row.wholesaleTaxAmount} onChange={e => {
                                const v = e.target.value;
                                setVariants(prev => prev.map((r, i) => i === idx ? { ...r, ...syncScopedTaxFieldsFromAmount(v, r.wholesalePrice || wholesalePrice || price, 'wholesalePrice') } : r));
                              }} style={{ width: '100%' }} />
                              <input className="input" type="number" min="0" max="100" step="0.0001" placeholder={t('Warehouse tax %')} value={row.warehouseTaxRatePercent} onChange={e => {
                                const v = e.target.value;
                                setVariants(prev => prev.map((r, i) => i === idx ? { ...r, ...syncScopedTaxFieldsFromPercent(v, r.warehousePrice || warehousePrice, 'warehousePrice') } : r));
                              }} style={{ width: '100%' }} />
                              <input className="input" type="number" min="0" step="0.01" placeholder={t('Warehouse tax amount')} value={row.warehouseTaxAmount} onChange={e => {
                                const v = e.target.value;
                                setVariants(prev => prev.map((r, i) => i === idx ? { ...r, ...syncScopedTaxFieldsFromAmount(v, r.warehousePrice || warehousePrice, 'warehousePrice') } : r));
                              }} style={{ width: '100%' }} />
                              <input className="input" type="number" min="0" max="100" step="0.0001" placeholder={t('Agent tax %')} value={row.agentTaxRatePercent} onChange={e => {
                                const v = e.target.value;
                                setVariants(prev => prev.map((r, i) => i === idx ? { ...r, ...syncScopedTaxFieldsFromPercent(v, r.agentPrice || agentPrice || wholesalePrice || price, 'agentPrice') } : r));
                              }} style={{ width: '100%' }} />
                              <input className="input" type="number" min="0" step="0.01" placeholder={t('Agent tax amount')} value={row.agentTaxAmount} onChange={e => {
                                const v = e.target.value;
                                setVariants(prev => prev.map((r, i) => i === idx ? { ...r, ...syncScopedTaxFieldsFromAmount(v, r.agentPrice || agentPrice || wholesalePrice || price, 'agentPrice') } : r));
                              }} style={{ width: '100%' }} />
                              <input className="input" type="number" placeholder={t('Cost Price')} value={row.costPrice} onChange={e => {
                                const v = e.target.value;
                                setVariants(prev => prev.map((r, i) => i === idx ? { ...r, costPrice: v } : r));
                              }} style={{ width: '100%' }} />
                              <input className="input" type="number" min="0" placeholder={t(`Qty (${currentBranchLabel})`)} value={row.quantity} onChange={e => {
                                const v = e.target.value;
                                setVariants(prev => prev.map((r, i) => i === idx ? { ...r, quantity: v } : r));
                              }} disabled={trackType === 'serialized' || modalMode === 'edit'} style={{ width: '100%' }} />
                              <button className="btn" onClick={() => setVariants(prev => prev.filter((_, i) => i !== idx))} style={{ minWidth: 96 }}>{t('Remove')}</button>
                            </div>
                          ))}
                      {modalMode === 'edit' ? (
                        <div className="section-note">
                          {t('Variant quantities for existing products are managed separately from metadata save so other stock stays untouched.')}
                        </div>
                      ) : null}
                      <button className="btn" onClick={() => setVariants(prev => [...prev, createVariantDraft()])}>{t('Add Variant')}</button>
              </div>
            </section>
            )}

            <div>
              <button className="btn" onClick={() => setAdvancedOpen(v => !v)} style={{ width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span>{t('More Fields')}</span>
                <span style={{ display: 'inline-flex', width: 18, height: 18 }}>
                  {advancedOpen ? (
                    <svg viewBox="0 0 24 24" fill="none"><path d="M18 15l-6-6-6 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>
                  ) : (
                    <svg viewBox="0 0 24 24" fill="none"><path d="M6 9l6 6 6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>
                  )}
                </span>
              </button>
            </div>

            {advancedOpen && (
              <>
                <div className="dark-panel">
                  <button className="btn" onClick={() => setPricingOpen(v => !v)} style={{ width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span>{t('Pricing & Expiry')}</span>
                    <span style={{ display: 'inline-flex', width: 18, height: 18 }}>
                      {pricingOpen ? (
                        <svg viewBox="0 0 24 24" fill="none"><path d="M18 15l-6-6-6 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>
                      ) : (
                        <svg viewBox="0 0 24 24" fill="none"><path d="M6 9l6 6 6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>
                      )}
                    </span>
                  </button>
                  {pricingOpen && (
                    <div style={{ marginTop: 12, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                      <label>
                        <div className="label" style={{ color: '#cbd5e1' }}>{t('Retail Tax Percent')}</div>
                        <div className="section-note" style={{ marginTop: 4 }}>{t('Enter tax as a percentage of the retail selling price.')}</div>
                        <input className="input" type="number" min="0" max="100" step="0.0001" placeholder={t('e.g. 16')} value={taxRatePercent} onChange={e => {
                          const synced = syncTaxFieldsFromPercent(e.target.value, price);
                          setTaxRatePercent(synced.taxRatePercent);
                          setTaxAmount(synced.taxAmount);
                        }} />
                      </label>
                      <label>
                        <div className="label" style={{ color: '#cbd5e1' }}>{t('Retail Tax Amount')}</div>
                        <div className="section-note" style={{ marginTop: 4 }}>{t('Enter retail tax amount per unit. The percentage updates automatically from the retail selling price.')}</div>
                        <input className="input" type="number" min="0" step="0.01" placeholder={t('e.g. 4.80')} value={taxAmount} onChange={e => {
                          const synced = syncTaxFieldsFromAmount(e.target.value, price);
                          setTaxRatePercent(synced.taxRatePercent);
                          setTaxAmount(synced.taxAmount);
                        }} />
                      </label>
                      <label>
                        <div className="label" style={{ color: '#cbd5e1' }}>{t('Wholesale Tax Percent')}</div>
                        <div className="section-note" style={{ marginTop: 4 }}>{t('Tax percentage for the wholesale or distribution selling price.')}</div>
                        <input className="input" type="number" min="0" max="100" step="0.0001" placeholder={t('e.g. 10')} value={wholesaleTaxRatePercent} onChange={e => {
                          const synced = syncTaxFieldsFromPercent(e.target.value, wholesalePrice || price);
                          setWholesaleTaxRatePercent(synced.taxRatePercent);
                          setWholesaleTaxAmount(synced.taxAmount);
                        }} />
                      </label>
                      <label>
                        <div className="label" style={{ color: '#cbd5e1' }}>{t('Wholesale Tax Amount')}</div>
                        <div className="section-note" style={{ marginTop: 4 }}>{t('Tax amount per unit for the wholesale or distribution price.')}</div>
                        <input className="input" type="number" min="0" step="0.01" placeholder={t('e.g. 2.40')} value={wholesaleTaxAmount} onChange={e => {
                          const synced = syncTaxFieldsFromAmount(e.target.value, wholesalePrice || price);
                          setWholesaleTaxRatePercent(synced.taxRatePercent);
                          setWholesaleTaxAmount(synced.taxAmount);
                        }} />
                      </label>
                      <label>
                        <div className="label" style={{ color: '#cbd5e1' }}>{t('Warehouse Tax Percent')}</div>
                        <div className="section-note" style={{ marginTop: 4 }}>{t('Tax percentage for the warehouse selling price.')}</div>
                        <input className="input" type="number" min="0" max="100" step="0.0001" placeholder={t('e.g. 7.5')} value={warehouseTaxRatePercent} onChange={e => {
                          const synced = syncTaxFieldsFromPercent(e.target.value, warehousePrice);
                          setWarehouseTaxRatePercent(synced.taxRatePercent);
                          setWarehouseTaxAmount(synced.taxAmount);
                        }} />
                      </label>
                      <label>
                        <div className="label" style={{ color: '#cbd5e1' }}>{t('Warehouse Tax Amount')}</div>
                        <div className="section-note" style={{ marginTop: 4 }}>{t('Tax amount per unit for the warehouse price.')}</div>
                        <input className="input" type="number" min="0" step="0.01" placeholder={t('e.g. 1.75')} value={warehouseTaxAmount} onChange={e => {
                          const synced = syncTaxFieldsFromAmount(e.target.value, warehousePrice);
                          setWarehouseTaxRatePercent(synced.taxRatePercent);
                          setWarehouseTaxAmount(synced.taxAmount);
                        }} />
                      </label>
                      <label>
                        <div className="label" style={{ color: '#cbd5e1' }}>{t('Agent Tax Percent')}</div>
                        <div className="section-note" style={{ marginTop: 4 }}>{t('Tax percentage for the agent selling price.')}</div>
                        <input className="input" type="number" min="0" max="100" step="0.0001" placeholder={t('e.g. 5')} value={agentTaxRatePercent} onChange={e => {
                          const synced = syncTaxFieldsFromPercent(e.target.value, agentPrice || wholesalePrice || price);
                          setAgentTaxRatePercent(synced.taxRatePercent);
                          setAgentTaxAmount(synced.taxAmount);
                        }} />
                      </label>
                      <label>
                        <div className="label" style={{ color: '#cbd5e1' }}>{t('Agent Tax Amount')}</div>
                        <div className="section-note" style={{ marginTop: 4 }}>{t('Tax amount per unit for the agent price.')}</div>
                        <input className="input" type="number" min="0" step="0.01" placeholder={t('e.g. 1.20')} value={agentTaxAmount} onChange={e => {
                          const synced = syncTaxFieldsFromAmount(e.target.value, agentPrice || wholesalePrice || price);
                          setAgentTaxRatePercent(synced.taxRatePercent);
                          setAgentTaxAmount(synced.taxAmount);
                        }} />
                      </label>
                      <label>
                        <div className="label" style={{ color: '#cbd5e1' }}>{t('Cost Price (per unit)')}</div>
                        <div className="section-note" style={{ marginTop: 4 }}>{t('Cost of one smallest unit for stock that is already here. A later purchase, or a transfer from another shop, keeps its own cost and does not change this stock.')}</div>
                        <input className="input" type="number" min="0" step="0.01" placeholder={t('e.g. 10.00')} value={costPrice} onChange={e => setCostPrice(e.target.value)} />
                      </label>
                      <label>
                        <div className="label" style={{ color: '#cbd5e1' }}>{t('Expiry Date')}</div>
                        <div className="section-note" style={{ marginTop: 4 }}>{t('Use for products that expire (alerts and inventory planning).')}</div>
                        <input className="input" type="date" value={expiryDate} onChange={e => setExpiryDate(e.target.value)} />
                      </label>
                    </div>
                  )}
                </div>

                <div className="dark-panel">
                  <button className="btn" onClick={() => setCreditOpen(v => !v)} style={{ width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span>{t('EasyBuy Product Rules')}</span>
                    <span style={{ display: 'inline-flex', width: 18, height: 18 }}>
                      {creditOpen ? (
                        <svg viewBox="0 0 24 24" fill="none"><path d="M18 15l-6-6-6 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>
                      ) : (
                        <svg viewBox="0 0 24 24" fill="none"><path d="M6 9l6 6 6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>
                      )}
                    </span>
                  </button>
                  {creditOpen && (
                    <div style={{ marginTop: 12, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                      <label>
                        <div className="label" style={{ color: '#cbd5e1' }}>{t('Allow credit')}</div>
                        <select className="select" value={allowCredit ? 'yes' : 'no'} onChange={e => setAllowCredit(e.target.value === 'yes')}>
                          <option value="yes">{t('Yes')}</option>
                          <option value="no">{t('No')}</option>
                        </select>
                      </label>
                      <label>
                        <div className="label" style={{ color: '#cbd5e1' }}>{t('Minimum upfront %')}</div>
                        <input className="input" type="number" min="0" max="100" step="0.01" value={minimumCreditPercentage} onChange={e => setMinimumCreditPercentage(e.target.value)} />
                      </label>
                    </div>
                  )}
                </div>

                <div className="dark-panel">
                  <button className="btn" onClick={() => setUnitsOpen(v => !v)} style={{ width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span>{t('Units & Size')}</span>
                    <span style={{ display: 'inline-flex', width: 18, height: 18 }}>
                      {unitsOpen ? (
                        <svg viewBox="0 0 24 24" fill="none"><path d="M18 15l-6-6-6 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>
                      ) : (
                        <svg viewBox="0 0 24 24" fill="none"><path d="M6 9l6 6 6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>
                      )}
                    </span>
                  </button>
                  {unitsOpen && (
                    <div style={{ marginTop: 12, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                      <div className="section-note" style={{ gridColumn: '1 / span 2' }}>
                        {t('Use this when the same product needs a clear size/measurement shown in POS and invoices.')}
                      </div>
                      <label>
                        <div className="label" style={{ color: '#cbd5e1' }}>{t('Type')}</div>
                        <div className="section-note" style={{ marginTop: 4 }}>{t('Choose how to describe the product (e.g. volume for drinks, size for clothing).')}</div>
                        <select className="select" value={unitKind} onChange={e => setUnitKind(e.target.value)}>
                          <option value="none">{t('None')}</option>
                          <option value="volume">{t('Volume')}</option>
                          <option value="mass">{t('Mass')}</option>
                          <option value="length">{t('Length')}</option>
                          <option value="size">{t('Clothing Size')}</option>
                          <option value="shoe">{t('Shoe Size')}</option>
                        </select>
                      </label>
                      {(unitKind === 'volume' || unitKind === 'mass' || unitKind === 'length') && (
                        <>
                          <label>
                            <div className="label" style={{ color: '#cbd5e1' }}>{t('Value')}</div>
                            <div className="section-note" style={{ marginTop: 4 }}>{t('Example: 500 with Unit mL means "500mL".')}</div>
                            <input className="input" type="number" placeholder={t('e.g. 500')} value={unitValue} onChange={e => setUnitValue(e.target.value)} />
                          </label>
                          <label>
                            <div className="label" style={{ color: '#cbd5e1' }}>{t('Unit')}</div>
                            <select className="select" value={unitSymbol} onChange={e => setUnitSymbol(e.target.value)}>
                              <option value="">{t('Select')}</option>
                              {unitSymbolOptions.map(u => <option key={u} value={u}>{u}</option>)}
                            </select>
                          </label>
                        </>
                      )}
                      {unitKind === 'size' && (
                        <label style={{ gridColumn: '1 / span 2' }}>
                          <div className="label" style={{ color: '#cbd5e1' }}>{t('Size')}</div>
                          <div className="section-note" style={{ marginTop: 4 }}>{t('Use for clothing sizes (shown on receipts and sales reports).')}</div>
                          <input className="input" value={sizeLabel} onChange={e => setSizeLabel(e.target.value)} placeholder={t('e.g. Shirt: L, XL')} />
                        </label>
                      )}
                      {unitKind === 'shoe' && (
                        <label style={{ gridColumn: '1 / span 2' }}>
                          <div className="label" style={{ color: '#cbd5e1' }}>{t('Shoe Size')}</div>
                          <div className="section-note" style={{ marginTop: 4 }}>{t('Use when shoes have different sizes (EU/US).')}</div>
                          <input className="input" value={shoeSize} onChange={e => setShoeSize(e.target.value)} placeholder={t('e.g. Shoe EU 46 / US 9')} />
                        </label>
                      )}
                    </div>
                  )}
                </div>

                <div className="dark-panel">
                  <button className="btn" onClick={() => setAttrsOpen(v => !v)} style={{ width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span>{t('Attributes')}</span>
                    <span style={{ display: 'inline-flex', width: 18, height: 18 }}>
                      {attrsOpen ? (
                        <svg viewBox="0 0 24 24" fill="none"><path d="M18 15l-6-6-6 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>
                      ) : (
                        <svg viewBox="0 0 24 24" fill="none"><path d="M6 9l6 6 6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>
                      )}
                    </span>
                  </button>
                  {attrsOpen && (
                    <div style={{ marginTop: 12, display: 'grid', gap: 8 }}>
                      <div className="section-note">
                        {t('Use attributes for extra details like Brand, Color, Model, Material. Helps searching and reporting.')}
                      </div>
                      {attrs.map((row, idx) => (
                        <div key={idx} style={{ display: 'grid', gridTemplateColumns: '1fr 1fr auto', gap: 8 }}>
                          <input className="input" placeholder={t('Key (e.g. Brand)')} value={row.key} onChange={e => {
                            const v = e.target.value;
                            setAttrs(prev => prev.map((r, i) => i === idx ? { ...r, key: v } : r));
                          }} />
                          <input className="input" placeholder={t('Value (e.g. Nike)')} value={row.value} onChange={e => {
                            const v = e.target.value;
                            setAttrs(prev => prev.map((r, i) => i === idx ? { ...r, value: v } : r));
                          }} />
                          <button className="btn" onClick={() => setAttrs(prev => prev.filter((_, i) => i !== idx))}>{t('Remove')}</button>
                        </div>
                      ))}
                      <button className="btn" onClick={() => setAttrs(prev => [...prev, { key: '', value: '' }])}>{t('Add Attribute')}</button>
                    </div>
                  )}
                </div>

              </>
            )}

            <div>
                <label className="label">{t('Product Image')}</label>
                <input type="file" accept="image/*" onChange={onFileChange} />
                {imagePreview && <div style={{ marginTop: 8 }}><img src={imagePreview} alt={t('preview')} className="thumb" /></div>}
            </div>

          </div>
        </Modal>
      )}
      {serializedModalProduct && (
        <Modal
          title={`${t('Serialized Units')} • ${serializedModalProduct.name}`}
          onClose={() => { if (!loadingSerialized) setSerializedModalProduct(null); }}
          footer={(
            <>
              <button className="btn" onClick={() => setSerializedModalProduct(null)} disabled={loadingSerialized}>{t('Close')}</button>
              <button className="btn btn-primary" onClick={saveSerializedEntries} disabled={loadingSerialized || !serializedVariantReady || !canManageSerializedUnits}>
                {loadingSerialized ? t('Saving…') : t('Add Units')}
              </button>
            </>
          )}
        >
          <div style={{ display: 'grid', gap: 12 }}>
            <div className="section-note">
              {serializedVariantRequired
                ? t('Select the exact variant first so new IMEI or serial units update only that variant stock.')
                : t('Enter one IMEI or serial per line. You can also use IMEI,SerialNumber on the same line.')}
            </div>
            {!canManageSerializedUnits && (
              <div className="section-note">
                {t('You can view serialized units here, but adding new units requires product edit or stock receiving permission.')}
              </div>
            )}
            {serializedVariantRequired && (
              <label>
                <div className="field-label">{t('Variant')}</div>
                <select
                  className="select"
                  value={serializedVariantId}
                  onChange={async (e) => {
                    const value = String(e.target.value || '');
                    setSerializedVariantId(value);
                    setSerializedEntriesText('');
                    setSerializedScanInput('');
                    setSerializedQuery('');
                    setSerializedPage(1);
                    if (!serializedModalProduct) return;
                    try { await loadSerializedUnitsPage(serializedModalProduct, '', 1, serializedPageSize, value); } catch {}
                  }}
                >
                  <option value="">{t('Select Variant')}</option>
                  {serializedVariantOptions.map((variant) => (
                    <option key={variant.id} value={variant.id}>{variant.label}</option>
                  ))}
                </select>
              </label>
            )}
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button className={serializedBatchMode ? 'btn btn-primary' : 'btn'} onClick={() => { setSerializedBatchMode(v => !v); setTimeout(() => { try { serializedScanInputRef.current?.focus(); } catch {} }, 0); }} disabled={!serializedVariantReady}>
                {serializedBatchMode ? t('Batch Mode On') : t('Batch Mode Off')}
              </button>
              <button className="btn" onClick={() => setSerializedCameraOpen(true)} disabled={!serializedVariantReady}>
                {t('Camera Scan')}
              </button>
            </div>
            <input
              ref={serializedScanInputRef}
              className="input"
              autoFocus
              placeholder={t('Scan IMEI barcode or type and press Enter')}
              value={serializedScanInput}
              disabled={!serializedVariantReady}
              onChange={e => setSerializedScanInput(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  appendSerializedEntry(serializedScanInput);
                }
              }}
              style={{ color: '#111827', background: '#ffffff' }}
            />
            <textarea className="input" rows={8} value={serializedEntriesText} disabled={!serializedVariantReady} onChange={e => setSerializedEntriesText(e.target.value)} placeholder={'IMEI123456789\nSN-0001\nIMEI987654321,SN-0002'} style={{ color: '#111827', background: '#ffffff' }} />
            <input className="input" placeholder={serializedVariantRequired && !serializedVariantReady ? t('Select a variant to view existing units') : t('Search existing units')} value={serializedQuery} disabled={!serializedVariantReady} onChange={async e => {
              const value = e.target.value;
              setSerializedQuery(value);
              if (!serializedModalProduct) return;
              setSerializedPage(1);
              try { await loadSerializedUnitsPage(serializedModalProduct, value, 1, serializedPageSize, serializedVariantId); } catch {}
            }} style={{ color: '#111827', background: '#ffffff' }} />
            <div style={{ overflowX: 'auto', maxHeight: 360 }}>
              <table className="table">
                <thead>
                  <tr>
                    <th align="left">{t('IMEI')}</th>
                    <th align="left">{t('Serial')}</th>
                    <th align="left">{t('Status')}</th>
                  </tr>
                </thead>
                <tbody>
                  {serializedUnits.map(unit => (
                    <tr key={unit._id}>
                      <td style={{ color: '#111827' }}>{unit.imei || '—'}</td>
                      <td style={{ color: '#111827' }}>{unit.serialNumber || '—'}</td>
                      <td style={{ color: '#111827' }}>{unit.status}</td>
                    </tr>
                  ))}
                  {!loadingSerialized && !serializedVariantReady && <tr><td colSpan="3" style={{ padding: 12, color: '#64748b' }}>{t('Select a variant to add or view serialized units for this product')}</td></tr>}
                  {!loadingSerialized && serializedVariantReady && serializedUnits.length === 0 && <tr><td colSpan="3" style={{ padding: 12, color: '#64748b' }}>{t('No serialized units found for this branch')}</td></tr>}
                </tbody>
              </table>
            </div>
            <div className="pagination-row">
              <div className="pagination-controls">
                <button className="btn" onClick={() => { const next = Math.max(1, serializedPage - 1); setSerializedPage(next); loadSerializedUnitsPage(serializedModalProduct, serializedQuery, next, serializedPageSize, serializedVariantId); }} disabled={serializedPage <= 1 || loadingSerialized || !serializedVariantReady}>{t('Prev')}</button>
                <span className="table-meta" style={{ color: '#111827' }}>{t('Page')} {serializedPage} {t('of')} {Math.max(1, Math.ceil(serializedTotal / serializedPageSize))}</span>
                <button className="btn" onClick={() => { const next = Math.min(Math.max(1, Math.ceil(serializedTotal / serializedPageSize)), serializedPage + 1); setSerializedPage(next); loadSerializedUnitsPage(serializedModalProduct, serializedQuery, next, serializedPageSize, serializedVariantId); }} disabled={serializedPage >= Math.max(1, Math.ceil(serializedTotal / serializedPageSize)) || loadingSerialized || !serializedVariantReady}>{t('Next')}</button>
              </div>
              <label style={{ color: '#111827' }}>
                <span className="field-label" style={{ marginBottom: 0, marginRight: 6, color: '#111827' }}>{t('Rows')}</span>
                <select className="select" value={serializedPageSize} onChange={e => { const nextSize = Number(e.target.value); setSerializedPageSize(nextSize); setSerializedPage(1); loadSerializedUnitsPage(serializedModalProduct, serializedQuery, 1, nextSize, serializedVariantId); }} disabled={!serializedVariantReady} style={{ color: '#111827', background: '#ffffff' }}>
                  <option value={10}>10</option>
                  <option value={25}>25</option>
                  <option value={50}>50</option>
                  <option value={100}>100</option>
                </select>
              </label>
            </div>
          </div>
        </Modal>
      )}
      <TenantLimitUpgradeModal
        open={!!limitUpgradeContext}
        onClose={() => setLimitUpgradeContext(null)}
        context={limitUpgradeContext}
        resourceType="product"
        toast={toast}
      />
      {bulkOpen && (
        <Modal
          title={t('Assign Shelf')}
          onClose={() => setBulkOpen(false)}
          footer={(
            <>
              <button className="btn" type="button" onClick={() => setBulkOpen(false)}>{t('Cancel')}</button>
              <button className="btn" type="button" disabled={bulkSaving} onClick={() => applyBulkShelves('remove')}>{t('Remove Shelf')}</button>
              <button className="btn btn-primary" type="button" disabled={bulkSaving} onClick={() => applyBulkShelves('add')}>{bulkSaving ? t('Saving…') : t('Assign')}</button>
            </>
          )}
        >
          <div className="section-note" style={{ marginBottom: 12 }}>{t('Selected products')}: {selectedProductIds.length}. {t('Shelf assignment does not change stock quantities.')}</div>
          <ShelfAssignField
            shelves={shelves}
            value={bulkShelfIds}
            onChange={setBulkShelfIds}
            onCreate={createShelf}
            label={t('Shelf / Storage Location')}
            hint={t('If a product is already on another shelf, you will be asked to confirm before it is also placed here.')}
          />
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
    </div>
  );
}

export default ProductsPage;
