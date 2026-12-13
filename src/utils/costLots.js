import { getMapQty, getStockTarget } from './inventory.js';

function roundQty(value) {
  return Math.round(Number(value || 0) * 1000) / 1000;
}

function roundMoney(value) {
  return Math.round(Number(value || 0) * 10000) / 10000;
}

function fallbackCost(product, variantId = '') {
  const variants = Array.isArray(product?.variants) ? product.variants : [];
  const variant = variantId
    ? variants.find((row) => String(row?.id || '') === String(variantId))
    : null;
  const fromVariant = Number(variant?.costPrice);
  if (variant && Number.isFinite(fromVariant) && fromVariant >= 0) return roundMoney(fromVariant);
  const fromProduct = Number(product?.costPrice || 0);
  return Number.isFinite(fromProduct) && fromProduct >= 0 ? roundMoney(fromProduct) : 0;
}

function resolveUnitCost(product, variantId, unitCost) {
  const entered = Number(unitCost);
  if (Number.isFinite(entered) && entered > 0) return roundMoney(entered);
  return fallbackCost(product, variantId);
}

function lots(product) {
  if (!Array.isArray(product.costLots)) product.costLots = [];
  return product.costLots;
}

function touch(product) {
  if (typeof product?.markModified === 'function') product.markModified('costLots');
}

function samePlace(lot, { variantId = '', branchId = '', inventoryType = 'retail' }) {
  return String(lot?.variantId || '') === String(variantId || '')
    && String(lot?.branchId || '') === String(branchId || '')
    && String(lot?.inventoryType || 'retail') === String(inventoryType || 'retail');
}

function onHand(product, variantId, branchId, inventoryType) {
  const target = getStockTarget(product, variantId || '', inventoryType);
  if (!target) return 0;
  return Math.max(0, roundQty(getMapQty(target.container, branchId)));
}

function compact(product) {
  product.costLots = lots(product).filter((lot) => roundQty(lot?.qty) > 0);
  touch(product);
}

function seedGap(product, place, onHandQty) {
  const covered = lots(product)
    .filter((lot) => samePlace(lot, place) && roundQty(lot.qty) > 0)
    .reduce((sum, lot) => sum + roundQty(lot.qty), 0);
  const gap = roundQty(onHandQty - covered);
  if (gap <= 0) return;
  lots(product).push({
    variantId: String(place.variantId || ''),
    branchId: String(place.branchId || ''),
    inventoryType: String(place.inventoryType || 'retail'),
    qty: gap,
    unitCost: fallbackCost(product, place.variantId),
    source: 'opening',
    receivedAt: new Date(0)
  });
  touch(product);
}

function addLot(product, lot) {
  const rows = lots(product).filter((row) => samePlace(row, lot) && roundQty(row.qty) > 0);
  rows.sort((a, b) => new Date(a.receivedAt || 0) - new Date(b.receivedAt || 0));
  const newest = rows[rows.length - 1];
  if (newest && Math.abs(Number(newest.unitCost || 0) - Number(lot.unitCost || 0)) < 0.0001) {
    newest.qty = roundQty(Number(newest.qty || 0) + Number(lot.qty || 0));
    touch(product);
    return;
  }
  lots(product).push(lot);
  touch(product);
}

function takeFifo(product, place, qty) {
  let left = roundQty(qty);
  let total = 0;
  const rows = lots(product)
    .filter((lot) => samePlace(lot, place) && roundQty(lot.qty) > 0)
    .sort((a, b) => new Date(a.receivedAt || 0) - new Date(b.receivedAt || 0));
  const slices = [];
  for (const lot of rows) {
    if (left <= 0) break;
    const take = roundQty(Math.min(left, Number(lot.qty || 0)));
    if (take <= 0) continue;
    lot.qty = roundQty(Number(lot.qty || 0) - take);
    const unitCost = roundMoney(lot.unitCost || 0);
    total += take * unitCost;
    slices.push({
      qty: take,
      unitCost,
      receivedAt: lot.receivedAt || new Date(0)
    });
    left = roundQty(left - take);
  }
  if (left > 0) {
    const unitCost = fallbackCost(product, place.variantId);
    total += left * unitCost;
    slices.push({ qty: left, unitCost, receivedAt: new Date() });
  }
  compact(product);
  const taken = roundQty(qty);
  const totalCost = roundMoney(total);
  return {
    slices,
    totalCost,
    unitCost: taken > 0 ? roundMoney(totalCost / taken) : 0
  };
}

