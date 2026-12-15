import 'dart:convert';
import 'dart:math';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../data/snapshot.dart';
import '../state/app_session.dart';
import '../theme/app_colors.dart';
import '../utils/access.dart';
import '../widgets/app_chrome.dart';
import '../widgets/common.dart';
import 'approvals_screen.dart';

class PosScreen extends StatefulWidget {
  const PosScreen({super.key, required this.session});

  final AppSession session;

  @override
  State<PosScreen> createState() => _PosScreenState();
}

class _CartLine {
  _CartLine({
    required this.key,
    required this.productId,
    required this.variantId,
    required this.name,
    required this.sku,
    required this.price,
    required this.qty,
    required this.stock,
    this.unitId = '',
    this.imei = '',
    this.serialNumber = '',
  });

  final String key;
  final String productId;
  final String variantId;
  final String name;
  final String sku;
  final double price;
  int qty;
  final int stock;
  final String unitId;
  final String imei;
  final String serialNumber;

  double get lineTotal => price * qty;
}

class _HeldSale {
  const _HeldSale({required this.id, required this.label, required this.savedAt, required this.lines});
  final String id;
  final String label;
  final DateTime savedAt;
  final List<_CartLine> lines;
}

class _PosScreenState extends State<PosScreen> {
  final _search = TextEditingController();
  final _customerNameCtrl = TextEditingController();
  final _customerPhoneCtrl = TextEditingController();
  final _paidNowCtrl = TextEditingController();
  final _cart = <_CartLine>[];
  final _held = <_HeldSale>[];
  bool _credit = false;
  bool _saving = false;
  double _discount = 0;
  String _payType = 'cash';
  String _customerName = '';
  String _customerPhone = '';
  double _paidNow = 0;

  AppSession get session => widget.session;
  Access get access => Access(session);

  String get _branchId {
    if (session.currentBranchId.isNotEmpty) return session.currentBranchId;
    return (session.visibleBranches.isEmpty ? '' : (session.visibleBranches.first['id'] ?? '').toString());
  }

  Map<String, dynamic>? get _branch => session.branchById(_branchId) ?? session.currentBranch;
  String get _inventoryType => session.inventoryTypeFor(_branch);
  String get _symbol => session.snapshot.currencySymbol;

  @override
  void initState() {
    super.initState();
    _search.addListener(() => setState(() {}));
    _loadHeld();
    if (session.currentBranchId.isEmpty && session.visibleBranches.isNotEmpty) {
      session.setBranchId((session.visibleBranches.first['id'] ?? '').toString());
    }
  }

  @override
  void dispose() {
    _search.dispose();
    _customerNameCtrl.dispose();
    _customerPhoneCtrl.dispose();
    _paidNowCtrl.dispose();
    super.dispose();
  }

  String get _heldKey => 'byznova:held:${session.tenantId}:${session.username}:$_branchId';

  Future<void> _loadHeld() async {
    final prefs = await SharedPreferences.getInstance();
    final raw = prefs.getString(_heldKey);
    if (raw == null || raw.isEmpty) return;
    try {
      final rows = jsonDecode(raw);
      if (rows is! List) return;
      setState(() {
        _held
          ..clear()
          ..addAll([
            for (final row in rows)
              if (row is Map)
                _HeldSale(
                  id: (row['id'] ?? '').toString(),
                  label: (row['label'] ?? 'Held sale').toString(),
                  savedAt: DateTime.tryParse((row['savedAt'] ?? '').toString()) ?? DateTime.now(),
                  lines: [
                    for (final line in (row['lines'] as List? ?? const [])
                      )
                      if (line is Map)
                        _CartLine(
                          key: (line['key'] ?? '').toString(),
                          productId: (line['productId'] ?? '').toString(),
                          variantId: (line['variantId'] ?? '').toString(),
                          name: (line['name'] ?? '').toString(),
                          sku: (line['sku'] ?? '').toString(),
                          price: (line['price'] as num?)?.toDouble() ?? 0,
                          qty: (line['qty'] as num?)?.toInt() ?? 1,
                          stock: (line['stock'] as num?)?.toInt() ?? 0,
                          unitId: (line['unitId'] ?? '').toString(),
                          imei: (line['imei'] ?? '').toString(),
                        ),
                  ],
                ),
          ]);
      });
    } catch (_) {}
  }

