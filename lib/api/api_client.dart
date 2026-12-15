import 'dart:convert';
import 'dart:isolate';

import 'package:http/http.dart' as http;
import 'package:shared_preferences/shared_preferences.dart';

class ApiException implements Exception {
  ApiException(this.message, {this.status, this.network = false});
  final String message;
  final int? status;
  final bool network;

  @override
  String toString() => message;
}

class ApiClient {
  ApiClient();

  static const _baseKey = 'apiBaseUrl';
  static const _tokenKey = 'ptSales:authToken';
  static const _tenantKey = 'ptSales:tenantId';
  static const hostedBaseUrl = 'https://hodalor-ptsales-pos-v2-multi-ternant-134682118245.europe-west1.run.app';

  String baseUrl = hostedBaseUrl;
  String? token;
  String? tenantId;
  String? role;
  String? username;

  Future<void> load() async {
    final prefs = await SharedPreferences.getInstance();
    baseUrl = hostedBaseUrl;
    await prefs.setString(_baseKey, baseUrl);
    token = prefs.getString(_tokenKey);
    tenantId = prefs.getString(_tenantKey);
  }

  static String defaultBaseUrl() => hostedBaseUrl;

  Future<void> persistSession() async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_baseKey, baseUrl);
    if (token != null) await prefs.setString(_tokenKey, token!);
    if (tenantId != null) await prefs.setString(_tenantKey, tenantId!);
  }

  Future<void> clearSession() async {
    token = null;
    role = null;
    username = null;
    final prefs = await SharedPreferences.getInstance();
    await prefs.remove(_tokenKey);
  }

  Future<dynamic> request(
    String path, {
    String method = 'GET',
    Map<String, dynamic>? body,
    Map<String, String>? query,
    bool skipAuth = false,
  }) async {
    var url = '$baseUrl${path.startsWith('/') ? path : '/$path'}';
    if (method == 'GET') {
      final params = <String, String>{'_': '${DateTime.now().millisecondsSinceEpoch}', ...?query};
      url += (url.contains('?') ? '&' : '?') + Uri(queryParameters: params).query;
    } else if (query != null && query.isNotEmpty) {
      url += (url.contains('?') ? '&' : '?') + Uri(queryParameters: query).query;
    }

    final headers = <String, String>{
      'Content-Type': 'application/json',
      'Cache-Control': 'no-cache',
    };
    if (tenantId != null && tenantId!.isNotEmpty) headers['X-Tenant-Id'] = tenantId!;
    if (!skipAuth && role != null && role!.isNotEmpty) headers['X-Role'] = role!;
    if (!skipAuth && username != null && username!.isNotEmpty) headers['X-User'] = username!;
    if (!skipAuth && token != null && token!.isNotEmpty) headers['Authorization'] = 'Bearer $token';

    http.Response res;
    try {
      final uri = Uri.parse(url);
      switch (method) {
        case 'POST':
          res = await http.post(uri, headers: headers, body: jsonEncode(body ?? {})).timeout(const Duration(seconds: 60));
          break;
        case 'PUT':
          res = await http.put(uri, headers: headers, body: jsonEncode(body ?? {})).timeout(const Duration(seconds: 60));
          break;
        case 'PATCH':
          res = await http.patch(uri, headers: headers, body: jsonEncode(body ?? {})).timeout(const Duration(seconds: 60));
          break;
        default:
          res = await http.get(uri, headers: headers).timeout(const Duration(seconds: 60));
      }
    } catch (e) {
      throw ApiException('Unable to reach the server. Please check the API and internet connection.', network: true);
    }

    if (res.statusCode < 200 || res.statusCode >= 300) {
      var message = 'Request failed (HTTP ${res.statusCode})';
      try {
        final parsed = jsonDecode(res.body);
        if (parsed is Map && parsed['error'] != null) message = parsed['error'].toString();
      } catch (_) {}
      throw ApiException(message, status: res.statusCode);
    }
    if (res.bodyBytes.isEmpty) return null;
    final bytes = res.bodyBytes;
    if (bytes.length < 24 * 1024) {
      return jsonDecode(utf8.decode(bytes));
    }
    return Isolate.run(() => jsonDecode(utf8.decode(bytes)));
  }

  Future<Map<String, dynamic>> login({
    required String tenant,
    required String user,
    required String pin,
  }) async {
    token = null;
    role = null;
    username = null;
    tenantId = tenant.trim();
    final data = await request('/api/auth/login', method: 'POST', skipAuth: true, body: {
      'tenantId': tenantId,
      'username': user.trim(),
      'pin': pin.trim(),
    });
    final map = Map<String, dynamic>.from(data as Map);
    token = map['token']?.toString();
    role = map['role']?.toString();
    username = (map['user'] is Map ? map['user']['name'] : user)?.toString();
    tenantId = (map['user'] is Map ? map['user']['tenantId'] : tenant)?.toString() ?? tenant;
    await persistSession();
    return map;
  }
}
