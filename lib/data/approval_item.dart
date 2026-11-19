import 'snapshot.dart';

class ApprovalCatalog {
  const ApprovalCatalog({
    required this.currencySymbol,
    required this.branches,
    required this.products,
    required this.approvals,
    required this.transfers,
    required this.adjustments,
    required this.purchases,
    required this.refunds,
    required this.discounts,
    required this.repayments,
  });

  final String currencySymbol;
  final List<dynamic> branches;
  final List<dynamic> products;
  final List<dynamic> approvals;
  final List<dynamic> transfers;
  final List<dynamic> adjustments;
  final List<dynamic> purchases;
  final List<dynamic> refunds;
  final List<dynamic> discounts;
  final List<dynamic> repayments;
}

class ApprovalItem {
  const ApprovalItem({
    required this.id,
    required this.kind,
    required this.title,
    required this.subtitle,
    required this.status,
    required this.amountLabel,
    required this.raw,
    required this.endpoint,
    this.approvalId = '',
    this.area = 'retail',
    this.directorApproverName = '',
    this.managerApproverName = '',
    this.initiatedBy = '',
    this.twoStep = true,
    this.details = const [],
    this.createdAt,
  });

  final String id;
  final String kind;
  final String title;
  final String subtitle;
  final String status;
  final String amountLabel;
  final Map raw;
  final String endpoint;
  final String approvalId;
  final String area;
  final String directorApproverName;
  final String managerApproverName;
  final String initiatedBy;
  final bool twoStep;
  final List<ApprovalDetailRow> details;
  final DateTime? createdAt;

  bool get isPending {
    final value = status.toLowerCase();
    return value.contains('pending') || value == 'under_review';
  }

  String get stageLabel {
    switch (status.toLowerCase()) {
      case 'pending_director':
      case 'pending_approval':
        return twoStep ? 'Pending Director' : 'Pending Approval';
      case 'pending_manager':
        return 'Pending Manager';
      case 'under_review':
        return 'Under Review';
      case 'approved':
      case 'completed':
        return 'Approved';
      case 'rejected':
        return 'Rejected';
      default:
        return status.replaceAll('_', ' ');
    }
  }

  String get kindLabel {
    switch (kind) {
      case 'repayment':
        return 'Credit repayment';
      case 'payment':
        return 'Payment';
      case 'refund':
        return 'Refund';
      case 'transfer':
        return 'Transfer';
      case 'adjustment':
        return 'Adjustment';
      case 'discount':
        return 'Discount';
      case 'purchase':
        return 'Purchase';
      default:
        return kind;
    }
  }

  String get badgeTone {
    final value = status.toLowerCase();
    if (value.contains('reject')) return 'danger';
    if (value.contains('pending') || value == 'under_review') return 'warn';
    return 'ok';
  }
}

class ApprovalDetailRow {
  const ApprovalDetailRow(this.label, this.value);
  final String label;
  final String value;
}

Map<String, dynamic> asMap(dynamic raw) {
  if (raw is Map<String, dynamic>) return raw;
  if (raw is Map) return Map<String, dynamic>.from(raw);
  return <String, dynamic>{};
}

String textOf(Map row, List<String> keys, [String fallback = '']) {
  for (final key in keys) {
    final value = row[key];
    if (value == null) continue;
    final text = value.toString().trim();
    if (text.isNotEmpty && text != 'null') return text;
  }
  return fallback;
}

String moneyOf(Map row, String symbol, [List<String> keys = const ['amount', 'requestedAmount', 'total', 'discount']]) {
  for (final key in keys) {
    final value = row[key];
    if (value is num) return formatMoney(value, symbol);
    final parsed = num.tryParse(value?.toString() ?? '');
    if (parsed != null) return formatMoney(parsed, symbol);
  }
  return '';
}

DateTime? timestampOf(Map row, [List<String> keys = const ['createdAt', 'created_at', 'updatedAt', 'updated_at', 'date']]) {
  for (final key in keys) {
    final value = row[key];
    if (value == null) continue;
    final dt = DateTime.tryParse(value.toString());
    if (dt != null) return dt.toLocal();
  }
  return null;
}

String dateOf(Map row, [List<String> keys = const ['createdAt', 'created_at', 'updatedAt', 'date']]) {
  final local = timestampOf(row, keys);
  if (local == null) return '';
  final m = local.month.toString().padLeft(2, '0');
  final d = local.day.toString().padLeft(2, '0');
  final hh = local.hour.toString().padLeft(2, '0');
  final mm = local.minute.toString().padLeft(2, '0');
  return '$d/$m/${local.year} $hh:$mm';
}

