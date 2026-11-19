import 'package:flutter/material.dart';

import '../data/approval_item.dart';
import '../state/app_session.dart';
import '../theme/app_colors.dart';
import '../utils/approval_access.dart';
import '../widgets/brand_logo.dart';
import '../widgets/common.dart';

class ApprovalDetailScreen extends StatefulWidget {
  const ApprovalDetailScreen({
    super.key,
    required this.session,
    required this.item,
  });

  final AppSession session;
  final ApprovalItem item;

  @override
  State<ApprovalDetailScreen> createState() => _ApprovalDetailScreenState();
}

class _ApprovalDetailScreenState extends State<ApprovalDetailScreen> {
  bool _working = false;

  ApprovalAccess get _access => accessFor(widget.session);

  bool get _canAct {
    final item = widget.item;
    if (!item.isPending) return false;
    if (item.kind == 'discount') return _access.canApproveDiscount();
    if (item.kind == 'refund') return _access.canApproveRefund(item.area);
    return _access.canActOnStage(
      status: item.status,
      area: item.area,
      directorApproverName: item.directorApproverName,
      twoStep: item.twoStep,
    );
  }

  Future<String?> _askRemark({required bool requiredField, required String title}) async {
    final controller = TextEditingController();
    final result = await showDialog<String>(
      context: context,
      builder: (context) {
        return AlertDialog(
          title: Text(title),
          content: TextField(
            controller: controller,
            maxLines: 4,
            autofocus: true,
            decoration: const InputDecoration(
              hintText: 'Add a remark',
              border: OutlineInputBorder(),
            ),
          ),
          actions: [
            TextButton(onPressed: () => Navigator.pop(context), child: const Text('Cancel')),
            FilledButton(
              onPressed: () => Navigator.pop(context, controller.text.trim()),
              child: const Text('Continue'),
            ),
          ],
        );
      },
    );
    if (requiredField && (result == null || result.trim().isEmpty)) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('A remark is required')));
      }
      return null;
    }
    return result;
  }

  Future<void> _submit({required bool approve}) async {
    final item = widget.item;
    final remark = await _askRemark(
      requiredField: !approve || item.endpoint != 'discounts',
      title: approve ? _access.actionLabel(item.status, twoStep: item.twoStep) : 'Reject request',
    );
    if (remark == null && (!approve || item.endpoint != 'discounts')) return;
    setState(() => _working = true);
    try {
      await widget.session.decideApproval(item: item, approve: approve, remark: remark ?? '');
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(approve ? 'Decision saved' : 'Request rejected')),
      );
      Navigator.of(context).pop(true);
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(e.toString())));
    } finally {
      if (mounted) setState(() => _working = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final item = widget.item;
    return Scaffold(
      backgroundColor: AppColors.background,
      appBar: AppBar(
        titleSpacing: 0,
        title: const BrandLockup(compact: true),
      ),
      body: ListView(
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 28),
        children: [
          Text(item.kindLabel, style: const TextStyle(fontSize: 26, fontWeight: FontWeight.w800)),
          const SizedBox(height: 4),
          Text(item.title, style: const TextStyle(color: AppColors.muted, fontWeight: FontWeight.w600)),
          const SizedBox(height: 14),
          PtCard(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    StatusBadge(label: item.stageLabel, tone: item.badgeTone),
                    const Spacer(),
                    if (item.amountLabel.isNotEmpty)
                      Text(item.amountLabel, style: const TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
                  ],
                ),
                const SizedBox(height: 14),
                _StageRow(label: 'Director', done: item.directorApproverName.isNotEmpty, name: item.directorApproverName),
                const SizedBox(height: 8),
                _StageRow(label: 'Manager', done: item.managerApproverName.isNotEmpty, name: item.managerApproverName),
              ],
            ),
          ),
          const SizedBox(height: 12),
          PtCard(
            child: Column(
              children: [
                for (final row in item.details)
                  if (row.value.trim().isNotEmpty)
                    Padding(
                      padding: const EdgeInsets.only(bottom: 10),
                      child: Row(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          SizedBox(
                            width: 120,
                            child: Text(row.label, style: const TextStyle(color: AppColors.muted, fontWeight: FontWeight.w600)),
                          ),
                          Expanded(child: Text(row.value, style: const TextStyle(fontWeight: FontWeight.w700))),
                        ],
                      ),
                    ),
              ],
            ),
          ),
          if (_canAct) ...[
            const SizedBox(height: 18),
            FilledButton(
              onPressed: _working ? null : () => _submit(approve: true),
              child: Text(_working ? 'Saving...' : _access.actionLabel(item.status, twoStep: item.twoStep)),
            ),
            const SizedBox(height: 10),
            OutlinedButton(
              onPressed: _working ? null : () => _submit(approve: false),
              style: OutlinedButton.styleFrom(foregroundColor: AppColors.red),
              child: const Text('Reject'),
            ),
          ] else if (item.isPending) ...[
            const SizedBox(height: 18),
            const PtCard(
              child: Text(
                'You can view this request, but your login does not have permission to approve or reject this stage.',
                style: TextStyle(fontWeight: FontWeight.w600, color: AppColors.muted),
              ),
            ),
          ],
        ],
      ),
    );
  }
}

ApprovalAccess accessFor(AppSession session) {
  return ApprovalAccess(role: session.role, name: session.username, grants: session.grants);
}

class _StageRow extends StatelessWidget {
  const _StageRow({required this.label, required this.done, required this.name});

  final String label;
  final bool done;
  final String name;

  @override
  Widget build(BuildContext context) {
    return Row(
      children: [
        Icon(done ? Icons.check_circle : Icons.radio_button_unchecked, color: done ? AppColors.greenStrong : AppColors.muted, size: 18),
        const SizedBox(width: 8),
        Text('$label: ', style: const TextStyle(fontWeight: FontWeight.w700)),
        Expanded(
          child: Text(
            done ? name : 'Waiting',
            style: TextStyle(color: done ? AppColors.text : AppColors.muted, fontWeight: FontWeight.w600),
          ),
        ),
      ],
    );
  }
}
