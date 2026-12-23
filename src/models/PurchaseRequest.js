import mongoose from 'mongoose';
import { createTenantAwareModel } from './_tenantModel.js';

const PurchaseRequestItemSchema = new mongoose.Schema({
  lineId: { type: String, default: '' },
  productId: String,
  variantId: String,
  name: { type: String, default: '' },
  productName: { type: String, default: '' },
  sku: { type: String, default: '' },
  baseUnits: Number,
  serializedEntries: { type: [{ imei: String, serialNumber: String }], default: [] },
  pack: String,
  supplier: String,
  cost: Number,
  costPerUnit: Number,
  expiryDate: Date,
  remark: String,
  shelfIds: { type: [String], default: [] },
  status: { type: String, enum: ['pending', 'accepted', 'cancelled'], default: 'pending' }
}, { _id: false });

const PurchaseRequestSchema = new mongoose.Schema({
  clientId: { type: String, unique: true, sparse: true, index: true },
  productId: String,
  productName: { type: String, default: '' },
  variantId: String,
  branchId: String,
  baseUnits: Number,
  pack: String,
  supplier: String,
  transactionTitle: String,
  cost: Number,
  costPerUnit: Number,
  expiryDate: Date,
  remark: String,
  items: { type: [PurchaseRequestItemSchema], default: [] },
  initiatorName: String,
  initiatorRole: String,
  status: { type: String, default: 'pending_approval' },
  directorApproverName: String,
  directorApproverRole: String,
  directorApprovalRemark: String,
  directorApproved_at: Date,
  managerApproverName: String,
  managerApproverRole: String,
  managerApprovalRemark: String,
  managerApproved_at: Date,
  approverName: String,
  approverRole: String,
  approvalRemark: String,
  rejectionRemark: String,
  approved_at: Date,
  rejected_at: Date
}, { timestamps: true });

PurchaseRequestSchema.index({ branchId: 1, status: 1, createdAt: -1 });

const { model, modelFor } = createTenantAwareModel('PurchaseRequest', PurchaseRequestSchema);
export { modelFor };
export default model;
