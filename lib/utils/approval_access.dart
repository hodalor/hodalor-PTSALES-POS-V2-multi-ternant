class ApprovalAccess {
  const ApprovalAccess({
    required this.role,
    required this.name,
    required this.grants,
  });

  final String role;
  final String name;
  final List<String> grants;

  String get roleLower => role.trim().toLowerCase();
  bool get isAdmin => ['admin', 'superadmin'].contains(roleLower);
  bool get isDirectorRole => ['admin', 'superadmin', 'director'].contains(roleLower);
  bool get isManagerRole => ['admin', 'superadmin', 'manager'].contains(roleLower);

  bool has(String grant) => grants.contains(grant);

  static String normalizeArea(String value) {
    final area = value.trim().toLowerCase();
    if (area == 'warehouse') return 'warehouse';
    if (area == 'wholesale' || area == 'distribution') return 'wholesale';
    if (area == 'credit' || area == 'finance' || area == 'repayment' || area == 'payment') return 'credit';
    return 'retail';
  }

  bool canDirector(String area) {
    if (isDirectorRole) return true;
    switch (normalizeArea(area)) {
      case 'warehouse':
        return has('approve_warehouse_director');
      case 'wholesale':
        return has('approve_distribution_director');
      case 'credit':
        return has('approve_credit_director') || has('approve_finance_reconciliation_director');
      default:
        return has('approve_retail_director');
    }
  }

  bool canManager(String area) {
    if (isManagerRole) return true;
    switch (normalizeArea(area)) {
      case 'warehouse':
        return has('approve_warehouse_manager');
      case 'wholesale':
        return has('approve_distribution_manager');
      case 'credit':
        return has('approve_credit_manager') || has('approve_finance_reconciliation_manager');
      default:
        return has('approve_retail_manager') ||
            has('approve_transfers') ||
            has('approve_purchases') ||
            has('approve_adjustments');
    }
  }

  bool canCompleteManager(String directorApproverName) {
    if (isAdmin) return true;
    final director = directorApproverName.trim().toLowerCase();
    final actor = name.trim().toLowerCase();
    if (director.isEmpty || actor.isEmpty) return true;
    return director != actor;
  }

  bool canApproveRefund(String area) {
    if (isAdmin) return true;
    if (has('approve_refunds')) return true;
    return canDirector(area) || canManager(area);
  }

  bool canApproveDiscount() {
    if (isAdmin || isManagerRole) return true;
    return has('approve_discount_sales');
  }

  bool canActOnStage({
    required String status,
    required String area,
    String directorApproverName = '',
    bool twoStep = true,
  }) {
    final stage = status.trim().toLowerCase();
    if (!twoStep) {
      if (!(stage == 'under_review' || stage.contains('pending'))) return false;
      return canDirector(area) || canManager(area);
    }
    if (stage == 'pending_director' || stage == 'pending_approval') {
      return canDirector(area);
    }
    if (stage == 'pending_manager') {
      return canManager(area) && canCompleteManager(directorApproverName);
    }
    return false;
  }

  String actionLabel(String status, {bool twoStep = true}) {
    final stage = status.trim().toLowerCase();
    if (!twoStep || stage == 'under_review') return 'Approve';
    if (stage == 'pending_director' || stage == 'pending_approval') return 'Director Approve';
    if (stage == 'pending_manager') return 'Manager Approve';
    return 'Approve';
  }
}
