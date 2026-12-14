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

export function costLotGroups(product, {
  branchId = '',
  inventoryType = 'retail',
  variantId = ''
} = {}) {
  const rows = (Array.isArray(product?.costLots) ? product.costLots : [])
    .map((lot) => ({
      qty: roundQty(lot?.qty),
      unitCost: Number(lot?.unitCost || 0),
      receivedAt: lot?.receivedAt || 0,
      branchId: String(lot?.branchId || ''),
      inventoryType: String(lot?.inventoryType || 'retail'),
      variantId: String(lot?.variantId || '')
    }))
    .filter((lot) => {
      if (lot.qty <= 0) return false;
      if (lot.variantId !== String(variantId || '')) return false;
      if (inventoryType && inventoryType !== 'all' && lot.inventoryType !== String(inventoryType)) return false;
      if (branchId && String(branchId) !== 'all' && lot.branchId !== String(branchId)) return false;
      return true;
    })
    .sort((a, b) => new Date(a.receivedAt) - new Date(b.receivedAt) || a.unitCost - b.unitCost);

  const groups = [];
  for (const lot of rows) {
    const last = groups[groups.length - 1];
    const sameCost = last && Math.abs(last.unitCost - lot.unitCost) < 0.0001
      && last.branchId === lot.branchId
      && last.inventoryType === lot.inventoryType;
    if (sameCost) {
      last.qty = roundQty(last.qty + lot.qty);
      continue;
    }
    groups.push({ ...lot });
  }
  return groups.map((group, index) => ({
    ...group,
    label: groups.length < 2
      ? 'On hand'
      : index === 0
        ? 'Older stock'
        : index === groups.length - 1
          ? 'Newer stock'
          : 'Next stock'
  }));
}
