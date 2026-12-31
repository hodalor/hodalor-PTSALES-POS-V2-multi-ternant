import { resolveSerializedStockCount, sumSerializedStock } from '../api/productUnits';

export function normalizeBranchId(value) {
  return String(value || '').trim();
}

function serializedIdentity(entity) {
  const track = String(entity?.trackType || entity?.parentTrackType || '').trim().toLowerCase();
  if (track !== 'serialized') return null;
  const variantId = String(entity?.variantId || '').trim();
  const productId = String(entity?.productId || '').trim()
    || (variantId ? '' : String(entity?.id || entity?._id || '').trim());
  if (!productId) return null;
  return { productId, variantId };
}

export function getInventoryStockMap(entity, inventoryType = 'retail') {
  if (!entity || typeof entity !== 'object') return {};
  const kind = String(inventoryType || 'retail').toLowerCase();
  if (kind === 'warehouse') return entity.warehouseStockByBranch || {};
  if (kind === 'wholesale') return entity.wholesaleStockByBranch || {};
  return entity.stockByBranch || {};
}

export function getBranchStock(entity, branchId, inventoryType = 'retail') {
  const source = getInventoryStockMap(entity, inventoryType);
  const normalizedBranchId = normalizeBranchId(branchId);
  if (!normalizedBranchId) return 0;
  if (Object.prototype.hasOwnProperty.call(source, normalizedBranchId)) {
    return Number(source[normalizedBranchId] || 0);
  }
  const matchedKey = Object.keys(source).find((key) => normalizeBranchId(key) === normalizedBranchId);
  const numeric = Number(matchedKey ? (source[matchedKey] || 0) : 0);
  const identity = serializedIdentity(entity);
  if (!identity) return numeric;
  return resolveSerializedStockCount({
    productId: identity.productId,
    variantId: identity.variantId,
    branchId: normalizedBranchId,
    inventoryType,
    fallback: numeric
  });
}

export function getTotalStock(entity, inventoryType = 'retail') {
  const numeric = Object.values(getInventoryStockMap(entity, inventoryType)).reduce((sum, qty) => sum + (Number(qty) || 0), 0);
  const identity = serializedIdentity(entity);
  if (!identity) return numeric;
  const counted = sumSerializedStock({
    productId: identity.productId,
    variantId: identity.variantId,
    inventoryType
  });
  return counted == null ? numeric : counted;
}

const ALL_INVENTORY_TYPES = ['retail', 'wholesale', 'warehouse'];

export function getProductStockWithVariants(product, branchId = '', inventoryType = 'retail') {
  if (!product || typeof product !== 'object') return 0;
  const types = String(inventoryType || 'retail').toLowerCase() === 'all'
    ? ALL_INVENTORY_TYPES
    : [String(inventoryType || 'retail').toLowerCase()];
  const entities = [product, ...(Array.isArray(product.variants) ? product.variants : [])];
  const normalizedBranchId = normalizeBranchId(branchId);
  const allBranches = !normalizedBranchId || normalizedBranchId === 'all';
  let total = 0;
  for (const entity of entities) {
    for (const type of types) {
      if (allBranches) total += getTotalStock(entity, type);
      else total += getBranchStock(entity, normalizedBranchId, type);
    }
  }
  return total;
}

export function getProductStockAtBranch(product, {
  variantId = '',
  branchId = '',
  inventoryType = 'retail'
} = {}) {
  if (!product || !branchId) return 0;
  const variant = String(variantId || '') && Array.isArray(product.variants)
    ? product.variants.find((row) => String(row?.id || '') === String(variantId))
    : null;
  const entity = variant
    ? {
      ...variant,
      productId: product.id || product._id || product.productId,
      variantId: variant.id,
      trackType: variant.trackType || product.trackType
    }
    : product;
  return Math.max(0, Number(getBranchStock(entity, branchId, inventoryType) || 0));
}

export function getReservedLineQuantity(items = [], productId = '', variantId = '') {
  const pid = String(productId || '');
  const vid = String(variantId || '');
  if (!pid) return 0;
  return (Array.isArray(items) ? items : []).reduce((sum, item) => {
    if (String(item?.lineType || '') === 'combo' || String(item?.comboId || '').trim()) {
      const sets = Math.abs(Number(item?.qty ?? item?.quantity ?? 0));
      return sum + (Array.isArray(item?.components) ? item.components : []).reduce((inner, component) => {
        if (String(component?.productId || '') !== pid) return inner;
        if (String(component?.variantId || '') !== vid) return inner;
        return inner + (sets * Math.abs(Number(component?.qty || 0)));
      }, 0);
    }
    if (String(item?.productId || '') !== pid) return sum;
    if (String(item?.variantId || '') !== vid) return sum;
    const qty = Math.abs(Number(item?.qty ?? item?.quantity ?? item?.delta ?? 0));
    return sum + (Number.isFinite(qty) ? qty : 0);
  }, 0);
}

export function clampAvailableQuantity(value, available) {
  const max = Math.max(0, Number(available) || 0);
  const next = Math.floor(Number(value));
  if (!Number.isFinite(next)) return 0;
  return Math.min(max, Math.max(0, next));
}
