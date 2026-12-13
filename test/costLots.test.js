import { describe, expect, it } from 'vitest';
import { applyCostDelta, consumeCostLots, receiveCostLot, transferCostLots } from '../src/utils/costLots.js';

function product(costPrice = 1) {
  return { costPrice, costLots: [], markModified() {} };
}

function qtyAt(productDoc, branchId, unitCost) {
  return productDoc.costLots
    .filter((lot) => lot.branchId === branchId && Math.abs(lot.unitCost - unitCost) < 0.0001)
    .reduce((sum, lot) => sum + lot.qty, 0);
}

describe('cost lots', () => {
  it('keeps old stock at the old cost when a new receipt arrives', () => {
    const item = product(1);
    receiveCostLot(item, { branchId: 'shop', qty: 100, unitCost: 1, source: 'opening', onHandBefore: 0 });
    receiveCostLot(item, { branchId: 'shop', qty: 40, unitCost: 1.5, source: 'purchase', onHandBefore: 100 });
    expect(qtyAt(item, 'shop', 1)).toBe(100);
    expect(qtyAt(item, 'shop', 1.5)).toBe(40);
    expect(item.costPrice).toBe(1);
  });

  it('sells the older cost first and leaves the new cost on the shelf', () => {
    const item = product(1);
    receiveCostLot(item, { branchId: 'shop', qty: 100, unitCost: 1, onHandBefore: 0 });
    receiveCostLot(item, { branchId: 'shop', qty: 40, unitCost: 1.5, onHandBefore: 100 });
    const sold = consumeCostLots(item, { branchId: 'shop', qty: 30, onHandBefore: 140 });
    expect(sold.unitCost).toBe(1);
    expect(qtyAt(item, 'shop', 1)).toBe(70);
    expect(qtyAt(item, 'shop', 1.5)).toBe(40);
  });

  it('moves a transfer at the cost of the stock that left', () => {
    const item = product(1);
    receiveCostLot(item, { branchId: 'a', qty: 100, unitCost: 1, onHandBefore: 0 });
    receiveCostLot(item, { branchId: 'a', qty: 40, unitCost: 1.5, onHandBefore: 100 });
    receiveCostLot(item, { branchId: 'b', qty: 10, unitCost: 2, onHandBefore: 0 });
    transferCostLots(item, {
      fromBranchId: 'a',
      toBranchId: 'b',
      qty: 20,
      fromOnHandBefore: 140,
      toOnHandBefore: 10
    });
    expect(qtyAt(item, 'a', 1)).toBe(80);
    expect(qtyAt(item, 'a', 1.5)).toBe(40);
    expect(qtyAt(item, 'b', 2)).toBe(10);
    expect(qtyAt(item, 'b', 1)).toBe(20);
  });

  it('does not reprice stock already on hand when the counted quantity goes up', () => {
    const item = product(1);
    receiveCostLot(item, { branchId: 'shop', qty: 10, unitCost: 1, onHandBefore: 0 });
    applyCostDelta(item, { branchId: 'shop', delta: 4, unitCost: 1.8, source: 'stock_count', onHandAfter: 14 });
    expect(qtyAt(item, 'shop', 1)).toBe(10);
    expect(qtyAt(item, 'shop', 1.8)).toBe(4);
  });
});
