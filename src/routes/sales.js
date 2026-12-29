import { Router } from 'express';
import Sale from '../models/Sale.js';
import Product from '../models/Product.js';
import Promotion from '../models/Promotion.js';
import Audit from '../models/Audit.js';
import ServerLog from '../models/ServerLog.js';
import Settings from '../models/Settings.js';
import Invoice from '../models/Invoice.js';
import Branch from '../models/Branch.js';
import Customer from '../models/Customer.js';
import CreditSale from '../models/CreditSale.js';
import DiscountApproval from '../models/DiscountApproval.js';
import ProductUnit from '../models/ProductUnit.js';
import { POS_SELL_GRANTS, requireAuth, requireRoleOrPerm } from '../middleware/auth.js';
import mongoose from 'mongoose';
import { getMapQty, getStockTarget, markInventoryModified, resolveTierPrice, setMapQty } from '../utils/inventory.js';
import { consumeCostLots } from '../utils/costLots.js';
import { makeInventoryLine, withInventoryAudit } from '../utils/inventoryAudit.js';
import { evaluateCustomerCreditSale, refreshCreditSaleStatus, updateCustomerCreditMetrics } from '../utils/credit.js';
import { normalizeTrackType, releaseSerializedUnits, sellSerializedUnits } from '../utils/productUnits.js';
import { safeErrorMessage, safeErrorStatus } from '../utils/safeError.js';
import { archiveLiveDocument } from '../utils/superBin.js';
import { enrichSalesWithAccounting } from '../utils/saleAccounting.js';
import { assertOutgoingAvailability } from '../utils/inTransitLocks.js';
import { computeSaleTaxTotals, normalizeTierTaxForPrice } from '../utils/productTax.js';
import { formatValidationError, validateEnforced } from '../validation/logOnlyValidation.js';
import { saleCreateSchema } from '../validation/schemas.js';
import { daysAgoDate, resolveListLimit, SALES_HARD_MAX, SALES_RANGE_MAX } from '../utils/queryLimits.js';

const r = Router();

r.use(requireAuth);

function escapeRegex(text = '') {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeBranchIds(value) {
  if (value === 'all') return 'all';
  return Array.from(new Set(
    (Array.isArray(value) ? value : [value])
      .map((item) => String(item || '').trim())
      .filter(Boolean)
  ));
}

function getAccessibleBranchIds(user = {}) {
  const role = String(user?.role || '').toLowerCase();
  if (role === 'admin' || role === 'superadmin') return 'all';
  const assigned = normalizeBranchIds(user?.assignedBranches);
  if (assigned === 'all') return 'all';
  return normalizeBranchIds([user?.branchId, ...(Array.isArray(assigned) ? assigned : [])]);
}

function canApproveDiscount(user = {}) {
  const role = String(user?.role || '').toLowerCase();
  const grants = Array.isArray(user?.grants) ? user.grants : [];
  return role === 'admin' || role === 'superadmin' || grants.includes('approve_discount_sales');
}

function canAccessDiscountApproval(user = {}, row = {}) {
  if (!row) return false;
  const currentUserName = String(user?.name || '').trim();
  if (currentUserName && String(row.submittedByName || '').trim() === currentUserName) return true;
  if (canApproveDiscount(user)) {
    const branches = getAccessibleBranchIds(user);
    if (branches === 'all') return true;
    return Array.isArray(branches) && branches.includes(String(row.branchId || ''));
  }
  return false;
}

function productLookupQuery(productId) {
  const pid = String(productId || '');
  const or = [{ id: pid }];
  if (mongoose.isValidObjectId(pid)) or.unshift({ _id: pid });
  return { $or: or };
}

function parseTimestamp(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function canBackdateSales(req) {
  const role = String(req.user?.role || '').toLowerCase();
  if (role === 'superadmin' || role === 'admin') return true;
  const grants = Array.isArray(req.user?.grants) ? req.user.grants : [];
  return grants.includes('backdate_sales');
}

const ONLINE_CLOCK_TOLERANCE_MS = 5 * 60 * 1000;

function trustedOnlineSaleAt(clientCapturedAt, recordedAt) {
  if (!clientCapturedAt) return recordedAt;
  const skew = Math.abs(clientCapturedAt.getTime() - recordedAt.getTime());
  return skew <= ONLINE_CLOCK_TOLERANCE_MS ? clientCapturedAt : recordedAt;
}

function resolveSaleTimestamps(payload = {}, req) {
  const recordedAt = new Date();
  const clientId = String(payload.clientId || '').trim();
  const offline = clientId.startsWith('offline-sale-');
  const clientCapturedAt = parseTimestamp(payload.saleCapturedAt)
    || (offline ? parseTimestamp(payload.created_at) : null);
  const saleCapturedAt = clientCapturedAt || recordedAt;
  const requestedBackdateAt = parseTimestamp(payload.saleDateTime);
  if (requestedBackdateAt) {
    if (!canBackdateSales(req)) {
      const err = new Error('Not authorized to backdate sales');
      err.status = 403;
      throw err;
    }
    return {
      recordedAt,
      saleCapturedAt,
      effectiveSaleAt: requestedBackdateAt,
      isBackdated: Math.abs(requestedBackdateAt.getTime() - saleCapturedAt.getTime()) > 1000,
      backdatedByName: String(req.user?.name || '').trim()
    };
  }
  return {
    recordedAt,
    saleCapturedAt,
    effectiveSaleAt: offline ? saleCapturedAt : trustedOnlineSaleAt(clientCapturedAt, recordedAt),
    isBackdated: false,
    backdatedByName: ''
  };
}

function computeSaleItemsSubtotal(items = []) {
  return (Array.isArray(items) ? items : []).reduce((sum, item) => (
    sum + (Number(item?.price || 0) * Math.max(0, Number(item?.qty || 0)))
  ), 0);
}

function computeSaleItemsCostTotal(items = []) {
  return (Array.isArray(items) ? items : []).reduce((sum, item) => (
    sum + (Math.max(0, Number(item?.costPrice || 0)) * Math.max(0, Number(item?.qty || 0)))
  ), 0);
}

function normalizeSaleFinancials(row = {}) {
  const itemsSubtotal = computeSaleItemsSubtotal(row.items);
  const storedSubtotal = Number(row?.subtotal);
  const hasStoredSubtotal = Number.isFinite(storedSubtotal) && (storedSubtotal !== 0 || itemsSubtotal === 0);
  const subtotal = hasStoredSubtotal ? storedSubtotal : itemsSubtotal;
  const discount = Math.max(0, Number(row?.discount || 0));
  const tax = Math.max(0, Number(row?.tax || 0));
  const storedTotal = Number(row?.total);
  const computedTotal = subtotal - discount + tax;
  const hasStoredTotal = Number.isFinite(storedTotal) && (storedTotal !== 0 || computedTotal === 0);
  const total = hasStoredTotal ? storedTotal : computedTotal;
  const itemCostTotal = computeSaleItemsCostTotal(row.items);
  const storedCostTotal = Number(row?.costTotal);
  const hasStoredCostTotal = Number.isFinite(storedCostTotal) && (storedCostTotal !== 0 || itemCostTotal === 0);
  const costTotal = hasStoredCostTotal ? storedCostTotal : itemCostTotal;
  const storedProfitTotal = Number(row?.profitTotal);
  const shouldRecomputeProfit = !Number.isFinite(storedProfitTotal)
    || (!hasStoredTotal && total !== 0);
  const profitTotal = shouldRecomputeProfit ? (total - costTotal) : storedProfitTotal;
  return {
    ...row,
    subtotal,
    total,
    costTotal,
    profitTotal
  };
}

function parseQueryDate(value, endOfDay = false) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const dt = new Date(`${raw}T${endOfDay ? '23:59:59.999' : '00:00:00'}`);
    return Number.isNaN(dt.getTime()) ? null : dt;
  }
  const dt = new Date(raw);
  return Number.isNaN(dt.getTime()) ? null : dt;
}

