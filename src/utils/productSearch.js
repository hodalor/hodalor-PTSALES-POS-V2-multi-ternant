function normalizeText(value) {
  return String(value || '').trim();
}

export function getProductBrand(product) {
  if (!product || typeof product !== 'object') return '';
  const direct = normalizeText(product.brand);
  if (direct) return direct;
  const attrs = Array.isArray(product.attributes) ? product.attributes : [];
  const match = attrs.find((attr) => String(attr?.key || '').trim().toLowerCase() === 'brand' && normalizeText(attr?.value));
  return match ? normalizeText(match.value) : '';
}

export function resolveItemBrand(item, products = []) {
  const direct = normalizeText(item?.brand);
  if (direct) return direct;
  const list = Array.isArray(products) ? products : [];
  const productId = normalizeText(item?.productId);
  const sku = normalizeText(item?.sku).toLowerCase();
  const product = list.find((row) => productId && [row?.id, row?._id].map((value) => String(value || '')).includes(productId))
    || list.find((row) => sku && normalizeText(row?.sku).toLowerCase() === sku)
    || null;
  if (product) return getProductBrand(product);
  const variants = list.flatMap((row) => (Array.isArray(row?.variants) ? row.variants.map((variant) => ({ product: row, variant })) : []));
  const variantMatch = variants.find((entry) => productId && String(entry.variant?.id || '') === productId)
    || variants.find((entry) => sku && normalizeText(entry.variant?.sku).toLowerCase() === sku);
  return variantMatch ? getProductBrand(variantMatch.product) : '';
}

export function itemNameWithBrand(item, products = []) {
  const name = normalizeText(item?.name);
  const brand = resolveItemBrand(item, products);
  if (!brand) return name;
  if (name.toLowerCase().includes(brand.toLowerCase())) return name;
  return `${brand} ${name}`.trim();
}

export function getProductSearchText(product) {
  if (!product || typeof product !== 'object') return '';
  const attrs = Array.isArray(product.attributes) ? product.attributes : [];
  const attrText = attrs
    .map((attr) => `${normalizeText(attr?.key)} ${normalizeText(attr?.value)}`.trim())
    .filter(Boolean)
    .join(' ');
  const variantLabel = normalizeText(product.label);
  return [
    normalizeText(product.name),
    normalizeText(product.sku),
    normalizeText(product.barcode),
    normalizeText(product.category),
    normalizeText(getProductBrand(product)),
    variantLabel,
    attrText
  ].filter(Boolean).join(' ').toLowerCase();
}