  Future<void> _persistHeld() async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(
      _heldKey,
      jsonEncode([
        for (final sale in _held)
          {
            'id': sale.id,
            'label': sale.label,
            'savedAt': sale.savedAt.toIso8601String(),
            'lines': [
              for (final line in sale.lines)
                {
                  'key': line.key,
                  'productId': line.productId,
                  'variantId': line.variantId,
                  'name': line.name,
                  'sku': line.sku,
                  'price': line.price,
                  'qty': line.qty,
                  'stock': line.stock,
                  'unitId': line.unitId,
                  'imei': line.imei,
                },
            ],
          },
      ]),
    );
  }

  int _stockOf(Map product, {String variantId = ''}) {
    Map source = product;
    if (variantId.isNotEmpty && product['variants'] is List) {
      for (final variant in product['variants'] as List) {
        if (variant is Map && (variant['id'] ?? '').toString() == variantId) {
          source = variant;
          break;
        }
      }
    }
    final map = _inventoryType == 'warehouse'
        ? source['warehouseStockByBranch']
        : _inventoryType == 'wholesale'
            ? source['wholesaleStockByBranch']
            : source['stockByBranch'];
    if (map is Map) return ((map[_branchId] as num?)?.toInt() ?? 0);
    return 0;
  }

  double _priceOf(Map product, {String variantId = ''}) {
    Map source = product;
    if (variantId.isNotEmpty && product['variants'] is List) {
      for (final variant in product['variants'] as List) {
        if (variant is Map && (variant['id'] ?? '').toString() == variantId) {
          source = {...product, ...variant};
          break;
        }
      }
    }
    if (_inventoryType == 'warehouse') {
      return (source['warehousePrice'] as num?)?.toDouble() ?? (source['price'] as num?)?.toDouble() ?? 0;
    }
    if (_inventoryType == 'wholesale') {
      return (source['wholesalePrice'] as num?)?.toDouble() ?? (source['price'] as num?)?.toDouble() ?? 0;
    }
    return (source['retailPrice'] as num?)?.toDouble() ?? (source['price'] as num?)?.toDouble() ?? 0;
  }

  List<Map<String, dynamic>> get _sellables {
    final query = _search.text.trim().toLowerCase();
    final out = <Map<String, dynamic>>[];
    for (final raw in session.products) {
      if (raw is! Map) continue;
      final product = Map<String, dynamic>.from(raw);
      final variants = product['variants'];
      if (variants is List && variants.isNotEmpty) {
        for (final variant in variants) {
          if (variant is! Map) continue;
          final name = '${product['name'] ?? ''} (${variant['label'] ?? ''})';
          final sku = (variant['sku'] ?? product['sku'] ?? '').toString();
          if (query.isNotEmpty &&
              !name.toLowerCase().contains(query) &&
              !sku.toLowerCase().contains(query)) {
            continue;
          }
          out.add({
            ...product,
            ...variant,
            'displayName': name,
            'productId': (product['id'] ?? product['_id'] ?? '').toString(),
            'variantId': (variant['id'] ?? '').toString(),
            'sku': sku,
            'price': _priceOf(product, variantId: (variant['id'] ?? '').toString()),
            'stock': _stockOf(product, variantId: (variant['id'] ?? '').toString()),
          });
        }
      } else {
        final name = (product['name'] ?? '').toString();
        final sku = (product['sku'] ?? '').toString();
        if (query.isNotEmpty &&
            !name.toLowerCase().contains(query) &&
            !sku.toLowerCase().contains(query)) {
          continue;
        }
        out.add({
          ...product,
          'displayName': name,
          'productId': (product['id'] ?? product['_id'] ?? '').toString(),
          'variantId': '',
          'sku': sku,
          'price': _priceOf(product),
          'stock': _stockOf(product),
        });
      }
    }
    return out;
  }

  double get _subtotal => _cart.fold(0, (sum, line) => sum + line.lineTotal);
  double get _total => max(0, _subtotal - _discount);
  int get _pieces => _cart.fold(0, (sum, line) => sum + line.qty);

  void _toast(String message, {bool error = false}) {
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(message), backgroundColor: error ? AppColors.red : AppColors.text),
    );
  }

  void _addProduct(Map<String, dynamic> product) {
    final track = (product['trackType'] ?? 'quantity').toString();
    if (track == 'serialized') {
      _promptImei(product);
      return;
    }
    final stock = (product['stock'] as num?)?.toInt() ?? 0;
    if (stock <= 0) {
      _toast('Out of stock at this branch', error: true);
      return;
    }
    final key = '${product['productId']}|${product['variantId']}';
    final existing = _cart.where((line) => line.key == key).toList();
    if (existing.isNotEmpty) {
      if (existing.first.qty >= stock) {
        _toast('Only $stock left at this branch', error: true);
        return;
      }
      setState(() => existing.first.qty += 1);
      return;
    }
    setState(() {
      _cart.add(_CartLine(
        key: key,
        productId: (product['productId'] ?? '').toString(),
        variantId: (product['variantId'] ?? '').toString(),
        name: (product['displayName'] ?? product['name'] ?? '').toString(),
        sku: (product['sku'] ?? '').toString(),
        price: (product['price'] as num?)?.toDouble() ?? 0,
        qty: 1,
        stock: stock,
      ));
    });
  }

  Future<void> _promptImei(Map<String, dynamic> product) async {
    final controller = TextEditingController();
    final imei = await showDialog<String>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text(product['displayName']?.toString() ?? 'Serial'),
        content: TextField(
          controller: controller,
          autofocus: true,
          decoration: const InputDecoration(hintText: 'IMEI or serial'),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(context), child: const Text('Cancel')),
          FilledButton(onPressed: () => Navigator.pop(context, controller.text.trim()), child: const Text('Find')),
        ],
      ),
    );
    if (imei == null || imei.isEmpty) return;
    try {
      final result = await session.client.request(
        '/api/product-units',
        query: {
          'query': imei,
          'branchId': _branchId,
          'inventoryType': _inventoryType,
          'status': 'available',
          'pageSize': '5',
        },
      );
      final rows = result is Map && result['rows'] is List
          ? List<dynamic>.from(result['rows'] as List)
          : (result is List ? result : const []);
      if (rows.isEmpty) {
        _toast('No unit at this branch', error: true);
        return;
      }
      final unit = Map<String, dynamic>.from(rows.first as Map);
      final unitId = (unit['_id'] ?? unit['id'] ?? '').toString();
      if (_cart.any((line) => line.unitId == unitId)) {
        _toast('That unit is already in the cart', error: true);
        return;
      }
      setState(() {
        _cart.add(_CartLine(
          key: unitId,
          productId: (product['productId'] ?? '').toString(),
          variantId: (product['variantId'] ?? '').toString(),
          name: (product['displayName'] ?? product['name'] ?? '').toString(),
          sku: (product['sku'] ?? '').toString(),
          price: (product['price'] as num?)?.toDouble() ?? 0,
          qty: 1,
          stock: 1,
          unitId: unitId,
          imei: (unit['imei'] ?? imei).toString(),
          serialNumber: (unit['serialNumber'] ?? '').toString(),
        ));
      });
    } catch (e) {
      _toast(e.toString(), error: true);
    }
  }

  void _holdCart() {
    if (_cart.isEmpty) return;
    setState(() {
      _held.insert(
        0,
        _HeldSale(
          id: DateTime.now().millisecondsSinceEpoch.toString(),
          label: 'Hold ${_held.length + 1} · $_pieces items',
          savedAt: DateTime.now(),
          lines: [for (final line in _cart) line],
        ),
      );
      _cart.clear();
      _discount = 0;
      _credit = false;
    });
    _persistHeld();
    _toast('Sale held');
  }

  void _restoreHeld(_HeldSale sale) {
    setState(() {
      _cart
        ..clear()
        ..addAll(sale.lines);
      _held.removeWhere((row) => row.id == sale.id);
    });
    _persistHeld();
  }

  Future<void> _checkout() async {
    if (_cart.isEmpty || _saving) return;
    if (_branchId.isEmpty) {
      _toast('Pick a branch first', error: true);
      return;
    }
    if (_credit && (_customerName.trim().isEmpty || _customerPhone.trim().isEmpty)) {
      _toast('Credit needs customer name and phone', error: true);
      return;
    }
    setState(() => _saving = true);
    final now = DateTime.now().toUtc().toIso8601String();
    final due = _credit ? max(0, _total - _paidNow) : 0.0;
    final paid = _credit ? min(_paidNow, _total) : _total;
    try {
      final sale = await session.client.request('/api/sales', method: 'POST', body: {
        'clientId': 'mpos-${DateTime.now().millisecondsSinceEpoch}-${Random().nextInt(9999)}',
        'branchId': _branchId,
        'branchName': (_branch?['name'] ?? session.selectedBranch).toString(),
        'sellerName': session.username,
        'sellerRole': session.role,
        'customerName': _customerName.trim(),
        'customerPhone': _customerPhone.trim(),
        'posType': _inventoryType == 'retail' ? 'retail' : _inventoryType,
        'inventoryType': _inventoryType,
        'defaultPriceTier': _inventoryType,
        'items': [
          for (final line in _cart)
            {
              'name': line.name,
              'sku': line.sku,
              'qty': line.qty,
              'price': line.price,
              'taxRatePercent': 0,
              'taxAmount': 0,
              'priceTier': _inventoryType,
              'productId': line.productId,
              'variantId': line.variantId.isEmpty ? null : line.variantId,
              'soldUnitIds': line.unitId.isEmpty ? [] : [line.unitId],
              'soldUnits': line.unitId.isEmpty
                  ? []
                  : [
                      {
                        'unitId': line.unitId,
                        'imei': line.imei,
                        'serialNumber': line.serialNumber,
                      }
                    ],
            },
        ],
        'subtotal': _subtotal,
        'discount': _discount,
        'tax': 0,
        'total': _total,
        'payment_methods': [
          {'type': _payType, 'amount': paid},
        ],
        'creditMode': _credit ? (_inventoryType == 'retail' ? 'retail_easybuy' : 'distribution_credit') : 'none',
        'creditAmountPaidNow': _credit ? paid : 0,
        'creditBalance': due,
        'outstandingBalance': due,
        'settlementStatus': due > 0 ? 'incomplete' : 'completed',
        'status': 'completed',
        'created_at': now,
        'saleCapturedAt': now,
      });
      final receipt = sale is Map
          ? (sale['receiptNumber'] ?? sale['invoiceSerial'] ?? 'saved').toString()
          : 'saved';
      if (!mounted) return;
      setState(() {
        _cart.clear();
        _discount = 0;
        _credit = false;
        _customerName = '';
        _customerPhone = '';
        _paidNow = 0;
        _customerNameCtrl.clear();
        _customerPhoneCtrl.clear();
        _paidNowCtrl.clear();
        _saving = false;
      });
      session.refresh(silent: true);
      _toast('Sold · $receipt');
    } catch (e) {
      if (!mounted) return;
      setState(() => _saving = false);
      _toast(e.toString(), error: true);
    }
  }

  Future<void> _openMore() async {
    final action = await showModalBottomSheet<String>(
      context: context,
      backgroundColor: Colors.white,
      shape: const RoundedRectangleBorder(borderRadius: BorderRadius.vertical(top: Radius.circular(20))),
      builder: (context) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const ListTile(title: Text('Till tools', style: TextStyle(fontWeight: FontWeight.w800))),
            ListTile(
              leading: const Icon(Icons.pause_circle_outline_rounded),
              title: const Text('Hold sale'),
              enabled: _cart.isNotEmpty,
              onTap: () => Navigator.pop(context, 'hold'),
            ),
            ListTile(
              leading: const Icon(Icons.inventory_2_outlined),
              title: Text('Held sales (${_held.length})'),
              onTap: () => Navigator.pop(context, 'held'),
            ),
            ListTile(
              leading: const Icon(Icons.percent_rounded),
              title: Text(_discount > 0 ? 'Discount (${formatMoney(_discount, _symbol)})' : 'Discount'),
              onTap: () => Navigator.pop(context, 'discount'),
            ),
            ListTile(
              leading: Icon(_credit ? Icons.credit_score_rounded : Icons.credit_card_rounded),
              title: Text(_credit ? 'Credit on' : 'Sell on credit'),
              onTap: () => Navigator.pop(context, 'credit'),
            ),
            ListTile(
              leading: const Icon(Icons.fact_check_outlined),
              title: const Text('Approvals'),
              onTap: () => Navigator.pop(context, 'approvals'),
            ),
          ],
        ),
      ),
    );
    if (!mounted || action == null) return;
    if (action == 'hold') _holdCart();
    if (action == 'held') _openHeld();
    if (action == 'discount') _editDiscount();
    if (action == 'credit') setState(() => _credit = !_credit);
    if (action == 'approvals') {
      Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => ApprovalsScreen(session: session)));
    }
  }

  Future<void> _openHeld() async {
    await showModalBottomSheet<void>(
      context: context,
      backgroundColor: Colors.white,
      shape: const RoundedRectangleBorder(borderRadius: BorderRadius.vertical(top: Radius.circular(20))),
      builder: (context) => SafeArea(
        child: _held.isEmpty
            ? const Padding(
                padding: EdgeInsets.all(24),
                child: Text('No held sales at this branch'),
              )
            : ListView(
                children: [
                  for (final sale in _held)
                    ListTile(
                      title: Text(sale.label, style: const TextStyle(fontWeight: FontWeight.w700)),
                      subtitle: Text('${sale.lines.length} lines'),
                      trailing: const Icon(Icons.replay_rounded),
                      onTap: () {
                        Navigator.pop(context);
                        _restoreHeld(sale);
                      },
                    ),
                ],
              ),
      ),
    );
  }

  Future<void> _editDiscount() async {
    final controller = TextEditingController(text: _discount > 0 ? _discount.toStringAsFixed(0) : '');
    final value = await showDialog<double>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('Discount'),
        content: TextField(
          controller: controller,
          keyboardType: TextInputType.number,
          decoration: InputDecoration(prefixText: _symbol, hintText: '0'),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(context, 0.0), child: const Text('Clear')),
          FilledButton(
            onPressed: () => Navigator.pop(context, double.tryParse(controller.text.trim()) ?? 0),
            child: const Text('Apply'),
          ),
        ],
      ),
    );
    if (value == null) return;
    setState(() => _discount = value.clamp(0, _subtotal));
  }

  @override
  Widget build(BuildContext context) {
    if (!access.canOpenPos) {
      return const Center(child: Text('You do not have the POS grant.'));
    }
    final wide = MediaQuery.sizeOf(context).width >= 720;
    final products = _sellables;
    final catalog = Column(
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
          child: Row(
            children: [
              Expanded(
                child: TextField(
                  controller: _search,
                  decoration: InputDecoration(
                    hintText: 'Search or IMEI',
                    prefixIcon: const Icon(Icons.search_rounded),
                    filled: true,
                    fillColor: Colors.white,
                    contentPadding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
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
              const SizedBox(width: 8),
              IconButton.filledTonal(
                onPressed: _openMore,
                icon: const Icon(Icons.more_horiz_rounded),
                tooltip: 'Hold, credit, discount',
              ),
            ],
          ),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
          child: Row(
            children: [
              Expanded(
                child: Text(
                  (_branch?['name'] ?? 'Select branch').toString(),
                  style: const TextStyle(fontWeight: FontWeight.w800),
                ),
              ),
              GhostSelect(
                label: (_branch?['name'] ?? 'Branch').toString(),
                onTap: access.canChangeBranch || session.visibleBranches.length > 1
                    ? () => _pickBranch(context)
                    : () {},
              ),
            ],
          ),
        ),
        Expanded(
          child: products.isEmpty
              ? const EmptyHint('No products for this branch search')
              : GridView.builder(
                  padding: const EdgeInsets.fromLTRB(16, 0, 16, 16),
                  gridDelegate: SliverGridDelegateWithFixedCrossAxisCount(
                    crossAxisCount: wide ? 3 : 2,
                    mainAxisSpacing: 10,
                    crossAxisSpacing: 10,
                    childAspectRatio: 0.86,
                  ),
                  itemCount: products.length,
                  itemBuilder: (context, index) {
                    final product = products[index];
                    final stock = (product['stock'] as num?)?.toInt() ?? 0;
                    return PtCard(
                      onTap: () => _addProduct(product),
                      padding: const EdgeInsets.all(12),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            (product['displayName'] ?? '').toString(),
                            maxLines: 2,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(fontWeight: FontWeight.w800, height: 1.2),
                          ),
                          const SizedBox(height: 4),
                          Text(
                            (product['sku'] ?? '').toString(),
                            style: const TextStyle(color: AppColors.muted, fontSize: 12),
                          ),
                          const Spacer(),
                          Text(
                            formatMoney((product['price'] as num?)?.toDouble() ?? 0, _symbol),
                            style: const TextStyle(fontWeight: FontWeight.w800, fontSize: 16),
                          ),
                          Text(
                            stock <= 0 ? 'Out of stock' : 'Stock $stock',
                            style: TextStyle(
                              color: stock <= 0 ? AppColors.red : AppColors.muted,
                              fontWeight: FontWeight.w700,
                              fontSize: 12,
                            ),
                          ),
                        ],
                      ),
                    );
                  },
                ),
        ),
      ],
    );

    final cartPanel = _CartPanel(
      lines: _cart,
      symbol: _symbol,
      subtotal: _subtotal,
      discount: _discount,
      total: _total,
      credit: _credit,
      payType: _payType,
      customerNameCtrl: _customerNameCtrl,
      customerPhoneCtrl: _customerPhoneCtrl,
      paidNowCtrl: _paidNowCtrl,
      saving: _saving,
      onQty: (line, next) {
        if (next <= 0) {
          setState(() => _cart.remove(line));
          return;
        }
        if (next > line.stock) {
          _toast('Only ${line.stock} left at this branch', error: true);
          return;
        }
        setState(() => line.qty = next);
      },
      onPayType: (value) => setState(() => _payType = value),
      onCreditName: (value) => setState(() => _customerName = value),
      onCreditPhone: (value) => setState(() => _customerPhone = value),
      onPaidNow: (value) => setState(() => _paidNow = value),
      onCheckout: _checkout,
    );

    if (wide) {
      return Row(
        children: [
          Expanded(flex: 3, child: catalog),
          const VerticalDivider(width: 1),
          SizedBox(width: 340, child: cartPanel),
        ],
      );
    }

    return Column(
      children: [
        Expanded(child: catalog),
        cartPanel,
      ],
    );
  }

  Future<void> _pickBranch(BuildContext context) async {
    final selected = await showModalBottomSheet<String>(
      context: context,
      backgroundColor: Colors.white,
      shape: const RoundedRectangleBorder(borderRadius: BorderRadius.vertical(top: Radius.circular(20))),
      builder: (context) => SafeArea(
        child: ListView(
          children: [
            const Padding(
              padding: EdgeInsets.fromLTRB(16, 16, 16, 8),
              child: Text('Sell from', style: TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
            ),
            for (final branch in session.visibleBranches)
              ListTile(
                title: Text((branch['name'] ?? branch['id'] ?? '').toString()),
                subtitle: Text((branch['branchType'] ?? 'retail').toString()),
                trailing: (branch['id'] ?? '').toString() == _branchId
                    ? const Icon(Icons.check_rounded, color: AppColors.primary)
                    : null,
                onTap: () => Navigator.pop(context, (branch['id'] ?? '').toString()),
              ),
          ],
        ),
      ),
    );
    if (selected != null && selected.isNotEmpty) session.setBranchId(selected);
  }
}

