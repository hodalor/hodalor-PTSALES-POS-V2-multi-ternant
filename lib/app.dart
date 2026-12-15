import 'package:flutter/material.dart';

import 'screens/login_screen.dart';
import 'screens/main_shell.dart';
import 'state/app_session.dart';
import 'theme/app_theme.dart';
import 'widgets/brand_logo.dart';

class PtSalesApp extends StatefulWidget {
  const PtSalesApp({super.key});

  @override
  State<PtSalesApp> createState() => _PtSalesAppState();
}

class _PtSalesAppState extends State<PtSalesApp> {
  final AppSession _session = AppSession();
  bool _showSplash = true;

  @override
  void initState() {
    super.initState();
    _open();
  }

  Future<void> _open() async {
    await Future.wait<void>([
      _session.restore(),
      Future<void>.delayed(const Duration(milliseconds: 1400)),
    ]);
    if (!mounted) return;
    setState(() => _showSplash = false);
  }

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: _session,
      builder: (context, _) {
        final settings = _session.settings ?? const <String, dynamic>{};
        final appName = (settings['clientAppName'] ?? settings['appName'] ?? 'BYZNOVA').toString().trim();
        return AppBranding(
          logoUrl: (settings['clientLogoUrl'] ?? '').toString(),
          appName: appName.isEmpty ? 'BYZNOVA' : appName,
          apiBase: _session.client.baseUrl,
          child: MaterialApp(
          title: '${appName.isEmpty ? 'BYZNOVA' : appName} POS',
          debugShowCheckedModeBanner: false,
          theme: AppTheme.light,
          home: _showSplash
              ? const _ByznovaSplash()
              : _session.isLoggedIn
              ? MainShell(
                  session: _session,
                  onLogout: () async {
                    await _session.logout();
                  },
                )
              : LoginScreen(
                  session: _session,
                  onLoggedIn: () {},
                ),
        ),
        );
      },
    );
  }
}

class _ByznovaSplash extends StatelessWidget {
  const _ByznovaSplash();

  @override
  Widget build(BuildContext context) {
    return const ColoredBox(
      color: Color(0xFFFFFFFF),
      child: Center(
        child: Padding(
          padding: EdgeInsets.symmetric(horizontal: 36),
          child: Image(
            image: AssetImage('assets/splash_logo.png'),
            fit: BoxFit.contain,
          ),
        ),
      ),
    );
  }
}
