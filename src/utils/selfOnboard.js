import jwt from 'jsonwebtoken';
import { modelFor as TenantModelFor } from '../models/Tenant.js';
import { modelFor as UserModelFor } from '../models/User.js';
import { modelFor as BranchModelFor } from '../models/Branch.js';
import { modelFor as SettingsModelFor } from '../models/Settings.js';
import { ALL_FEATURES, TENANT_GRANT_KEYS, featureFlagsFromEnabled, filterGrantsByFeatureFlags, normalizeFeatureList } from '../config/tenantAccess.js';
import { getTenantConnection, getTenantDbName } from '../config/tenancy.js';
import { hashPin } from './pin.js';
import { buildRenewalHistoryEntry, ensureTenantActivationCode, normalizeSubscriptionAmount } from './tenantActivation.js';

const SETTINGS_KEY = 'selfOnboardDefaults';
const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'prynova-d4e7d';
const FIREBASE_CERTS_URL = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const RESERVED_TENANT_IDS = new Set(['master', 'admin', 'api', 'www', 'app', 'login', 'start']);
const EXCLUDED_FEATURES = ['admin.serverLogs', 'admin.godhand', 'admin.docs'];

let certCache = { exp: 0, certs: null };

export class SelfOnboardError extends Error {
  constructor(status, message, code = '') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function normalizeTrialDays(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 7;
  return Math.min(90, Math.max(1, Math.floor(parsed)));
}

export async function getSelfOnboardSettings(masterConn) {
  const Settings = SettingsModelFor(masterConn);
  const doc = await Settings.findOne({ key: SETTINGS_KEY }).lean();
  return { defaultTrialDays: normalizeTrialDays(doc?.data?.defaultTrialDays ?? 7) };
}

export async function saveSelfOnboardSettings(masterConn, payload = {}) {
  const Settings = SettingsModelFor(masterConn);
  const defaultTrialDays = normalizeTrialDays(payload.defaultTrialDays);
  await Settings.findOneAndUpdate(
    { key: SETTINGS_KEY },
    { key: SETTINGS_KEY, data: { defaultTrialDays } },
    { upsert: true, new: true }
  );
  return { defaultTrialDays };
}

function parseTenantId(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(raw) || RESERVED_TENANT_IDS.has(raw)) return '';
  return raw;
}

function parseUsername(value) {
  const raw = String(value || '').trim();
  if (!raw || /\s/.test(raw) || !/^[A-Za-z][A-Za-z0-9._-]{1,31}$/.test(raw)) return '';
  return raw;
}

function phoneKey(value) {
  return String(value || '').replace(/\D/g, '');
}

async function firebaseCerts() {
  if (certCache.certs && Date.now() < certCache.exp) return certCache.certs;
  const response = await fetch(FIREBASE_CERTS_URL);
  if (!response.ok) throw new SelfOnboardError(503, 'Phone verification is unavailable right now. Try again shortly.');
  const certs = await response.json();
  const cacheControl = response.headers.get('cache-control') || '';
  const maxAge = Number((cacheControl.match(/max-age=(\d+)/) || [])[1] || 3600);
  certCache = { certs, exp: Date.now() + (maxAge * 1000) };
  return certs;
}

export async function verifyFirebaseIdToken(idToken) {
  const token = String(idToken || '').trim();
  if (!token) throw new SelfOnboardError(401, 'Verify your phone or Google account before creating the till.');
  const decoded = jwt.decode(token, { complete: true });
  const kid = decoded?.header?.kid;
  if (!kid) throw new SelfOnboardError(401, 'Sign-in could not be checked. Verify again.');
  const certs = await firebaseCerts();
  const cert = certs[kid];
  if (!cert) throw new SelfOnboardError(401, 'Sign-in could not be checked. Verify again.');
  try {
    return jwt.verify(token, cert, {
      algorithms: ['RS256'],
      audience: FIREBASE_PROJECT_ID,
      issuer: `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`
    });
  } catch {
    throw new SelfOnboardError(401, 'Sign-in expired. Verify your phone or Google account again.');
  }
}

