function roundQty(value) {
  return Math.round(Number(value || 0) * 1000) / 1000;
}

export function stockCostValue(product, {
  branchId = '',
  inventoryType = 'retail',
  variantId = '',
  qty = 0,
  fallbackUnitCost = 0
} = {}) {
  const fallback = Number(fallbackUnitCost || product?.costPrice || 0) || 0;
  const stockQty = Math.max(0, Number(qty) || 0);
  const lots = (Array.isArray(product?.costLots) ? product.costLots : []).filter((lot) => {
    if (roundQty(lot?.qty) <= 0) return false;
    if (String(lot?.variantId || '') !== String(variantId || '')) return false;
    if (inventoryType && inventoryType !== 'all' && String(lot?.inventoryType || 'retail') !== String(inventoryType)) return false;
    if (branchId && String(branchId) !== 'all' && String(lot?.branchId || '') !== String(branchId)) return false;
    return true;
  });
  const lotQty = lots.reduce((sum, lot) => sum + Number(lot.qty || 0), 0);
  const lotValue = lots.reduce((sum, lot) => sum + (Number(lot.qty || 0) * Number(lot.unitCost || 0)), 0);
  const uncovered = Math.max(0, stockQty - lotQty);
  const value = lotValue + (uncovered * fallback);
  const costs = lots.map((lot) => Number(lot.unitCost || 0));
  if (uncovered > 0) costs.push(fallback);
  const usable = costs.filter((cost) => Number.isFinite(cost));
  const min = usable.length ? Math.min(...usable) : fallback;
  const max = usable.length ? Math.max(...usable) : fallback;
  return {
    value,
    min,
    max,
    mixed: usable.length > 1 && Math.abs(max - min) > 0.009,
    unitCost: stockQty > 0 ? value / stockQty : fallback
  };
}