List<Map<String, dynamic>> itemsOf(Map row) {
  final raw = row['items'];
  if (raw is! List) return const [];
  return [
    for (final item in raw)
      if (item is Map) asMap(item)
  ];
}

String productNameFromCatalog(ApprovalCatalog catalog, Map item) {
  final named = textOf(item, ['name', 'productName', 'sku']);
  if (named.isNotEmpty) return named;
  final id = textOf(item, ['productId', 'id']);
  if (id.isEmpty) return '';
  for (final raw in catalog.products) {
    final product = asMap(raw);
    if (textOf(product, ['id', '_id']) == id) {
      final label = textOf(product, ['name', 'productName', 'sku']);
      if (label.isNotEmpty) return label;
    }
  }
  return '';
}

String qtyLabel(Map item) {
  final raw = item['qty'] ?? item['quantity'] ?? item['delta'] ?? item['baseUnits'] ?? item['itemCount'];
  if (raw is num) return raw.abs() == raw.abs().roundToDouble() ? raw.abs().round().toString() : raw.abs().toString();
  final parsed = num.tryParse(raw?.toString() ?? '');
  if (parsed == null) return '';
  return parsed.abs() == parsed.abs().roundToDouble() ? parsed.abs().round().toString() : parsed.abs().toString();
}

String formatNamedQty(String name, Map item) {
  final qty = qtyLabel(item);
  if (name.isEmpty) return '';
  return qty.isEmpty ? name : '$name × $qty';
}

String resolveItemName(Map item, ApprovalCatalog? catalog, {String fallback = ''}) {
  if (catalog != null) {
    final resolved = productNameFromCatalog(catalog, item);
    if (resolved.isNotEmpty) return resolved;
  }
  return textOf(item, ['name', 'productName', 'sku', 'transactionTitle'], fallback);
}

String itemsSummary(Map row, [ApprovalCatalog? catalog]) {
  final items = itemsOf(row);
  if (items.isEmpty) {
    final name = resolveItemName(row, catalog);
    if (name.isEmpty) return '';
    return formatNamedQty(name, row);
  }
  return items
      .map((item) => formatNamedQty(resolveItemName(item, catalog, fallback: 'Item'), item))
      .where((part) => part.isNotEmpty)
      .join(', ');
}

String branchLabel(List branches, String id) {
  if (id.isEmpty) return '';
  for (final raw in branches) {
    final branch = asMap(raw);
    if (textOf(branch, ['id', '_id']) == id) {
      return textOf(branch, ['name', 'label'], id);
    }
  }
  return id;
}

String normalizeArea(String value, [String fallback = 'retail']) {
  final area = value.trim().toLowerCase();
  if (area == 'warehouse') return 'warehouse';
  if (area == 'wholesale' || area == 'distribution') return 'wholesale';
  if (area == 'credit' || area == 'finance' || area == 'repayment' || area == 'payment') return 'credit';
  if (area.isEmpty) return fallback;
  return 'retail';
}

String areaFromRow(Map row, {String fallback = 'retail'}) {
  final explicit = textOf(row, ['refundArea', 'operationArea', 'inventoryType', 'posType', 'fromInventoryType', 'toInventoryType']);
  if (explicit.isEmpty) return fallback;
  return normalizeArea(explicit, fallback);
}

Map<String, dynamic> repaymentById(List repayments, String id) {
  if (id.isEmpty) return const {};
  for (final raw in repayments) {
    final row = asMap(raw);
    if (textOf(row, ['_id', 'id']) == id) return row;
  }
  return const {};
}

List<ApprovalDetailRow> _commonDetails(Map row, ApprovalCatalog catalog, {required String area}) {
  final items = itemsSummary(row, catalog);
  return [
    if (textOf(row, ['initiatedByName', 'submittedByName', 'createdBy', 'sellerName']).isNotEmpty)
      ApprovalDetailRow('Submitted by', textOf(row, ['initiatedByName', 'submittedByName', 'createdBy', 'sellerName'])),
    if (textOf(row, ['directorApproverName', 'directorApprovedByName']).isNotEmpty)
      ApprovalDetailRow('Director approver', textOf(row, ['directorApproverName', 'directorApprovedByName'])),
    if (textOf(row, ['managerApproverName', 'managerApprovedByName']).isNotEmpty)
      ApprovalDetailRow('Manager approver', textOf(row, ['managerApproverName', 'managerApprovedByName'])),
    if (area.isNotEmpty) ApprovalDetailRow('Area', area),
    if (textOf(row, ['fromBranchId', 'from']).isNotEmpty)
      ApprovalDetailRow('From', branchLabel(catalog.branches, textOf(row, ['fromBranchId', 'from']))),
    if (textOf(row, ['toBranchId', 'to']).isNotEmpty)
      ApprovalDetailRow('To', branchLabel(catalog.branches, textOf(row, ['toBranchId', 'to']))),
    if (textOf(row, ['branchId', 'branchName']).isNotEmpty)
      ApprovalDetailRow(
        'Branch',
        textOf(row, ['branchName']).isNotEmpty
            ? textOf(row, ['branchName'])
            : branchLabel(catalog.branches, textOf(row, ['branchId'])),
      ),
    if (textOf(row, ['reason', 'remark', 'note', 'approvalRemark']).isNotEmpty)
      ApprovalDetailRow('Note', textOf(row, ['reason', 'remark', 'note', 'approvalRemark'])),
    if (items.isNotEmpty) ApprovalDetailRow('Items', items),
    if (dateOf(row).isNotEmpty) ApprovalDetailRow('Created', dateOf(row)),
  ];
}