async function fetchGoogleProfile(accessToken, expectedEmail) {
  const token = String(accessToken || '').trim();
  if (!token) return { phone: '', email: String(expectedEmail || '').trim() };
  const response = await fetch('https://people.googleapis.com/v1/people/me?personFields=phoneNumbers,emailAddresses', {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!response.ok) return { phone: '', email: String(expectedEmail || '').trim() };
  const body = await response.json();
  const emails = (Array.isArray(body.emailAddresses) ? body.emailAddresses : [])
    .map((item) => String(item?.value || '').trim().toLowerCase())
    .filter(Boolean);
  const expected = String(expectedEmail || '').trim().toLowerCase();
  if (expected && emails.length > 0 && !emails.includes(expected)) {
    throw new SelfOnboardError(401, 'That Google account does not match the sign-in.');
  }
  const firstPhone = (Array.isArray(body.phoneNumbers) ? body.phoneNumbers : [])[0] || {};
  return {
    phone: String(firstPhone.canonicalForm || firstPhone.value || '').trim(),
    email: emails[0] || expected
  };
}

function trialFeatures() {
  return normalizeFeatureList('enterprise', ALL_FEATURES.filter((key) => !EXCLUDED_FEATURES.includes(key)))
    .filter((key) => !EXCLUDED_FEATURES.includes(key));
}

async function wipeTenantDb(tenantId) {
  const conn = await getTenantConnection(tenantId);
  const db = conn?.db;
  if (!db) return;
  const collections = await db.listCollections().toArray();
  for (const item of collections) {
    const name = String(item?.name || '');
    if (!name || name.startsWith('system.')) continue;
    await db.collection(name).deleteMany({});
  }
}

async function bootstrapTenant(tenantId, payload) {
  const conn = await getTenantConnection(tenantId);
  const Branch = BranchModelFor(conn);
  const User = UserModelFor(conn);
  const Settings = SettingsModelFor(conn);
  await Branch.updateOne(
    { id: 'main' },
    { $setOnInsert: { id: 'main', name: 'Main Branch', code: 'MAIN', branchType: 'retail' } },
    { upsert: true }
  );
  const featureFlags = featureFlagsFromEnabled(payload.features);
  const adminGrants = filterGrantsByFeatureFlags(TENANT_GRANT_KEYS, featureFlags);
  await Settings.findOneAndUpdate(
    { key: 'default' },
    {
      key: 'default',
      data: {
        clientAppName: payload.businessName,
        featureFlags,
        userGrants: { [payload.adminUsername]: adminGrants },
        subscriptionPlan: 'enterprise',
        subscriptionExpiresAt: payload.subscriptionExpiresAt,
        subscriptionPermanent: false,
        subscriptionAmount: null,
        billingEmail: payload.email,
        billingPhone: payload.phone,
        billingCountry: 'GH'
      }
    },
    { upsert: true, new: true }
  );
  const pinHash = await hashPin(payload.adminPin);
  await User.create({
    name: payload.adminUsername,
    role: 'Admin',
    pinHash,
    branchId: 'main',
    assignedBranches: 'all',
    active: true
  });
}

export async function createSelfOnboardTenant(masterConn, input = {}) {
  const businessName = String(input.businessName || '').trim();
  const adminName = String(input.adminName || '').trim();
  const tenantId = parseTenantId(input.tenantId);
  const adminUsername = parseUsername(input.adminUsername);
  const adminPin = String(input.adminPin || '').trim();
  if (businessName.length < 2 || businessName.length > 80) {
    throw new SelfOnboardError(400, 'Enter the business name.');
  }
  if (adminName.length < 2 || adminName.length > 80) {
    throw new SelfOnboardError(400, 'Enter the admin name.');
  }
  if (!tenantId) {
    throw new SelfOnboardError(400, 'Tenant ID uses letters, numbers, and hyphens. Example: ama-shop');
  }
  if (!adminUsername) {
    throw new SelfOnboardError(400, 'Admin username cannot contain spaces. Example: ama.admin');
  }
  if (!/^\d{4,6}$/.test(adminPin)) {
    throw new SelfOnboardError(400, 'PIN must be 4 to 6 digits.');
  }

  const primary = await verifyFirebaseIdToken(input.idToken);
  const provider = String(primary?.firebase?.sign_in_provider || '');
  let method = '';
  let phone = '';
  let email = '';
  let authUid = String(primary.user_id || primary.sub || '');

  if (provider === 'phone') {
    method = 'phone';
    phone = String(primary.phone_number || '').trim();
    if (input.googleIdToken) {
      try {
        const google = await verifyFirebaseIdToken(input.googleIdToken);
        if (String(google?.firebase?.sign_in_provider || '') === 'google.com') {
          method = 'google';
          email = String(google.email || '').trim();
          authUid = String(google.user_id || google.sub || authUid);
          const profile = await fetchGoogleProfile(input.googleAccessToken, email);
          if (!phone) phone = profile.phone;
          if (!email) email = profile.email;
        }
      } catch (error) {
        if (error instanceof SelfOnboardError && error.status === 401 && error.message.includes('does not match')) throw error;
      }
    }
  } else if (provider === 'google.com') {
    method = 'google';
    email = String(primary.email || '').trim();
    const profile = await fetchGoogleProfile(input.googleAccessToken, email);
    phone = profile.phone;
    email = email || profile.email;
  } else {
    throw new SelfOnboardError(400, 'Verify with your phone or Google before creating the account.');
  }

  if (method === 'phone' && !phoneKey(phone)) {
    throw new SelfOnboardError(401, 'The phone verification did not include a number. Send the code again.');
  }

  const TenantModel = TenantModelFor(masterConn);
  const key = phoneKey(phone);
  if (key) {
    const existingPhone = await TenantModel.findOne({
      $or: [{ signupPhone: phone }, { signupPhoneKey: key }]
    });
    if (existingPhone) {
      const error = new SelfOnboardError(409, 'This phone number already has an account. Log in with the tenant ID you chose.');
      error.tenantId = existingPhone.tenantId;
      throw error;
    }
  }
  if (authUid) {
    const existingUid = await TenantModel.findOne({ signupAuthUid: authUid, signupSource: 'self_onboard' });
    if (existingUid) {
      const error = new SelfOnboardError(409, 'This sign-in already created an account. Log in with the tenant ID you chose.');
      error.tenantId = existingUid.tenantId;
      throw error;
    }
  }
  const exists = await TenantModel.findOne({ tenantId });
  if (exists) throw new SelfOnboardError(409, 'That tenant ID is already in use. Try another, for example ama-shop.');

  const settings = await getSelfOnboardSettings(masterConn);
  const trialStartedAt = new Date();
  const subscriptionExpiresAt = new Date(trialStartedAt.getTime() + (settings.defaultTrialDays * 24 * 60 * 60 * 1000));
  const features = trialFeatures();
  let created = null;
  try {
    await wipeTenantDb(tenantId);
    created = await TenantModel.create({
      tenantId,
      name: businessName,
      dbName: getTenantDbName(tenantId),
      subscriptionPlan: 'enterprise',
      features,
      clientAppName: businessName,
      billingEmail: email,
      billingPhone: phone,
      billingCountry: 'GH',
      subscriptionExpiresAt,
      subscriptionPermanent: false,
      subscriptionAmount: normalizeSubscriptionAmount(null),
      signupSource: 'self_onboard',
      signupMethod: method,
      signupPhone: phone,
      signupPhoneKey: key,
      signupEmail: email,
      signupAdminName: adminName,
      signupUsername: adminUsername,
      signupAuthUid: authUid,
      trialStartedAt,
      renewalHistory: [buildRenewalHistoryEntry({
        source: 'self_onboard',
        previousExpiry: null,
        newExpiry: subscriptionExpiresAt,
        daysAdded: settings.defaultTrialDays,
        note: `Free trial from the website, ${settings.defaultTrialDays} days`,
        actorName: adminUsername
      })]
    });
    await ensureTenantActivationCode(masterConn, created);
    await bootstrapTenant(tenantId, {
      businessName,
      features,
      subscriptionExpiresAt,
      email,
      phone,
      adminUsername,
      adminPin
    });
  } catch (error) {
    if (created) await TenantModel.deleteOne({ tenantId }).catch(() => {});
    if (error instanceof SelfOnboardError) throw error;
    throw new SelfOnboardError(500, 'Could not create the account. Please try again.');
  }

  return {
    ok: true,
    tenantId,
    businessName,
    adminName,
    adminUsername,
    phone,
    email,
    method,
    trialStartedAt,
    trialEndsAt: subscriptionExpiresAt,
    trialDays: settings.defaultTrialDays,
    loginUrl: 'https://pos.byznova.com/login'
  };
}
