import { Router } from 'express';
import crypto from 'crypto';
import StorageLocation from '../models/StorageLocation.js';
import { requireAuth, requireRoleOrPerm } from '../middleware/auth.js';
import { safeErrorMessage, safeErrorStatus } from '../utils/safeError.js';

const r = Router();
r.use(requireAuth);

const MANAGE_ROLES = ['Admin', 'SuperAdmin', 'Manager'];
const CREATE_ROLES = ['Admin', 'SuperAdmin', 'Manager', 'Inventory Staff'];
const CREATE_GRANTS = [
  'edit_products',
  'add_products',
  'add_purchases',
  'add_wholesale_purchases',
  'add_warehouse_purchases'
];

function present(row) {
  const doc = row?.toObject ? row.toObject() : row;
  return {
    id: String(doc?.id || doc?._id || ''),
    name: String(doc?.name || ''),
    active: doc?.active !== false,
    sortOrder: Number(doc?.sortOrder || 0),
    createdAt: doc?.createdAt || null,
    updatedAt: doc?.updatedAt || null
  };
}

r.get('/', async (req, res) => {
  const includeInactive = String(req.query?.includeInactive || '') === '1' || String(req.query?.includeInactive || '').toLowerCase() === 'true';
  const query = includeInactive ? {} : { active: { $ne: false } };
  const rows = await StorageLocation.find(query).sort({ sortOrder: 1, name: 1 }).lean();
  res.json(rows.map(present));
});

r.post('/', requireRoleOrPerm(CREATE_ROLES, CREATE_GRANTS), async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Shelf name is required' });
    const existing = await StorageLocation.findOne({ name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') });
    if (existing) {
      if (existing.active === false) {
        existing.active = true;
        await existing.save();
      }
      return res.json(present(existing));
    }
    const count = await StorageLocation.countDocuments();
    const created = await StorageLocation.create({
      id: `shelf_${crypto.randomUUID()}`,
      name,
      active: true,
      sortOrder: count + 1
    });
    res.status(201).json(present(created));
  } catch (error) {
    res.status(safeErrorStatus(error)).json({ error: safeErrorMessage(error, 'Could not create shelf') });
  }
});

r.patch('/:id', requireRoleOrPerm(MANAGE_ROLES, ['edit_products']), async (req, res) => {
  try {
    const row = await StorageLocation.findOne({ id: String(req.params.id || '') });
    if (!row) return res.status(404).json({ error: 'Shelf not found' });
    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'name')) {
      const name = String(req.body.name || '').trim();
      if (!name) return res.status(400).json({ error: 'Shelf name is required' });
      const clash = await StorageLocation.findOne({
        id: { $ne: row.id },
        name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')
      }).lean();
      if (clash) return res.status(409).json({ error: 'A shelf with that name already exists' });
      row.name = name;
    }
    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'active')) {
      row.active = req.body.active !== false && req.body.active !== 'false';
    }
    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'sortOrder')) {
      const sortOrder = Number(req.body.sortOrder);
      if (Number.isFinite(sortOrder)) row.sortOrder = sortOrder;
    }
    await row.save();
    res.json(present(row));
  } catch (error) {
    res.status(safeErrorStatus(error)).json({ error: safeErrorMessage(error, 'Could not update shelf') });
  }
});

export default r;
