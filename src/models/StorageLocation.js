import mongoose from 'mongoose';
import { createTenantAwareModel } from './_tenantModel.js';

const StorageLocationSchema = new mongoose.Schema({
  id: { type: String, required: true, unique: true, index: true },
  name: { type: String, required: true, trim: true },
  active: { type: Boolean, default: true, index: true },
  sortOrder: { type: Number, default: 0 }
}, { timestamps: true });

const { model, modelFor } = createTenantAwareModel('StorageLocation', StorageLocationSchema);
export { modelFor };
export default model;
