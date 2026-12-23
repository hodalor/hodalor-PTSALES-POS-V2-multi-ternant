import { Router } from 'express';
import mongoose from 'mongoose';
import Product from '../models/Product.js';
import ProductUnit from '../models/ProductUnit.js';
import Branch from '../models/Branch.js';
import Sale from '../models/Sale.js';
import PurchaseRequest from '../models/PurchaseRequest.js';
import TransferRequest from '../models/TransferRequest.js';
import WholesaleOperation from '../models/WholesaleOperation.js';
import StockCount from '../models/StockCount.js';
import Audit from '../models/Audit.js';
import ServerLog from '../models/ServerLog.js';
import Settings from '../models/Settings.js';
import { requireAuth, requireRoleOrPerm } from '../middleware/auth.js';
import { filterGrantsByFeatureFlags } from '../config/tenantAccess.js';
import { getMapQty, getStockTarget, markInventoryModified, setMapQty } from '../utils/inventory.js';
import { applyCostDelta } from '../utils/costLots.js';
import { normalizeInventoryType, normalizeTrackType } from '../utils/productUnits.js';
import { canCompleteManagerStageAsActor } from '../utils/approvalWorkflow.js';
import { safeErrorMessage, safeErrorStatus } from '../utils/safeError.js';
import { normalizeShelfIds } from '../utils/shelfAssignment.js';

const r = Router();
r.use(requireAuth);

const APPROVE_ROLES = ['Admin', 'Manager', 'SuperAdmin', 'Director'];
const OPEN_STATUSES = ['draft', 'paused', 'pending_approval', 'pending_director', 'pending_manager'];
const DIRECTOR_STATUSES = ['pending_approval', 'pending_director'];
const STOCK_COUNT_VIEW_GRANTS = {
  retail: 'view_retail_stock_count',
  wholesale: 'view_distribution_stock_count',
  warehouse: 'view_warehouse_stock_count'
};
const STOCK_COUNT_APPROVAL_GRANTS = [
  'approve_retail_director', 'approve_retail_manager', 'approve_retail_stock_count_director', 'approve_retail_stock_count_manager', 'approve_adjustments',
  'approve_distribution_director', 'approve_distribution_manager', 'approve_distribution_stock_count_director', 'approve_distribution_stock_count_manager',
  'approve_warehouse_director', 'approve_warehouse_manager', 'approve_warehouse_stock_count_director', 'approve_warehouse_stock_count_manager'
];
const STOCK_COUNT_ACCESS_GRANTS = [...Object.values(STOCK_COUNT_VIEW_GRANTS), ...STOCK_COUNT_APPROVAL_GRANTS];

function userGrants(user) {
  return Array.isArray(user?.grants) ? user.grants : [];
}

function hasGrant(user, keys) {
  const grants = userGrants(user);
  return keys.some((key) => grants.includes(key));
}

function approvalArea(inventoryType) {
  const kind = normalizeInventoryType(inventoryType);
  if (kind === 'warehouse') {
    return {
      director: ['approve_warehouse_director', 'approve_warehouse_stock_count_director'],
      manager: ['approve_warehouse_manager', 'approve_warehouse_stock_count_manager']
    };
  }
  if (kind === 'wholesale') {
    return {
      director: ['approve_distribution_director', 'approve_distribution_stock_count_director'],
      manager: ['approve_distribution_manager', 'approve_distribution_stock_count_manager']
    };
  }
  return {
    director: ['approve_retail_director', 'approve_retail_stock_count_director'],
    manager: ['approve_retail_manager', 'approve_retail_stock_count_manager', 'approve_adjustments']
  };
}

function canDirectorApproveCount(user, inventoryType) {
  const role = String(user?.role || '').toLowerCase();
  if (['admin', 'superadmin', 'director'].includes(role)) return true;
  return hasGrant(user, approvalArea(inventoryType).director);
}

function canManagerApproveCount(user, inventoryType) {
  const role = String(user?.role || '').toLowerCase();
  if (['admin', 'superadmin', 'manager'].includes(role)) return true;
  return hasGrant(user, approvalArea(inventoryType).manager);
}

function isMasterUser(user) {
  return String(user?.role || '').toLowerCase() === 'superadmin' && String(user?.tenantId || '').toLowerCase() === 'master';
}