r.get('/', requireRoleOrPerm(['Admin','Manager','Cashier'], [
  'view_sales',
  'see_sales',
  'view_dashboard',
  'see_dashboard',
  'view_reports',
  'see_reports',
  'view_finance_reconciliation',
  'add_finance_reconciliation'
]), async (req, res) => {
  const role = String(req.user?.role || '').toLowerCase();
  const grants = Array.isArray(req.user?.grants) ? req.user.grants : [];
  const query = {};
  const assigned = normalizeBranchIds(req.user?.assignedBranches);
  if (role !== 'superadmin' && role !== 'admin' && assigned !== 'all') {
    const branchIds = normalizeBranchIds([req.user?.branchId, ...(Array.isArray(assigned) ? assigned : [])]);
    if (branchIds.length > 0) query.branchId = { $in: branchIds };
  }
  const canViewCashierCompetitionAll = grants.includes('view_dashboard_cashier_all') || grants.includes('view_dashboard_branch_comparison_all');
  const canViewCashierCompetitionAssigned = canViewCashierCompetitionAll || grants.includes('view_dashboard_cashier_assigned') || grants.includes('view_dashboard_branch_comparison_assigned');
  if (role === 'cashier' && !canViewCashierCompetitionAssigned) {
    query.sellerName = new RegExp(`^${escapeRegex(String(req.user?.name || '').trim())}$`, 'i');
  }
  if (role === 'cashier' && canViewCashierCompetitionAssigned && !canViewCashierCompetitionAll) {
    const branchIds = assigned === 'all'
      ? normalizeBranchIds(req.user?.branchId)
      : normalizeBranchIds([req.user?.branchId, ...assigned]);
    if (branchIds.length > 0) query.branchId = { $in: branchIds };
  }
  if (req.query.branchId) {
    const requestedBranchId = String(req.query.branchId);
    const allowedBranchIds = Array.isArray(query.branchId?.$in) ? query.branchId.$in.map(String) : null;
    if (allowedBranchIds && !allowedBranchIds.includes(requestedBranchId)) return res.json([]);
    query.branchId = requestedBranchId;
  }
  // Bound every sales list — `all=1` is no longer unlimited (caps at SALES_HARD_MAX).
  // A chosen from/to range can be larger than the recent-list cap so older months are not cut off.
  const ranged = Boolean(req.query.from || req.query.to);
  const limit = resolveListLimit(req.query, {
    defaultLimit: ranged ? SALES_RANGE_MAX : 200,
    hardMax: ranged ? SALES_RANGE_MAX : SALES_HARD_MAX,
    hardMaxAll: ranged ? SALES_RANGE_MAX : SALES_HARD_MAX
  });
  const days = Number(req.query.days);
  if (req.query.from || req.query.to) {
    query.created_at = { ...(query.created_at || {}) };
    if (req.query.from) {
      const start = parseQueryDate(req.query.from, false);
      if (start) query.created_at.$gte = start;
    }
    if (req.query.to) {
      const end = parseQueryDate(req.query.to, true);
      if (end) query.created_at.$lte = end;
    }
  } else if (Number.isFinite(days) && days > 0) {
    query.created_at = { ...(query.created_at || {}), $gte: daysAgoDate(days) };
  } else if (!req.query.branchId && !query.branchId) {
    // Default safety net for broad polls: last 30 days unless explicitly dated.
    const explicitAll = ['1', 'true', 'yes'].includes(String(req.query.all || '').trim().toLowerCase());
    if (!explicitAll) {
      query.created_at = { ...(query.created_at || {}), $gte: daysAgoDate(30) };
    }
  }
  const rows = await Sale.find(query)
    .sort({ created_at: -1 })
    .limit(limit)
    .select('-__v')
    .lean();
  const enriched = await enrichSalesWithAccounting(rows.map(normalizeSaleFinancials));
  res.set('Cache-Control', 'private, max-age=15');
  res.json(enriched);
});

r.post('/bulk-delete', async (req, res) => {
  const role = String(req.user?.role || '').toLowerCase();
  if (role !== 'superadmin') return res.status(403).json({ error: 'Forbidden' });
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String).filter(Boolean) : [];
  if (ids.length === 0) return res.json({ ok: true, count: 0 });
  const objectIds = ids.filter(id => mongoose.isValidObjectId(id));
  const query = {
    $or: [
      { clientId: { $in: ids } },
      ...(objectIds.length > 0 ? [{ _id: { $in: objectIds } }] : [])
    ]
  };
  const rows = await Sale.find(query).lean();
  const tenantId = String(req.user?.tenantId || req.tenantId || 'master').trim() || 'master';
  for (const row of rows) {
    await archiveLiveDocument({
      req,
      tenantId,
      entityType: 'sale',
      collectionName: 'sales',
      doc: row
    });
  }
  const result = await Sale.deleteMany(query);
  res.json({ ok: true, count: Number(result?.deletedCount || 0) });
});

r.patch('/:id/date', requireRoleOrPerm(['Admin'], 'backdate_sales'), async (req, res) => {
  const id = String(req.params.id || '').trim();
  if (!id) return res.status(400).json({ error: 'Missing sale id' });
  const nextDate = parseTimestamp(req.body?.saleDateTime || req.body?.created_at);
  if (!nextDate) return res.status(400).json({ error: 'Invalid sale date/time' });
  if (nextDate.getTime() > Date.now()) {
    return res.status(400).json({ error: 'Sale date/time cannot be in the future' });
  }
  const query = mongoose.isValidObjectId(id)
    ? { $or: [{ _id: id }, { clientId: id }] }
    : { clientId: id };
  const sale = await Sale.findOne(query);
  if (!sale) return res.status(404).json({ error: 'Sale not found' });
  const previousEffectiveDate = sale.created_at || null;
  sale.created_at = nextDate;
  sale.isBackdated = !!sale.saleCapturedAt && Math.abs(nextDate.getTime() - new Date(sale.saleCapturedAt).getTime()) > 1000;
  sale.backdatedByName = String(req.user?.name || '').trim();
  if (!sale.recordedAt) sale.recordedAt = new Date();
  if (!sale.saleCapturedAt) sale.saleCapturedAt = sale.recordedAt;
  await sale.save();
  await Invoice.updateMany({ saleId: String(sale._id) }, { $set: { date: nextDate } }).catch(() => {});
  await Audit.create({
    actor: String(req.user?.name || sale.sellerName || 'unknown').trim() || 'unknown',
    actionType: 'sale_backdate_edit',
    details: {
      saleId: String(sale._id),
      invoiceSerial: sale.invoiceSerial || '',
      receiptNumber: sale.receiptNumber || '',
      previousDate: previousEffectiveDate,
      effectiveDate: sale.created_at || null
    },
    branchId: sale.branchId,
    ts: new Date()
  }).catch(() => {});
  res.json(normalizeSaleFinancials(sale?.toObject ? sale.toObject() : sale));
});

