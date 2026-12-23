import { confirmDialog } from './dialogs';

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

export function shelfNameMap(shelves = []) {
  const map = new Map();
  (Array.isArray(shelves) ? shelves : []).forEach((shelf) => {
    if (shelf?.id) map.set(String(shelf.id), String(shelf.name || shelf.id));
  });
  return map;
}

export function shelfLabels(shelfIds, shelves = []) {
  const names = shelfNameMap(shelves);
  return normalizeShelfIds(shelfIds).map((id) => names.get(id) || id);
}

export function shelfLabelText(shelfIds, shelves = [], empty = 'Unassigned') {
  const labels = shelfLabels(shelfIds, shelves);
  return labels.length ? labels.join(', ') : empty;
}

export async function confirmAdditionalShelf(productName, currentIds, nextIds, shelves = []) {
  const current = normalizeShelfIds(currentIds);
  const next = normalizeShelfIds(nextIds);
  const added = next.filter((id) => !current.includes(id));
  if (!current.length || !added.length) return true;
  const currentNames = shelfLabelText(current, shelves, 'another shelf');
  const addedNames = shelfLabelText(added, shelves, 'another shelf');
  return confirmDialog(`${productName || 'This product'} is already assigned to ${currentNames}. Assign it to ${addedNames} as well?`);
}
