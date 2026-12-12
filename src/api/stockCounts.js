import { fetchJson } from './client';

export function listStockCounts(opts = {}) {
  const params = new URLSearchParams();
  if (opts.status) params.set('status', opts.status);
  if (opts.branchId) params.set('branchId', opts.branchId);
  const qs = params.toString() ? `?${params.toString()}` : '';
  return fetchJson(`/api/stock-counts${qs}`, { timeoutMs: 60000 });
}

export function getStockCount(id) {
  return fetchJson(`/api/stock-counts/${id}`, { timeoutMs: 60000 });
}

export function createStockCount(payload) {
  return fetchJson('/api/stock-counts', {
    method: 'POST',
    body: JSON.stringify(payload),
    timeoutMs: 120000
  });
}

export function saveStockCountLines(id, lines) {
  return fetchJson(`/api/stock-counts/${id}/lines`, {
    method: 'PATCH',
    body: JSON.stringify({ lines }),
    timeoutMs: 60000
  });
}

export function pauseStockCount(id) {
  return fetchJson(`/api/stock-counts/${id}/pause`, { method: 'POST', timeoutMs: 60000 });
}

export function resumeStockCount(id) {
  return fetchJson(`/api/stock-counts/${id}/resume`, { method: 'POST', timeoutMs: 60000 });
}

export function submitStockCount(id, payload = {}) {
  return fetchJson(`/api/stock-counts/${id}/submit`, {
    method: 'POST',
    body: JSON.stringify(payload),
    timeoutMs: 120000
  });
}

export function approveStockCount(id, remark = '') {
  return fetchJson(`/api/stock-counts/${id}/approve`, {
    method: 'POST',
    body: JSON.stringify({ remark }),
    timeoutMs: 120000
  });
}

export function rejectStockCount(id, remark = '') {
  return fetchJson(`/api/stock-counts/${id}/reject`, {
    method: 'POST',
    body: JSON.stringify({ remark }),
    timeoutMs: 60000
  });
}