r.patch('/:id/credit-package', requireRoleOrPerm(['Admin'], 'backdate_sales'), async (req, res) => {
  const id = String(req.params.id || '').trim();
  if (!id) return res.status(400).json({ error: 'Missing sale id' });
  const query = mongoose.isValidObjectId(id)
    ? { $or: [{ _id: id }, { clientId: id }] }
    : { $or: [{ id }, { clientId: id }] };
  const sale = await Sale.findOne(query);
  if (!sale) return res.status(404).json({ error: 'Sale not found' });
  const creditMode = String(sale.creditMode || '').trim().toLowerCase();
  if (!creditMode || creditMode === 'none' || creditMode === 'non_credit') {
    return res.status(400).json({ error: 'Only credit sales can change credit package' });
  }
  const nextPackageName = String(req.body?.creditPackageName || '').trim();
  if (!nextPackageName) return res.status(400).json({ error: 'Credit package name is required' });
  const nextPackageId = String(req.body?.creditPackageId || '').trim()
    || nextPackageName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const previousPackageName = String(sale.creditPackageName || '').trim();
  const previousPackageId = String(sale.creditPackageId || '').trim();
  sale.creditPackageName = nextPackageName;
  sale.creditPackageId = nextPackageId;
  await sale.save();
  if (String(sale.creditSaleId || '').trim()) {
    await CreditSale.findByIdAndUpdate(String(sale.creditSaleId), {
      creditPackageName: nextPackageName,
      creditPackageId: nextPackageId
    }).catch(() => null);
  }
  await Audit.create({
    actor: String(req.user?.name || sale.sellerName || 'unknown').trim() || 'unknown',
    actionType: 'sale_credit_package_edit',
    details: {
      saleId: String(sale._id),
      invoiceSerial: sale.invoiceSerial || '',
      previousPackageName,
      nextPackageName,
      previousPackageId,
      nextPackageId
    },
    branchId: sale.branchId,
    ts: new Date()
  }).catch(() => {});
  res.json(normalizeSaleFinancials(sale?.toObject ? sale.toObject() : sale));
});

