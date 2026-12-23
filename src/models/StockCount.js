import mongoose from 'mongoose';
import { createTenantAwareModel } from './_tenantModel.js';

const StockCountLineSchema = new mongoose.Schema({
  lineKey: { type: String, required: true },
  productId: { type: String, required: true },
  variantId: { type: String, default: '' },
  name: { type: String, default: '' },
  sku: { type: String, default: '' },
  category: { type: String, default: '' },
  costPrice: { type: Number, default: 0 },
  sellingPrice: { type: Number, default: 0 },
  shelfIds: { type: [String], default: [] },
  batchNumber: { type: String, default: '' },
  expiryDate: { type: Date, default: null },
  trackType: { type: String, enum: ['quantity', 'serialized'], default: 'quantity' },
  openingQty: { type: Number, default: 0 },
  receivedQty: { type: Number, default: 0 },
  soldQty: { type: Number, default: 0 },
  otherQty: { type: Number, default: 0 },
  expectedQty: { type: Number, default: 0 },
  actualQty: { type: Number, default: null },
  countedAt: { type: Date, default: null },
  countedById: { type: String, default: '' },
  countedByName: { type: String, default: '' },
  appliedDelta: { type: Number, default: 0 }
}, { _id: false });

const StockCountParticipantSchema = new mongoose.Schema({
  userId: { type: String, default: '' },
  name: { type: String, default: '' },
  role: { type: String, default: '' },
  actions: { type: [String], default: [] },
  firstSeenAt: { type: Date, default: Date.now },
  lastSeenAt: { type: Date, default: Date.now }
}, { _id: false });

const StockCountSchema = new mongoose.Schema({
  number: { type: String, required: true },
  branchId: { type: String, required: true, index: true },
  branchName: { type: String, default: '' },
  inventoryType: { type: String, enum: ['retail', 'wholesale', 'warehouse'], default: 'retail' },
  title: { type: String, default: 'Full Stock Count' },
  countMethod: { type: String, enum: ['standard', 'location'], default: 'standard' },
  note: { type: String, default: '' },
  status: {
    type: String,
    enum: ['draft', 'paused', 'pending_approval', 'pending_director', 'pending_manager', 'approved', 'rejected'],
    default: 'draft',
    index: true
  },
  startedAt: { type: Date, default: Date.now },
  pausedAt: { type: Date, default: null },
  submittedAt: { type: Date, default: null },
  approvedAt: { type: Date, default: null },
  rejectedAt: { type: Date, default: null },
  initiatorId: { type: String, default: '' },
  initiatorName: { type: String, default: '' },
  initiatorRole: { type: String, default: '' },
  submittedById: { type: String, default: '' },
  submittedByName: { type: String, default: '' },
  submittedByRole: { type: String, default: '' },
  participants: { type: [StockCountParticipantSchema], default: [] },
  directorApproverName: { type: String, default: '' },
  directorApproverRole: { type: String, default: '' },
  directorApprovalRemark: { type: String, default: '' },
  directorApprovedAt: { type: Date, default: null },
  managerApproverName: { type: String, default: '' },
  managerApproverRole: { type: String, default: '' },
  managerApprovalRemark: { type: String, default: '' },
  managerApprovedAt: { type: Date, default: null },
  approverName: { type: String, default: '' },
  approverRole: { type: String, default: '' },
  approvalRemark: { type: String, default: '' },
  rejectionRemark: { type: String, default: '' },
  lines: { type: [StockCountLineSchema], default: [] }
}, { timestamps: true });

StockCountSchema.index({ branchId: 1, inventoryType: 1, status: 1, createdAt: -1 });

const { model, modelFor } = createTenantAwareModel('StockCount', StockCountSchema);
export { modelFor };
export default model;
