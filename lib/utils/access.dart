import '../state/app_session.dart';

class Access {
  Access(this.session);
  final AppSession session;

  String get role => session.role.toLowerCase();
  List<String> get grants => session.grants;

  bool get isAdmin => role == 'admin' || role == 'superadmin';
  bool get isManager => role == 'manager' || role == 'branch manager';
  bool get isCashier => role == 'cashier';
  bool get canChangeBranch => isAdmin || isManager;

  bool has(String grant) => grants.contains(grant);
  bool hasAny(List<String> keys) => keys.any(has);

  bool get canOpenPos =>
      isAdmin || isManager || isCashier || hasAny(['view_pos', 'see_pos', 'add_sales']);

  bool get canSeeProfit => isAdmin || hasAny(['view_profit', 'view_financials']);
  bool get canSeeRevenue => isAdmin || hasAny(['view_revenue', 'view_financials']);

  bool get canSeeAllCashiers =>
      isAdmin || hasAny(['view_dashboard_cashier_all', 'view_dashboard_branch_comparison_all']);

  bool get canSeeAssignedCashiers =>
      canSeeAllCashiers ||
      hasAny(['view_dashboard_cashier_assigned', 'view_dashboard_branch_comparison_assigned']);

  bool get canSeeAllBranches =>
      isAdmin || hasAny(['view_dashboard_branch_comparison_all']);

  bool get canCompareBranches =>
      canSeeAllBranches || hasAny(['view_dashboard_branch_comparison_assigned']);

  bool get analysisShowsOwnSalesOnly => isCashier && !canSeeAssignedCashiers;

  bool get allowAllBranchesFilter => isAdmin || canSeeAssignedCashiers || canCompareBranches;

  bool get canInventory =>
      isAdmin || isManager || hasAny(['view_inventory', 'see_inventory', 'view_products']);

  bool get canApprovals =>
      isAdmin || isManager || hasAny(['approve_transfers', 'approve_purchases', 'approve_adjustments', 'approve_refunds']);
}
