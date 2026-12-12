import { TENANT_FEATURE_CATALOG } from './tenantAccess';

export const FEATURE_CATALOG = TENANT_FEATURE_CATALOG;

const STOCK_COUNT_GRANT_FEATURES = new Set([
  'view_retail_stock_count', 'approve_retail_stock_count_director', 'approve_retail_stock_count_manager',
  'view_distribution_stock_count', 'approve_distribution_stock_count_director', 'approve_distribution_stock_count_manager',
  'view_warehouse_stock_count', 'approve_warehouse_stock_count_director', 'approve_warehouse_stock_count_manager'
]);

export function isFeatureEnabled(settings, key) {
  if (!key) return true;
  const flags = settings && settings.featureFlags ? settings.featureFlags : {};
  return flags?.[key] !== false;
}

export function isGrantFeatureEnabled(settings, grant) {
  const flags = settings?.featureFlags || {};
  if (flags['modules.inventory'] !== false && STOCK_COUNT_GRANT_FEATURES.has(String(grant || ''))) return true;
  return flags[`grants.${String(grant || '')}`] !== false;
}

export function setFeatureFlag(flags, key, enabled) {
  const next = { ...(flags || {}) };
  if (enabled) {
    if (key in next) delete next[key];
  } else {
    next[key] = false;
  }
  return next;
}
