import { fetchJson } from './client';

export function listStorageLocations(opts = {}) {
  const params = new URLSearchParams();
  if (opts.includeInactive) params.set('includeInactive', '1');
  const qs = params.toString() ? `?${params.toString()}` : '';
  return fetchJson(`/api/storage-locations${qs}`);
}

export function createStorageLocation(name) {
  return fetchJson('/api/storage-locations', {
    method: 'POST',
    body: JSON.stringify({ name })
  });
}

export function updateStorageLocation(id, patch) {
  return fetchJson(`/api/storage-locations/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch)
  });
}