ApprovalItem? fromApprovalRow(Map row, ApprovalCatalog catalog) {
  final id = textOf(row, ['_id', 'id']);
  if (id.isEmpty) return null;
  final model = textOf(row, ['referenceModel']);
  String kind;
  String area;
  String title;
  var repayment = const <String, dynamic>{};
  if (model == 'CreditRepayment') {
    kind = 'repayment';
    area = 'credit';
    repayment = repaymentById(catalog.repayments, textOf(row, ['referenceId']));
    title = textOf(repayment, ['customerName', 'customerCode'], 'Credit repayment');
  } else if (model == 'CashReconciliation') {
    kind = 'payment';
    area = 'credit';
    title = textOf(row, ['transactionTitle', 'actionType'], 'Cash payment');
  } else if (model == 'WholesaleOperation') {
    final opType = textOf(row, ['operationType']).toLowerCase();
    kind = opType == 'adjustment'
        ? 'adjustment'
        : opType == 'purchase'
            ? 'purchase'
            : 'transfer';
    area = areaFromRow(row, fallback: 'wholesale');
    title = textOf(row, ['transactionTitle', 'actionType'], kind);
  } else {
    kind = 'payment';
    area = areaFromRow(row);
    title = textOf(row, ['actionType', 'transactionTitle'], 'Approval');
  }
  final merged = {...row, ...repayment};
  final amount = moneyOf(merged, catalog.currencySymbol, ['amount', 'requestedAmount', 'total', 'cost']);
  return ApprovalItem(
    id: id,
    kind: kind,
    title: title,
    subtitle: [
      if (amount.isNotEmpty) amount,
      textOf(merged, ['paymentMethod', 'channel', 'reason']),
      dateOf(merged),
    ].where((part) => part.isNotEmpty).join(' · '),
    status: textOf(row, ['status'], 'pending_director'),
    amountLabel: amount,
    raw: asMap(merged),
    endpoint: 'approvals',
    approvalId: id,
    area: area,
    directorApproverName: textOf(row, ['directorApprovedByName', 'directorApproverName']),
    managerApproverName: textOf(row, ['managerApprovedByName', 'managerApproverName']),
    initiatedBy: textOf(row, ['initiatedByName', 'submittedByName']),
    createdAt: timestampOf(merged),
    details: [
      ApprovalDetailRow('Type', kind == 'repayment' ? 'Credit repayment' : title),
      if (amount.isNotEmpty) ApprovalDetailRow('Amount', amount),
      if (textOf(merged, ['paymentMethod']).isNotEmpty) ApprovalDetailRow('Method', textOf(merged, ['paymentMethod'])),
      if (textOf(merged, ['customerName', 'customerCode']).isNotEmpty)
        ApprovalDetailRow('Customer', textOf(merged, ['customerName', 'customerCode'])),
      ..._commonDetails(merged, catalog, area: area),
    ],
  );
}

ApprovalItem? fromTransfer(Map row, ApprovalCatalog catalog) {
  final id = textOf(row, ['_id', 'id', 'clientId']);
  if (id.isEmpty) return null;
  final amount = moneyOf(row, catalog.currencySymbol);
  final area = areaFromRow(row);
  return ApprovalItem(
    id: id,
    kind: 'transfer',
    title: 'Stock transfer',
    subtitle: [
      '${branchLabel(catalog.branches, textOf(row, ['from']))} → ${branchLabel(catalog.branches, textOf(row, ['to']))}',
      dateOf(row),
    ].where((part) => part.isNotEmpty).join(' · '),
    status: textOf(row, ['status'], 'pending_director'),
    amountLabel: amount,
    raw: asMap(row),
    endpoint: 'transfers',
    area: area,
    directorApproverName: textOf(row, ['directorApproverName', 'directorApprovedByName']),
    managerApproverName: textOf(row, ['managerApproverName', 'managerApprovedByName']),
    initiatedBy: textOf(row, ['initiatedByName', 'createdBy']),
    createdAt: timestampOf(row),
    details: [
      ApprovalDetailRow('From', branchLabel(catalog.branches, textOf(row, ['from']))),
      ApprovalDetailRow('To', branchLabel(catalog.branches, textOf(row, ['to']))),
      ..._commonDetails(row, catalog, area: area),
    ],
  );
}