export function receiveCostLot(product, {
  variantId = '',
  branchId = '',
  inventoryType = 'retail',
  qty = 0,
  unitCost,
  source = 'purchase',
  onHandBefore
} = {}) {
  const amount = roundQty(qty);
  if (!(amount > 0) || !product) return { unitCost: 0, totalCost: 0 };
  const place = { variantId, branchId, inventoryType };
  const before = onHandBefore != null
    ? roundQty(onHandBefore)
    : Math.max(0, roundQty(onHand(product, variantId, branchId, inventoryType) - amount));
  seedGap(product, place, before);
  const cost = resolveUnitCost(product, variantId, unitCost);
  addLot(product, {
    variantId: String(variantId || ''),
    branchId: String(branchId || ''),
    inventoryType: String(inventoryType || 'retail'),
    qty: amount,
    unitCost: cost,
    source: String(source || 'purchase'),
    receivedAt: new Date()
  });
  return { unitCost: cost, totalCost: roundMoney(cost * amount) };
}

export function consumeCostLots(product, {
  variantId = '',
  branchId = '',
  inventoryType = 'retail',
  qty = 0,
  onHandBefore
} = {}) {
  const amount = roundQty(qty);
  if (!(amount > 0) || !product) return { unitCost: 0, totalCost: 0, slices: [] };
  const place = { variantId, branchId, inventoryType };
  const before = onHandBefore != null
    ? roundQty(onHandBefore)
    : roundQty(onHand(product, variantId, branchId, inventoryType) + amount);
  seedGap(product, place, before);
  return takeFifo(product, place, amount);
}

export function transferCostLots(product, {
  variantId = '',
  fromBranchId = '',
  toBranchId = '',
  fromInventoryType = 'retail',
  toInventoryType = 'retail',
  qty = 0,
  fromOnHandBefore,
  toOnHandBefore
} = {}) {
  const amount = roundQty(qty);
  if (!(amount > 0) || !product) return { unitCost: 0, totalCost: 0 };
  const fromPlace = { variantId, branchId: fromBranchId, inventoryType: fromInventoryType };
  const toPlace = { variantId, branchId: toBranchId, inventoryType: toInventoryType };
  const fromBefore = fromOnHandBefore != null
    ? roundQty(fromOnHandBefore)
    : roundQty(onHand(product, variantId, fromBranchId, fromInventoryType) + amount);
  seedGap(product, fromPlace, fromBefore);
  const moved = takeFifo(product, fromPlace, amount);
  const toBefore = toOnHandBefore != null
    ? roundQty(toOnHandBefore)
    : Math.max(0, roundQty(onHand(product, variantId, toBranchId, toInventoryType) - amount));
  seedGap(product, toPlace, toBefore);
  for (const slice of moved.slices) {
    addLot(product, {
      variantId: String(variantId || ''),
      branchId: String(toBranchId || ''),
      inventoryType: String(toInventoryType || 'retail'),
      qty: slice.qty,
      unitCost: slice.unitCost,
      source: 'transfer',
      receivedAt: slice.receivedAt || new Date(0)
    });
  }
  return { unitCost: moved.unitCost, totalCost: moved.totalCost };
}

export function applyCostDelta(product, {
  variantId = '',
  branchId = '',
  inventoryType = 'retail',
  delta = 0,
  unitCost,
  source = 'adjustment',
  onHandAfter
} = {}) {
  const change = roundQty(delta);
  if (!change || !product) return { unitCost: 0, totalCost: 0 };
  const after = onHandAfter != null
    ? roundQty(onHandAfter)
    : roundQty(onHand(product, variantId, branchId, inventoryType));
  const before = roundQty(after - change);
  if (change > 0) {
    return receiveCostLot(product, {
      variantId,
      branchId,
      inventoryType,
      qty: change,
      unitCost,
      source,
      onHandBefore: before
    });
  }
  return consumeCostLots(product, {
    variantId,
    branchId,
    inventoryType,
    qty: Math.abs(change),
    onHandBefore: before
  });
}
