export function resolvePackRows(rows = []) {
  const cleaned = [];
  for (const row of rows) {
    const name = String(row?.name || '').trim();
    const count = Number(row?.quantity);
    const containsName = String(row?.containsName || '').trim();
    if (!name && !(count > 0) && !containsName) continue;
    if (!name || !(count > 0)) return { error: 'Each pack needs a name and a quantity.' };
    cleaned.push({
      name,
      count,
      containsName: containsName && containsName.toLowerCase() !== name.toLowerCase() ? containsName : '',
      price: Number(row?.price) > 0 ? Number(row.price) : 0
    });
  }
  const seen = new Set();
  for (const row of cleaned) {
    const key = row.name.toLowerCase();
    if (seen.has(key)) return { error: 'Pack names must be different.' };
    seen.add(key);
  }
  const byKey = new Map(cleaned.map((row) => [row.name.toLowerCase(), row]));
  const piecesOf = new Map();

  function pieces(name, stack) {
    const key = String(name || '').toLowerCase();
    if (piecesOf.has(key)) return piecesOf.get(key);
    if (stack.has(key)) return null;
    const row = byKey.get(key);
    if (!row) return null;
    if (!row.containsName) {
      piecesOf.set(key, row.count);
      return row.count;
    }
    stack.add(key);
    const inner = pieces(row.containsName, stack);
    stack.delete(key);
    if (!inner) return null;
    const total = row.count * inner;
    piecesOf.set(key, total);
    return total;
  }

  const packs = [];
  for (const row of cleaned) {
    const total = pieces(row.name, new Set());
    if (!total) return { error: `${row.name} is made of a pack that is missing or loops back to itself.` };
    packs.push({
      name: row.name,
      quantity: total,
      containsName: row.containsName,
      containsCount: row.count,
      price: row.price
    });
  }
  return { packs };
}

function unitLabel(name, count) {
  const raw = String(name || '').trim() || 'piece';
  if (Math.abs(Number(count)) === 1) return raw;
  if (/s$/i.test(raw)) return raw;
  return `${raw}s`;
}

export function describePackStock(pieceCount, packs = [], unitName = 'piece') {
  const pieces = Math.max(0, Math.floor(Number(pieceCount) || 0));
  const usable = (Array.isArray(packs) ? packs : [])
    .map((pack) => ({
      name: String(pack?.name || '').trim(),
      quantity: Math.floor(Number(pack?.quantity) || 0)
    }))
    .filter((pack) => pack.name && pack.quantity > 1)
    .sort((a, b) => b.quantity - a.quantity);
  if (usable.length === 0) return '';
  let left = pieces;
  const parts = [];
  for (const pack of usable) {
    const whole = Math.floor(left / pack.quantity);
    if (whole > 0) parts.push(`${whole} ${pack.name}`);
    left %= pack.quantity;
  }
  if (left > 0) parts.push(`${left} ${unitLabel(unitName, left)}`);
  if (parts.length === 0) return `0 ${unitLabel(unitName, 0)}`;
  return parts.join(' + ');
}