function accessibleBranchIds(user) {
  const role = String(user?.role || '').toLowerCase();
  if (role === 'admin' || role === 'superadmin' || isMasterUser(user)) return 'all';
  const assigned = user?.assignedBranches ?? 'all';
  if (assigned === 'all') return 'all';
  const ids = new Set();
  if (user?.branchId) ids.add(String(user.branchId));
  (Array.isArray(assigned) ? assigned : (assigned ? [assigned] : [])).forEach((id) => {
    if (id) ids.add(String(id));
  });
  return Array.from(ids);
}

function branchAllowed(user, branchId) {
  const allowed = accessibleBranchIds(user);
  return allowed === 'all' || allowed.includes(String(branchId || ''));
}

async function grantsOf(req) {
  const grants = new Set(userGrants(req.user));
  try {
    const doc = await Settings.findOne({ key: 'default' }).lean();
    const extra = filterGrantsByFeatureFlags(doc?.data?.userGrants?.[req.user?.name] || [], doc?.data?.featureFlags || {});
    extra.forEach((grant) => grants.add(grant));
  } catch {}
  return grants;
}

function skipsCountGrant(user) {
  const role = String(user?.role || '').toLowerCase();
  return role === 'admin' || role === 'superadmin' || isMasterUser(user);
}

function canCountType(user, grants, inventoryType) {
  if (skipsCountGrant(user)) return true;
  const key = STOCK_COUNT_VIEW_GRANTS[normalizeInventoryType(inventoryType)];
  return grants.has(key);
}

function canReadCount(user, grants, count) {
  if (skipsCountGrant(user)) return true;
  if (!branchAllowed(user, count.branchId)) return false;
  const type = normalizeInventoryType(count.inventoryType);
  return canCountType(user, grants, type) || canDirectorApproveCount(user, type) || canManagerApproveCount(user, type);
}

function canWriteCount(user, grants, count) {
  if (skipsCountGrant(user)) return true;
  return branchAllowed(user, count.branchId) && canCountType(user, grants, normalizeInventoryType(count.inventoryType));
}

function deny(res, message) {
  return res.status(403).json({ error: message });
}

function touchParticipant(count, user, action) {
  const userId = String(user?.id || user?._id || '');
  const name = actorName(user);
  const role = String(user?.role || '');
  const now = new Date();
  const list = (count.participants || []).map((row) => (row.toObject ? row.toObject() : { ...row }));
  const index = list.findIndex((row) => (userId && row.userId === userId) || String(row.name || '').toLowerCase() === name.toLowerCase());
  if (index < 0) {
    list.push({ userId, name, role, actions: [action], firstSeenAt: now, lastSeenAt: now });
  } else {
    const actions = new Set(Array.isArray(list[index].actions) ? list[index].actions : []);
    actions.add(action);
    list[index] = {
      ...list[index],
      userId: list[index].userId || userId,
      name,
      role,
      actions: Array.from(actions),
      lastSeenAt: now
    };
  }
  count.participants = list;
  count.markModified('participants');
}

function productLookupQuery(productId) {
  const pid = String(productId || '');
  const or = [{ id: pid }];
  if (mongoose.isValidObjectId(pid)) or.push({ _id: pid });
  return { $or: or };
}

