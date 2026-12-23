export function normalizeShelfIds(value) {
  const list = Array.isArray(value) ? value : (value ? [value] : []);
  const seen = new Set();
  const ids = [];
  list.forEach((entry) => {
    const id = String(entry || '').trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    ids.push(id);
  });
  return ids;
}

export function mergeShelfIds(current, incoming) {
  return normalizeShelfIds([...(normalizeShelfIds(current)), ...(normalizeShelfIds(incoming))]);
}

export function applyShelfIds(product, shelfIds, mode = 'add') {
  if (!product) return [];
  const next = mode === 'replace'
    ? normalizeShelfIds(shelfIds)
    : mode === 'remove'
      ? normalizeShelfIds(product.shelfIds).filter((id) => !normalizeShelfIds(shelfIds).includes(id))
      : mergeShelfIds(product.shelfIds, shelfIds);
  product.shelfIds = next;
  if (typeof product.markModified === 'function') product.markModified('shelfIds');
  return next;
}