r.post('/', requireRoleOrPerm(['Admin','Manager','Cashier'], POS_SELL_GRANTS), async (req, res) => {
  const payload = req.body || {};
  try {
    validateEnforced(saleCreateSchema, payload, {
      scope: 'sales.create',
      route: '/api/sales',
      method: 'POST',
      tenantId: String(req.user?.tenantId || req.tenantId || ''),
      userName: String(req.user?.name || '')
    });
  } catch (err) {
    return res.status(400).json(formatValidationError(err));
  }
  let saleTimes;
  try {
    saleTimes = resolveSaleTimestamps(payload, req);
  } catch (e) {
    return res.status(safeErrorStatus(e)).json({ error: safeErrorMessage(e, 'Failed to validate sale date/time') });
  }
  const branchId = String(payload.branchId || '');
  if (!branchId) return res.status(400).json({ error: 'Missing branchId' });
  const items = Array.isArray(payload.items) ? payload.items : [];
  if (items.length === 0) return res.status(400).json({ error: 'Sale must include items' });
  const requestedPosType = String(payload.posType || 'retail').trim().toLowerCase();
  const posType = ['retail', 'wholesale', 'warehouse'].includes(requestedPosType) ? requestedPosType : 'retail';
  const requestedInventoryType = String(payload.inventoryType || posType || 'retail').trim().toLowerCase();
  const inventoryType = ['retail', 'wholesale', 'warehouse'].includes(requestedInventoryType) ? requestedInventoryType : posType;
  const requestedDiscount = Math.max(0, Number(payload.discount || 0));
  const discountApprovalId = String(payload.discountApprovalId || '').trim();
  const allowedPriceTiers = new Set(['retail', 'wholesale', 'warehouse', 'agent']);
  const defaultPriceTier = allowedPriceTiers.has(String(payload.defaultPriceTier || '').toLowerCase())
    ? String(payload.defaultPriceTier || '').toLowerCase()
    : (posType === 'wholesale' ? 'wholesale' : posType === 'warehouse' ? 'warehouse' : 'retail');
  const creditPayload = payload.creditSale && payload.creditSale.enabled ? payload.creditSale : null;
  let discountApproval = null;
  if (requestedDiscount > 0 || discountApprovalId) {
    if (!discountApprovalId) {
      return res.status(403).json({ error: 'Discounted sales must be approved first' });
    }
    discountApproval = await DiscountApproval.findById(discountApprovalId);
    if (!discountApproval) {
      return res.status(404).json({ error: 'Discount approval request not found' });
    }
    if (!canAccessDiscountApproval(req.user, discountApproval)) {
      return res.status(403).json({ error: 'You do not have access to this discount approval request' });
    }
    const existingCompletedDiscountSale = await Sale.findOne({ discountApprovalId }).sort({ created_at: -1 }).catch(() => null);
    if (existingCompletedDiscountSale) {
      return res.json(existingCompletedDiscountSale);
    }
    if (['completed', 'cancelled'].includes(String(discountApproval.status || ''))) {
      const completedSaleId = String(discountApproval.completedSaleId || '').trim();
      if (completedSaleId) {
        const existingCompletedSale = await Sale.findById(completedSaleId).catch(() => null);
        if (existingCompletedSale) return res.json(existingCompletedSale);
      }
      return res.status(400).json({ error: 'Discount approval request has already been completed' });
    }
    if (String(discountApproval.branchId || '') !== String(branchId || '')) {
      return res.status(400).json({ error: 'Discount approval branch does not match this sale' });
    }
    if (String(discountApproval.posType || 'retail') !== String(posType || 'retail')) {
      return res.status(400).json({ error: 'Discount approval POS type does not match this sale' });
    }
    if (String(discountApproval.inventoryType || posType || 'retail') !== String(inventoryType || posType || 'retail')) {
      return res.status(400).json({ error: 'Discount approval inventory type does not match this sale' });
    }
    const discountStatus = String(discountApproval.status || '');
    if (discountStatus === 'approved') {
      if (requestedDiscount <= 0) {
        return res.status(400).json({ error: 'Approved discount sales must keep the approved discount amount' });
      }
      if (Math.abs(Number(discountApproval.discount || 0) - requestedDiscount) > 0.01) {
        return res.status(400).json({ error: 'Discount amount does not match the approved request' });
      }
    } else if (discountStatus === 'rejected') {
      if (requestedDiscount > 0.01) {
        return res.status(400).json({ error: 'Rejected discount requests can only be completed without a discount' });
      }
    } else {
      return res.status(400).json({ error: 'Discount approval is still pending review' });
    }
  }
  const clientId = String(payload.clientId || '').trim();
  if (clientId) {
    const existing = await Sale.findOne({ clientId });
    if (existing) {
      return res.json(existing);
    }
  }
  const sourceItems = Array.isArray(items) ? items : [];
  const isComboSource = (it) => String(it?.lineType || '') === 'combo' || String(it?.comboId || '').trim();
  const comboSources = sourceItems.filter(isComboSource);
  const productSources = sourceItems.filter((it) => !isComboSource(it));
  const resolvedCombos = [];
  if (comboSources.length > 0) {
    if (posType !== 'retail' || inventoryType !== 'retail') {
      return res.status(400).json({ error: 'Promotion combos can only be sold from retail POS' });
    }
    const promotionIds = Array.from(new Set(comboSources.map((it) => String(it.promotionId || '').trim()).filter(Boolean)));
    const promotionRows = promotionIds.length > 0 ? await Promotion.find({ _id: { $in: promotionIds } }) : [];
    const promotionById = new Map(promotionRows.map((row) => [String(row._id), row]));
    for (const it of comboSources) {
      const promotion = promotionById.get(String(it.promotionId || '').trim());
      if (!promotion || promotion.active === false) {
        return res.status(400).json({ error: 'Promotion is not active' });
      }
      if (promotion.allBranches === false && !(promotion.branchIds || []).map(String).includes(branchId)) {
        return res.status(400).json({ error: `${promotion.name} is not available at this branch` });
      }
      const combo = (promotion.combos || []).find((row) => String(row.id) === String(it.comboId || ''));
      if (!combo) return res.status(400).json({ error: 'Combo was not found on this promotion' });
      const sets = Math.abs(Number(it.qty) || 0);
      if (!Number.isFinite(sets) || sets <= 0) return res.status(400).json({ error: 'Combo quantity must be greater than zero' });
      resolvedCombos.push({ sets, combo, promotion });
    }
  }
  const cleaned = productSources.map(it => ({
    productId: it.productId,
    variantId: it.variantId || null,
    qty: Math.abs(Number(it.qty) || 0),
    soldUnitIds: Array.isArray(it.soldUnitIds) ? it.soldUnitIds.map(String).filter(Boolean) : [],
    sku: it.sku || '',
    name: it.name || '',
    brand: it.brand || '',
    spec: it.spec || '',
    requestedPrice: Number(it.price || 0),
    priceTier: allowedPriceTiers.has(String(it.priceTier || '').toLowerCase()) ? String(it.priceTier || '').toLowerCase() : defaultPriceTier
  }));
  if (cleaned.some(it => !it.productId || !Number.isFinite(it.qty) || it.qty <= 0)) {
    return res.status(400).json({ error: 'Each item must include productId and positive qty' });
  }
  if (cleaned.length === 0 && resolvedCombos.length === 0) {
    return res.status(400).json({ error: 'Sale must include items' });
  }

  let customerId = String(payload.customerId || '').trim();
  let customerCode = String(payload.customerCode || '').trim();
  let customerName = String(payload.customerName || '').trim();
  let customerPhone = String(payload.customerPhone || '').trim();
  let customerAddress = String(payload.customerAddress || '').trim();
  let customerBusinessAddress = String(payload.customerBusinessAddress || '').trim();
  let customerDoc = null;
  const invoiceCounterField = posType === 'wholesale'
    ? 'data.nextWholesaleInvoiceNumber'
    : posType === 'warehouse'
      ? 'data.nextWarehouseInvoiceNumber'
      : 'data.nextInvoiceNumber';
  const customerLookupPromise = (async () => {
    if (!customerId && !customerCode) return null;
    if (customerId) {
      if (mongoose.isValidObjectId(customerId)) return Customer.findById(customerId);
      return Customer.findOne({ clientId: customerId });
    }
    return Customer.findOne({ customerCode });
  })();
  const [cust, branchRow, settingsUpdate] = await Promise.all([
    customerLookupPromise,
    Branch.findOne({ id: branchId }).catch(() => null),
    Settings.findOneAndUpdate(
      { key: 'default' },
      { $inc: { [invoiceCounterField]: 1, 'data.nextReceiptNumber': 1 } },
      { new: true, upsert: true }
    ).catch(() => null)
  ]);
  if (customerId || customerCode) {
    if (!cust) return res.status(400).json({ error: 'Customer not found' });
    customerDoc = cust;
    customerId = String(cust._id || '');
    customerCode = String(cust.customerCode || customerCode || '');
    customerName = String(cust.name || customerName || '');
    customerPhone = String(cust.phone || customerPhone || '');
    customerAddress = String(cust.address || customerAddress || '').trim();
    customerBusinessAddress = String(cust.businessAddress || customerBusinessAddress || '').trim();
  } else {
    customerId = '';
    customerCode = '';
    customerName = '';
    customerPhone = '';
    customerAddress = '';
    customerBusinessAddress = '';
  }

  const branchCode = branchRow?.code || branchId;
  let invoiceNum = 1;
  let receiptNum = 1;
  let invoicePrefix = 'INV';
  let receiptPrefix = 'RCPT';
  let settingsData = {};
  if (settingsUpdate) {
    settingsData = settingsUpdate?.data || {};
    invoicePrefix = posType === 'wholesale'
      ? String(settingsData.wholesaleInvoicePrefix || 'WINV')
      : posType === 'warehouse'
        ? String(settingsData.warehouseInvoicePrefix || 'WHINV')
        : String(settingsData.invoicePrefix || 'INV');
    receiptPrefix = String(settingsData.receiptPrefix || 'RCPT');
    invoiceNum = Math.max(1, Number(posType === 'wholesale'
      ? settingsData.nextWholesaleInvoiceNumber
      : posType === 'warehouse'
        ? settingsData.nextWarehouseInvoiceNumber
        : settingsData.nextInvoiceNumber || 1) - 1);
    receiptNum = Math.max(1, Number(settingsData.nextReceiptNumber || 1) - 1);
  }

  const invoiceSerial = `${invoicePrefix}-${branchCode}-${String(invoiceNum).padStart(6,'0')}`;
  const receiptNumber = `${receiptPrefix}-${branchCode}-${String(receiptNum).padStart(6,'0')}`;

  const touched = [];
  const lotSnapshots = new Map();
  let costTotal = 0;
  const finalItems = [];
  const touchedSerializedUnits = [];
  const comboUnitsSold = [];
  try {
    const productIds = Array.from(new Set([
      ...cleaned.map((it) => String(it.productId || '')).filter(Boolean),
      ...resolvedCombos.flatMap(({ combo }) => (combo.items || []).map((item) => String(item.productId || '')).filter(Boolean))
    ]));
    const productOr = productIds.flatMap((pid) => {
      const clause = productLookupQuery(pid);
      return Array.isArray(clause.$or) ? clause.$or : [clause];
    });
    const products = productOr.length > 0
      ? await Product.find({ $or: productOr })
      : [];
    const productByKey = new Map();
    products.forEach((product) => {
      const idKey = String(product?.id || '').trim();
      const mongoKey = String(product?._id || '').trim();
      if (idKey) productByKey.set(idKey, product);
      if (mongoKey) productByKey.set(mongoKey, product);
    });

    const allSerializedUnitIds = Array.from(new Set(
      cleaned.flatMap((it) => (Array.isArray(it.soldUnitIds) ? it.soldUnitIds : [])).map(String).filter(Boolean)
    ));
    const serializedUnitRows = allSerializedUnitIds.length > 0
      ? await ProductUnit.find({
        _id: { $in: allSerializedUnitIds },
        branchId,
        inventoryType
      })
      : [];
    const serializedUnitById = new Map(serializedUnitRows.map((row) => [String(row._id), row]));
    const dirtyProducts = new Map();

    for (const it of cleaned) {
      const p = productByKey.get(String(it.productId || ''));
      if (!p) {
        const err = new Error(`Product not found: ${it.productId}`);
        err.status = 400;
        throw err;
      }
      const variant = it.variantId && Array.isArray(p.variants)
        ? p.variants.find(v => String(v.id) === String(it.variantId))
        : null;
      if (it.variantId && !variant) {
        const err = new Error(`Variant not found for product ${p.name}`);
        err.status = 400;
        throw err;
      }
      if (normalizeTrackType(p.trackType) === 'serialized') {
        if (it.soldUnitIds.length !== it.qty) {
          const err = new Error(`Serialized product ${p.name} requires ${it.qty} unit selection(s)`);
          err.status = 400;
          throw err;
        }
        const rows = it.soldUnitIds.map((unitId) => serializedUnitById.get(String(unitId))).filter(Boolean);
        if (rows.length !== it.soldUnitIds.length) {
          const err = new Error(`Some serialized units were not found for ${p.name}`);
          err.status = 400;
          throw err;
        }
        const productKey = String(p.id || p._id);
        for (const row of rows) {
          if (String(row.productId || '') !== productKey
            || String(row.variantId || '') !== String(it.variantId || '')
            || String(row.branchId || '') !== String(branchId)
            || String(row.inventoryType || '') !== String(inventoryType)) {
            const err = new Error(`Some serialized units were not found for ${p.name}`);
            err.status = 400;
            throw err;
          }
          if (row.status === 'sold') {
            const err = new Error(`Serialized unit already sold: ${row.imei || row.serialNumber}`);
            err.status = 409;
            throw err;
          }
          touchedSerializedUnits.push(String(row._id));
        }
      }
      const target = getStockTarget(p, it.variantId, inventoryType);
      if (!target) {
        const err = new Error(`Inventory target not found for ${p.name}`);
        err.status = 400;
        throw err;
      }
      const prev = getMapQty(target.container, branchId);
      const productKey = String(p.id || p._id || it.productId);
      await assertOutgoingAvailability({
        product: p,
        productId: productKey,
        variantId: String(it.variantId || ''),
        branchId,
        inventoryType,
        qty: it.qty,
        unitIds: it.soldUnitIds,
        reservationToken: String(payload.reservationToken || ''),
        purpose: 'sale',
        label: it.name || p.name
      });
      let availableQty = prev;
      if (normalizeTrackType(p.trackType) === 'serialized' && availableQty < it.qty) {
        // Unit rows are the stock cashiers see. The branch map can lag behind those rows.
        const productIds = Array.from(new Set([
          String(p.id || '').trim(),
          String(p._id || '').trim(),
          String(it.productId || '').trim()
        ].filter(Boolean)));
        const unitCount = await ProductUnit.countDocuments({
          productId: { $in: productIds },
          variantId: String(it.variantId || ''),
          branchId: String(branchId),
          inventoryType,
          status: { $in: ['in_stock', 'reserved'] }
        });
        if (unitCount >= it.qty) availableQty = unitCount;
      }
      if (normalizeTrackType(p.trackType) === 'serialized' && availableQty < it.qty && it.soldUnitIds.length === it.qty) {
        // Transfer can move IMEIs to VAN without bumping stockByBranch. Units already passed
        // reservation checks above, so do not block the sale on a stale quantity map.
        availableQty = it.qty;
      }
      if (normalizeTrackType(p.trackType) === 'serialized' && availableQty < it.qty) {
        const label = variant?.label ? `${p.name} (${variant.label})` : p.name;
        const err = new Error(`Insufficient ${inventoryType} stock for ${label} at ${branchCode}`);
        err.status = 400;
        throw err;
      }
      touched.push({ target, branchId, prev });
      setMapQty(target.container, branchId, Math.max(0, availableQty - it.qty));
      markInventoryModified(target);
      dirtyProducts.set(String(p._id || p.id || it.productId), p);
      const productKeyForLots = String(p._id || '');
      if (productKeyForLots && !lotSnapshots.has(productKeyForLots)) {
        lotSnapshots.set(productKeyForLots, JSON.parse(JSON.stringify(p.costLots || [])));
      }
      const variantCost = variant != null && Number.isFinite(Number(variant.costPrice)) && Number(variant.costPrice) > 0
        ? Number(variant.costPrice)
        : null;
      const catalogCost = variantCost != null ? variantCost : Number(p.costPrice || 0);
      const consumed = normalizeTrackType(p.trackType) === 'serialized'
        ? null
        : consumeCostLots(p, {
          variantId: it.variantId || '',
          branchId,
          inventoryType,
          qty: it.qty,
          onHandBefore: availableQty
        });
      const lotCost = consumed && Number.isFinite(Number(consumed.unitCost)) && Number(consumed.unitCost) > 0
        ? Number(consumed.unitCost)
        : null;
      const cp = lotCost != null ? lotCost : catalogCost;
      if (Number.isFinite(cp) && cp > 0) costTotal += cp * it.qty;
      const requestedPrice = Math.max(0, Number(it.requestedPrice || 0));
      const resolvedTierPrice = resolveTierPrice(
        variant || p,
        it.priceTier,
        resolveTierPrice(p, it.priceTier, Number(p.retailPrice || p.price || 0))
      );
      const itemPrice = requestedPrice > 0 && Math.abs(requestedPrice - resolvedTierPrice) <= 0.01
        ? requestedPrice
        : resolvedTierPrice;
      const normalizedTax = normalizeTierTaxForPrice(
        { ...(p?.toObject ? p.toObject() : p), ...(variant || {}) },
        it.priceTier,
        itemPrice
      );
      finalItems.push({
        productId: it.productId,
        variantId: it.variantId || null,
        qty: it.qty,
        soldUnitIds: it.soldUnitIds,
        sku: it.sku || variant?.sku || p.sku || '',
        name: it.name || (variant?.label ? `${p.name} (${variant.label})` : p.name),
        brand: it.brand || p.brand || '',
        spec: it.spec || '',
        priceTier: it.priceTier,
        price: itemPrice,
        taxRatePercent: normalizedTax.taxRatePercent,
        taxAmount: normalizedTax.taxAmount,
        costPrice: Number.isFinite(cp) ? cp : 0
      });
    }
    for (const { sets, combo, promotion } of resolvedCombos) {
      const soldComponents = [];
      for (const component of combo.items || []) {
        const componentQty = sets * Math.abs(Number(component.qty || 0));
        const p = productByKey.get(String(component.productId || ''));
        if (!p) {
          const err = new Error(`Product not found: ${component.name || component.productId}`);
          err.status = 400;
          throw err;
        }
        const variant = component.variantId && Array.isArray(p.variants)
          ? p.variants.find(v => String(v.id) === String(component.variantId))
          : null;
        if (component.variantId && !variant) {
          const err = new Error(`Variant not found for product ${p.name}`);
          err.status = 400;
          throw err;
        }
        const serialized = normalizeTrackType(p.trackType) === 'serialized';
        const productKey = String(p.id || p._id || component.productId);
        let chosenIds = [];
        if (serialized) {
          const poolIds = (Array.isArray(component.units) ? component.units : [])
            .map((unit) => String(unit?.unitId || '').trim())
            .filter(Boolean);
          const rows = poolIds.length > 0
            ? await ProductUnit.find({
              _id: { $in: poolIds },
              branchId,
              inventoryType,
              status: { $in: ['in_stock', 'reserved'] }
            })
            : [];
          const rowById = new Map(rows.map((row) => [String(row._id), row]));
          const saleReservation = String(payload.reservationToken || '');
          const chosen = [];
          poolIds.forEach((unitId) => {
            if (chosen.length >= componentQty) return;
            const row = rowById.get(unitId);
            if (!row || touchedSerializedUnits.includes(unitId)) return;
            if (String(row.productId || '') !== productKey) return;
            if (String(row.variantId || '') !== String(component.variantId || '')) return;
            if (String(row.branchId || '') !== String(branchId)) return;
            if (row.status === 'reserved' && row.reservationToken && row.reservationToken !== saleReservation) return;
            chosen.push(row);
          });
          if (chosen.length < componentQty) {
            const label = variant?.label ? `${p.name} (${variant.label})` : p.name;
            const err = new Error(`Not enough selected units at this branch for ${label} in ${combo.name}`);
            err.status = 400;
            throw err;
          }
          chosenIds = chosen.map((row) => String(row._id));
          chosenIds.forEach((unitId) => touchedSerializedUnits.push(unitId));
        }
        const target = getStockTarget(p, component.variantId, inventoryType);
        if (!target) {
          const err = new Error(`Inventory target not found for ${p.name}`);
          err.status = 400;
          throw err;
        }
        await assertOutgoingAvailability({
          product: p,
          productId: productKey,
          variantId: String(component.variantId || ''),
          branchId,
          inventoryType,
          qty: componentQty,
          unitIds: chosenIds,
          reservationToken: String(payload.reservationToken || ''),
          purpose: 'sale',
          label: component.name || p.name
        });
        const prev = getMapQty(target.container, branchId);
        let availableQty = prev;
        if (serialized && availableQty < componentQty) {
          const productIds = Array.from(new Set([
            String(p.id || '').trim(),
            String(p._id || '').trim(),
            String(component.productId || '').trim()
          ].filter(Boolean)));
          const unitCount = await ProductUnit.countDocuments({
            productId: { $in: productIds },
            variantId: String(component.variantId || ''),
            branchId: String(branchId),
            inventoryType,
            status: { $in: ['in_stock', 'reserved'] }
          });
          if (unitCount >= componentQty) availableQty = unitCount;
        }
        if (availableQty < componentQty) {
          const label = variant?.label ? `${p.name} (${variant.label})` : p.name;
          const err = new Error(`Insufficient retail stock for ${label} in ${combo.name}`);
          err.status = 400;
          throw err;
        }
        touched.push({ target, branchId, prev });
        setMapQty(target.container, branchId, Math.max(0, availableQty - componentQty));
        markInventoryModified(target);
        dirtyProducts.set(String(p._id || p.id || component.productId), p);
        const comboProductKey = String(p._id || '');
        if (comboProductKey && !lotSnapshots.has(comboProductKey)) {
          lotSnapshots.set(comboProductKey, JSON.parse(JSON.stringify(p.costLots || [])));
        }
        if (normalizeTrackType(p.trackType) !== 'serialized') {
          consumeCostLots(p, {
            variantId: component.variantId || '',
            branchId,
            inventoryType,
            qty: componentQty,
            onHandBefore: availableQty
          });
        }
        soldComponents.push({
          productId: component.productId,
          variantId: component.variantId || '',
          name: component.name || '',
          qty: Number(component.qty || 0),
          unitIds: chosenIds
        });
      }
      if (soldComponents.some((component) => component.unitIds.length > 0)) {
        comboUnitsSold.push({
          promotionId: String(promotion._id),
          comboId: String(combo.id || ''),
          unitIds: soldComponents.flatMap((component) => component.unitIds)
        });
      }
      const promoPrice = Math.max(0, Number(combo.promoPrice || 0));
      const profitEach = Math.min(promoPrice, Math.max(0, Number(combo.profitAmount || 0)));
      const comboCost = Math.max(0, promoPrice - profitEach);
      costTotal += comboCost * sets;
      finalItems.push({
        productId: '',
        lineType: 'combo',
        comboId: combo.id,
        promotionId: String(promotion._id),
        promotionName: promotion.name || '',
        name: combo.name,
        sku: `COMBO-${String(combo.id || '').slice(0, 8)}`,
        spec: (combo.items || []).map((item) => `${item.qty} x ${item.name}`).join(', '),
        qty: sets,
        price: promoPrice,
        taxRatePercent: 0,
        taxAmount: 0,
        costPrice: comboCost,
        profitAmount: profitEach,
        priceTier: 'retail',
        soldUnitIds: [],
        soldUnits: [],
        components: soldComponents
      });
    }
    // One save per touched product instead of one save per cart line.
    await Promise.all(Array.from(dirtyProducts.values()).map((product) => product.save()));
  } catch (e) {
    try {
      for (let i = touched.length - 1; i >= 0; i--) {
        const t = touched[i];
        setMapQty(t.target.container, t.branchId, t.prev);
        markInventoryModified(t.target);
        const snapId = String(t.target.product?._id || '');
        if (lotSnapshots.has(snapId)) {
          t.target.product.costLots = lotSnapshots.get(snapId);
          if (typeof t.target.product.markModified === 'function') t.target.product.markModified('costLots');
        }
        await t.target.product.save();
      }
    } catch {}
    return res.status(safeErrorStatus(e)).json({ error: safeErrorMessage(e, 'Failed to apply sale stock changes') });
  }

  let sale;
  let serializedFinalizePhase = 'not-started';
  let customerPointsAfter = null;
  let creditSale = null;
  try {
    function badRequest(message) {
      const err = new Error(message);
      err.status = 400;
      throw err;
    }
    const discount = Math.max(0, Number(payload.discount || 0));
    const taxTotals = computeSaleTaxTotals({
      items: finalItems,
      discount,
      overrideTaxRatePercent: payload.taxOverridePct
    });
    const subtotal = taxTotals.subtotal;
    const tax = taxTotals.tax;
    const revenueTotal = taxTotals.total;
    const profitTotal = revenueTotal - Number(costTotal || 0);
    const loyaltyEnabled = !!settingsData.loyaltyEnabled;
    const earnAmount = Number(settingsData.loyaltyEarnAmount || 0);
    const earnPoints = Number(settingsData.loyaltyEarnPoints || 0);
    const redeemValue = Number(settingsData.loyaltyRedeemValue || 0);
    const minRedeemPoints = Math.max(0, Number(settingsData.loyaltyMinRedeemPoints || 0));
    const maxRedeemPercent = Math.max(0, Math.min(100, Number(settingsData.loyaltyMaxRedeemPercent ?? 50)));

    const earned = (loyaltyEnabled && earnAmount > 0 && earnPoints > 0)
      ? Math.max(0, Math.floor(revenueTotal / earnAmount) * earnPoints)
      : 0;

    let redeemed = 0;
    let loyaltyDiscount = 0;
    if (loyaltyEnabled && customerId) {
      const reqRedeemed = Math.max(0, Math.floor(Number(payload.loyaltyPointsRedeemed || 0)));
      if (reqRedeemed > 0) {
        if (reqRedeemed < minRedeemPoints) badRequest(`Minimum redeem is ${minRedeemPoints} point(s)`);
        const cust = customerDoc && String(customerDoc._id) === String(customerId)
          ? customerDoc
          : await Customer.findById(customerId);
        if (!cust) badRequest('Customer not found');
        const bal = Math.max(0, Math.floor(Number(cust.loyaltyPoints || 0)));
        redeemed = Math.min(reqRedeemed, bal);
        loyaltyDiscount = Math.max(0, redeemed * (Number.isFinite(redeemValue) ? redeemValue : 0));
        const cap = revenueTotal * (maxRedeemPercent / 100);
        if (loyaltyDiscount > cap) {
          loyaltyDiscount = cap;
          redeemed = redeemValue > 0 ? Math.floor(loyaltyDiscount / redeemValue) : 0;
        }
        const disc = Number(payload.discount || 0);
        if (disc + 0.0001 < loyaltyDiscount) badRequest('Discount is less than loyalty discount');
      }
    }

    const payments = Array.isArray(payload.payment_methods)
      ? payload.payment_methods.map(p => ({ type: String(p.type || ''), amount: Math.max(0, Number(p.amount || 0)) }))
      : [];
    const paidOutsideCredit = payments.reduce((sum, p) => sum + Number(p.amount || 0), 0);
    if (!creditPayload && paidOutsideCredit + 0.0001 < revenueTotal) {
      // #region debug-point C:warehouse-payment-incomplete
      await fetch('http://127.0.0.1:7777/event', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: 'warehouse-sale-queue-fail',
          runId: 'pre-fix',
          hypothesisId: 'C',
          location: 'sales.js:post:payment-incomplete',
          msg: '[DEBUG] Backend rejected sale as payment incomplete',
          data: {
            clientId: String(payload?.clientId || ''),
            branchId: String(branchId || ''),
            posType: String(posType || ''),
            inventoryType: String(inventoryType || ''),
            defaultPriceTier: String(defaultPriceTier || ''),
            revenueTotal: Number(revenueTotal || 0),
            subtotal: Number(subtotal || 0),
            discount: Number(discount || 0),
            tax: Number(tax || 0),
            paidOutsideCredit: Number(paidOutsideCredit || 0),
            creditPayloadEnabled: !!creditPayload,
            requestItems: Array.isArray(payload?.items)
              ? payload.items.map((item) => ({
                  productId: String(item?.productId || ''),
                  variantId: String(item?.variantId || ''),
                  qty: Number(item?.qty || 0),
                  price: Number(item?.price || 0),
                  priceTier: String(item?.priceTier || '')
                }))
              : [],
            finalItems: Array.isArray(finalItems)
              ? finalItems.map((item) => ({
                  productId: String(item?.productId || ''),
                  variantId: String(item?.variantId || ''),
                  qty: Number(item?.qty || 0),
                  price: Number(item?.price || 0),
                  priceTier: String(item?.priceTier || '')
                }))
              : [],
            paymentMethods: payments
          },
          ts: Date.now()
        })
      }).catch(() => {});
      // #endregion
      badRequest('Payment incomplete');
    }
    let creditUpfront = 0;
    let creditDueDate = null;
    if (creditPayload) {
      if (!customerId || !customerDoc) badRequest('EasyBuy requires a registered customer');
      creditUpfront = Math.max(0, Math.min(revenueTotal, Number(creditPayload.amountPaidNow || 0)));
      if (Math.abs(paidOutsideCredit - creditUpfront) > 0.005) {
        badRequest('Credit sale payment methods must match the amount paid now');
      }
      creditDueDate = creditPayload.dueDate ? new Date(creditPayload.dueDate) : null;
      if (!creditDueDate || Number.isNaN(creditDueDate.getTime())) badRequest('EasyBuy due date is required');
      const selectedSaleAt = parseTimestamp(payload.saleDateTime || payload.created_at) || new Date();
      const effectiveSaleAt = selectedSaleAt;
      const saleDayStart = new Date(effectiveSaleAt.getFullYear(), effectiveSaleAt.getMonth(), effectiveSaleAt.getDate());
      const dueDayStart = new Date(creditDueDate.getFullYear(), creditDueDate.getMonth(), creditDueDate.getDate());
      if (dueDayStart.getTime() < saleDayStart.getTime()) {
        badRequest('EasyBuy due date cannot be earlier than the sale date');
      }
      const globalPercent = Math.max(0, Math.min(100, Number(settingsData.minimumUpfrontPaymentPercent || 0)));
      const globalFixed = Math.max(0, Number(settingsData.minimumUpfrontPaymentFixed || 0));
      let requiredUpfront = Math.max(revenueTotal * (globalPercent / 100), globalFixed);
      for (const item of finalItems) {
        if (String(item.lineType || '') === 'combo' || !String(item.productId || '').trim()) continue;
        const product = await Product.findOne(productLookupQuery(item.productId));
        const pct = Math.max(0, Math.min(100, Number(product?.minimumCreditPercentage || 0)));
        if (product?.allowCredit === false) {
          badRequest(`${product.name} is not eligible for credit sales`);
        }
        requiredUpfront = Math.max(requiredUpfront, (Number(item.price || 0) * Number(item.qty || 0)) * (pct / 100));
      }
      requiredUpfront = Math.min(revenueTotal, requiredUpfront);
      if (creditUpfront + 0.0001 < requiredUpfront) {
        badRequest(`Minimum upfront payment is ${requiredUpfront.toFixed(2)}`);
      }
      const requestedBalance = Math.max(0, revenueTotal - creditUpfront);
      let liveOutstanding = Math.max(0, Number(customerDoc.outstandingBalance || 0) || 0);
      try {
        const metrics = await updateCustomerCreditMetrics(customerId);
        liveOutstanding = Math.max(0, Number(metrics?.summary?.outstandingBalance ?? liveOutstanding) || 0);
      } catch {}
      const creditLimitCheck = evaluateCustomerCreditSale({
        enforce: !!settingsData.enforceCustomerCreditLimits,
        customer: customerDoc,
        outstanding: liveOutstanding,
        requestedBalance
      });
      if (!creditLimitCheck.ok) {
        badRequest(creditLimitCheck.message || 'Customer exceeds the configured credit limit');
      }
    }

    const defaultCreditPackageName = posType === 'retail' ? 'Credit' : 'Credit Sale';
    const creditPackageId = creditPayload ? String(payload.creditPackageId || '').trim() : '';
    const creditPackageName = creditPayload
      ? (String(payload.creditPackageName || '').trim() || defaultCreditPackageName)
      : '';
    sale = await Sale.create({
      ...payload,
      posType,
      inventoryType,
      defaultPriceTier,
      items: finalItems,
      customerId: customerId || undefined,
      customerCode: customerCode || undefined,
      customerName: customerName || undefined,
      customerPhone: customerPhone || undefined,
      customerAddress: customerAddress || '',
      customerBusinessAddress: customerBusinessAddress || '',
      subtotal,
      discount,
      tax,
      total: revenueTotal,
      payment_methods: payments,
      creditMode: creditPayload
        ? (posType === 'retail' ? 'retail_easybuy' : 'distribution_credit')
        : 'none',
      creditPackageId,
      creditPackageName,
      invoiceSerial,
      receiptNumber,
      creditDueDate: creditPayload ? creditDueDate : undefined,
      creditAmountPaidNow: creditPayload ? creditUpfront : 0,
      creditBalance: creditPayload ? Math.max(0, revenueTotal - creditUpfront) : 0,
      costTotal: Number(costTotal || 0),
      profitTotal: Number(profitTotal || 0),
      loyaltyPointsEarned: earned,
      loyaltyPointsRedeemed: redeemed,
      loyaltyDiscount: loyaltyDiscount,
      discountApprovalId: discountApproval ? String(discountApproval._id || '') : '',
      discountApprovedByName: discountApproval ? String(discountApproval.approvedByName || '') : '',
      discountApprovedByRole: discountApproval ? String(discountApproval.approvedByRole || '') : '',
      discountApprovedAt: discountApproval?.approvedAt || undefined,
      discountCompletedByName: discountApproval ? String(req.user?.name || 'unknown') : '',
      discountCompletedByRole: discountApproval ? String(req.user?.role || '') : '',
      discountCompletedAt: discountApproval ? new Date() : undefined,
      recordedAt: saleTimes.recordedAt,
      saleCapturedAt: saleTimes.saleCapturedAt,
      created_at: saleTimes.effectiveSaleAt,
      isBackdated: saleTimes.isBackdated,
      backdatedByName: saleTimes.backdatedByName
    });
    if (touchedSerializedUnits.length > 0) {
      serializedFinalizePhase = 'started';
      const soldRows = await sellSerializedUnits({
        unitIds: touchedSerializedUnits,
        reservationToken: String(payload.reservationToken || ''),
        saleId: String(sale._id)
      });
      serializedFinalizePhase = 'completed';
      const soldById = new Map(soldRows.map(row => [String(row._id), row]));
      sale.items = sale.items.map(item => ({
        ...(item?.toObject ? item.toObject() : item),
        soldUnits: Array.isArray(item.soldUnitIds)
          ? item.soldUnitIds.map(unitId => {
              const row = soldById.get(String(unitId));
              return row ? { unitId: String(row._id), imei: row.imei || '', serialNumber: row.serialNumber || '' } : null;
            }).filter(Boolean)
          : []
      }));
      await sale.save();
      if (comboUnitsSold.length > 0) {
        try {
          const promotionIds = Array.from(new Set(comboUnitsSold.map((entry) => entry.promotionId)));
          const promotions = await Promotion.find({ _id: { $in: promotionIds } });
          for (const promo of promotions) {
            const pulls = comboUnitsSold.filter((entry) => entry.promotionId === String(promo._id));
            let changed = false;
            pulls.forEach((pull) => {
              const combo = (promo.combos || []).find((row) => String(row.id || '') === pull.comboId);
              if (!combo) return;
              const drop = new Set(pull.unitIds.map(String));
              (combo.items || []).forEach((item) => {
                const before = Array.isArray(item.units) ? item.units.length : 0;
                item.units = (item.units || []).filter((unit) => !drop.has(String(unit.unitId || '')));
                if (item.units.length !== before) changed = true;
              });
            });
            if (changed) {
              promo.markModified('combos');
              await promo.save();
            }
          }
        } catch {}
      }
    }
    if (creditPayload) {
      creditSale = await CreditSale.create({
        customer_id: customerId,
        saleId: String(sale._id),
        branchId,
        posType,
        inventoryType,
        creditPackageId,
        creditPackageName,
        items: finalItems.map(item => ({
          productId: item.productId,
          variantId: item.variantId || '',
          sku: item.sku || '',
          name: item.name || '',
          qty: Number(item.qty || 0),
          price: Number(item.price || 0),
          priceTier: item.priceTier || defaultPriceTier
        })),
        total_amount: revenueTotal,
        amount_paid: creditUpfront,
        balance: Math.max(0, revenueTotal - creditUpfront),
        due_date: creditDueDate,
        penalty_per_day: Math.max(0, Number(settingsData.penaltyPerDay || 0)),
        status: 'active'
      });
      await refreshCreditSaleStatus(creditSale);
      sale.creditSaleId = String(creditSale._id);
      await sale.save();
      await updateCustomerCreditMetrics(customerId);
    }
    if (loyaltyEnabled && customerId && !creditPayload && (earned !== 0 || sale.loyaltyPointsRedeemed !== 0)) {
      const updated = await Customer.findByIdAndUpdate(
        customerId,
        { $inc: { loyaltyPoints: Number(earned || 0) - Number(sale.loyaltyPointsRedeemed || 0) } },
        { new: true }
      );
      customerPointsAfter = updated ? Number(updated.loyaltyPoints || 0) : null;
    }
  } catch (e) {
    try {
      for (let i = touched.length - 1; i >= 0; i--) {
        const t = touched[i];
        setMapQty(t.target.container, t.branchId, t.prev);
        markInventoryModified(t.target);
        const snapId = String(t.target.product?._id || '');
        if (lotSnapshots.has(snapId)) {
          t.target.product.costLots = lotSnapshots.get(snapId);
          if (typeof t.target.product.markModified === 'function') t.target.product.markModified('costLots');
        }
        await t.target.product.save();
      }
      if (touchedSerializedUnits.length > 0) {
        if (serializedFinalizePhase === 'completed' && sale?._id) {
          await ProductUnit.updateMany(
            {
              _id: { $in: touchedSerializedUnits.map(String) },
              soldSaleId: String(sale._id)
            },
            {
              $set: {
                status: 'in_stock',
                reservationToken: '',
                reservedAt: null,
                soldAt: null,
                soldSaleId: ''
              }
            }
          );
        } else {
          await releaseSerializedUnits({ unitIds: touchedSerializedUnits, reservationToken: String(payload.reservationToken || '') });
        }
      }
      if (creditSale?._id) {
        await CreditSale.deleteOne({ _id: creditSale._id });
        if (customerId) {
          await updateCustomerCreditMetrics(customerId);
        }
      }
      if (sale?._id) {
        await Sale.deleteOne({ _id: sale._id });
      }
    } catch {}
    return res.status(safeErrorStatus(e)).json({ error: safeErrorMessage(e, 'Failed to create sale') });
  }

  const payTerms = Array.isArray(sale.payment_methods) ? sale.payment_methods.map(p => {
    const t = String(p.type || '').toLowerCase();
    if (t === 'cash') return 'Cash';
    if (t === 'card') return 'Card';
    if (t === 'mobile' || t === 'momo' || t === 'mobile money') return 'Mobile Money';
    if (t === 'wallet') return 'Wallet';
    if (t === 'easybuy') return 'EasyBuy';
    return t ? (t[0].toUpperCase() + t.slice(1)) : 'Cash';
  }).join(', ') : 'Cash';
  const out = normalizeSaleFinancials(sale?.toObject ? sale.toObject() : sale);
  if (customerPointsAfter != null) out.customerPointsAfter = customerPointsAfter;
  if (creditSale) out.creditSale = creditSale;
  await Promise.all([
    Audit.create({
      actor: sale.sellerName || 'unknown',
      actionType: posType === 'wholesale' ? 'stock_wholesale_sale_deduct' : posType === 'warehouse' ? 'stock_warehouse_sale_deduct' : 'stock_sale_deduct',
      details: withInventoryAudit(
        {
          items: sale.items.map(i => ({ sku: i.sku, qty: i.qty, productId: i.productId || null, variantId: i.variantId || null, priceTier: i.priceTier || defaultPriceTier })),
          invoiceSerial,
          receiptNumber,
          saleCapturedAt: sale.saleCapturedAt || null,
          saleEffectiveAt: sale.created_at || null,
          isBackdated: !!sale.isBackdated,
          inventoryType,
          posType
        },
        sale.items.map((item) => makeInventoryLine({
          productId: item.productId || '',
          productName: item.name || item.productId || '',
          variantId: item.variantId || '',
          branchId: sale.branchId,
          inventoryType,
          delta: -Math.abs(Number(item.qty || 0)),
          remark: receiptNumber
        }))
      ),
      branchId: sale.branchId,
      ts: new Date()
    }).catch(() => {}),
    ServerLog.create({
      level: 'info',
      actor: sale.sellerName || req.user?.name || 'unknown',
      route: '/api/sales',
      method: 'POST',
      status: 200,
      message: `Sale ${sale._id}: ${Array.isArray(sale.items) ? sale.items.map(i => `${i.sku || i.productId} x${i.qty}`).join(', ') : 'items'} @ ${sale.branchId}`,
      details: { invoiceSerial, receiptNumber }
    }).catch(() => {}),
    Invoice.create({
      number: sale.invoiceSerial || '',
      date: sale.created_at || new Date(),
      saleId: String(sale._id),
      source: posType === 'wholesale' ? 'wholesale-pos' : posType === 'warehouse' ? 'warehouse-pos' : 'pos',
      paymentStatus: creditSale ? (Number(creditSale.balance || 0) > 0 ? 'active' : 'paid') : 'paid',
      customer: {
        name: sale.customerName || '',
        phone: sale.customerPhone || '',
        customerCode: sale.customerCode || '',
        customerId: sale.customerId || ''
      },
      items: (sale.items || []).map(i => ({ productId: i.productId || '', sku: i.sku || '', name: i.name, brand: i.brand || '', spec: i.spec || '', qty: i.qty, rate: i.price, per: 'pcs' })),
      subtotal: Number(sale.subtotal || 0),
      tax: Number(sale.tax || 0),
      total: Number(sale.total || 0),
      deliveryNote: 'Physical',
      paymentTerms: payTerms,
      despatchedThrough: 'In person'
    }).catch(() => {}),
    discountApproval
      ? DiscountApproval.updateOne(
        { _id: discountApproval._id, status: { $in: ['approved', 'rejected'] } },
        {
          $set: {
            status: 'completed',
            completedByName: String(req.user?.name || 'unknown'),
            completedByRole: String(req.user?.role || ''),
            completedAt: sale.discountCompletedAt || new Date(),
            completedSaleId: String(sale._id || ''),
            completedInvoiceSerial: String(sale.invoiceSerial || ''),
            completedReceiptNumber: String(sale.receiptNumber || '')
          }
        }
      ).catch(() => null)
      : Promise.resolve(),
    discountApproval
      ? Audit.create({
        actor: String(req.user?.name || sale.sellerName || 'unknown').trim() || 'unknown',
        actionType: 'discount_sale_completed',
        details: {
          discountApprovalId: String(discountApproval._id || ''),
          saleId: String(sale._id || ''),
          invoiceSerial: String(sale.invoiceSerial || ''),
          receiptNumber: String(sale.receiptNumber || ''),
          total: Number(sale.total || 0),
          discount: Number(sale.discount || 0)
        },
        branchId: sale.branchId,
        ts: new Date()
      }).catch(() => {})
      : Promise.resolve()
  ]);
  res.json(out);
});

export default r;