function lineKey(productId, variantId) {
  return `${String(productId || '')}::${String(variantId || '')}`;
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function roundQty(value) {
  return Math.round(num(value) * 1000) / 1000;
}

function actorName(user) {
  return String(user?.name || user?.username || 'unknown');
}

function addMove(map, key, field, amount) {
  const qty = num(amount);
  if (!key || !qty) return;
  const row = map.get(key) || { received: 0, sold: 0, other: 0 };
  row[field] += qty;
  map.set(key, row);
}

function lineItems(doc) {
  const items = Array.isArray(doc?.items) ? doc.items : [];
  if (items.length) return items;
  if (doc?.productId) return [doc];
  return [];
}

function itemQty(item) {
  return num(item?.baseUnits != null ? item.baseUnits : item?.qty);
}

async function bookQtyMap(products, branchId, inventoryType) {
  const serializedIds = [];
  const map = new Map();
  for (const product of products) {
    const productId = String(product.id || product._id || '');
    const trackType = normalizeTrackType(product.trackType);
    const variants = Array.isArray(product.variants) ? product.variants : [];
    if (trackType === 'serialized') {
      if (variants.length) {
        variants.forEach((variant) => serializedIds.push(lineKey(productId, variant.id)));
      } else {
        serializedIds.push(lineKey(productId, ''));
      }
      continue;
    }
    if (variants.length) {
      variants.forEach((variant) => {
        const field = inventoryType === 'warehouse'
          ? variant.warehouseStockByBranch
          : (inventoryType === 'wholesale' ? variant.wholesaleStockByBranch : variant.stockByBranch);
        map.set(lineKey(productId, variant.id), roundQty(getMapQty(field, branchId)));
      });
    } else {
      const field = inventoryType === 'warehouse'
        ? product.warehouseStockByBranch
        : (inventoryType === 'wholesale' ? product.wholesaleStockByBranch : product.stockByBranch);
      map.set(lineKey(productId, ''), roundQty(getMapQty(field, branchId)));
    }
  }
  if (serializedIds.length) {
    const rows = await ProductUnit.aggregate([
      { $match: { branchId: String(branchId), inventoryType, status: 'in_stock' } },
      { $group: { _id: { productId: '$productId', variantId: { $ifNull: ['$variantId', ''] } }, count: { $sum: 1 } } }
    ]);
    rows.forEach((row) => {
      map.set(lineKey(row?._id?.productId, row?._id?.variantId), num(row.count));
    });
    serializedIds.forEach((key) => {
      if (!map.has(key)) map.set(key, 0);
    });
  }
  return map;
}

function buildLine(product, variant, branchId, inventoryType, book) {
  const productId = String(product.id || product._id || '');
  const variantId = variant ? String(variant.id || '') : '';
  const trackType = normalizeTrackType(product.trackType);
  return {
    lineKey: lineKey(productId, variantId),
    productId,
    variantId,
    name: variant ? `${product.name || 'Product'} · ${variant.label || variant.sku || 'Variant'}` : (product.name || 'Product'),
    sku: String((variant && variant.sku) || product.sku || ''),
    category: String(product.category || ''),
    costPrice: num((variant && variant.costPrice) || product.costPrice),
    sellingPrice: num((variant && (variant.retailPrice || variant.price)) || product.retailPrice || product.price),
    shelfIds: normalizeShelfIds(product.shelfIds),
    batchNumber: String(product.batchNumber || product.batch || ''),
    expiryDate: product.expiryDate || null,
    trackType,
    openingQty: num(book.get(lineKey(productId, variantId))),
    receivedQty: 0,
    soldQty: 0,
    otherQty: 0,
    expectedQty: num(book.get(lineKey(productId, variantId))),
    actualQty: null,
    countedAt: null,
    appliedDelta: 0
  };
}

async function snapshotLines(branchId, inventoryType) {
  const products = await Product.find({}).lean();
  const book = await bookQtyMap(products, branchId, inventoryType);
  const lines = [];
  products.forEach((product) => {
    const variants = Array.isArray(product.variants) ? product.variants : [];
    if (variants.length && normalizeTrackType(product.trackType) !== 'serialized') {
      variants.forEach((variant) => lines.push(buildLine(product, variant, branchId, inventoryType, book)));
      return;
    }
    if (variants.length && normalizeTrackType(product.trackType) === 'serialized') {
      variants.forEach((variant) => lines.push(buildLine(product, variant, branchId, inventoryType, book)));
      return;
    }
    lines.push(buildLine(product, null, branchId, inventoryType, book));
  });
  return lines.sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

async function movementMap(count) {
  const branchId = String(count.branchId || '');
  const inventoryType = normalizeInventoryType(count.inventoryType);
  const from = count.startedAt || count.createdAt || new Date();
  const moves = new Map();
  const sales = await Sale.find({
    branchId,
    inventoryType,
    created_at: { $gte: from }
  }).select('items').lean();
  sales.forEach((sale) => {
    (sale.items || []).forEach((item) => {
      if (Array.isArray(item.components) && item.components.length) {
        item.components.forEach((component) => {
          addMove(moves, lineKey(component.productId, component.variantId), 'sold', component.qty);
        });
        return;
      }
      addMove(moves, lineKey(item.productId, item.variantId), 'sold', item.qty);
    });
  });
  if (inventoryType === 'retail') {
    const purchases = await PurchaseRequest.find({
      branchId,
      status: 'approved',
      approved_at: { $gte: from }
    }).select('items productId variantId baseUnits').lean();
    purchases.forEach((doc) => {
      lineItems(doc).forEach((item) => {
        if (item.status === 'cancelled') return;
        addMove(moves, lineKey(item.productId || doc.productId, item.variantId || doc.variantId), 'received', itemQty(item));
      });
    });
    const transfers = await TransferRequest.find({
      status: 'approved',
      approved_at: { $gte: from },
      $or: [{ from: branchId }, { to: branchId }]
    }).select('items productId variantId qty from to').lean();
    transfers.forEach((doc) => {
      const inbound = String(doc.to || '') === branchId;
      const outbound = String(doc.from || '') === branchId;
      lineItems(doc).forEach((item) => {
        if (item.status === 'cancelled') return;
        const key = lineKey(item.productId || doc.productId, item.variantId || doc.variantId);
        const qty = itemQty(item);
        if (inbound) addMove(moves, key, 'received', qty);
        if (outbound) addMove(moves, key, 'other', -qty);
      });
    });
  } else {
    const ops = await WholesaleOperation.find({
      status: 'approved',
      operationArea: inventoryType,
      executedAt: { $gte: from },
      $or: [{ branchId }, { fromBranchId: branchId }, { toBranchId: branchId }]
    }).select('operationType items productId variantId qty adjustmentType fromBranchId toBranchId fromInventoryType toInventoryType').lean();
    ops.forEach((doc) => {
      const type = String(doc.operationType || '');
      lineItems(doc).forEach((item) => {
        if (item.status === 'cancelled') return;
        const key = lineKey(item.productId || doc.productId, item.variantId || doc.variantId);
        const qty = itemQty(item) || num(doc.qty);
        if (type === 'purchase' && String(doc.branchId || doc.toBranchId || '') === branchId) {
          addMove(moves, key, 'received', qty);
        } else if (type === 'refund' && String(doc.branchId || '') === branchId) {
          addMove(moves, key, 'received', qty);
        } else if (type === 'adjustment' && String(doc.branchId || '') === branchId) {
          const signed = String(item.adjustmentType || doc.adjustmentType) === 'decrease' ? -qty : qty;
          addMove(moves, key, signed >= 0 ? 'received' : 'other', signed);
        } else if (type === 'transfer') {
          if (String(doc.toBranchId || '') === branchId && normalizeInventoryType(doc.toInventoryType) === inventoryType) {
            addMove(moves, key, 'received', qty);
          }
          if (String(doc.fromBranchId || '') === branchId && normalizeInventoryType(doc.fromInventoryType) === inventoryType) {
            addMove(moves, key, 'other', -qty);
          }
        }
      });
    });
  }
  return moves;
}

async function refreshOpenCount(count) {
  if (!OPEN_STATUSES.includes(String(count.status || ''))) return count;
  const products = await Product.find({}).lean();
  const book = await bookQtyMap(products, count.branchId, count.inventoryType);
  const moves = await movementMap(count);
  const byKey = new Map((count.lines || []).map((line) => [line.lineKey, line]));
  products.forEach((product) => {
    const variants = Array.isArray(product.variants) ? product.variants : [];
    const rows = variants.length ? variants : [null];
    rows.forEach((variant) => {
      const key = lineKey(product.id || product._id, variant ? variant.id : '');
      if (!byKey.has(key)) {
        const line = buildLine(product, variant, count.branchId, count.inventoryType, book);
        line.openingQty = 0;
        byKey.set(key, line);
      }
    });
  });
  const productById = new Map();
  products.forEach((product) => {
    productById.set(String(product.id || ''), product);
    if (product._id) productById.set(String(product._id), product);
  });
  count.lines = Array.from(byKey.values()).map((line) => {
    const plain = line.toObject?.() || line;
    const product = productById.get(String(plain.productId || ''));
    const identity = {
      ...plain,
      name: plain.name,
      sku: plain.sku,
      category: product ? String(product.category || plain.category || '') : plain.category,
      costPrice: product ? num((product.variants || []).find((variant) => String(variant.id) === String(plain.variantId || ''))?.costPrice || product.costPrice || plain.costPrice) : plain.costPrice,
      sellingPrice: product ? num((product.variants || []).find((variant) => String(variant.id) === String(plain.variantId || ''))?.retailPrice || (product.variants || []).find((variant) => String(variant.id) === String(plain.variantId || ''))?.price || product.retailPrice || product.price || plain.sellingPrice) : plain.sellingPrice,
      shelfIds: product ? normalizeShelfIds(product.shelfIds) : normalizeShelfIds(plain.shelfIds),
      expiryDate: product?.expiryDate || plain.expiryDate || null,
      batchNumber: product ? String(product.batchNumber || product.batch || plain.batchNumber || '') : plain.batchNumber
    };
    if (plain.actualQty != null) {
      return identity;
    }
    const expected = roundQty(book.get(plain.lineKey) || 0);
    const move = moves.get(plain.lineKey) || { received: 0, sold: 0, other: 0 };
    const received = roundQty(move.received);
    const sold = roundQty(move.sold);
    const explained = roundQty(num(plain.openingQty) + received - sold);
    const other = roundQty(expected - explained);
    return {
      ...identity,
      receivedQty: received,
      soldQty: sold,
      otherQty: other,
      expectedQty: expected
    };
  }).sort((a, b) => String(a.name).localeCompare(String(b.name)));
  count.markModified('lines');
  await count.save();
  return count;
}

function summary(lines) {
  const rows = Array.isArray(lines) ? lines : [];
  let matched = 0;
  let shortages = 0;
  let overages = 0;
  let pending = 0;
  let counted = 0;
  let shortageValue = 0;
  let overageValue = 0;
  rows.forEach((line) => {
    if (line.actualQty == null || line.actualQty === '') {
      pending += 1;
      return;
    }
    counted += 1;
    const diff = roundQty(num(line.actualQty) - num(line.expectedQty));
    const amount = Math.round(Math.abs(diff) * num(line.costPrice) * 100) / 100;
    if (diff < 0) {
      shortages += 1;
      shortageValue += amount;
    } else if (diff > 0) {
      overages += 1;
      overageValue += amount;
    } else matched += 1;
  });
  return {
    products: rows.length,
    counted,
    matched,
    shortages,
    overages,
    pending,
    shortageValue: Math.round(shortageValue * 100) / 100,
    overageValue: Math.round(overageValue * 100) / 100
  };
}

function present(count) {
  const doc = count.toObject ? count.toObject() : count;
  return { ...doc, summary: summary(doc.lines) };
}

async function nextNumber() {
  const year = new Date().getFullYear();
  const prefix = `SC-${year}-`;
  const latest = await StockCount.findOne({ number: new RegExp(`^${prefix}`) }).sort({ createdAt: -1 }).select('number').lean();
  const seq = latest ? (Number(String(latest.number).split('-').pop()) || 0) + 1 : 1;
  return `${prefix}${String(seq).padStart(3, '0')}`;
}

r.get('/', requireRoleOrPerm(['Admin', 'SuperAdmin', 'Manager', 'Director'], STOCK_COUNT_ACCESS_GRANTS), async (req, res) => {
  const query = {};
  if (req.query.status) query.status = String(req.query.status);
  if (req.query.branchId) query.branchId = String(req.query.branchId);
  const grants = await grantsOf(req);
  const rows = await StockCount.find(query).sort({ createdAt: -1 }).limit(200);
  res.json(rows.filter((row) => canReadCount(req.user, grants, row)).map((row) => {
    const full = present(row);
    const { lines, ...rest } = full;
    return { ...rest, lineCount: Array.isArray(lines) ? lines.length : 0 };
  }));
});

r.get('/:id', requireRoleOrPerm(['Admin', 'SuperAdmin', 'Manager', 'Director'], STOCK_COUNT_ACCESS_GRANTS), async (req, res) => {
  const count = await StockCount.findById(req.params.id);
  if (!count) return res.status(404).json({ error: 'Stock count not found' });
  const grants = await grantsOf(req);
  if (!canReadCount(req.user, grants, count)) return deny(res, 'This stock count is outside your assigned branches');
  await refreshOpenCount(count);
  res.json(present(count));
});

r.post('/', requireRoleOrPerm(['Admin', 'SuperAdmin', 'Manager', 'Director'], STOCK_COUNT_ACCESS_GRANTS), async (req, res) => {
  try {
    const branchId = String(req.body?.branchId || '').trim();
    if (!branchId) return res.status(400).json({ error: 'Choose a branch' });
    const branch = await Branch.findOne({ id: branchId }).lean();
    const inventoryType = normalizeInventoryType(req.body?.inventoryType || branch?.branchType || 'retail');
    const grants = await grantsOf(req);
    if (!skipsCountGrant(req.user) && !branchAllowed(req.user, branchId)) {
      return deny(res, 'You can only count branches assigned to you');
    }
    if (!canCountType(req.user, grants, inventoryType)) {
      return deny(res, 'You can only count the department assigned to you');
    }
    const existing = await StockCount.findOne({
      branchId,
      inventoryType,
      status: { $in: OPEN_STATUSES }
    }).lean();
    if (existing) {
      return res.status(409).json({ error: 'This branch already has an open stock count. Continue that count or wait until it is approved.', countId: String(existing._id) });
    }
    const countMethod = String(req.body?.countMethod || '').toLowerCase() === 'location' ? 'location' : 'standard';
    const lines = await snapshotLines(branchId, inventoryType);
    const count = await StockCount.create({
      number: await nextNumber(),
      branchId,
      branchName: branch?.name || '',
      inventoryType,
      countMethod,
      title: String(req.body?.title || (countMethod === 'location' ? 'Location-Based Stock Count' : 'Full Stock Count')),
      note: String(req.body?.note || ''),
      status: 'draft',
      startedAt: new Date(),
      initiatorId: String(req.user?.id || req.user?._id || ''),
      initiatorName: actorName(req.user),
      initiatorRole: String(req.user?.role || ''),
      participants: [],
      lines
    });
    touchParticipant(count, req.user, 'started');
    await count.save();
    res.status(201).json(present(count));
  } catch (error) {
    res.status(safeErrorStatus(error)).json({ error: safeErrorMessage(error, 'Could not start stock count') });
  }
});

r.patch('/:id/lines', requireRoleOrPerm(['Admin', 'SuperAdmin', 'Manager', 'Director'], STOCK_COUNT_ACCESS_GRANTS), async (req, res) => {
  const count = await StockCount.findById(req.params.id);
  if (!count) return res.status(404).json({ error: 'Stock count not found' });
  const grants = await grantsOf(req);
  if (!canWriteCount(req.user, grants, count)) return deny(res, 'You can only count branches and departments assigned to you');
  if (!['draft', 'paused'].includes(count.status)) {
    return res.status(400).json({ error: 'This count is locked. Only a draft or paused count can be edited.' });
  }
  const updates = Array.isArray(req.body?.lines) ? req.body.lines : [];
  const byKey = new Map(updates.map((line) => [String(line.lineKey || lineKey(line.productId, line.variantId)), line]));
  const userId = String(req.user?.id || req.user?._id || '');
  const userName = actorName(req.user);
  const products = await Product.find({}).lean();
  const book = await bookQtyMap(products, count.branchId, count.inventoryType);
  const moves = await movementMap(count);
  const countedAt = new Date();
  count.lines = (count.lines || []).map((line) => {
    const update = byKey.get(line.lineKey);
    if (!update || !Object.prototype.hasOwnProperty.call(update, 'actualQty')) return line;
    const raw = update.actualQty;
    const actualQty = raw === '' || raw == null ? null : Math.max(0, roundQty(raw));
    const plain = line.toObject?.() || line;
    if (actualQty == null) {
      return {
        ...plain,
        actualQty: null,
        countedAt: null,
        countedById: '',
        countedByName: ''
      };
    }
    const expected = roundQty(book.get(plain.lineKey) || 0);
    const move = moves.get(plain.lineKey) || { received: 0, sold: 0, other: 0 };
    const received = roundQty(move.received);
    const sold = roundQty(move.sold);
    const explained = roundQty(num(plain.openingQty) + received - sold);
    return {
      ...plain,
      actualQty,
      countedAt,
      countedById: userId,
      countedByName: userName,
      receivedQty: received,
      soldQty: sold,
      otherQty: roundQty(expected - explained),
      expectedQty: expected
    };
  });
  if (count.status === 'paused') count.status = 'draft';
  touchParticipant(count, req.user, 'counted');
  count.markModified('lines');
  await count.save();
  await refreshOpenCount(count);
  res.json(present(count));
});

r.post('/:id/pause', requireRoleOrPerm(['Admin', 'SuperAdmin', 'Manager', 'Director'], STOCK_COUNT_ACCESS_GRANTS), async (req, res) => {
  const count = await StockCount.findById(req.params.id);
  if (!count) return res.status(404).json({ error: 'Stock count not found' });
  const grants = await grantsOf(req);
  if (!canWriteCount(req.user, grants, count)) return deny(res, 'You can only count branches and departments assigned to you');
  if (count.status !== 'draft') return res.status(400).json({ error: 'Only an open count can be paused' });
  count.status = 'paused';
  count.pausedAt = new Date();
  touchParticipant(count, req.user, 'paused');
  await count.save();
  res.json(present(count));
});

r.post('/:id/resume', requireRoleOrPerm(['Admin', 'SuperAdmin', 'Manager', 'Director'], STOCK_COUNT_ACCESS_GRANTS), async (req, res) => {
  const count = await StockCount.findById(req.params.id);
  if (!count) return res.status(404).json({ error: 'Stock count not found' });
  const grants = await grantsOf(req);
  if (!canWriteCount(req.user, grants, count)) return deny(res, 'You can only count branches and departments assigned to you');
  if (count.status !== 'paused') return res.status(400).json({ error: 'Only a paused count can be resumed' });
  count.status = 'draft';
  touchParticipant(count, req.user, 'resumed');
  await refreshOpenCount(count);
  res.json(present(count));
});

r.post('/:id/submit', requireRoleOrPerm(['Admin', 'SuperAdmin', 'Manager', 'Director'], STOCK_COUNT_ACCESS_GRANTS), async (req, res) => {
  const count = await StockCount.findById(req.params.id);
  if (!count) return res.status(404).json({ error: 'Stock count not found' });
  const grants = await grantsOf(req);
  if (!canWriteCount(req.user, grants, count)) return deny(res, 'You can only count branches and departments assigned to you');
  if (!['draft', 'paused'].includes(count.status)) return res.status(400).json({ error: 'This count was already submitted' });
  await refreshOpenCount(count);
  const pending = (count.lines || []).filter((line) => line.actualQty == null).length;
  if (pending > 0 && req.body?.allowPending !== true) {
    return res.status(400).json({ error: `${pending} products still have no physical count. Count them, or submit the lines that are ready.`, pending });
  }
  count.status = 'pending_director';
  count.submittedAt = new Date();
  count.submittedById = String(req.user?.id || req.user?._id || '');
  count.submittedByName = actorName(req.user);
  count.submittedByRole = String(req.user?.role || '');
  count.note = String(req.body?.note || count.note || '');
  touchParticipant(count, req.user, 'submitted');
  await count.save();
  res.json(present(count));
});

r.post('/:id/approve', requireRoleOrPerm(APPROVE_ROLES, STOCK_COUNT_APPROVAL_GRANTS), async (req, res) => {
  const count = await StockCount.findById(req.params.id);
  if (!count) return res.status(404).json({ error: 'Stock count not found' });
  const status = String(count.status || '');
  if (![...DIRECTOR_STATUSES, 'pending_manager'].includes(status)) {
    return res.status(400).json({ error: 'Only a submitted count can be approved' });
  }
  if (!branchAllowed(req.user, count.branchId)) return deny(res, 'This stock count is outside your assigned branches');
  const remark = String(req.body?.remark || '').trim();
  if (!remark) return res.status(400).json({ error: 'A remark is required before this stock count can be approved' });
  if (DIRECTOR_STATUSES.includes(status)) {
    if (!canDirectorApproveCount(req.user, count.inventoryType)) {
      return res.status(403).json({ error: 'Director approval for this department is required' });
    }
    count.status = 'pending_manager';
    count.directorApproverName = actorName(req.user);
    count.directorApproverRole = String(req.user?.role || '');
    count.directorApprovalRemark = remark;
    count.directorApprovedAt = new Date();
    await count.save();
    return res.json(present(count));
  }
  if (!canManagerApproveCount(req.user, count.inventoryType)) {
    return res.status(403).json({ error: 'Manager approval for this department is required' });
  }
  if (!canCompleteManagerStageAsActor(req.user, count.directorApproverName)) {
    return res.status(403).json({ error: 'Manager approval must be a different person from the director approver' });
  }
  try {
    await refreshOpenCount(count);
    const inventoryType = normalizeInventoryType(count.inventoryType);
    const applied = [];
    const serializedVariances = [];
    for (const line of count.lines || []) {
      if (line.actualQty == null) continue;
      const expected = roundQty(line.expectedQty);
      const actual = roundQty(line.actualQty);
      const delta = roundQty(actual - expected);
      if (!delta) {
        line.appliedDelta = 0;
        continue;
      }
      if (line.trackType === 'serialized') {
        line.appliedDelta = 0;
        serializedVariances.push({ product: line.name, sku: line.sku, delta });
        continue;
      }
      const product = await Product.findOne(productLookupQuery(line.productId));
      if (!product) {
        const err = new Error(`Product not found (${line.name || line.productId}). Remove that line or restore the product, then approve again.`);
        err.status = 400;
        throw err;
      }
      const target = getStockTarget(product, line.variantId || '', inventoryType);
      if (!target) {
        const err = new Error(`Could not find stock for ${line.name || line.productId}`);
        err.status = 400;
        throw err;
      }
      const current = roundQty(getMapQty(target.container, count.branchId));
      const next = Math.max(0, roundQty(current + delta));
      setMapQty(target.container, count.branchId, next);
      markInventoryModified(target);
      applyCostDelta(product, {
        variantId: line.variantId || '',
        branchId: count.branchId,
        inventoryType,
        delta: roundQty(next - current),
        unitCost: Number(line.costPrice) > 0 ? Number(line.costPrice) : undefined,
        source: 'stock_count',
        onHandAfter: next
      });
      await product.save();
      line.appliedDelta = roundQty(next - current);
      applied.push({ product: line.name, sku: line.sku, delta: line.appliedDelta });
    }
    count.markModified('lines');
    count.status = 'approved';
    count.approvedAt = new Date();
    count.managerApproverName = actorName(req.user);
    count.managerApproverRole = String(req.user?.role || '');
    count.managerApprovalRemark = remark;
    count.managerApprovedAt = new Date();
    count.approverName = actorName(req.user);
    count.approverRole = String(req.user?.role || '');
    count.approvalRemark = remark;
    await count.save();
    res.json(present(count));
    Promise.resolve().then(async () => {
      await Audit.create({
        actor: actorName(req.user),
        actionType: 'stock_count_approve',
        details: {
          stockCountId: String(count._id),
          number: count.number,
          branchId: count.branchId,
          inventoryType,
          adjustments: applied,
          serializedVariances
        },
        remark: remark || `Approved ${count.number}`,
        branchId: count.branchId
      }).catch(() => {});
      await ServerLog.create({
        level: 'info',
        actor: actorName(req.user),
        route: `/api/stock-counts/${count._id}/approve`,
        method: 'POST',
        status: 200,
        message: `Approved stock count ${count.number}`
      }).catch(() => {});
    });
  } catch (error) {
    console.error('stock count approve failed', error);
    res.status(safeErrorStatus(error)).json({ error: safeErrorMessage(error, 'Could not approve stock count') });
  }
});

r.post('/:id/reject', requireRoleOrPerm(APPROVE_ROLES, STOCK_COUNT_APPROVAL_GRANTS), async (req, res) => {
  const count = await StockCount.findById(req.params.id);
  if (!count) return res.status(404).json({ error: 'Stock count not found' });
  const status = String(count.status || '');
  if (![...DIRECTOR_STATUSES, 'pending_manager'].includes(status)) {
    return res.status(400).json({ error: 'Only a submitted count can be rejected' });
  }
  if (!branchAllowed(req.user, count.branchId)) return deny(res, 'This stock count is outside your assigned branches');
  const directorStage = DIRECTOR_STATUSES.includes(status);
  if (directorStage && !canDirectorApproveCount(req.user, count.inventoryType)) {
    return res.status(403).json({ error: 'Director approval for this department is required' });
  }
  if (!directorStage && !canManagerApproveCount(req.user, count.inventoryType)) {
    return res.status(403).json({ error: 'Manager approval for this department is required' });
  }
  const remark = String(req.body?.remark || '').trim();
  if (!remark) return res.status(400).json({ error: 'A remark is required before this stock count can be rejected' });
  count.status = 'rejected';
  count.rejectedAt = new Date();
  count.approverName = actorName(req.user);
  count.approverRole = String(req.user?.role || '');
  count.rejectionRemark = remark;
  await count.save();
  res.json(present(count));
});

export default r;
