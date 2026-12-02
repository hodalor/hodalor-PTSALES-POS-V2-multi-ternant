import CreditSale from '../models/CreditSale.js';
import CreditRepayment from '../models/CreditRepayment.js';
import RefundRequest from '../models/RefundRequest.js';
import Sale from '../models/Sale.js';

function isMongoId(value) {
  return /^[a-f0-9]{24}$/i.test(String(value || '').trim());
}

function toNumber(value) {
  const num = Number(value || 0);
  return Number.isFinite(num) ? num : 0;
}

function toId(value) {
  return String(value || '').trim();
}

function toDate(value) {
  const dt = value instanceof Date ? value : new Date(value);
  return Number.isNaN(dt.getTime()) ? null : dt;
}

function normalizeActivityFilter(value) {
  return String(value || 'all').trim().toLowerCase();
}

function formatLocalDateKey(value) {
  const dt = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(dt.getTime())) return '';
  const year = dt.getFullYear();
  const month = String(dt.getMonth() + 1).padStart(2, '0');
  const day = String(dt.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function eventWithinRange(event, start, end) {
  const paidAt = toDate(event?.paidAt);
  if (!paidAt) return false;
  if (start && paidAt.getTime() < start.getTime()) return false;
  if (end && paidAt.getTime() > end.getTime()) return false;
  return true;
}

function getRefundEventDate(refund) {
  return toDate(refund?.approved_at || refund?.approvedAt || refund?.created_at || refund?.createdAt || null);
}

function getRefundAreaSaleType(refundArea = '') {
  const area = String(refundArea || '').trim().toLowerCase();
  if (area === 'warehouse') return 'warehouse';
  if (area === 'distribution' || area === 'wholesale') return 'wholesale';
  return 'retail';
}

function getRefundReturnedValue(refund, originalSale = null) {
  const requested = Math.abs(toNumber(refund?.requestedAmount));
  if (requested > 0) return requested;
  if (String(refund?.type || '').trim().toLowerCase() === 'full') {
    return Math.max(0, toNumber(originalSale?.total));
  }
  return 0;
}

function getRefundCashImpact(refund, originalSale = null) {
  const explicit = Math.abs(toNumber(refund?.cashRefundAmount));
  const settlementMode = String(refund?.settlementMode || '').trim().toLowerCase();
  if (explicit > 0 || ['cash_refund', 'credit_relief', 'mixed'].includes(settlementMode)) return explicit;
  const returnedValue = getRefundReturnedValue(refund, originalSale);
  if (!originalSale || !isCreditSaleRecord(originalSale)) return returnedValue;
  const collectedToDate = Math.max(0, toNumber(originalSale?.creditSale?.amount_paid ?? originalSale?.creditAmountPaidNow));
  const currentCreditTotal = Math.max(0, toNumber(originalSale?.creditSale?.total_amount ?? originalSale?.total));
  const revisedCreditTotal = Math.max(0, currentCreditTotal - Math.min(returnedValue, currentCreditTotal));
  return Math.max(0, collectedToDate - revisedCreditTotal);
}

function sortRepayments(rows = []) {
  return (Array.isArray(rows) ? rows : [])
    .slice()
    .sort((a, b) => {
      const aTs = toDate(a?.approvedAt || a?.createdAt || a?.updatedAt)?.getTime() || 0;
      const bTs = toDate(b?.approvedAt || b?.createdAt || b?.updatedAt)?.getTime() || 0;
      return aTs - bTs;
    });
}

function buildReceiptRepaymentHistory(repayments = []) {
  return sortRepayments(repayments).map((row) => ({
    repaymentId: toId(row?._id),
    amount: Math.max(0, toNumber(row?.amount)),
    paymentMethod: String(row?.paymentMethod || 'cash').trim().toLowerCase() || 'cash',
    remark: String(row?.remark || '').trim(),
    status: String(row?.status || '').trim().toLowerCase() || 'pending_director',
    initiatedAt: toDate(row?.createdAt),
    initiatedByName: String(row?.initiatedByName || '').trim(),
    initiatedByRole: String(row?.initiatedByRole || '').trim(),
    approvedAt: toDate(row?.approvedAt),
    approvedByName: String(row?.approvedByName || '').trim(),
    approvedByRole: String(row?.approvedByRole || '').trim(),
    rejectedAt: toDate(row?.rejectedAt)
  }));
}

export function isCreditSaleRecord(sale) {
  const creditMode = String(sale?.creditMode || '').trim().toLowerCase();
  return !!(
    toId(sale?.creditSaleId)
    || (creditMode && creditMode !== 'none' && creditMode !== 'non_credit')
    || toDate(sale?.creditDueDate)
    || toNumber(sale?.creditBalance) > 0
    || toNumber(sale?.creditAmountPaidNow) > 0
  );
}

export function getSaleActivityType(sale, creditSale = null) {
  const saleType = String(sale?.posType || sale?.inventoryType || 'retail').trim().toLowerCase();
  const creditMode = resolveCreditMode(sale, creditSale);
  if (creditMode === 'retail_easybuy') return 'retail_credit';
  if (creditMode === 'distribution_credit') {
    if (saleType === 'warehouse') return 'warehouse_credit';
    return 'wholesale_credit';
  }
  if (saleType === 'warehouse') return 'warehouse_sales';
  return saleType === 'wholesale' ? 'wholesale_sales' : 'retail_sales';
}

export function matchesActivityFilter(sale, activityFilter = 'all', creditSale = null) {
  const filter = normalizeActivityFilter(activityFilter);
  const activityType = getSaleActivityType(sale, creditSale);
  switch (filter) {
    case 'all_sales':
      return activityType === 'retail_sales' || activityType === 'wholesale_sales' || activityType === 'warehouse_sales';
    case 'all_credit':
      return activityType === 'retail_credit' || activityType === 'wholesale_credit' || activityType === 'warehouse_credit';
    case 'retail_sales':
    case 'retail_credit':
    case 'wholesale_sales':
    case 'wholesale_credit':
    case 'warehouse_sales':
    case 'warehouse_credit':
      return activityType === filter;
    case 'all':
    default:
      return true;
  }
}

function resolveCreditMode(sale, creditSale = null) {
  const explicitMode = String(sale?.creditMode || '').trim().toLowerCase();
  if (explicitMode === 'retail_easybuy' || explicitMode === 'distribution_credit') return explicitMode;
  if (creditSale || isCreditSaleRecord(sale)) {
    return String(sale?.posType || sale?.inventoryType || 'retail').trim().toLowerCase() === 'retail'
      ? 'retail_easybuy'
      : 'distribution_credit';
  }
  return 'non_credit';
}

export function buildSalePaymentTimeline(sale, creditSale = null, repayments = []) {
  const total = toNumber(sale?.total);
  const costTotal = toNumber(sale?.costTotal);
  const creditMode = resolveCreditMode(sale, creditSale);
  const events = [];
  if (creditMode === 'non_credit') {
    if (total !== 0) {
      events.push({
        source: total < 0 ? 'refund' : 'sale',
        amount: total,
        principalAmount: total,
        penaltyAmount: 0,
        recognizedCost: costTotal,
        recognizedProfit: Number.isFinite(Number(sale?.profitTotal))
          ? toNumber(sale?.profitTotal)
          : (total - costTotal),
        paidAt: toDate(sale?.created_at) || toDate(sale?.saleCapturedAt) || toDate(sale?.recordedAt) || new Date(),
        note: total < 0 ? 'Refund recorded' : 'Sale paid in full on checkout'
      });
    }
    return events;
  }
  const upfront = Math.max(0, Math.min(total, toNumber(sale?.creditAmountPaidNow)));
  let principalRecognized = upfront;
  let costRecognized = Math.min(costTotal, principalRecognized);
  if (upfront > 0) {
    const principalProfit = Math.max(0, principalRecognized - costTotal);
    events.push({
      source: 'credit_upfront',
      amount: upfront,
      principalAmount: upfront,
      penaltyAmount: 0,
      recognizedCost: costRecognized,
      recognizedProfit: principalProfit,
      paidAt: toDate(sale?.created_at) || toDate(sale?.saleCapturedAt) || toDate(sale?.recordedAt) || new Date(),
      note: `${creditMode} upfront payment`
    });
  }
  const sortedRepayments = sortRepayments(repayments)
    .filter((row) => String(row?.status || '').toLowerCase() === 'approved');
  for (const repayment of sortedRepayments) {
    const amount = Math.max(0, toNumber(repayment?.amount));
    if (amount <= 0) continue;
    const principalRoom = Math.max(0, total - principalRecognized);
    const principalAmount = Math.min(amount, principalRoom);
    const penaltyAmount = Math.max(0, amount - principalAmount);
    const principalRecognizedBefore = principalRecognized;
    const nextPrincipalRecognized = Math.min(total, principalRecognized + principalAmount);
    const nextCostRecognized = Math.min(costTotal, nextPrincipalRecognized);
    const deltaCost = Math.max(0, nextCostRecognized - costRecognized);
    const recognizedPrincipalProfit = Math.max(0, nextPrincipalRecognized - costTotal) - Math.max(0, principalRecognizedBefore - costTotal);
    events.push({
      source: 'credit_repayment',
      amount,
      principalAmount,
      penaltyAmount,
      recognizedCost: deltaCost,
      recognizedProfit: Math.max(0, recognizedPrincipalProfit) + penaltyAmount,
      paidAt: toDate(repayment?.approvedAt || repayment?.createdAt || repayment?.updatedAt) || new Date(),
      note: String(repayment?.remark || '').trim(),
      paymentMethod: String(repayment?.paymentMethod || 'cash').trim().toLowerCase() || 'cash',
      repaymentId: toId(repayment?._id)
    });
    principalRecognized = nextPrincipalRecognized;
    costRecognized = nextCostRecognized;
  }
  return events;
}

export function buildSaleAccountingSnapshot(sale, creditSale = null, repayments = []) {
  const events = buildSalePaymentTimeline(sale, creditSale, repayments);
  const recognizedRevenueTotal = events.reduce((sum, event) => sum + toNumber(event?.amount), 0);
  const recognizedCostTotal = events.reduce((sum, event) => sum + toNumber(event?.recognizedCost), 0);
  const recognizedProfitTotal = events.reduce((sum, event) => sum + toNumber(event?.recognizedProfit), 0);
  const outstandingBalance = Math.max(0, creditSale ? toNumber(creditSale?.balance) : toNumber(sale?.creditBalance));
  const outstandingPenalty = Math.max(0, creditSale ? toNumber(creditSale?.accumulated_penalty) : 0);
  const amountPaidToDate = recognizedRevenueTotal;
  const isCredit = isCreditSaleRecord(sale);
  const settlementStatus = !isCredit || (outstandingBalance <= 0 && outstandingPenalty <= 0) ? 'completed' : 'incomplete';
  return {
    creditMode: resolveCreditMode(sale, creditSale),
    settlementStatus,
    amountPaidToDate,
    outstandingBalance,
    outstandingPenalty,
    outstandingTotal: outstandingBalance + outstandingPenalty,
    recognizedRevenueTotal,
    recognizedCostTotal,
    recognizedProfitTotal,
    paymentTimeline: events
  };
}

export async function enrichSalesWithAccounting(rows = []) {
  const list = Array.isArray(rows) ? rows : [];
  if (list.length === 0) return [];
  const saleIds = list.map((row) => toId(row?._id || row?.id)).filter(Boolean);
  const creditSales = await CreditSale.find({ saleId: { $in: saleIds } }).lean();
  const creditSaleBySaleId = new Map(creditSales.map((row) => [toId(row?.saleId), row]));
  const creditSaleIds = creditSales.map((row) => toId(row?._id)).filter(Boolean);
  const allRepayments = creditSaleIds.length > 0
    ? await CreditRepayment.find({ creditSaleId: { $in: creditSaleIds } }).lean()
    : [];
  const repaymentsByCreditSaleId = new Map();
  allRepayments.forEach((row) => {
    const key = toId(row?.creditSaleId);
    if (!key) return;
    if (!repaymentsByCreditSaleId.has(key)) repaymentsByCreditSaleId.set(key, []);
    repaymentsByCreditSaleId.get(key).push(row);
  });
  return list.map((row) => {
    const key = toId(row?._id || row?.id);
    const creditSale = creditSaleBySaleId.get(key) || null;
    const repayments = creditSale ? (repaymentsByCreditSaleId.get(toId(creditSale?._id)) || []) : [];
    const approvedRepayments = repayments.filter((item) => String(item?.status || '').toLowerCase() === 'approved');
    return {
      ...row,
      ...buildSaleAccountingSnapshot(row, creditSale, approvedRepayments),
      creditSale: creditSale || row?.creditSale || null,
      repaymentHistory: buildReceiptRepaymentHistory(repayments)
    };
  });
}

export function buildRecognizedDayTotals(rows = [], start, end, options = {}) {
  const totals = new Map();
  const saleList = Array.isArray(rows) ? rows : [];
  const saleMap = options?.salesById instanceof Map
    ? options.salesById
    : new Map(saleList.map((sale) => [toId(sale?._id || sale?.id), sale]));
  for (const sale of saleList) {
    const creditSale = sale?.creditSale || null;
    if (!matchesActivityFilter(sale, options?.activityFilter, creditSale)) continue;
    const paymentMethods = Array.isArray(sale?.payment_methods) ? sale.payment_methods : [];
    const paymentMethodBreakdown = paymentMethods.reduce((map, row) => {
      const type = String(row?.type || 'cash').trim().toLowerCase() || 'cash';
      if (type === 'easybuy') return map;
      const amount = toNumber(row?.amount);
      if (amount === 0) return map;
      map.set(type, (map.get(type) || 0) + amount);
      return map;
    }, new Map());
    const snapshot = buildSaleAccountingSnapshot(sale, creditSale, sale?.approvedRepayments || []);
    const events = Array.isArray(snapshot.paymentTimeline) ? snapshot.paymentTimeline : [];
    events.forEach((event) => {
      if (!eventWithinRange(event, start, end)) return;
      const paidAt = toDate(event?.paidAt);
      if (!paidAt) return;
      const day = formatLocalDateKey(paidAt);
      const branchId = toId(sale?.branchId);
      if (!branchId || !day) return;
      const key = `${branchId}:${day}`;
      if (!totals.has(key)) {
        totals.set(key, {
          branchId,
          date: day,
          total: 0,
          paymentBreakdown: {}
        });
      }
      const row = totals.get(key);
      const eventAmount = toNumber(event?.amount);
      // Refund-sale ledger rows are negative; cash impact is applied via approved RefundRequest below.
      // Never let them inflate payment mix or cancel the approved-refund deduction.
      if (eventAmount <= 0 || String(event?.source || '') === 'refund') return;
      row.total += eventAmount;
      if (String(event?.source || '') === 'credit_repayment') {
        const paymentMethod = String(event?.paymentMethod || 'cash').trim().toLowerCase() || 'cash';
        row.paymentBreakdown[paymentMethod] = (row.paymentBreakdown[paymentMethod] || 0) + eventAmount;
      } else {
        paymentMethodBreakdown.forEach((amount, paymentMethod) => {
          if (amount <= 0) return;
          row.paymentBreakdown[paymentMethod] = (row.paymentBreakdown[paymentMethod] || 0) + amount;
        });
      }
    });
  }
  for (const refund of Array.isArray(options?.refunds) ? options.refunds : []) {
    if (String(refund?.status || '').trim().toLowerCase() !== 'approved') continue;
    const paidAt = getRefundEventDate(refund);
    const branchId = toId(refund?.branchId);
    const approvalDay = paidAt ? formatLocalDateKey(paidAt) : '';
    if (!branchId || !approvalDay) continue;
    const originalSale = saleMap.get(toId(refund?.saleId)) || null;
    const fallbackSale = originalSale || {
      branchId,
      posType: getRefundAreaSaleType(refund?.refundArea),
      inventoryType: getRefundAreaSaleType(refund?.refundArea)
    };
    if (!matchesActivityFilter(fallbackSale, options?.activityFilter, originalSale?.creditSale || null)) continue;
    const refundCashImpact = Math.max(0, getRefundCashImpact(refund, originalSale));
    if (refundCashImpact <= 0) continue;
    const salePaidAt = originalSale
      ? (toDate(originalSale?.created_at)
        || toDate(originalSale?.saleCapturedAt)
        || toDate(originalSale?.recordedAt)
        || null)
      : null;
    const saleDay = salePaidAt ? formatLocalDateKey(salePaidAt) : '';
    const saleKey = saleDay ? `${branchId}:${saleDay}` : '';
    const coveredApproved = options?.coveredApproved instanceof Set ? options.coveredApproved : null;
    const saleDayInQueryWindow = !!(salePaidAt && eventWithinRange({ paidAt: salePaidAt }, start, end));
    const approvalInRange = !!(paidAt && eventWithinRange({ paidAt }, start, end));
    // Prefer reducing the original unreconciled sales day so cashiers are not asked to deposit
    // cash that was later refunded. If that sales day was already deposited/approved, or the
    // sale sits outside this query window, keep the cash impact on the refund approval day.
    const attributeToSaleDay = String(options?.refundAttribution || '') === 'unreconciled_sale_date'
      && saleDayInQueryWindow
      && (!coveredApproved || !coveredApproved.has(saleKey));
    if (!attributeToSaleDay && !approvalInRange) continue;
    const day = attributeToSaleDay ? saleDay : approvalDay;
    const key = `${branchId}:${day}`;
    if (!totals.has(key)) {
      totals.set(key, {
        branchId,
        date: day,
        total: 0,
        paymentBreakdown: {}
      });
    }
    const row = totals.get(key);
    row.total -= refundCashImpact;
    row.paymentBreakdown.refund = (row.paymentBreakdown.refund || 0) - refundCashImpact;
  }
  return totals;
}

export async function listRecognizedSalesTotalsByDay(branchIds = [], start, end, options = {}) {
  const normalizedBranchIds = Array.from(new Set((Array.isArray(branchIds) ? branchIds : [branchIds]).map(toId).filter(Boolean)));
  if (normalizedBranchIds.length === 0) return new Map();
  const periodRefunds = await RefundRequest.find({
    branchId: { $in: normalizedBranchIds },
    status: 'approved',
    approved_at: { $gte: start, $lte: end }
  }).lean();
  const saleFields = 'branchId created_at saleCapturedAt recordedAt creditMode creditSaleId creditDueDate creditBalance creditAmountPaidNow posType inventoryType total costTotal profitTotal payment_methods';
  const [datedRows, creditRows] = await Promise.all([
    Sale.find({
      branchId: { $in: normalizedBranchIds },
      created_at: { $gte: start, $lte: end }
    }).select(saleFields).lean(),
    Sale.find({
      branchId: { $in: normalizedBranchIds },
      creditSaleId: { $exists: true, $ne: '' }
    }).select(saleFields).lean()
  ]);
  const regularRows = [];
  const seenRegularIds = new Set();
  [...datedRows, ...creditRows].forEach((row) => {
    const key = toId(row?._id);
    if (!key || seenRegularIds.has(key)) return;
    seenRegularIds.add(key);
    regularRows.push(row);
  });
  const seenSaleIds = new Set(regularRows.map((row) => toId(row?._id)).filter(Boolean));
  const periodSaleIds = Array.from(seenSaleIds);
  // Also load refunds for sales created in-window even if approved later, so pending deposit
  // and day expected amounts drop as soon as the refund is approved.
  const linkedSaleRefunds = periodSaleIds.length > 0
    ? await RefundRequest.find({
      branchId: { $in: normalizedBranchIds },
      status: 'approved',
      saleId: { $in: periodSaleIds }
    }).lean()
    : [];
  const refundsById = new Map();
  [...periodRefunds, ...linkedSaleRefunds].forEach((row) => {
    const key = toId(row?._id);
    if (key) refundsById.set(key, row);
  });
  const approvedRefunds = Array.from(refundsById.values());
  const missingRefundSaleIds = Array.from(new Set(
    approvedRefunds
      .map((refund) => toId(refund?.saleId))
      .filter((saleId) => saleId && !seenSaleIds.has(saleId) && isMongoId(saleId))
  ));
  const refundLinkedRows = missingRefundSaleIds.length > 0
    ? await Sale.find({ _id: { $in: missingRefundSaleIds } }).select(saleFields).lean()
    : [];
  const rowsById = new Map();
  [...regularRows, ...refundLinkedRows].forEach((row) => {
    const key = toId(row?._id);
    if (key) rowsById.set(key, row);
  });
  const sourceRows = Array.from(rowsById.values());
  if (sourceRows.length === 0 && approvedRefunds.length === 0) return new Map();
  const saleIds = sourceRows.map((row) => toId(row?._id)).filter(Boolean);
  const creditSales = await CreditSale.find({ saleId: { $in: saleIds } }).lean();
  const creditSalesBySaleId = new Map(creditSales.map((row) => [toId(row?.saleId), row]));
  const creditSaleIds = creditSales.map((row) => toId(row?._id)).filter(Boolean);
  const approvedRepayments = creditSaleIds.length > 0
    ? await CreditRepayment.find({ creditSaleId: { $in: creditSaleIds }, status: 'approved' }).lean()
    : [];
  const repaymentsByCreditSaleId = new Map();
  approvedRepayments.forEach((row) => {
    const key = toId(row?.creditSaleId);
    if (!key) return;
    if (!repaymentsByCreditSaleId.has(key)) repaymentsByCreditSaleId.set(key, []);
    repaymentsByCreditSaleId.get(key).push(row);
  });
  const salesWithCredit = sourceRows.map((row) => {
    const creditSale = creditSalesBySaleId.get(toId(row?._id)) || null;
    return {
      ...row,
      creditSale,
      approvedRepayments: creditSale ? (repaymentsByCreditSaleId.get(toId(creditSale?._id)) || []) : []
    };
  });
  const salesById = new Map(salesWithCredit.map((row) => [toId(row?._id || row?.id), row]));
  return buildRecognizedDayTotals(salesWithCredit, start, end, { ...options, refunds: approvedRefunds, salesById });
}
