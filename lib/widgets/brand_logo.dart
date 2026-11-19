import 'dart:convert';

import 'package:flutter/material.dart';

import '../theme/app_colors.dart';

class AppBranding extends InheritedWidget {
  const AppBranding({
    super.key,
    required this.logoUrl,
    required this.appName,
    required this.apiBase,
    required super.child,
  });

  final String logoUrl;
  final String appName;
  final String apiBase;

  static AppBranding? of(BuildContext context) {
    return context.dependOnInheritedWidgetOfExactType<AppBranding>();
  }

  @override
  bool updateShouldNotify(AppBranding oldWidget) {
    return logoUrl != oldWidget.logoUrl || appName != oldWidget.appName || apiBase != oldWidget.apiBase;
  }
}

String resolveBrandLogoUrl(String raw, String apiBase) {
  final url = raw.trim();
  if (url.isEmpty) return '';
  if (url.startsWith('data:') || url.startsWith('http://') || url.startsWith('https://')) return url;
  if (url.startsWith('/')) {
    final base = apiBase.endsWith('/') ? apiBase.substring(0, apiBase.length - 1) : apiBase;
    return '$base$url';
  }
  return url;
}

class BrandLogo extends StatelessWidget {
  const BrandLogo({super.key, this.size = 36, this.radius = 10, this.imageUrl});

  final double size;
  final double radius;
  final String? imageUrl;

  @override
  Widget build(BuildContext context) {
    final branding = AppBranding.of(context);
    final resolved = resolveBrandLogoUrl(
      (imageUrl ?? branding?.logoUrl ?? '').trim(),
      branding?.apiBase ?? '',
    );
    return Container(
      width: size,
      height: size,
      decoration: BoxDecoration(
        color: AppColors.primary,
        borderRadius: BorderRadius.circular(radius),
        boxShadow: const [
          BoxShadow(color: Color(0x332563EB), blurRadius: 10, offset: Offset(0, 4)),
        ],
      ),
      clipBehavior: Clip.antiAlias,
      alignment: Alignment.center,
      child: resolved.isEmpty
          ? _LetterMark(size: size)
          : _LogoImage(url: resolved, size: size, fallback: _LetterMark(size: size)),
    );
  }
}

class _LetterMark extends StatelessWidget {
  const _LetterMark({required this.size});
  final double size;

  @override
  Widget build(BuildContext context) {
    return Text(
      'P',
      style: TextStyle(
        color: Colors.white,
        fontWeight: FontWeight.w800,
        fontSize: size * 0.52,
        height: 1,
      ),
    );
  }
}

class _LogoImage extends StatelessWidget {
  const _LogoImage({required this.url, required this.size, required this.fallback});

  final String url;
  final double size;
  final Widget fallback;

  @override
  Widget build(BuildContext context) {
    if (url.startsWith('data:')) {
      try {
        final comma = url.indexOf(',');
        final bytes = base64Decode(comma >= 0 ? url.substring(comma + 1) : url);
        return Image.memory(
          bytes,
          width: size,
          height: size,
          fit: BoxFit.cover,
          errorBuilder: (_, __, ___) => fallback,
        );
      } catch (_) {
        return fallback;
      }
    }
    return Image.network(
      url,
      width: size,
      height: size,
      fit: BoxFit.cover,
      errorBuilder: (_, __, ___) => fallback,
    );
  }
}

class BrandLockup extends StatelessWidget {
  const BrandLockup({super.key, this.compact = false});

  final bool compact;

  @override
  Widget build(BuildContext context) {
    final appName = (AppBranding.of(context)?.appName ?? '').trim();
    return Row(
      children: [
        BrandLogo(size: compact ? 32 : 36, radius: compact ? 9 : 10),
        const SizedBox(width: 8),
        Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              appName.isEmpty ? 'ptSales' : appName,
              style: const TextStyle(
                fontSize: 18,
                fontWeight: FontWeight.w800,
                color: AppColors.text,
                height: 1.05,
              ),
            ),
            Text(
              'POS SYSTEM',
              style: TextStyle(
                fontSize: compact ? 8.5 : 9,
                fontWeight: FontWeight.w700,
                letterSpacing: 0.8,
                color: AppColors.muted,
                height: 1.1,
              ),
            ),
          ],
        ),
      ],
    );
  }
}
