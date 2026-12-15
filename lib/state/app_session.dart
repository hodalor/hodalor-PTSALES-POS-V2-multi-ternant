import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../api/api_client.dart';
import '../data/approval_item.dart';
import '../data/models.dart';
import '../data/snapshot.dart';

class AppSession extends ChangeNotifier {
  AppSession({ApiClient? apiClient}) : client = apiClient ?? ApiClient();

  final ApiClient client;
  bool isLoggedIn = false;
  String tenantId = '';
  String username = '';
  String role = 'Manager';
  String selectedBranch = 'All Branches';
  String currentBranchId = '';
  String userBranchId = '';
  dynamic assignedBranches = 'all';
  PeriodFilter period = PeriodFilter.today();
  List<String> grants = const [];
  int unreadNotifications = 0;
  AppSnapshot snapshot = AppSnapshot.empty();
  String? syncError;
  bool syncing = false;
  bool _inFlight = false;
  Timer? _poll;

  List<dynamic> sales = const [];
  List<dynamic> products = const [];
  List<dynamic> unitCounts = const [];
  List<dynamic> branches = const [];
  List<dynamic> expenses = const [];
  List<dynamic> approvals = const [];
  List<dynamic> users = const [];
  List<dynamic> transfers = const [];
  List<dynamic> refunds = const [];
  List<dynamic> purchases = const [];
  List<dynamic> adjustments = const [];
  List<dynamic> reconciliations = const [];
  List<dynamic> discounts = const [];
  List<dynamic> repayments = const [];
  Map<String, dynamic>? settings;

  ApprovalCatalog get approvalCatalog => ApprovalCatalog(
        currencySymbol: snapshot.currencySymbol,
        branches: branches,
        products: products,
        approvals: approvals,
        transfers: transfers,
        adjustments: adjustments,
        purchases: purchases,
        refunds: refunds,
        discounts: discounts,
        repayments: repayments,
      );

  int get pendingApprovals => countPendingApprovals(approvalCatalog);

  Future<void> restore() async {
    await client.load();
    final prefs = await SharedPreferences.getInstance();
    tenantId = prefs.getString('tenantId') ?? '';
    username = prefs.getString('username') ?? '';
    notifyListeners();
  }

  Future<Map<String, String>> remembered() async {
    final prefs = await SharedPreferences.getInstance();
    return {
      'tenantId': prefs.getString('tenantId') ?? 'master',
      'username': prefs.getString('username') ?? '',
      'pin': (prefs.getBool('rememberPin') ?? false) ? (prefs.getString('pin') ?? '') : '',
    };
  }