class _CartPanel extends StatelessWidget {
  const _CartPanel({
    required this.lines,
    required this.symbol,
    required this.subtotal,
    required this.discount,
    required this.total,
    required this.credit,
    required this.payType,
    required this.customerNameCtrl,
    required this.customerPhoneCtrl,
    required this.paidNowCtrl,
    required this.saving,
    required this.onQty,
    required this.onPayType,
    required this.onCreditName,
    required this.onCreditPhone,
    required this.onPaidNow,
    required this.onCheckout,
  });

  final List<_CartLine> lines;
  final String symbol;
  final double subtotal;
  final double discount;
  final double total;
  final bool credit;
  final String payType;
  final TextEditingController customerNameCtrl;
  final TextEditingController customerPhoneCtrl;
  final TextEditingController paidNowCtrl;
  final bool saving;
  final void Function(_CartLine line, int next) onQty;
  final ValueChanged<String> onPayType;
  final ValueChanged<String> onCreditName;
  final ValueChanged<String> onCreditPhone;
  final ValueChanged<double> onPaidNow;
  final VoidCallback onCheckout;

  @override
  Widget build(BuildContext context) {
    return Container(
      decoration: const BoxDecoration(
        color: Colors.white,
        boxShadow: [BoxShadow(color: Color(0x140F172A), blurRadius: 16, offset: Offset(0, -4))],
      ),
      padding: EdgeInsets.fromLTRB(16, 10, 16, 10 + MediaQuery.of(context).padding.bottom),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (lines.isEmpty)
            const Padding(
              padding: EdgeInsets.symmetric(vertical: 12),
              child: Text('Cart is empty', style: TextStyle(color: AppColors.muted, fontWeight: FontWeight.w600)),
            )
          else
            ConstrainedBox(
              constraints: const BoxConstraints(maxHeight: 180),
              child: ListView(
                shrinkWrap: true,
                children: [
                  for (final line in lines)
                    ListTile(
                      dense: true,
                      contentPadding: EdgeInsets.zero,
                      title: Text(line.name, maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontWeight: FontWeight.w700)),
                      subtitle: Text(
                        line.imei.isEmpty ? formatMoney(line.price, symbol) : 'IMEI ${line.imei}',
                      ),
                      trailing: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          IconButton(onPressed: () => onQty(line, line.qty - 1), icon: const Icon(Icons.remove_circle_outline)),
                          Text('${line.qty}', style: const TextStyle(fontWeight: FontWeight.w800)),
                          IconButton(onPressed: () => onQty(line, line.qty + 1), icon: const Icon(Icons.add_circle_outline)),
                        ],
                      ),
                    ),
                ],
              ),
            ),
          if (credit) ...[
            TextField(
              controller: customerNameCtrl,
              decoration: const InputDecoration(hintText: 'Customer name'),
              onChanged: onCreditName,
            ),
            TextField(
              controller: customerPhoneCtrl,
              decoration: const InputDecoration(hintText: 'Customer phone'),
              keyboardType: TextInputType.phone,
              onChanged: onCreditPhone,
            ),
            TextField(
              controller: paidNowCtrl,
              decoration: InputDecoration(hintText: 'Paid now', prefixText: symbol),
              keyboardType: TextInputType.number,
              onChanged: (value) => onPaidNow(double.tryParse(value) ?? 0),
            ),
          ],
          Row(
            children: [
              ChoiceChip(
                label: const Text('Cash'),
                selected: payType == 'cash',
                onSelected: (_) => onPayType('cash'),
              ),
              const SizedBox(width: 8),
              ChoiceChip(
                label: const Text('MoMo'),
                selected: payType == 'momo',
                onSelected: (_) => onPayType('momo'),
              ),
              const Spacer(),
              Column(
                crossAxisAlignment: CrossAxisAlignment.end,
                children: [
                  if (discount > 0)
                    Text('Disc ${formatMoney(discount, symbol)}', style: const TextStyle(color: AppColors.muted, fontSize: 12)),
                  Text(formatMoney(total, symbol), style: const TextStyle(fontWeight: FontWeight.w800, fontSize: 18)),
                ],
              ),
            ],
          ),
          const SizedBox(height: 8),
          SizedBox(
            width: double.infinity,
            height: 48,
            child: FilledButton(
              onPressed: lines.isEmpty || saving ? null : onCheckout,
              child: Text(saving ? 'Saving…' : credit ? 'Complete credit sale' : 'Take payment'),
            ),
          ),
        ],
      ),
    );
  }
}
