import { useDispatch, useSelector } from 'react-redux';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { buildBrandedReceiptHtml, printReceiptHtml } from '../utils/print';
import { buildInvoiceA4Html, printInvoiceA4 } from '../utils/invoicePrint';
import { escposReceipt, downloadText } from '../utils/escpos';
import { formatCurrency } from '../utils/currency';
import { exportCsv, exportTablePdf } from '../utils/exporters';
import OfflineQueueIndicator from '../components/OfflineQueueIndicator';
import * as salesApi from '../api/sales';
import { removeSales } from '../store/salesSlice';
import { useToast } from '../components/ToastProvider';
import InlineSpinner from '../components/InlineSpinner';
import BranchSelect from '../components/BranchSelect';
import { getProductBrand } from '../utils/productSearch';
import Modal from '../components/Modal';
import { getCreditModeLabel, getSaleRangeTotals, getSaleSettlementStatus } from '../utils/saleAccounting';
import { formatDateTime } from '../utils/dateFormat';
import { listQueuedSales } from '../offline/queuedSales';

function pad2(value) {
  return String(value).padStart(2, '0');
}

function getLocalDateTimeParts(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  return {
    date: `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`,
    time: `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
  };
}

function buildLocalDateTime(dateValue, timeValue) {
  const date = String(dateValue || '').trim();
  const time = String(timeValue || '').trim();
  if (!date) return null;
  const parsed = new Date(`${date}T${time || '00:00'}`);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function parseRangeStart(value) {
  if (!value) return null;
  const dt = new Date(`${value}T00:00:00`);
  return Number.isNaN(dt.getTime()) ? null : dt;
}

function parseRangeEnd(value) {
  if (!value) return null;
  const dt = new Date(`${value}T23:59:59.999`);
  return Number.isNaN(dt.getTime()) ? null : dt;
}

function isDateWithinRange(value, fromDate = null, toDate = null) {
  const dt = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(dt.getTime())) return false;
  if (fromDate && dt.getTime() < fromDate.getTime()) return false;
  if (toDate && dt.getTime() > toDate.getTime()) return false;
  return true;
}

function getSaleBookedCost(sale) {
  const stored = Number(sale?.costTotal || 0);
  if (Number.isFinite(stored) && stored > 0) return stored;
  return Array.isArray(sale?.items)
    ? sale.items.reduce((sum, item) => sum + ((Number(item?.costPrice || 0) || 0) * (Number(item?.qty || 0) || 0)), 0)
    : 0;
}

function getSaleDisplaySubtotal(sale) {
  const stored = Number(sale?.subtotal);
  const itemsSubtotal = Array.isArray(sale?.items)
    ? sale.items.reduce((sum, item) => sum + ((Number(item?.price || 0) || 0) * (Number(item?.qty || 0) || 0)), 0)
    : 0;
  if (Number.isFinite(stored) && (stored !== 0 || itemsSubtotal === 0)) return stored;
  return itemsSubtotal;
}

function getSaleDisplayTotal(sale) {
  const stored = Number(sale?.total);
  const subtotal = getSaleDisplaySubtotal(sale);
  const discount = Math.max(0, Number(sale?.discount || 0));
  const tax = Math.max(0, Number(sale?.tax || 0));
  const computed = subtotal - discount + tax;
  if (Number.isFinite(stored) && (stored !== 0 || computed === 0)) return stored;
  return computed;
}

function getSaleBookedProfit(sale) {
  const stored = Number(sale?.profitTotal || 0);
  if (Number.isFinite(stored) && (stored !== 0 || getSaleDisplayTotal(sale) === 0)) return stored;
  return getSaleDisplayTotal(sale) - getSaleBookedCost(sale);
}

function isRefundSale(sale) {
  if (getSaleDisplayTotal(sale) < 0) return true;
  if ((Array.isArray(sale?.payment_methods) ? sale.payment_methods : []).some((row) => String(row?.type || '').trim().toLowerCase() === 'refund')) return true;
  return (Array.isArray(sale?.items) ? sale.items : []).some((item) => String(item?.name || '').trim().toUpperCase().startsWith('REFUND '));
}

function amountCellStyle(value) {
  return {
    color: Number(value || 0) < 0 ? '#dc2626' : undefined,
    fontWeight: 800
  };
}

function buildApprovedRefundInfoMap(refunds = []) {
  const map = new Map();
  (Array.isArray(refunds) ? refunds : []).forEach((refund) => {
    if (String(refund?.status || '').trim().toLowerCase() !== 'approved') return;
    const saleId = String(refund?.saleId || '').trim();
    if (!saleId) return;
    const current = map.get(saleId) || { amount: 0, hasFull: false, count: 0 };
    current.amount += Math.abs(Number(refund?.requestedAmount || 0));
    current.hasFull = current.hasFull || String(refund?.type || '').trim().toLowerCase() === 'full';
    current.count += 1;
    map.set(saleId, current);
  });
  return map;
}

function getSaleRefundBadge(sale, approvedRefundInfoMap) {
  const saleId = String(sale?.id || sale?._id || sale?.clientId || '').trim();
  const info = saleId ? approvedRefundInfoMap.get(saleId) : null;
  if (!info) return null;
  return info.hasFull ? 'fully_refunded' : 'part_refunded';
}

function isTemporaryReference(value) {
  const text = String(value || '').trim().toUpperCase();
  return text.startsWith('TMP-') || text.startsWith('OFF-');
}

function isTemporarySaleRecord(sale) {
  return !!(
    sale?.offline
    || sale?.syncPending
    || String(sale?.clientId || '').startsWith('offline-sale-')
    || isTemporaryReference(sale?.invoiceSerial)
    || isTemporaryReference(sale?.receiptNumber)
  );
}

function normalizeSavedPrintMode(value, fallback = 'receipt') {
  const next = String(value || '').trim().toLowerCase();
  return ['receipt', 'invoice'].includes(next) ? next : fallback;
}

function getSaleRecordLabel(sale) {
  return isTemporarySaleRecord(sale) ? 'Temporary / Queued' : 'Server Record';
}

function getSalePrimaryReference(sale) {
  return sale?.invoiceSerial || sale?.receiptNumber || sale?.clientId || sale?.id || sale?._id || '—';
}

function getSaleTypeLabel(sale) {
  return String(sale?.posType || 'retail') === 'wholesale'
    ? 'Distribution'
    : String(sale?.posType || 'retail') === 'warehouse'
      ? 'Warehouse'
      : 'Retail';
}

function getSaleItemSearchText(item, productBrandById) {
  return [
    String(item?.name || ''),
    String(item?.spec || ''),
    String(item?.sku || ''),
    String(item?.brand || ''),
    String(productBrandById.get(String(item?.productId || '')) || '')
  ].join(' ');
}

function getSaleItemsSearchText(sale, productBrandById) {
  return Array.isArray(sale?.items)
    ? sale.items.map((item) => getSaleItemSearchText(item, productBrandById)).join(' ')
    : '';
}

function getMatchingSaleItems(sale, productQuery, productBrandById) {
  const items = Array.isArray(sale?.items) ? sale.items : [];
  const query = String(productQuery || '').trim().toLowerCase();
  if (!query) return items;
  return items.filter((item) => getSaleItemSearchText(item, productBrandById).toLowerCase().includes(query));
}

function getSaleLineAmount(item) {
  return (Number(item?.price) || 0) * (Number(item?.qty) || 0);
}

function getSaleLineCost(item) {
  return (Number(item?.costPrice) || 0) * (Number(item?.qty) || 0);
}

function getMatchingProductTotals(sale, productQuery, productBrandById) {
  const matching = getMatchingSaleItems(sale, productQuery, productBrandById);
  const qty = matching.reduce((sum, item) => sum + (Number(item?.qty) || 0), 0);
  const lineAmount = matching.reduce((sum, item) => sum + getSaleLineAmount(item), 0);
  const cost = matching.reduce((sum, item) => sum + getSaleLineCost(item), 0);
  const allItems = Array.isArray(sale?.items) ? sale.items : [];
  const allAmount = allItems.reduce((sum, item) => sum + getSaleLineAmount(item), 0);
  const charged = getSaleDisplayTotal(sale);
  const share = allAmount > 0 ? lineAmount / allAmount : (matching.length > 0 && allItems.length === matching.length ? 1 : 0);
  const amount = allAmount > 0 ? charged * share : lineAmount;
  return {
    qty,
    amount,
    cost,
    profit: amount - cost,
    creditOut: Number(sale?.outstandingTotal || sale?.outstandingBalance || 0) * (allAmount > 0 ? share : 0)
  };
}

function SalesPage() {
  const dispatch = useDispatch();
  const refunds = useSelector(s => s.refunds.requests || []);
  const products = useSelector(s => s.products.products);
  const customers = useSelector(s => s.customers.customers);
  const settings = useSelector(s => s.settings);
  const branches = useSelector(s => s.branches.branches);
  const auth = useSelector(s => s.auth);
  const [pageSales, setPageSales] = useState([]);
  const roleLower = String(auth.role || '').toLowerCase();
  const grants = Array.isArray(auth.grants) ? auth.grants : [];
  const canViewRevenue = roleLower === 'superadmin' || roleLower === 'admin' || grants.includes('view_revenue') || grants.includes('view_financials');
  const canViewProfit = roleLower === 'superadmin' || roleLower === 'admin' || grants.includes('view_profit') || grants.includes('view_financials');
  const canViewCost = canViewProfit;
  const canBackdateSales = roleLower === 'superadmin' || roleLower === 'admin' || grants.includes('backdate_sales');
  const canEditCreditPackage = canBackdateSales;
  const canViewCashierCompetitionAll = roleLower === 'superadmin' || roleLower === 'admin' || grants.includes('view_dashboard_cashier_all') || grants.includes('view_dashboard_branch_comparison_all');
  const canViewCashierCompetitionAssigned = canViewCashierCompetitionAll || grants.includes('view_dashboard_cashier_assigned') || grants.includes('view_dashboard_branch_comparison_assigned');
  const toast = useToast();
  const canSeeAll = roleLower === 'admin' || roleLower === 'superadmin';
  const canDeleteSales = roleLower === 'superadmin';
  const assigned = auth.user?.assignedBranches || 'all';
  const allowedBranches = useMemo(() => {
    if (canSeeAll || assigned === 'all') return branches;
    const ids = new Set(Array.isArray(assigned) ? assigned.map(String) : [String(assigned)]);
    return (branches || []).filter(branch => ids.has(String(branch.id)));
  }, [assigned, branches, canSeeAll]);
  const [saleKind, setSaleKind] = useState('all'); // all, retail, wholesale, warehouse
  const [creditKind, setCreditKind] = useState('all'); // all, non_credit, retail_easybuy, wholesale_credit, warehouse_credit
  const [creditPackageFilter, setCreditPackageFilter] = useState('all');
  const [tab, setTab] = useState('sales'); // sales, leaderboard, branches
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [searchTerm, setSearchTerm] = useState('');
  const [productSearchTerm, setProductSearchTerm] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [periodMode, setPeriodMode] = useState('range');
  const [settlementFilter, setSettlementFilter] = useState('all');
  const [recordSourceFilter, setRecordSourceFilter] = useState('all');
  const [selectedBranchId, setSelectedBranchId] = useState('');
  const [selectedSaleIds, setSelectedSaleIds] = useState([]);
  const [bulkAction, setBulkAction] = useState('');
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [loadingSales, setLoadingSales] = useState(false);
  const [editingSale, setEditingSale] = useState(null);
  const [editingSaleDate, setEditingSaleDate] = useState('');
  const [editingSaleTime, setEditingSaleTime] = useState('');
  const [editingSaleSaving, setEditingSaleSaving] = useState(false);
  const [editingCreditPackageSale, setEditingCreditPackageSale] = useState(null);
  const [editingCreditPackageName, setEditingCreditPackageName] = useState('');
  const [editingCreditPackageSaving, setEditingCreditPackageSaving] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [exportFormat, setExportFormat] = useState('csv');
  const [exportFieldKeys, setExportFieldKeys] = useState(() => {
    try {
      const parsed = JSON.parse(localStorage.getItem('ptsales.salesExportFields.v2') || 'null');
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  });
  const customerLocationByKey = useMemo(() => {
    const map = new Map();
    (customers || []).forEach((customer) => {
      const location = [customer?.address, customer?.businessAddress].map((value) => String(value || '').trim()).filter(Boolean).join(' • ');
      if (!location) return;
      const id = String(customer.id || customer._id || '');
      const code = String(customer.customerCode || '');
      if (id) map.set(id, location);
      if (code) map.set(`code:${code}`, location);
    });
    return map;
  }, [customers]);
  const productBrandById = useMemo(() => {
    const map = new Map();
    (products || []).forEach((product) => {
      map.set(String(product.id || ''), getProductBrand(product));
    });
    return map;
  }, [products]);
  const configuredCreditPackages = useMemo(() => {
    const configured = Array.isArray(settings.creditPackages) ? settings.creditPackages.map((item) => String(item || '').trim()).filter(Boolean) : [];
    const discovered = pageSales
      .filter((sale) => String(sale?.creditMode || '').trim().toLowerCase() !== 'none' && String(sale?.creditMode || '').trim().toLowerCase() !== 'non_credit')
      .map((sale) => String(getCreditModeLabel(sale) || '').trim())
      .filter((label) => label && label !== 'Non Credit');
    return Array.from(new Set([...configured, ...discovered]));
  }, [pageSales, settings.creditPackages]);
  const approvedRefundInfoMap = useMemo(() => buildApprovedRefundInfoMap(refunds), [refunds]);
  const loadPageSales = useCallback(async () => {
    const params = { all: true, limit: 8000 };
    if (selectedBranchId) params.branchId = selectedBranchId;
    const fromDate = periodMode === 'all_time' ? null : parseRangeStart(dateFrom);
    const toDate = periodMode === 'all_time' ? null : parseRangeEnd(dateTo);
    if (fromDate) params.from = fromDate.toISOString();
    if (toDate) params.to = toDate.toISOString();
    setLoadingSales(true);
    try {
      const [rows, queuedRows] = await Promise.all([
        salesApi.list(params),
        listQueuedSales()
      ]);
      const queued = (Array.isArray(queuedRows) ? queuedRows : []).filter((sale) => (
        periodMode === 'all_time' || isDateWithinRange(sale?.created_at, fromDate, toDate)
      ));
      setPageSales((Array.isArray(rows) ? rows : []).concat(queued));
    } catch (e) {
      toast.show(String(e?.message || 'Failed to load sales'), { type: 'error' });
    } finally {
      setLoadingSales(false);
    }
  }, [dateFrom, dateTo, periodMode, selectedBranchId, toast]);
  useEffect(() => {
    void loadPageSales();
  }, [loadPageSales]);
  const branchLabel = useCallback((sale) => (
    sale.branchName || (branches.find(b => b.id === sale.branchId)?.name || sale.branchId || '-')
  ), [branches]);
  const canUseCompetitionScope = canViewCashierCompetitionAssigned;
  const competitionAllowedBranchIds = useMemo(() => {
    if (canViewCashierCompetitionAll) return (branches || []).map((branch) => String(branch.id || '')).filter(Boolean);
    return allowedBranches.map((branch) => String(branch.id || '')).filter(Boolean);
  }, [allowedBranches, branches, canViewCashierCompetitionAll]);
  const competitionAllowedBranchIdSet = useMemo(() => new Set(competitionAllowedBranchIds), [competitionAllowedBranchIds]);
  const filteredByBranch = useMemo(() => {
    let list = pageSales;
    if (tab === 'leaderboard' || tab === 'branches') {
      if (selectedBranchId) {
        list = list.filter(sale => String(sale.branchId || '') === String(selectedBranchId));
      } else if (canUseCompetitionScope) {
        list = list.filter(sale => competitionAllowedBranchIdSet.has(String(sale.branchId || '')));
      }
      return list;
    }
    if (selectedBranchId) {
      list = list.filter(sale => String(sale.branchId || '') === String(selectedBranchId));
      return list;
    }
    return list;
  }, [canUseCompetitionScope, competitionAllowedBranchIdSet, pageSales, selectedBranchId, tab]);
  const filteredSales = useMemo(() => {
    let list = filteredByBranch;
    const fromDate = periodMode === 'all_time' ? null : parseRangeStart(dateFrom);
    const toDate = periodMode === 'all_time' ? null : parseRangeEnd(dateTo);
    if (roleLower === 'cashier' && !canUseCompetitionScope) {
      const me = String(auth.user?.name || '').trim().toLowerCase();
      list = list.filter(s => String(s.sellerName || '').trim().toLowerCase() === me);
    }
    if (periodMode !== 'all_time' && (fromDate || toDate)) {
      list = list.filter((sale) => isDateWithinRange(sale?.created_at, fromDate, toDate));
    }
    if (saleKind === 'retail') {
      list = list.filter(s => String(s.posType || 'retail') === 'retail');
    } else if (saleKind === 'wholesale') {
      list = list.filter(s => String(s.posType || 'retail') === 'wholesale');
    } else if (saleKind === 'warehouse') {
      list = list.filter(s => String(s.posType || 'retail') === 'warehouse');
    }
    if (creditKind === 'non_credit') {
      list = list.filter(s => !['retail_easybuy', 'distribution_credit'].includes(String(s.creditMode || '').trim().toLowerCase()));
    } else if (creditKind === 'retail_easybuy') {
      list = list.filter(s => String(s.creditMode || '').trim().toLowerCase() === 'retail_easybuy');
    } else if (creditKind === 'wholesale_credit') {
      list = list.filter(s => String(s.creditMode || '').trim().toLowerCase() === 'distribution_credit' && String(s.posType || 'retail') === 'wholesale');
    } else if (creditKind === 'warehouse_credit') {
      list = list.filter(s => String(s.creditMode || '').trim().toLowerCase() === 'distribution_credit' && String(s.posType || 'retail') === 'warehouse');
    }
    if (creditPackageFilter === 'non_credit') {
      list = list.filter((sale) => !String(sale.creditPackageName || '').trim());
    } else if (creditPackageFilter !== 'all') {
      list = list.filter((sale) => String(sale.creditPackageName || '').trim() === creditPackageFilter);
    }
    if (settlementFilter === 'incomplete') {
      list = list.filter((sale) => getSaleSettlementStatus(sale) === 'incomplete');
    } else if (settlementFilter === 'completed') {
      list = list.filter((sale) => getSaleSettlementStatus(sale) === 'completed');
    }
    if (recordSourceFilter === 'temporary') {
      list = list.filter((sale) => isTemporarySaleRecord(sale));
    } else if (recordSourceFilter === 'server') {
      list = list.filter((sale) => !isTemporarySaleRecord(sale));
    }
    const productQuery = String(productSearchTerm || '').trim().toLowerCase();
    if (productQuery) {
      list = list.filter((sale) => getSaleItemsSearchText(sale, productBrandById).toLowerCase().includes(productQuery));
    }
    const q = String(searchTerm || '').trim().toLowerCase();
    if (q) {
      list = list.filter((sale) => {
        const itemText = getSaleItemsSearchText(sale, productBrandById);
        const fields = [
          String(sale.invoiceSerial || ''),
          String(sale.receiptNumber || ''),
          String(sale.clientId || ''),
          String(sale.id || sale._id || ''),
          getSaleRecordLabel(sale),
          String(sale.sellerName || ''),
          String(sale.customerName || ''),
          String(sale.customerBusinessName || ''),
          String(sale.customerCode || ''),
          String(branchLabel(sale) || ''),
          itemText
        ].join(' ').toLowerCase();
        return fields.includes(q);
      });
    }
    list = list.filter((sale) => !isRefundSale(sale));
    return list;
  }, [auth.user?.name, branchLabel, canUseCompetitionScope, creditKind, creditPackageFilter, dateFrom, dateTo, filteredByBranch, periodMode, productBrandById, productSearchTerm, recordSourceFilter, roleLower, saleKind, searchTerm, settlementFilter]);

  const creditPackageOptions = useMemo(() => {
    return Array.from(new Set(
      (pageSales || [])
        .map((sale) => String(sale.creditPackageName || '').trim())
        .filter(Boolean)
    )).sort((a, b) => a.localeCompare(b));
  }, [pageSales]);

  const summary = useMemo(() => {
    const summarySales = filteredSales.filter((sale) => !getSaleRefundBadge(sale, approvedRefundInfoMap));
    const fromDate = periodMode === 'all_time' ? null : parseRangeStart(dateFrom);
    const toDate = periodMode === 'all_time' ? null : parseRangeEnd(dateTo);
    const productQuery = String(productSearchTerm || '').trim();
    const productTotals = productQuery
      ? summarySales.map((sale) => getMatchingProductTotals(sale, productQuery, productBrandById))
      : [];
    const totalRevenue = productQuery
      ? productTotals.reduce((sum, row) => sum + row.amount, 0)
      : summarySales.reduce((sum, sale) => sum + getSaleRangeTotals(sale, fromDate, toDate).revenue, 0);
    const totalProfit = productQuery
      ? productTotals.reduce((sum, row) => sum + row.profit, 0)
      : summarySales.reduce((sum, sale) => sum + getSaleRangeTotals(sale, fromDate, toDate).profit, 0);
    const totalCost = productQuery
      ? productTotals.reduce((sum, row) => sum + row.cost, 0)
      : summarySales.reduce((sum, sale) => sum + getSaleBookedCost(sale), 0);
    const itemsSold = productQuery
      ? productTotals.reduce((sum, row) => sum + row.qty, 0)
      : summarySales.reduce((sum, sale) => sum + (Array.isArray(sale.items) ? sale.items.reduce((acc, item) => acc + (Number(item.qty) || 0), 0) : 0), 0);
    const easybuyCount = summarySales.filter(sale => String(sale.creditMode || '').trim().toLowerCase() === 'retail_easybuy').length;
    const wholesaleCreditCount = summarySales.filter(sale => String(sale.creditMode || '').trim().toLowerCase() === 'distribution_credit' && String(sale.posType || 'retail') === 'wholesale').length;
    const warehouseCreditCount = summarySales.filter(sale => String(sale.creditMode || '').trim().toLowerCase() === 'distribution_credit' && String(sale.posType || 'retail') === 'warehouse').length;
    const incompleteCount = summarySales.filter((sale) => getSaleSettlementStatus(sale) === 'incomplete').length;
    const creditOut = productQuery
      ? productTotals.reduce((sum, row) => sum + row.creditOut, 0)
      : summarySales.reduce((sum, sale) => sum + Number(sale.outstandingTotal || sale.outstandingBalance || 0), 0);
    return {
      totalSales: summarySales.length,
      totalRevenue,
      totalProfit,
      totalCost,
      itemsSold,
      easybuyCount,
      wholesaleCreditCount,
      warehouseCreditCount,
      incompleteCount,
      creditOut,
      productQuery: !!productQuery
    };
  }, [approvedRefundInfoMap, dateFrom, dateTo, filteredSales, periodMode, productBrandById, productSearchTerm]);

  const leaderboard = useMemo(() => {
    const fromDate = periodMode === 'all_time' ? null : parseRangeStart(dateFrom);
    const toDate = periodMode === 'all_time' ? null : parseRangeEnd(dateTo);
    const map = new Map();
    for (const s of filteredSales) {
      if (getSaleRefundBadge(s, approvedRefundInfoMap)) continue;
      const name = s.sellerName || 'Unknown';
      if (!map.has(name)) map.set(name, { seller: name, revenue: 0, profit: 0, sales: 0 });
      const row = map.get(name);
      const totals = getSaleRangeTotals(s, fromDate, toDate);
      row.revenue += totals.revenue;
      row.profit += totals.profit;
      row.sales += 1;
    }
    return Array.from(map.values()).sort((a, b) => b.revenue - a.revenue);
  }, [approvedRefundInfoMap, dateFrom, dateTo, filteredSales, periodMode]);

  const byId = useMemo(() => {
    const map = new Map();
    branches.forEach(b => map.set(b.id, b.name || b.code || b.id));
    return map;
  }, [branches]);

  const branchComparison = useMemo(() => {
    const fromDate = periodMode === 'all_time' ? null : parseRangeStart(dateFrom);
    const toDate = periodMode === 'all_time' ? null : parseRangeEnd(dateTo);
    const map = new Map();
    for (const s of filteredSales) {
      if (getSaleRefundBadge(s, approvedRefundInfoMap)) continue;
      const key = String(s.branchId || '');
      if (!map.has(key)) map.set(key, { branchId: key, name: byId.get(key) || key, revenue: 0, profit: 0, sales: 0 });
      const row = map.get(key);
      const totals = getSaleRangeTotals(s, fromDate, toDate);
      row.revenue += totals.revenue;
      row.profit += totals.profit;
      row.sales += 1;
    }
    return Array.from(map.values()).sort((a, b) => b.revenue - a.revenue);
  }, [approvedRefundInfoMap, byId, dateFrom, dateTo, filteredSales, periodMode]);

  function getSaleInventoryType(sale) {
    const source = String(sale?.source || '').toLowerCase();
    if (source.includes('warehouse')) return 'warehouse';
    if (source.includes('wholesale') || source.includes('distribution')) return 'wholesale';
    return String(sale?.inventoryType || 'retail').toLowerCase();
  }

  function getReprintModeForSale(sale) {
    const inventoryType = getSaleInventoryType(sale);
    if (inventoryType === 'warehouse') return normalizeSavedPrintMode(settings?.warehousePosDefaultPrintMode, 'receipt');
    if (inventoryType === 'wholesale' || inventoryType === 'distribution') return normalizeSavedPrintMode(settings?.distributionPosDefaultPrintMode, 'receipt');
    return 'receipt';
  }

  function buildInvoiceForSale(sale) {
    const inventoryType = getSaleInventoryType(sale);
    const isWholesale = inventoryType === 'wholesale' || inventoryType === 'distribution';
    const isWarehouse = inventoryType === 'warehouse';
    const payTerms = (sale?.payment_methods || sale?.payments || [])
      .map((payment) => {
        const type = String(payment?.type || '').toLowerCase();
        if (type === 'cash') return 'Cash';
        if (type === 'card') return 'Card';
        if (type === 'mobile' || type === 'momo' || type === 'mobile money') return 'Mobile Money';
        if (type === 'wallet') return 'Wallet';
        return type ? `${type[0].toUpperCase()}${type.slice(1)}` : 'Cash';
      })
      .filter(Boolean)
      .join(', ');
    return {
      number: sale?.invoiceSerial || sale?.receiptNumber || sale?.id || sale?._id || '',
      date: sale?.created_at || sale?.createdAt || new Date().toISOString(),
      saleId: sale?.id || sale?._id || '',
      paymentStatus: String(sale?.paymentStatus || '').toLowerCase() || 'paid',
      source: isWholesale ? 'wholesale-pos' : isWarehouse ? 'warehouse-pos' : 'pos',
      customer: {
        name: sale?.customerName || '—',
        phone: sale?.customerPhone || '',
        email: sale?.customerEmail || '',
        address: sale?.customerAddress || '',
        businessName: sale?.customerBusinessName || '',
        businessAddress: sale?.customerBusinessAddress || '',
        taxId: sale?.customerTaxId || '',
        customerCode: sale?.customerCode || '',
        customerId: sale?.customerId || ''
      },
      items: (sale?.items || []).map((item) => ({
        productId: item?.productId || '',
        sku: item?.sku || '',
        name: item?.name,
        brand: item?.brand || '',
        spec: item?.spec,
        qty: item?.qty,
        rate: item?.price,
        per: 'pcs',
        soldUnits: Array.isArray(item?.soldUnits) ? item.soldUnits : []
      })),
      subtotal: sale?.subtotal || 0,
      discount: sale?.discount || 0,
      tax: sale?.tax || 0,
      total: sale?.total || 0,
      deliveryNote: 'Physical',
      paymentTerms: payTerms,
      supplierRef: '',
      otherRef: '',
      buyerOrderNo: '',
      despatchDocNo: '',
      deliveryDate: '',
      despatchedThrough: 'In person',
      destination: '',
      termsOfDelivery: ''
    };
  }

  function reprint(sale, escpos = false) {
    if (escpos) {
      const text = escposReceipt({
        header: { title: settings.appName, store: settings.receiptHeader, branch: branchLabel(sale), phone: settings.businessPhone || '', cashier: sale.sellerName, customer: sale.customerName ? `${sale.customerName}${sale.customerCode ? ` (${sale.customerCode})` : ''}` : '', receiptId: sale.id || sale._id, receiptNumber: sale.receiptNumber, invoiceSerial: sale.invoiceSerial },
        items: sale.items,
        totals: { subtotal: sale.subtotal, discount: sale.discount, tax: sale.tax, total: sale.total },
        footer: { note: settings.receiptFooter },
        settings,
        sale: { ...sale, branchName: branchLabel(sale) }
      });
      downloadText(`receipt-${sale.id || sale._id}.txt`, text);
      return;
    }
    if (getReprintModeForSale(sale) === 'invoice') {
      const html = buildInvoiceA4Html({ settings, invoice: buildInvoiceForSale(sale), products });
      printInvoiceA4(html);
      return;
    }
    const html = buildBrandedReceiptHtml({ settings, sale: { ...sale, branchName: branchLabel(sale) }, products });
    printReceiptHtml(html);
  }

  function openSaleDateEditor(sale) {
    const parts = getLocalDateTimeParts(sale?.created_at || new Date());
    setEditingSale(sale || null);
    setEditingSaleDate(parts.date);
    setEditingSaleTime(parts.time);
  }

  function closeSaleDateEditor() {
    if (editingSaleSaving) return;
    setEditingSale(null);
    setEditingSaleDate('');
    setEditingSaleTime('');
  }

  async function saveSaleDateEdit() {
    if (!editingSale) return;
    const nextDate = buildLocalDateTime(editingSaleDate, editingSaleTime);
    if (!nextDate) {
      toast.show('Enter a valid sale date and time', { type: 'error' });
      return;
    }
    if (nextDate.getTime() > Date.now()) {
      toast.show('Sale date/time cannot be in the future', { type: 'error' });
      return;
    }
    try {
      setEditingSaleSaving(true);
      const saleId = String(editingSale.id || editingSale._id || editingSale.clientId || '');
      await salesApi.updateSaleDate(saleId, { saleDateTime: nextDate.toISOString() });
      await loadPageSales();
      toast.show('Sale date updated', { type: 'success' });
      closeSaleDateEditor();
    } catch (e) {
      toast.show(String(e?.message || 'Failed to update sale date'), { type: 'error' });
    } finally {
      setEditingSaleSaving(false);
    }
  }

  function openCreditPackageEditor(sale) {
    const currentLabel = String(getCreditModeLabel(sale) || '').trim();
    setEditingCreditPackageSale(sale || null);
    setEditingCreditPackageName(currentLabel);
  }

  function closeCreditPackageEditor() {
    if (editingCreditPackageSaving) return;
    setEditingCreditPackageSale(null);
    setEditingCreditPackageName('');
  }

  async function saveCreditPackageEdit() {
    if (!editingCreditPackageSale) return;
    const nextPackageName = String(editingCreditPackageName || '').trim();
    if (!nextPackageName) {
      toast.show('Select a credit package', { type: 'error' });
      return;
    }
    try {
      setEditingCreditPackageSaving(true);
      const saleId = String(editingCreditPackageSale.id || editingCreditPackageSale._id || editingCreditPackageSale.clientId || '');
      await salesApi.updateSaleCreditPackage(saleId, {
        creditPackageName: nextPackageName,
        creditPackageId: nextPackageName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
      });
      await loadPageSales();
      toast.show('Credit package updated', { type: 'success' });
      closeCreditPackageEditor();
    } catch (e) {
      toast.show(String(e?.message || 'Failed to update credit package'), { type: 'error' });
    } finally {
      setEditingCreditPackageSaving(false);
    }
  }

  async function deleteSelectedSales() {
    const ids = selectedSaleIds.filter(Boolean);
    if (ids.length === 0) return;
    const { confirmDialog } = await import('../utils/dialogs');
    const ok = await confirmDialog(`Delete ${ids.length} selected sale record(s)? They will go to Super Bin without changing stock quantities.`);
    if (!ok) return;
    try {
      setBulkDeleting(true);
      await salesApi.removeMany(ids);
      dispatch(removeSales(ids));
      setPageSales((current) => current.filter((sale) => !ids.includes(String(sale.id || sale._id || sale.clientId || ''))));
      setSelectedSaleIds([]);
      setBulkAction('');
      toast.show('Sale records moved to Super Bin', { type: 'success' });
    } catch (e) {
      toast.show(String(e?.message || 'Failed to delete sale records'), { type: 'error' });
    } finally {
      setBulkDeleting(false);
    }
  }
  function saleCustomerLocation(sale) {
    const stored = [sale?.customerAddress, sale?.customerBusinessAddress].map((value) => String(value || '').trim()).filter(Boolean);
    if (stored.length) return [...new Set(stored)].join(' • ');
    const id = String(sale?.customerId || '');
    const code = String(sale?.customerCode || '');
    return customerLocationByKey.get(id) || (code ? customerLocationByKey.get(`code:${code}`) : '') || '';
  }
  const exportHeaders = useMemo(() => {
    const fromDate = periodMode === 'all_time' ? null : parseRangeStart(dateFrom);
    const toDate = periodMode === 'all_time' ? null : parseRangeEnd(dateTo);
    const itemText = (sale) => (Array.isArray(sale?.items) ? sale.items : [])
      .map((item) => `${item?.name || 'Item'}${item?.spec ? ` [${item.spec}]` : ''} x${item?.qty || 0}`)
      .join('; ');
    const brandText = (sale) => {
      const seen = new Set();
      const brands = [];
      (Array.isArray(sale?.items) ? sale.items : []).forEach((item) => {
        const brand = String(item?.brand || productBrandById.get(String(item?.productId || '')) || '').trim();
        const key = brand.toLowerCase();
        if (!brand || seen.has(key)) return;
        seen.add(key);
        brands.push(brand);
      });
      return brands.join(', ');
    };
    const skuText = (sale) => (Array.isArray(sale?.items) ? sale.items : [])
      .map((item) => String(item?.sku || '').trim())
      .filter(Boolean)
      .join(', ');
    const paymentText = (sale) => (Array.isArray(sale?.payment_methods) ? sale.payment_methods : [])
      .map((row) => [row?.type, row?.amount].filter((part) => part !== undefined && part !== null && String(part) !== '').join(' '))
      .filter(Boolean)
      .join('; ');
    return [
      { key: 'date', label: 'Date', csv: (sale) => formatDateTime(sale.created_at), pdf: (sale) => formatDateTime(sale.created_at) },
      { key: 'branch', label: 'Branch', csv: (sale) => branchLabel(sale), pdf: (sale) => branchLabel(sale) },
      { key: 'type', label: 'Type', csv: (sale) => getSaleTypeLabel(sale), pdf: (sale) => getSaleTypeLabel(sale) },
      { key: 'creditMode', label: 'Credit Mode', csv: (sale) => getCreditModeLabel(sale), pdf: (sale) => getCreditModeLabel(sale) },
      { key: 'seller', label: 'Seller', csv: (sale) => sale.sellerName || '', pdf: (sale) => sale.sellerName || '' },
      { key: 'invoice', label: 'Invoice', csv: (sale) => sale.invoiceSerial || '', pdf: (sale) => sale.invoiceSerial || '' },
      { key: 'receipt', label: 'Receipt', csv: (sale) => sale.receiptNumber || '', pdf: (sale) => sale.receiptNumber || '' },
      { key: 'customer', label: 'Customer', csv: (sale) => sale.customerName || '', pdf: (sale) => sale.customerName || '' },
      { key: 'customerPhone', label: 'Customer Phone', csv: (sale) => sale.customerPhone || '', pdf: (sale) => sale.customerPhone || '' },
      { key: 'customerLocation', label: 'Customer Location', csv: saleCustomerLocation, pdf: saleCustomerLocation },
      { key: 'customerCode', label: 'Customer Code', csv: (sale) => sale.customerCode || '', pdf: (sale) => sale.customerCode || '' },
      { key: 'items', label: 'Items', csv: itemText, pdf: itemText },
      { key: 'brands', label: 'Brand', csv: brandText, pdf: brandText },
      { key: 'skus', label: 'SKU', csv: skuText, pdf: skuText },
      { key: 'subtotal', label: 'Subtotal', csv: (sale) => getSaleDisplaySubtotal(sale), pdf: (sale) => maskRevenue(getSaleDisplaySubtotal(sale)) },
      { key: 'discount', label: 'Discount', csv: (sale) => Number(sale.discount || 0), pdf: (sale) => maskRevenue(sale.discount) },
      { key: 'total', label: 'Sale Total', csv: (sale) => getSaleDisplayTotal(sale), pdf: (sale) => formatCurrency(getSaleDisplayTotal(sale), settings) },
      ...(canViewCost ? [{ key: 'cost', label: 'Cost Price', csv: (sale) => getSaleBookedCost(sale), pdf: (sale) => formatCurrency(getSaleBookedCost(sale), settings) }] : []),
      ...(canViewProfit ? [{ key: 'profit', label: 'Profit', csv: (sale) => getSaleBookedProfit(sale), pdf: (sale) => formatCurrency(getSaleBookedProfit(sale), settings) }] : []),
      { key: 'paid', label: 'Collected In Period', csv: (sale) => getSaleRangeTotals(sale, fromDate, toDate).revenue, pdf: (sale) => maskRevenue(getSaleRangeTotals(sale, fromDate, toDate).revenue) },
      { key: 'remaining', label: 'Remaining', csv: (sale) => Number(sale.outstandingTotal || sale.outstandingBalance || 0), pdf: (sale) => maskRevenue(sale.outstandingTotal || sale.outstandingBalance || 0) },
      { key: 'status', label: 'Status', csv: (sale) => getSaleSettlementStatus(sale), pdf: (sale) => getSaleSettlementStatus(sale) },
      { key: 'payments', label: 'Payments', csv: paymentText, pdf: paymentText },
      { key: 'record', label: 'Record', csv: (sale) => getSaleRecordLabel(sale), pdf: (sale) => getSaleRecordLabel(sale) }
    ];
  }, [branchLabel, canViewCost, canViewProfit, canViewRevenue, customerLocationByKey, dateFrom, dateTo, periodMode, productBrandById, settings]);
  useEffect(() => {
    setExportFieldKeys((prev) => {
      const allowed = exportHeaders.map((header) => header.key);
      const allowedSet = new Set(allowed);
      const source = Array.isArray(prev) && prev.length > 0
        ? prev
        : ['date', 'branch', 'seller', 'invoice', 'customer', 'customerLocation', 'brands', 'items', 'total', 'cost', 'profit', 'paid', 'remaining', 'status'];
      const filtered = source.filter((key) => allowedSet.has(key));
      return filtered.length > 0 ? filtered : allowed;
    });
  }, [exportHeaders]);
  useEffect(() => {
    if (!exportFieldKeys.length) return;
    try { localStorage.setItem('ptsales.salesExportFields.v2', JSON.stringify(exportFieldKeys)); } catch {}
  }, [exportFieldKeys]);
  const selectedExportHeaders = useMemo(() => {
    const selected = new Set(exportFieldKeys);
    return exportHeaders.filter((header) => selected.has(header.key));
  }, [exportFieldKeys, exportHeaders]);
  function exportSales(format) {
    if (selectedExportHeaders.length === 0) {
      toast.show('Select at least one field to export', { type: 'error' });
      return;
    }
    const headers = selectedExportHeaders.map((header) => ({
      key: header.key,
      label: header.label,
      value: format === 'pdf' ? header.pdf : header.csv
    }));
    if (format === 'csv') {
      exportCsv('sales.csv', headers, filteredSales);
      setExportOpen(false);
      return;
    }
    exportTablePdf('Sales', headers, filteredSales, {
      orientation: headers.length > 8 ? 'landscape' : 'portrait'
    });
    setExportOpen(false);
  }
  function maskRevenue(value) {
    return canViewRevenue ? formatCurrency(value, settings) : '***';
  }
  function maskProfit(value) {
    return canViewProfit ? formatCurrency(value, settings) : '***';
  }
  function maskCost(value) {
    return canViewCost ? formatCurrency(value, settings) : '***';
  }
  const totalPages = Math.max(1, Math.ceil(filteredSales.length / pageSize));
  const currentPageSales = filteredSales.slice((page - 1) * pageSize, (page - 1) * pageSize + pageSize);
  const salesSummaryCards = [
    { key: 'count', label: 'Sales Count', value: summary.totalSales, accent: '#2563eb' },
    { key: 'revenue', label: summary.productQuery ? 'Product Amount' : 'Collected Revenue', value: maskRevenue(summary.totalRevenue), accent: '#0f766e' },
    { key: 'profit', label: summary.productQuery ? 'Product Profit' : 'Collected Profit', value: maskProfit(summary.totalProfit), accent: '#7c3aed' },
    ...(canViewCost ? [{ key: 'cost', label: summary.productQuery ? 'Product Cost' : 'Total Cost Price', value: maskCost(summary.totalCost), accent: '#f59e0b' }] : []),
    { key: 'items', label: summary.productQuery ? 'Product Qty Sold' : 'Items Sold', value: summary.itemsSold, accent: '#14b8a6' },
    { key: 'creditOut', label: 'Credit Out', value: maskRevenue(summary.creditOut), accent: '#ea580c' },
    { key: 'incomplete', label: 'Incomplete Sales', value: summary.incompleteCount, accent: '#eab308' },
    { key: 'easybuy', label: 'Retail Credit', value: summary.easybuyCount, accent: '#06b6d4' },
    { key: 'wholesaleCredit', label: 'Distribution Credit', value: summary.wholesaleCreditCount, accent: '#8b5cf6' },
    { key: 'warehouseCredit', label: 'Warehouse Credit', value: summary.warehouseCreditCount, accent: '#10b981' }
  ];
  return (
    <div className="sales-page-shell">
      <div className="sales-header">
        <div className="sales-header-copy">
          <div className="ui-eyebrow">Revenue Records</div>
          <h1 className="sales-title">Sales</h1>
          <p className="sales-subtitle">Review completed sales, compare sellers and branches, and export clean finance-ready records from one place.</p>
        </div>
        <div className="sales-header-actions">
          <OfflineQueueIndicator collection="sales" label="Sales queued" />
        </div>
      </div>
      <div className="sales-tabbar">
        <button className={tab === 'sales' ? 'btn btn-primary' : 'btn'} onClick={() => setTab('sales')}>Sales</button>
        <button className={tab === 'leaderboard' ? 'btn btn-primary' : 'btn'} onClick={() => setTab('leaderboard')}>Sales Rep Leaderboard</button>
        <button className={tab === 'branches' ? 'btn btn-primary' : 'btn'} onClick={() => setTab('branches')}>Branch Comparison</button>
      </div>
      {tab === 'sales' && (
        <>
          {loadingSales ? (
            <div className="sales-section-card" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <InlineSpinner />
              <span>Loading sales...</span>
            </div>
          ) : null}
          <div className="sales-filter-card">
            <div className="sales-filter-grid">
              <label className="sales-filter-field">
                <div className="sales-filter-label">Search</div>
                <input className="input" value={searchTerm} onChange={e => { setSearchTerm(e.target.value); setPage(1); }} placeholder="Invoice, receipt, temp ref, customer, product, brand, SKU" />
              </label>
              <label className="sales-filter-field">
                <div className="sales-filter-label">Product Search</div>
                <input className="input" value={productSearchTerm} onChange={e => { setProductSearchTerm(e.target.value); setPage(1); }} placeholder="Search product name, brand, spec, or SKU" />
              </label>
              <label className="sales-filter-field">
                <div className="sales-filter-label">Period</div>
                <select className="select" value={periodMode} onChange={e => { setPeriodMode(e.target.value); setPage(1); }}>
                  <option value="range">Custom Range</option>
                  <option value="all_time">All Time</option>
                </select>
              </label>
              <label className="sales-filter-field">
                <div className="sales-filter-label">Period From</div>
                <input className="input" type="date" value={dateFrom} onChange={e => { setDateFrom(e.target.value); setPage(1); }} disabled={periodMode === 'all_time'} />
              </label>
              <label className="sales-filter-field">
                <div className="sales-filter-label">Period To</div>
                <input className="input" type="date" value={dateTo} onChange={e => { setDateTo(e.target.value); setPage(1); }} disabled={periodMode === 'all_time'} />
              </label>
              <label className="sales-filter-field">
                <div className="sales-filter-label">Branch</div>
                <BranchSelect value={selectedBranchId} onChange={(value) => { setSelectedBranchId(value || ''); setPage(1); }} includeAll allLabel="All Branches" />
              </label>
              <label className="sales-filter-field">
                <div className="sales-filter-label">Inventory Type</div>
                <select className="select" value={saleKind} onChange={e => { setSaleKind(e.target.value); setPage(1); }}>
                  <option value="all">All Types</option>
                  <option value="retail">Retail</option>
                  <option value="wholesale">Distribution</option>
                  <option value="warehouse">Warehouse</option>
                </select>
              </label>
              <label className="sales-filter-field">
                <div className="sales-filter-label">Credit Filter</div>
                <select className="select" value={creditKind} onChange={e => { setCreditKind(e.target.value); setPage(1); }}>
                  <option value="all">All Payment Types</option>
                  <option value="non_credit">Non Credit</option>
                  <option value="retail_easybuy">Retail Credit</option>
                  <option value="wholesale_credit">Distribution Credit Sale</option>
                  <option value="warehouse_credit">Warehouse Credit Sale</option>
                </select>
              </label>
              <label className="sales-filter-field">
                <div className="sales-filter-label">Credit Package</div>
                <select className="select" value={creditPackageFilter} onChange={e => { setCreditPackageFilter(e.target.value); setPage(1); }}>
                  <option value="all">All Packages</option>
                  <option value="non_credit">Non Credit</option>
                  {creditPackageOptions.map((item) => <option key={item} value={item}>{item}</option>)}
                </select>
              </label>
              <label className="sales-filter-field">
                <div className="sales-filter-label">Settlement</div>
                <select className="select" value={settlementFilter} onChange={e => { setSettlementFilter(e.target.value); setPage(1); }}>
                  <option value="all">All Sales</option>
                  <option value="incomplete">Incomplete Sales</option>
                  <option value="completed">Completed Sales</option>
                </select>
              </label>
              <label className="sales-filter-field">
                <div className="sales-filter-label">Record Source</div>
                <select className="select" value={recordSourceFilter} onChange={e => { setRecordSourceFilter(e.target.value); setPage(1); }}>
                  <option value="all">All Records</option>
                  <option value="temporary">Temporary / Queued</option>
                  <option value="server">Server Records</option>
                </select>
              </label>
            </div>
          </div>
          <div className="sales-summary-grid">
            {salesSummaryCards.map((card) => (
              <div key={card.key} className="sales-summary-card" style={{ '--accent': card.accent }}>
                <div className="sales-summary-label">{card.label}</div>
                <div className="sales-summary-value">{card.value}</div>
              </div>
            ))}
          </div>
        </>
      )}
      {(tab === 'leaderboard' || tab === 'branches') && (
        <div className="sales-filter-card">
          <div className="sales-filter-grid">
            <label className="sales-filter-field">
              <div className="sales-filter-label">Period</div>
              <select className="select" value={periodMode} onChange={e => setPeriodMode(e.target.value)}>
                <option value="range">Custom Range</option>
                <option value="all_time">All Time</option>
              </select>
            </label>
            <label className="sales-filter-field">
              <div className="sales-filter-label">Date From</div>
              <input className="input" type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)} disabled={periodMode === 'all_time'} />
            </label>
            <label className="sales-filter-field">
              <div className="sales-filter-label">Date To</div>
              <input className="input" type="date" value={dateTo} onChange={e => setDateTo(e.target.value)} disabled={periodMode === 'all_time'} />
            </label>
            <label className="sales-filter-field">
              <div className="sales-filter-label">Branch</div>
              <select className="select" value={selectedBranchId} onChange={e => setSelectedBranchId(e.target.value)}>
                <option value="">{canViewCashierCompetitionAll ? 'All Branches' : 'Assigned Branches'}</option>
                {(canViewCashierCompetitionAll ? branches : (canUseCompetitionScope ? allowedBranches : branches)).map(branch => <option key={branch.id} value={branch.id}>{branch.name || branch.code || branch.id}</option>)}
              </select>
            </label>
          </div>
        </div>
      )}
      {tab === 'leaderboard' && (
        <div className="sales-section-card">
          <div className="sales-section-head">
            <div>
              <h2 className="sales-section-title">Sales Rep Leaderboard</h2>
              <p className="sales-section-note">Performance ranked by the current date and branch filters.</p>
            </div>
          </div>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th align="left">Seller</th>
                  <th align="left">Sales</th>
                  <th align="left">Revenue</th>
                  <th align="left">Profit</th>
                </tr>
              </thead>
              <tbody>
                {leaderboard.map(x => (
                  <tr key={x.seller}>
                    <td>{x.seller}</td>
                    <td>{x.sales}</td>
                    <td><span className="price-accent">{maskRevenue(x.revenue)}</span></td>
                    <td><span className="price-accent">{maskProfit(x.profit)}</span></td>
                  </tr>
                ))}
                {leaderboard.length === 0 && <tr><td colSpan="4" style={{ padding: 12, color: '#64748b' }}>No sales found</td></tr>}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {tab === 'branches' && (
        <div className="sales-section-card">
          <div className="sales-section-head">
            <div>
              <h2 className="sales-section-title">Branch Comparison</h2>
              <p className="sales-section-note">Branch totals follow the current branch and date filters.</p>
            </div>
          </div>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th align="left">Branch</th>
                  <th align="left">Sales</th>
                  <th align="left">Revenue</th>
                  <th align="left">Profit</th>
                </tr>
              </thead>
              <tbody>
                {branchComparison.map(b => (
                  <tr key={b.branchId}>
                    <td>{b.name}</td>
                    <td>{b.sales}</td>
                    <td><span className="price-accent">{maskRevenue(b.revenue)}</span></td>
                    <td><span className="price-accent">{maskProfit(b.profit)}</span></td>
                  </tr>
                ))}
                {branchComparison.length === 0 && <tr><td colSpan="4" style={{ padding: 12, color: '#64748b' }}>No sales found</td></tr>}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'sales' && (
      <>
      {canDeleteSales && (
        <div className="sales-section-card" style={{ marginBottom: 0, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <select className="select" value={bulkAction} onChange={e => setBulkAction(e.target.value)} style={{ width: 180 }} disabled={bulkDeleting}>
            <option value="">Actions</option>
            <option value="delete">Delete Selected</option>
          </select>
          <button className="btn" disabled={bulkDeleting || bulkAction !== 'delete' || selectedSaleIds.length === 0} onClick={() => void deleteSelectedSales()}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              {bulkDeleting && <InlineSpinner />}
              {bulkDeleting ? 'Deleting…' : 'Apply'}
            </span>
          </button>
        </div>
      )}
      <div className="sales-section-card">
      <div className="sales-table-meta">
        <div className="sales-results-note">Showing {currentPageSales.length} of {filteredSales.length} sales</div>
        <div className="sales-actions-row">
          <button className="btn btn-secondary" onClick={() => setExportOpen(true)}>Export</button>
        </div>
      </div>
      <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            {canDeleteSales && (
              <th>
                <input
                  type="checkbox"
                  disabled={bulkDeleting}
                  checked={currentPageSales.length > 0 && currentPageSales.every(sale => selectedSaleIds.includes(String(sale.id || sale._id || sale.clientId || '')))}
                  onChange={e => {
                    const pageIds = currentPageSales.map(sale => String(sale.id || sale._id || sale.clientId || '')).filter(Boolean);
                    setSelectedSaleIds(prev => e.target.checked ? [...new Set([...prev, ...pageIds])] : prev.filter(id => !pageIds.includes(id)));
                  }}
                />
              </th>
            )}
            <th align="left">Date</th>
            <th align="left">Branch</th>
            <th align="left">Type</th>
            <th align="left">Credit Mode</th>
            <th align="left">Seller</th>
            <th align="left">Reference</th>
            <th align="left">Brands</th>
            <th align="left">Items</th>
            <th align="left">Customer</th>
            <th align="left">Total</th>
            <th align="left">Collected In Period</th>
            <th align="left">Remaining</th>
            <th align="left">Status</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {currentPageSales.map(sale => (
            <tr key={sale.id} style={bulkDeleting && selectedSaleIds.includes(String(sale.id || sale._id || sale.clientId || '')) ? { opacity: 0.55 } : undefined}>
              {canDeleteSales && (
                <td>
                  <input
                    type="checkbox"
                    disabled={bulkDeleting}
                    checked={selectedSaleIds.includes(String(sale.id || sale._id || sale.clientId || ''))}
                    onChange={e => setSelectedSaleIds(prev => e.target.checked ? [...new Set([...prev, String(sale.id || sale._id || sale.clientId || '')])] : prev.filter(id => id !== String(sale.id || sale._id || sale.clientId || '')))}
                  />
                </td>
              )}
              <td>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span>{formatDateTime(sale.created_at)}</span>
                  {canBackdateSales && (
                    <button className="btn" type="button" onClick={() => openSaleDateEditor(sale)} title="Edit sale date/time" style={{ padding: '6px 8px' }}>
                      <svg viewBox="0 0 24 24" fill="none" width="16" height="16"><path d="M4 20h4l10-10-4-4L4 16v4z" stroke="currentColor" strokeWidth="2"/><path d="M13 7l4 4" stroke="currentColor" strokeWidth="2"/></svg>
                    </button>
                  )}
                </div>
              </td>
              <td>{branchLabel(sale)}</td>
              <td>{getSaleTypeLabel(sale)}</td>
              <td>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span>{getCreditModeLabel(sale)}</span>
                  {canEditCreditPackage && String(sale.creditMode || '').trim().toLowerCase() !== 'none' && String(sale.creditMode || '').trim().toLowerCase() !== 'non_credit' && (
                    <button className="btn" type="button" onClick={() => openCreditPackageEditor(sale)} title="Edit credit package" style={{ padding: '6px 8px' }}>
                      <svg viewBox="0 0 24 24" fill="none" width="16" height="16"><path d="M4 20h4l10-10-4-4L4 16v4z" stroke="currentColor" strokeWidth="2"/><path d="M13 7l4 4" stroke="currentColor" strokeWidth="2"/></svg>
                    </button>
                  )}
                </div>
              </td>
              <td>{sale.sellerName || '-'}</td>
              <td>
                <div className="sales-ref-cell">
                <div className="sales-ref-primary">{getSalePrimaryReference(sale)}</div>
                <div className="sales-ref-secondary" style={{ color: isTemporarySaleRecord(sale) ? '#b45309' : '#64748b' }}>
                  {getSaleRecordLabel(sale)}
                  {sale.receiptNumber && sale.invoiceSerial && sale.receiptNumber !== sale.invoiceSerial ? ` || Receipt: ${sale.receiptNumber}` : ''}
                </div>
                </div>
              </td>
              <td>
                <div className="sales-item-snippet">
                  {(() => {
                    const seen = new Set();
                    const brands = [];
                    (Array.isArray(sale.items) ? sale.items : []).forEach((item) => {
                      const brand = String(item?.brand || productBrandById.get(String(item?.productId || '')) || '').trim();
                      const key = brand.toLowerCase();
                      if (!brand || seen.has(key)) return;
                      seen.add(key);
                      brands.push(brand);
                    });
                    return brands.join(', ') || '—';
                  })()}
                </div>
              </td>
              <td><div className="sales-item-snippet">{sale.items.map(i => `${i.name}${i.brand ? ` (${i.brand})` : ''}${i.spec ? ` [${i.spec}]` : ''}x${i.qty}`).join(', ')}</div></td>
              <td>{sale.customerName || ''}</td>
              <td><span className="price-accent" style={amountCellStyle(getSaleDisplayTotal(sale))}>{formatCurrency(getSaleDisplayTotal(sale), settings)}</span></td>
              <td><span className="price-accent" style={amountCellStyle(getSaleRangeTotals(sale, periodMode === 'all_time' ? null : parseRangeStart(dateFrom), periodMode === 'all_time' ? null : parseRangeEnd(dateTo)).revenue)}>{maskRevenue(getSaleRangeTotals(sale, periodMode === 'all_time' ? null : parseRangeStart(dateFrom), periodMode === 'all_time' ? null : parseRangeEnd(dateTo)).revenue)}</span></td>
              <td><span className="price-accent">{maskRevenue(Number(sale.outstandingTotal || sale.outstandingBalance || 0))}</span></td>
              <td>
                {(() => {
                  const refundBadge = getSaleRefundBadge(sale, approvedRefundInfoMap);
                  const isIncomplete = getSaleSettlementStatus(sale) === 'incomplete';
                  const label = refundBadge === 'fully_refunded'
                    ? 'Fully Refunded'
                    : refundBadge === 'part_refunded'
                      ? 'Part Refunded'
                      : (isIncomplete ? 'Incomplete' : 'Completed');
                  return (
                <span className={`status-badge ${refundBadge ? 'danger' : isIncomplete ? 'warning' : 'success'}`}>
                  {label}
                </span>
                  );
                })()}
              </td>
              <td>
                <div className="sales-row-actions">
                  <button className="btn btn-primary btn-compact" onClick={() => reprint(sale, false)} disabled={bulkDeleting && selectedSaleIds.includes(String(sale.id || sale._id || sale.clientId || ''))}>
                    <svg viewBox="0 0 24 24" fill="none"><path d="M6 9V3h12v6" stroke="currentColor" strokeWidth="2"/><path d="M6 17h12v4H6z" stroke="currentColor" strokeWidth="2"/><path d="M4 9h16a2 2 0 012 2v2H2v-2a2 2 0 012-2z" stroke="currentColor" strokeWidth="2"/></svg>
                    Reprint
                  </button>
                  <button className="btn btn-compact" onClick={() => reprint(sale, true)} disabled={bulkDeleting && selectedSaleIds.includes(String(sale.id || sale._id || sale.clientId || ''))}>
                    <svg viewBox="0 0 24 24" fill="none"><path d="M6 9V3h12v6" stroke="currentColor" strokeWidth="2"/><path d="M6 17h12v4H6z" stroke="currentColor" strokeWidth="2"/><path d="M4 9h16a2 2 0 012 2v2H2v-2a2 2 0 012-2z" stroke="currentColor" strokeWidth="2"/></svg>
                    ESC/POS
                  </button>
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
      <div className="sales-pagination">
        <div className="sales-pagination-controls">
          <button className="btn" onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page <= 1}>Prev</button>
          <span className="sales-pagination-note">Page {page} of {totalPages}</span>
          <button className="btn" onClick={() => setPage(p => Math.min(totalPages, p + 1))} disabled={page >= totalPages}>Next</button>
        </div>
        <label className="sales-actions-row">
          <span style={{ marginRight: 6 }}>Rows</span>
          <select className="select" value={pageSize} onChange={e => { setPageSize(Number(e.target.value)); setPage(1); }}>
            <option value={10}>10</option>
            <option value={25}>25</option>
            <option value={50}>50</option>
            <option value={100}>100</option>
          </select>
        </label>
      </div>
      </div>
      </>
      )}
      {exportOpen && (
        <Modal
          title="Export Sales"
          variant="light"
          onClose={() => setExportOpen(false)}
          footer={(
            <>
              <button className="btn" onClick={() => setExportOpen(false)}>Cancel</button>
              <button className="btn btn-primary" onClick={() => exportSales(exportFormat)}>Export</button>
            </>
          )}
        >
          <div style={{ display: 'grid', gap: 14 }}>
            <label>
              <div className="field-label">Format</div>
              <select className="select" value={exportFormat} onChange={(event) => setExportFormat(event.target.value)}>
                <option value="csv">CSV</option>
                <option value="pdf">PDF</option>
              </select>
            </label>
            <div className="card" style={{ padding: 12, display: 'grid', gap: 10, background: '#fff', boxShadow: 'none' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <strong>Fields To Export</strong>
                <div style={{ display: 'inline-flex', gap: 6 }}>
                  <button type="button" className="btn" onClick={() => setExportFieldKeys(exportHeaders.map((header) => header.key))}>Select All</button>
                  <button type="button" className="btn" onClick={() => setExportFieldKeys([])}>Clear</button>
                </div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10 }}>
                {exportHeaders.map((header) => (
                  <label key={header.key} style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                    <input
                      type="checkbox"
                      checked={exportFieldKeys.includes(header.key)}
                      onChange={(event) => {
                        setExportFieldKeys((prev) => {
                          const next = new Set(prev);
                          if (event.target.checked) next.add(header.key);
                          else next.delete(header.key);
                          return exportHeaders.map((item) => item.key).filter((key) => next.has(key));
                        });
                      }}
                    />
                    <span>{header.label}</span>
                  </label>
                ))}
              </div>
            </div>
            <div className="card" style={{ padding: 12, display: 'grid', gap: 6, background: '#f8fafc', boxShadow: 'none' }}>
              <div><strong>Period:</strong> {periodMode === 'all_time' ? 'All Time' : `${dateFrom || 'Start'} to ${dateTo || 'End'}`}</div>
              <div><strong>Rows To Export:</strong> {filteredSales.length}</div>
              <div><strong>Selected Fields:</strong> {selectedExportHeaders.length}</div>
            </div>
          </div>
        </Modal>
      )}
      {editingSale && (
        <Modal
          title="Edit Sale Date"
          onClose={closeSaleDateEditor}
          footer={(
            <>
              <button className="btn" onClick={closeSaleDateEditor} disabled={editingSaleSaving}>Cancel</button>
              <button className="btn btn-primary" onClick={() => void saveSaleDateEdit()} disabled={editingSaleSaving} style={{ marginLeft: 8 }}>
                {editingSaleSaving ? 'Saving...' : 'Save Date'}
              </button>
            </>
          )}
        >
          <div style={{ display: 'grid', gap: 12 }}>
            <div style={{ color: '#64748b', fontSize: 13 }}>
              {editingSale.invoiceSerial || editingSale.receiptNumber || editingSale.id || editingSale._id}
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              <label>
                <div style={{ color: '#64748b', fontSize: 12, marginBottom: 6 }}>Sale Date</div>
                <input className="input" type="date" max={getLocalDateTimeParts().date} value={editingSaleDate} onChange={e => setEditingSaleDate(e.target.value)} />
              </label>
              <label>
                <div style={{ color: '#64748b', fontSize: 12, marginBottom: 6 }}>Sale Time</div>
                <input className="input" type="time" value={editingSaleTime} onChange={e => setEditingSaleTime(e.target.value)} />
              </label>
            </div>
          </div>
        </Modal>
      )}
      {editingCreditPackageSale && (
        <Modal
          title="Change Credit Package"
          onClose={closeCreditPackageEditor}
          footer={(
            <>
              <button className="btn" onClick={closeCreditPackageEditor} disabled={editingCreditPackageSaving}>Cancel</button>
              <button className="btn btn-primary" onClick={() => void saveCreditPackageEdit()} disabled={editingCreditPackageSaving} style={{ marginLeft: 8 }}>
                {editingCreditPackageSaving ? 'Saving...' : 'Save Package'}
              </button>
            </>
          )}
        >
          <div style={{ display: 'grid', gap: 12 }}>
            <div style={{ color: '#64748b', fontSize: 13 }}>
              {editingCreditPackageSale.invoiceSerial || editingCreditPackageSale.receiptNumber || editingCreditPackageSale.id || editingCreditPackageSale._id}
            </div>
            <label>
              <div style={{ color: '#64748b', fontSize: 12, marginBottom: 6 }}>Credit Package</div>
              <select className="select" value={editingCreditPackageName} onChange={e => setEditingCreditPackageName(e.target.value)}>
                <option value="">Select package</option>
                {configuredCreditPackages.map((item) => <option key={item} value={item}>{item}</option>)}
              </select>
            </label>
          </div>
        </Modal>
      )}
    </div>
  );
}

export default SalesPage;
