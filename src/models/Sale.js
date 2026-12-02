import mongoose from 'mongoose';
import { createTenantAwareModel } from './_tenantModel.js';

const SaleItemSchema = new mongoose.Schema({
  productId: String,
  lineType: { type: String, default: '' },
  comboId: { type: String, default: '' },
  promotionId: { type: String, default: '' },
  promotionName: { type: String, default: '' },
  profitAmount: { type: Number, default: 0 },
  components: { type: [{ productId: String, variantId: String, name: String, qty: Number, unitIds: { type: [String], default: [] } }], default: [] },
  sku: String,
  name: String,
  brand: String,
  variantId: String,
  spec: String,
  qty: Number,
  price: Number,
  taxRatePercent: { type: Number, default: 0 },
  taxAmount: { type: Number, default: 0 },
  costPrice: Number,
  priceTier: { type: String, default: 'retail' },
  soldUnitIds: { type: [String], default: [] },
  soldUnits: { type: [{ unitId: String, imei: String, serialNumber: String }], default: [] }
}, { _id: false });

const PaymentSchema = new mongoose.Schema({
  type: String,
  amount: Number
}, { _id: false });

const SaleSchema = new mongoose.Schema({
  clientId: { type: String, unique: true, sparse: true, index: true },
  branchId: { type: String, required: true },
  sellerName: { type: String },
  customerId: { type: String, index: true },
  customerCode: { type: String, index: true },
  customerName: { type: String },
  customerPhone: { type: String },
  customerAddress: { type: String, default: '' },
  customerBusinessAddress: { type: String, default: '' },
  items: { type: [SaleItemSchema], default: [] },
  subtotal: { type: Number, default: 0 },
  discount: { type: Number, default: 0 },
  tax: { type: Number, default: 0 },
  total: { type: Number, default: 0 },
  costTotal: { type: Number, default: 0 },
  profitTotal: { type: Number, default: 0 },
  posType: { type: String, enum: ['retail', 'wholesale', 'warehouse'], default: 'retail' },
  inventoryType: { type: String, enum: ['retail', 'wholesale', 'warehouse'], default: 'retail' },
  defaultPriceTier: { type: String, enum: ['retail', 'wholesale', 'warehouse', 'agent'], default: 'retail' },
  loyaltyPointsEarned: { type: Number, default: 0 },
  loyaltyPointsRedeemed: { type: Number, default: 0 },
  loyaltyDiscount: { type: Number, default: 0 },
  invoiceSerial: { type: String },
  receiptNumber: { type: String },
  payment_methods: { type: [PaymentSchema], default: [] },
  creditMode: { type: String, enum: ['none', 'retail_easybuy', 'distribution_credit'], default: 'none' },
  creditPackageId: { type: String, default: '' },
  creditPackageName: { type: String, default: '' },
  creditSaleId: { type: String, index: true },
  creditDueDate: { type: Date },
  creditAmountPaidNow: { type: Number, default: 0 },
  creditBalance: { type: Number, default: 0 },
  discountApprovalId: { type: String, default: '', index: true },
  discountApprovedByName: { type: String, default: '' },
  discountApprovedByRole: { type: String, default: '' },
  discountApprovedAt: { type: Date },
  discountCompletedByName: { type: String, default: '' },
  discountCompletedByRole: { type: String, default: '' },
  discountCompletedAt: { type: Date },
  recordedAt: { type: Date, default: Date.now },
  saleCapturedAt: { type: Date, default: Date.now },
  created_at: { type: Date, default: Date.now },
  isBackdated: { type: Boolean, default: false },
  backdatedByName: { type: String, default: '' }
}, { timestamps: true });

SaleSchema.index({ created_at: -1 });
SaleSchema.index({ branchId: 1, created_at: 1 });

const { model, modelFor } = createTenantAwareModel('Sale', SaleSchema);
export { modelFor };
export default model;
