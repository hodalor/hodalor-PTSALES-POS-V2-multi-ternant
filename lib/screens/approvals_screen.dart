import 'package:flutter/material.dart';

import '../data/approval_item.dart';
import '../state/app_session.dart';
import '../theme/app_colors.dart';
import '../widgets/brand_logo.dart';
import '../widgets/common.dart';
import 'approval_detail_screen.dart';

class ApprovalsScreen extends StatefulWidget {
  const ApprovalsScreen({super.key, required this.session});

  final AppSession session;

  @override
  State<ApprovalsScreen> createState() => _ApprovalsScreenState();
}

class _ApprovalsScreenState extends State<ApprovalsScreen> {
  String _filter = 'pending';
  String _query = '';

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: widget.session,
      builder: (context, _) {
        final items = collectApprovalItems(widget.session.approvalCatalog).where((item) {
          if (_filter == 'pending' && !item.isPending) return false;
          if (_filter != 'all' && _filter != 'pending' && item.kind != _filter) return false;
          if (_query.trim().isEmpty) return true;
          final hay = '${item.title} ${item.subtitle} ${item.kindLabel} ${item.stageLabel}'.toLowerCase();
          return hay.contains(_query.trim().toLowerCase());
        }).toList();

        return Scaffold(
          backgroundColor: AppColors.background,
          appBar: AppBar(
            titleSpacing: 0,
            title: const BrandLockup(compact: true),
          ),
          body: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              const PageIntro(
                title: 'Approvals',
                subtitle: 'Review pending requests and take director or manager decisions',
              ),
              SizedBox(
                height: 44,
                child: ListView(
                  scrollDirection: Axis.horizontal,
                  padding: const EdgeInsets.symmetric(horizontal: 16),
                  children: [
                    for (final option in const [
                      ['pending', 'Pending'],
                      ['all', 'All'],
                      ['payment', 'Payments'],
                      ['repayment', 'Repayments'],
                      ['refund', 'Refunds'],
                      ['transfer', 'Transfers'],
                      ['adjustment', 'Adjustments'],
                      ['discount', 'Discounts'],
                    ])
                      Padding(
                        padding: const EdgeInsets.only(right: 8),
                        child: PillChip(
                          label: option[1],
                          selected: _filter == option[0],
                          onTap: () => setState(() => _filter = option[0]),
                        ),
                      ),
                  ],
                ),
              ),
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 10, 16, 8),
                child: TextField(
                  onChanged: (value) => setState(() => _query = value),
                  decoration: InputDecoration(
                    hintText: 'Search approvals',
                    prefixIcon: const Icon(Icons.search_rounded, color: AppColors.muted),
                    filled: true,
                    fillColor: Colors.white,
                    contentPadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
                    border: OutlineInputBorder(
                      borderRadius: BorderRadius.circular(14),
                      borderSide: const BorderSide(color: AppColors.border),
                    ),
                    enabledBorder: OutlineInputBorder(
                      borderRadius: BorderRadius.circular(14),
                      borderSide: const BorderSide(color: AppColors.border),
                    ),
                  ),
                ),
              ),
              Expanded(
                child: RefreshIndicator(
                  onRefresh: widget.session.refresh,
                  child: ListView.builder(
                    physics: const AlwaysScrollableScrollPhysics(),
                    padding: const EdgeInsets.fromLTRB(16, 0, 16, 24),
                    itemCount: items.isEmpty ? 1 : items.length,
                    itemBuilder: (context, index) {
                      if (items.isEmpty) {
                        return const PtCard(child: EmptyHint('No approvals in this view yet'));
                      }
                      final item = items[index];
                      return Padding(
                        padding: const EdgeInsets.only(bottom: 10),
                        child: PtCard(
                          onTap: () async {
                            await Navigator.of(context).push(
                              MaterialPageRoute<void>(
                                builder: (_) => ApprovalDetailScreen(session: widget.session, item: item),
                              ),
                            );
                          },
                          child: Row(
                            children: [
                              Expanded(
                                child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    Text(item.kindLabel, style: const TextStyle(color: AppColors.muted, fontSize: 12, fontWeight: FontWeight.w700)),
                                    const SizedBox(height: 4),
                                    Text(item.title, style: const TextStyle(fontWeight: FontWeight.w800)),
                                    if (item.subtitle.isNotEmpty)
                                      Text(
                                        item.subtitle,
                                        style: const TextStyle(color: AppColors.muted, fontSize: 12, fontWeight: FontWeight.w600),
                                      ),
                                  ],
                                ),
                              ),
                              const SizedBox(width: 8),
                              StatusBadge(label: item.stageLabel, tone: item.badgeTone),
                            ],
                          ),
                        ),
                      );
                    },
                  ),
                ),
              ),
            ],
          ),
        );
      },
    );
  }
}