  Future<void> rememberCredentials({
    required String tenant,
    required String user,
    required String pin,
    required bool remember,
  }) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString('tenantId', tenant);
    await prefs.setString('username', user);
    if (remember) {
      await prefs.setString('pin', pin);
      await prefs.setBool('rememberPin', true);
    } else {
      await prefs.remove('pin');
      await prefs.setBool('rememberPin', false);
    }
  }

  Future<void> signIn({
    required String tenant,
    required String user,
    required String pin,
  }) async {
    final resp = await client.login(tenant: tenant, user: user, pin: pin);
    final userMap = resp['user'] is Map ? Map<String, dynamic>.from(resp['user'] as Map) : <String, dynamic>{};
    isLoggedIn = true;
    tenantId = (userMap['tenantId'] ?? tenant).toString();
    username = (userMap['name'] ?? user).toString();
    role = (resp['role'] ?? 'Manager').toString();
    grants = (resp['grants'] is List)
        ? List<String>.from(resp['grants'] as List)
        : (userMap['grants'] is List ? List<String>.from(userMap['grants'] as List) : const []);
    userBranchId = (userMap['branchId'] ?? '').toString().trim();
    assignedBranches = userMap['assignedBranches'] ?? 'all';
    currentBranchId = userBranchId;
    selectedBranch = 'All Branches';
    syncError = null;
    snapshot = AppSnapshot.empty(period: period);
    notifyListeners();
    await refresh();
    _startPolling();
  }

  Future<void> refresh({bool silent = false}) async {
    if (!isLoggedIn || client.token == null || _inFlight) return;
    _inFlight = true;
    if (!silent) {
      syncing = true;
      notifyListeners();
    }
    try {
      String? failure;
      Future<List<dynamic>> listOrEmpty(String path, {Map<String, String>? query, bool required = false}) async {
        try {
          final data = await client.request(path, query: query);
          if (data is List) return List<dynamic>.from(data);
          if (data is Map && data['data'] is List) return List<dynamic>.from(data['data'] as List);
          if (data is Map && data['rows'] is List) return List<dynamic>.from(data['rows'] as List);
          return <dynamic>[];
        } catch (e) {
          if (required) failure ??= e.toString();
          return <dynamic>[];
        }
      }

      final results = await Future.wait([
        listOrEmpty('/api/sales', query: _salesQuery(), required: true),
        listOrEmpty('/api/products', required: true),
        listOrEmpty('/api/branches', required: true),
        client.request('/api/settings').then<dynamic>((v) => v).catchError((_) => null),
        listOrEmpty('/api/expenses'),
        listOrEmpty('/api/approvals'),
        listOrEmpty('/api/users'),
        listOrEmpty('/api/transfers/requests'),
        listOrEmpty('/api/refunds/requests'),
        listOrEmpty('/api/purchases/requests'),
        listOrEmpty('/api/adjustments/requests'),
        listOrEmpty('/api/cash-reconciliations'),
        listOrEmpty('/api/discount-approvals'),
        listOrEmpty('/api/credits/repayments'),
        listOrEmpty('/api/credits/customers'),
        listOrEmpty('/api/credits/sales'),
        listOrEmpty('/api/product-units/counts'),
      ]);
      sales = results[0] as List<dynamic>;
      products = results[1] as List<dynamic>;
      branches = results[2] as List<dynamic>;
      final settingsRaw = results[3];
      if (settingsRaw is Map) {
        settings = Map<String, dynamic>.from(settingsRaw['data'] is Map ? settingsRaw['data'] as Map : settingsRaw);
      }
      expenses = results[4] as List<dynamic>;
      approvals = results[5] as List<dynamic>;
      users = results[6] as List<dynamic>;
      transfers = results[7] as List<dynamic>;
      refunds = results[8] as List<dynamic>;
      purchases = results[9] as List<dynamic>;
      adjustments = results[10] as List<dynamic>;
      reconciliations = results[11] as List<dynamic>;
      discounts = results[12] as List<dynamic>;
      repayments = _enrichRepayments(
        results[13] as List<dynamic>,
        results[14] as List<dynamic>,
        results[15] as List<dynamic>,
      );
      unitCounts = results[16] as List<dynamic>;
      unreadNotifications = pendingApprovals;
      _ensureBranchSelection();
      _rebuild();
      syncError = failure;
    } catch (e) {
      syncError = e.toString();
    } finally {
      _inFlight = false;
      syncing = false;
      notifyListeners();
    }
  }

  void _rebuild() {
    snapshot = buildSnapshot(
      sales: sales,
      products: products,
      branches: branches,
      settings: settings,
      selectedBranch: selectedBranch,
      period: period,
      unitCounts: unitCounts,
    );
  }

  void setPeriod(PeriodFilter next) {
    period = next;
    _rebuild();
    notifyListeners();
    refresh(silent: true);
  }

  Map<String, String> _salesQuery() {
    final start = period.previous.from;
    final end = period.to;
    String ymd(DateTime dt) {
      final local = dt.toLocal();
      final month = local.month.toString().padLeft(2, '0');
      final day = local.day.toString().padLeft(2, '0');
      return '${local.year}-$month-$day';
    }

    final query = {
      'from': ymd(start),
      'to': ymd(end),
      'limit': '8000',
    };
    if (currentBranchId.isNotEmpty && selectedBranch != 'All Branches') {
      query['branchId'] = currentBranchId;
    }
    return query;
  }

  void _startPolling() {
    _poll?.cancel();
    _poll = Timer.periodic(const Duration(seconds: 60), (_) => refresh(silent: true));
  }

  Future<void> logout() async {
    _poll?.cancel();
    try {
      await client.request('/api/auth/logout', method: 'POST');
    } catch (_) {}
    await client.clearSession();
    isLoggedIn = false;
    grants = const [];
    userBranchId = '';
    assignedBranches = 'all';
    currentBranchId = '';
    selectedBranch = 'All Branches';
    sales = const [];
    products = const [];
    unitCounts = const [];
    branches = const [];
    expenses = const [];
    approvals = const [];
    users = const [];
    transfers = const [];
    refunds = const [];
    purchases = const [];
    adjustments = const [];
    reconciliations = const [];
    discounts = const [];
    repayments = const [];
    snapshot = AppSnapshot.empty();
    syncError = null;
    notifyListeners();
  }

  List<Map<String, dynamic>> get visibleBranches {
    final rows = [
      for (final raw in branches)
        if (raw is Map) Map<String, dynamic>.from(raw),
    ];
    final roleLower = role.toLowerCase();
    final isCashier = roleLower == 'cashier';
    final canChange = ['admin', 'manager', 'branch manager', 'superadmin'].contains(roleLower);
    if (isCashier) {
      final ids = <String>{
        userBranchId,
        if (assignedBranches is List) ...assignedBranches.map((item) => item.toString()),
      }..remove('');
      if (ids.isEmpty) return rows;
      return rows
          .where((branch) => ids.contains((branch['id'] ?? branch['_id'] ?? '').toString()))
          .toList();
    }
    if (canChange || assignedBranches == 'all') return rows;
    final ids = <String>{
      userBranchId,
      if (assignedBranches is List) ...assignedBranches.map((item) => item.toString()),
      if (assignedBranches is String && assignedBranches != 'all') assignedBranches.toString(),
    }..remove('');
    return rows.where((branch) => ids.contains((branch['id'] ?? branch['_id'] ?? '').toString())).toList();
  }

  Map<String, dynamic>? get currentBranch {
    for (final branch in visibleBranches) {
      if ((branch['id'] ?? branch['_id'] ?? '').toString() == currentBranchId) return branch;
    }
    return visibleBranches.isEmpty ? null : visibleBranches.first;
  }

  String inventoryTypeFor(Map<String, dynamic>? branch) {
    final kind = (branch?['branchType'] ?? 'retail').toString().trim().toLowerCase();
    if (kind == 'warehouse') return 'warehouse';
    if (kind == 'wholesale' || kind == 'distribution') return 'wholesale';
    return 'retail';
  }

  Map<String, dynamic>? branchById(String id) {
    for (final branch in visibleBranches) {
      if ((branch['id'] ?? branch['_id'] ?? '').toString() == id) return branch;
    }
    return null;
  }

  void _ensureBranchSelection() {
    final visible = visibleBranches;
    if (visible.isEmpty) {
      currentBranchId = '';
      selectedBranch = 'All Branches';
      return;
    }
    final cashierLocked = role.toLowerCase() == 'cashier';
    if (cashierLocked) {
      final match = branchById(userBranchId) ?? branchById(currentBranchId) ?? visible.first;
      currentBranchId = (match['id'] ?? match['_id'] ?? '').toString();
      selectedBranch = (match['name'] ?? 'Branch').toString();
      return;
    }
    if (selectedBranch == 'All Branches') {
      currentBranchId = '';
      return;
    }
    final match = branchById(currentBranchId) ?? visible.first;
    currentBranchId = (match['id'] ?? match['_id'] ?? '').toString();
    selectedBranch = (match['name'] ?? selectedBranch).toString();
  }

  void setBranch(String value) {
    selectedBranch = value;
    if (value == 'All Branches') {
      currentBranchId = '';
    } else {
      for (final branch in visibleBranches) {
        if ((branch['name'] ?? '').toString() == value || (branch['id'] ?? branch['_id'] ?? '').toString() == value) {
          currentBranchId = (branch['id'] ?? branch['_id'] ?? '').toString();
          selectedBranch = (branch['name'] ?? value).toString();
          break;
        }
      }
    }
    _rebuild();
    notifyListeners();
    refresh(silent: true);
  }

  void setBranchId(String id) {
    currentBranchId = id;
    selectedBranch = (branchById(id)?['name'] ?? id).toString();
    _rebuild();
    notifyListeners();
    refresh(silent: true);
  }

  Future<void> decideApproval({
    required ApprovalItem item,
    required bool approve,
    required String remark,
  }) async {
    final actor = {
      'approverName': username,
      'approverRole': role,
    };
    switch (item.endpoint) {
      case 'transfers':
      case 'adjustments':
      case 'purchases':
        await client.request(
          approve ? '/api/${item.endpoint}/approve' : '/api/${item.endpoint}/reject',
          method: 'POST',
          body: {
            'id': item.id,
            'remark': remark,
            ...actor,
          },
        );
        break;
      case 'refunds':
        await client.request(
          approve ? '/api/refunds/approve' : '/api/refunds/reject',
          method: 'POST',
          body: {
            'id': item.id,
            'approvalRemark': remark,
            'remark': remark,
            ...actor,
          },
        );
        break;
      case 'discounts':
        await client.request(
          approve
              ? '/api/discount-approvals/${item.id}/approve'
              : '/api/discount-approvals/${item.id}/reject',
          method: 'POST',
          body: {'remark': remark, ...actor},
        );
        break;
      default:
        await client.request(
          approve ? '/api/approvals/${item.id}/approve' : '/api/approvals/${item.id}/reject',
          method: 'POST',
          body: approve
              ? {'remark': remark, ...actor}
              : {'reason': remark, ...actor},
        );
    }
    await refresh();
  }

  List<dynamic> _enrichRepayments(List repayments, List customers, List creditSales) {
    Map<String, Map<String, dynamic>> index(List rows, List<String> keys) {
      final out = <String, Map<String, dynamic>>{};
      for (final raw in rows) {
        final row = asMap(raw);
        for (final key in keys) {
          final id = textOf(row, [key]);
          if (id.isNotEmpty) out[id] = row;
        }
      }
      return out;
    }

    final customerById = index(customers, ['_id', 'id', 'clientId', 'customerCode']);
    final saleById = index(creditSales, ['_id', 'id', 'clientId']);
    return [
      for (final raw in repayments)
        () {
          final row = Map<String, dynamic>.from(asMap(raw));
          final customer = customerById[textOf(row, ['customerId'])] ?? const <String, dynamic>{};
          final sale = saleById[textOf(row, ['creditSaleId'])] ?? const <String, dynamic>{};
          row['customerName'] = textOf(customer, ['name', 'businessName']);
          row['customerCode'] = textOf(customer, ['customerCode']);
          row['creditSaleRef'] = textOf(sale, ['invoiceSerial', 'receiptNumber', 'saleId']);
          return row;
        }()
    ];
  }

  @override
  void dispose() {
    _poll?.cancel();
    super.dispose();
  }
}
