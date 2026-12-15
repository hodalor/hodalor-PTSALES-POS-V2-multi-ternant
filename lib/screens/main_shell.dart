import 'package:flutter/material.dart';

import '../state/app_session.dart';
import '../theme/app_colors.dart';
import '../utils/access.dart';
import '../widgets/app_chrome.dart';
import 'branches_screen.dart';
import 'dashboard_screen.dart';
import 'inventory_screen.dart';
import 'more_screen.dart';
import 'pos_screen.dart';
import 'sales_screen.dart';

class MainShell extends StatefulWidget {
  const MainShell({super.key, required this.session, required this.onLogout});

  final AppSession session;
  final VoidCallback onLogout;

  @override
  State<MainShell> createState() => _MainShellState();
}

class _MainShellState extends State<MainShell> {
  late int _index;
  final _scaffoldKey = GlobalKey<ScaffoldState>();

  Access get _access => Access(widget.session);

  List<_ShellTab> get _tabs {
    final tabs = <_ShellTab>[
      _ShellTab(
        label: 'Analysis',
        icon: Icons.insights_rounded,
        page: DashboardScreen(
          session: widget.session,
          onOpenSales: () => _openNamed('Sales'),
          onOpenInventory: () => _openNamed('Inventory'),
        ),
      ),
    ];
    if (_access.canOpenPos) {
      tabs.add(_ShellTab(
        label: 'POS',
        icon: Icons.point_of_sale_rounded,
        page: PosScreen(session: widget.session),
      ));
    }
    tabs.add(_ShellTab(
      label: 'Sales',
      icon: Icons.bar_chart_rounded,
      page: SalesScreen(session: widget.session),
    ));
    if (_access.canInventory) {
      tabs.add(_ShellTab(
        label: 'Inventory',
        icon: Icons.inventory_2_rounded,
        page: InventoryScreen(session: widget.session),
      ));
    }
    tabs.add(_ShellTab(
      label: 'More',
      icon: Icons.apps_rounded,
      page: MoreScreen(session: widget.session),
    ));
    return tabs;
  }

  @override
  void initState() {
    super.initState();
    final access = Access(widget.session);
    _index = access.canOpenPos && access.isCashier && !access.canSeeAssignedCashiers ? 1 : 0;
  }

  void _openNamed(String label) {
    if (label == 'Branches') {
      Navigator.of(context).push(
        MaterialPageRoute<void>(builder: (_) => BranchesScreen(session: widget.session)),
      );
      return;
    }
    final tabs = _tabs;
    final found = tabs.indexWhere((tab) => tab.label == label);
    if (found >= 0) setState(() => _index = found);
  }

  @override
  Widget build(BuildContext context) {
    final tabs = _tabs;
    final safeIndex = _index.clamp(0, tabs.length - 1);
    return Scaffold(
      key: _scaffoldKey,
      backgroundColor: AppColors.background,
      drawer: AppDrawer(
        session: widget.session,
        onLogout: widget.onLogout,
        onOpen: _openNamed,
      ),
      body: Column(
        children: [
          SafeArea(
            bottom: false,
            child: AppHeader(
              session: widget.session,
              onMenu: () => _scaffoldKey.currentState?.openDrawer(),
            ),
          ),
          Expanded(
            child: IndexedStack(
              index: safeIndex,
              children: [for (final tab in tabs) tab.page],
            ),
          ),
        ],
      ),
      bottomNavigationBar: PtBottomNav(
        index: safeIndex,
        items: [for (final tab in tabs.take(4)) NavSpec(tab.icon, tab.label)],
        onChanged: (value) => setState(() => _index = value),
      ),
    );
  }
}

class _ShellTab {
  const _ShellTab({required this.label, required this.icon, required this.page});
  final String label;
  final IconData icon;
  final Widget page;
}