ApprovalItem? fromAdjustment(Map row, ApprovalCatalog catalog) {
  final id = textOf(row, ['_id', 'id', 'clientId']);
  if (id.isEmpty) return null;
  final area = areaFromRow(row);
  return ApprovalItem(
    id: id,
    kind: 'adjustment',
    title: textOf(row, ['reason', 'transactionTitle'], 'Stock adjustment'),
    subtitle: [branchLabel(catalog.branches, textOf(row, ['branchId'])), dateOf(row)].where((part) => part.isNotEmpty).join(' · '),
    status: textOf(row, ['status'], 'pending_director'),
    amountLabel: '',
    raw: asMap(row),
    endpoint: 'adjustments',
    area: area,
    directorApproverName: textOf(row, ['directorApproverName', 'directorApprovedByName']),
    managerApproverName: textOf(row, ['managerApproverName', 'managerApprovedByName']),
    initiatedBy: textOf(row, ['initiatedByName', 'createdBy']),
    createdAt: timestampOf(row),
    details: _commonDetails(row, catalog, area: area),
  );
}

ApprovalItem? fromPurchase(Map row, ApprovalCatalog catalog) {
  final id = textOf(row, ['_id', 'id', 'clientId']);
  if (id.isEmpty) return null;
  final amount = moneyOf(row, catalog.currencySymbol, ['total', 'amount', 'requestedAmount']);
  final area = areaFromRow(row);
  return ApprovalItem(
    id: id,
    kind: 'purchase',
    title: textOf(row, ['supplier', 'transactionTitle'], 'Purchase'),
    subtitle: [amount, dateOf(row)].where((part) => part.isNotEmpty).join(' · '),
    status: textOf(row, ['status'], 'pending_director'),
    amountLabel: amount,
    raw: asMap(row),
    endpoint: 'purchases',
    area: area,
    directorApproverName: textOf(row, ['directorApproverName', 'directorApprovedByName']),
    managerApproverName: textOf(row, ['managerApproverName', 'managerApprovedByName']),
    initiatedBy: textOf(row, ['initiatedByName', 'createdBy']),
    createdAt: timestampOf(row),
    details: [
      if (amount.isNotEmpty) ApprovalDetailRow('Amount', amount),
      ..._commonDetails(row, catalog, area: area),
    ],
  );
}

ApprovalItem? fromRefund(Map row, ApprovalCatalog catalog) {
  final id = textOf(row, ['_id', 'id']);
  if (id.isEmpty) return null;
  final amount = moneyOf(row, catalog.currencySymbol, ['requestedAmount', 'amount', 'total']);
  final area = areaFromRow(row);
  return ApprovalItem(
    id: id,
    kind: 'refund',
    title: textOf(row, ['invoiceSerial', 'receiptNumber', 'saleId'], 'Refund'),
    subtitle: [amount, textOf(row, ['type']), dateOf(row)].where((part) => part.isNotEmpty).join(' · '),
    status: textOf(row, ['status'], 'pending_approval'),
    amountLabel: amount,
    raw: asMap(row),
    endpoint: 'refunds',
    area: area,
    twoStep: false,
    initiatedBy: textOf(row, ['initiatedByName', 'createdBy', 'sellerName']),
    createdAt: timestampOf(row),
    details: [
      if (amount.isNotEmpty) ApprovalDetailRow('Amount', amount),
      if (textOf(row, ['type']).isNotEmpty) ApprovalDetailRow('Refund type', textOf(row, ['type'])),
      ..._commonDetails(row, catalog, area: area),
    ],
  );
}

ApprovalItem? fromRepayment(Map row, ApprovalCatalog catalog) {
  final status = textOf(row, ['status']);
  if (!status.contains('pending')) return null;
  final approvalId = textOf(row, ['approvalId']);
  final id = approvalId.isNotEmpty ? approvalId : textOf(row, ['_id', 'id']);
  if (id.isEmpty) return null;
  final amount = moneyOf(row, catalog.currencySymbol, ['amount']);
  final title = textOf(row, ['customerName', 'customerCode'], 'Credit repayment');
  return ApprovalItem(
    id: id,
    kind: 'repayment',
    title: title,
    subtitle: [amount, textOf(row, ['paymentMethod']), dateOf(row)].where((part) => part.isNotEmpty).join(' · '),
    status: status,
    amountLabel: amount,
    raw: asMap(row),
    endpoint: 'approvals',
    approvalId: id,
    area: 'credit',
    directorApproverName: textOf(row, ['directorApproverName', 'directorApprovedByName', 'approvedByName']),
    initiatedBy: textOf(row, ['initiatedByName']),
    createdAt: timestampOf(row),
    details: [
      const ApprovalDetailRow('Type', 'Credit repayment'),
      if (amount.isNotEmpty) ApprovalDetailRow('Amount', amount),
      if (textOf(row, ['paymentMethod']).isNotEmpty) ApprovalDetailRow('Method', textOf(row, ['paymentMethod'])),
      if (title.isNotEmpty) ApprovalDetailRow('Customer', title),
      if (textOf(row, ['creditSaleRef']).isNotEmpty) ApprovalDetailRow('Credit sale', textOf(row, ['creditSaleRef'])),
      ..._commonDetails(row, catalog, area: 'credit'),
    ],
  );
}

ApprovalItem? fromDiscount(Map row, ApprovalCatalog catalog) {
  final id = textOf(row, ['_id', 'id']);
  if (id.isEmpty) return null;
  final amount = moneyOf(row, catalog.currencySymbol, ['discount', 'reviewedDiscount', 'total']);
  final area = areaFromRow(row);
  return ApprovalItem(
    id: id,
    kind: 'discount',
    title: textOf(row, ['customerName', 'branchName'], 'Discount sale'),
    subtitle: [amount, dateOf(row)].where((part) => part.isNotEmpty).join(' · '),
    status: textOf(row, ['status'], 'under_review'),
    amountLabel: amount,
    raw: asMap(row),
    endpoint: 'discounts',
    area: area,
    twoStep: false,
    initiatedBy: textOf(row, ['submittedByName']),
    createdAt: timestampOf(row),
    details: [
      if (amount.isNotEmpty) ApprovalDetailRow('Discount', amount),
      if (moneyOf(row, catalog.currencySymbol, ['total']).isNotEmpty)
        ApprovalDetailRow('Sale total', moneyOf(row, catalog.currencySymbol, ['total'])),
      if (textOf(row, ['customerName']).isNotEmpty) ApprovalDetailRow('Customer', textOf(row, ['customerName'])),
      ..._commonDetails(row, catalog, area: area),
    ],
  );
}

List<ApprovalItem> collectApprovalItems(ApprovalCatalog catalog) {
  final items = <ApprovalItem>[];
  final seen = <String>{};

  void add(ApprovalItem? item) {
    if (item == null) return;
    final key = '${item.endpoint}:${item.id}';
    if (!seen.add(key)) return;
    items.add(item);
  }

  for (final raw in catalog.approvals) {
    add(fromApprovalRow(asMap(raw), catalog));
  }
  for (final raw in catalog.transfers) {
    add(fromTransfer(asMap(raw), catalog));
  }
  for (final raw in catalog.adjustments) {
    add(fromAdjustment(asMap(raw), catalog));
  }
  for (final raw in catalog.purchases) {
    add(fromPurchase(asMap(raw), catalog));
  }
  for (final raw in catalog.refunds) {
    add(fromRefund(asMap(raw), catalog));
  }
  for (final raw in catalog.discounts) {
    add(fromDiscount(asMap(raw), catalog));
  }
  final repaymentIdsFromApprovals = {
    for (final raw in catalog.approvals)
      if (textOf(asMap(raw), ['referenceModel']) == 'CreditRepayment')
        textOf(asMap(raw), ['referenceId'])
  }..removeWhere((id) => id.isEmpty);
  for (final raw in catalog.repayments) {
    final row = asMap(raw);
    if (repaymentIdsFromApprovals.contains(textOf(row, ['_id', 'id']))) continue;
    add(fromRepayment(row, catalog));
  }

  items.sort((a, b) {
    final at = a.createdAt ?? DateTime.fromMillisecondsSinceEpoch(0);
    final bt = b.createdAt ?? DateTime.fromMillisecondsSinceEpoch(0);
    return bt.compareTo(at);
  });
  return items;
}

int countPendingApprovals(ApprovalCatalog catalog) {
  return collectApprovalItems(catalog).where((item) => item.isPending).length;
}
