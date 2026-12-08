import { useMemo, useState } from 'react';
import { useSelector } from 'react-redux';
import { formatCurrency } from '../utils/currency';
import { getAllowedPriceTiers, getDisplayPrice, getPriceTierLabel } from '../utils/priceVisibility';
import { useAppLanguage } from '../utils/localization';
import { filterBranchesByType } from '../utils/branchTypes';
import { getProductSearchText } from '../utils/productSearch';
import { buildGoodsInventoryRows } from '../utils/goodsInventoryRows';
import { useSerializedStockVersion } from '../api/productUnits';

function WholesaleGoodsPage() {
  const { t } = useAppLanguage();
  const serializedStockVersion = useSerializedStockVersion();
  const products = useSelector(s => s.products.products || []);
  const branches = useSelector(s => s.branches.branches || []);
  const settings = useSelector(s => s.settings);
  const currentBranchId = useSelector(s => s.settings.currentBranchId);
  const auth = useSelector(s => s.auth);
  const [query, setQuery] = useState('');
  const [viewMode, setViewMode] = useState('card');
  const [selectedBranchId, setSelectedBranchId] = useState('');
  const [lowStockOpen, setLowStockOpen] = useState(false);
  const visiblePriceTiers = useMemo(() => getAllowedPriceTiers(auth), [auth]);

  const wholesaleBranches = useMemo(
    () => filterBranchesByType(branches, 'wholesale'),
    [branches]
  );
  const defaultBranchId = useMemo(() => {
    const currentBranch = (branches || []).find(branch => String(branch.id) === String(currentBranchId));
    if (String(currentBranch?.branchType || 'retail').toLowerCase() === 'wholesale') return currentBranchId;
    const fallback = wholesaleBranches[0];
    return fallback?.id || '';
  }, [branches, currentBranchId, wholesaleBranches]);
  const activeBranchId = selectedBranchId || defaultBranchId;
  const activeBranch = useMemo(() => wholesaleBranches.find(branch => String(branch.id) === String(activeBranchId)) || null, [activeBranchId, wholesaleBranches]);

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return buildGoodsInventoryRows(products, activeBranchId, 'wholesale')
      .filter(product => !q || getProductSearchText(product).includes(q))
      .sort((a, b) => b.stock - a.stock || String(a.name || '').localeCompare(String(b.name || '')));
  }, [activeBranchId, products, query, serializedStockVersion]);
  const getStockStatus = (product) => {
    const stock = Number(product?.stock || 0);
    const lowStock = Number(product?.lowStock || 0);
    if (stock <= 0) return 'out';
    if (lowStock > 0 && stock <= lowStock) return 'low';
    return 'available';
  };
  const summary = useMemo(() => ({
    totalProducts: rows.length,
    availableProducts: rows.filter(product => getStockStatus(product) === 'available').length,
    lowStockProducts: rows.filter(product => getStockStatus(product) === 'low').length,
    outOfStockProducts: rows.filter(product => getStockStatus(product) === 'out').length,
    totalUnits: rows.reduce((sum, product) => sum + Number(product.stock || 0), 0)
  }), [rows]);
  const lowStockRows = useMemo(() => rows.filter(product => getStockStatus(product) === 'low').slice(0, 8), [rows]);

  return (
    <div className="goods-page-shell">
      <div className="card goods-page-header">
        <div>
          <h1 className="goods-page-title">{t('Distribution Goods')}</h1>
          <div className="goods-page-subtitle">{t('Browse products available in the active distribution branch with tighter cards, smaller text, and contained product images.')}</div>
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          <button className={viewMode === 'card' ? 'btn btn-primary' : 'btn'} onClick={() => setViewMode('card')}>{t('Card')}</button>
          <button className={viewMode === 'list' ? 'btn btn-primary' : 'btn'} onClick={() => setViewMode('list')}>{t('List')}</button>
        </div>
      </div>

      <div className="card goods-filter-card">
        <input className="input" placeholder={t('Search distribution goods by name, brand, SKU, or barcode')} value={query} onChange={e => setQuery(e.target.value)} />
        <label>
          <div style={{ color: '#64748b', fontSize: 12, marginBottom: 6 }}>{t('Distribution Branch')}</div>
          <select className="select" value={activeBranchId} onChange={e => setSelectedBranchId(e.target.value)} disabled={wholesaleBranches.length === 0}>
            {wholesaleBranches.map(branch => <option key={branch.id} value={branch.id}>{branch.name || branch.code || branch.id}</option>)}
          </select>
        </label>
        <div className="goods-filter-note" style={{ color: '#64748b', fontSize: 13 }}>{t('Active distribution branch')}: {activeBranch?.name || activeBranchId || t('None configured')}</div>
      </div>
      {!activeBranchId && (
        <div className="card" style={{ color: '#92400e', background: '#fffbeb', border: '1px solid #fde68a' }}>
          {t('Create a distribution branch first before recording or viewing distribution stock.')}
        </div>
      )}

      <div className="goods-stats-grid">
        <div className="goods-stat-card">
          <div className="goods-stat-label">{t('Products')}</div>
          <div className="goods-stat-value">{summary.totalProducts}</div>
        </div>
        <div className="goods-stat-card">
          <div className="goods-stat-label">{t('Available')}</div>
          <div className="goods-stat-value" style={{ color: '#166534' }}>{summary.availableProducts}</div>
        </div>
        <div className="goods-stat-card">
          <div className="goods-stat-label">{t('Low Stock')}</div>
          <div className="goods-stat-value" style={{ color: '#b91c1c' }}>{summary.lowStockProducts}</div>
        </div>
        <div className="goods-stat-card">
          <div className="goods-stat-label">{t('Out Of Stock')}</div>
          <div className="goods-stat-value" style={{ color: '#991b1b' }}>{summary.outOfStockProducts}</div>
        </div>
        <div className="goods-stat-card">
          <div className="goods-stat-label">{t('Units')}</div>
          <div className="goods-stat-value">{summary.totalUnits}</div>
        </div>
      </div>

      {summary.lowStockProducts > 0 && (
        <div className="goods-low-dropdown">
          <button type="button" className="goods-low-toggle" onClick={() => setLowStockOpen((open) => !open)} aria-expanded={lowStockOpen ? 'true' : 'false'}>
            <span>{t('Low Stock')}</span>
            <span className="goods-low-toggle-count">{summary.lowStockProducts}</span>
            <svg className={`goods-low-toggle-caret${lowStockOpen ? ' is-open' : ''}`} viewBox="0 0 20 20" fill="none" aria-hidden="true">
              <path d="M5 7.5 10 12.5 15 7.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        </div>
      )}

      {summary.lowStockProducts > 0 && lowStockOpen && (
        <div className="card goods-low-card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 8 }}>
            <div style={{ fontWeight: 700, color: '#b91c1c' }}>{t('Distribution Low Stock Notifications')}</div>
            <div style={{ color: '#64748b', fontSize: 12 }}>{t('{count} product(s) need attention', { count: summary.lowStockProducts })}</div>
          </div>
          <div style={{ display: 'grid', gap: 8 }}>
            {lowStockRows.map(product => (
              <div key={product.id} className="goods-low-row">
                <div>
                  <div style={{ fontWeight: 700 }}>{product.name}</div>
                  <div style={{ color: '#64748b', fontSize: 12 }}>
                    {product.variantLabel ? `${product.variantLabel} • ` : ''}{product.sku || t('No SKU')}
                  </div>
                </div>
                <div style={{ textAlign: 'right' }}>
                  <div style={{ color: '#b91c1c', fontWeight: 700 }}>{t('{count} left', { count: product.stock })}</div>
                  <div style={{ color: '#64748b', fontSize: 12 }}>{t('Threshold')} {product.lowStock}</div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {viewMode === 'card' ? (
        <div className="goods-card-grid">
          {rows.map(product => (
            <div key={product.id} className="goods-item-card">
              {product.image ? (
                <img src={product.image} alt={product.name} className="goods-item-image" />
              ) : (
                <div className="goods-item-empty">{t('No image')}</div>
              )}
              <div className="goods-item-title">{product.name}</div>
              {product.variantLabel ? <div className="goods-item-meta">{product.variantLabel}</div> : null}
              {product.brand ? <div className="goods-item-meta">{product.brand}</div> : null}
              <div className="goods-item-meta">{product.sku || t('No SKU')}</div>
              <div className="goods-item-line"><strong>{t('Distribution Stock')} ({activeBranch?.name || activeBranchId || t('Branch')}):</strong> {product.stock}</div>
              {visiblePriceTiers.map(tier => (
                <div key={tier} className="goods-item-line price-line"><strong>{getPriceTierLabel(tier)}:</strong> <span className="price-accent">{formatCurrency(getDisplayPrice(product, tier), settings)}</span></div>
              ))}
              <div className="goods-item-line"><strong>{t('Low Stock Threshold')}:</strong> {product.lowStock}</div>
              <div className={`goods-status-pill ${getStockStatus(product) === 'out' ? 'low' : getStockStatus(product) === 'low' ? 'low' : 'ok'}`}>
                {getStockStatus(product) === 'out' ? t('Out of stock') : getStockStatus(product) === 'low' ? t('Low stock') : t('Available')}
              </div>
            </div>
          ))}
          {rows.length === 0 && <div className="card" style={{ color: '#64748b' }}>{t('No distribution goods found')}</div>}
        </div>
      ) : (
        <div className="card" style={{ overflowX: 'auto' }}>
          <table className="table">
            <thead>
              <tr>
                <th align="left">{t('Image')}</th>
                <th align="left">{t('Product')}</th>
                <th align="left">{t('Variant')}</th>
                <th align="left">{t('SKU')}</th>
                <th align="left">{t('Distribution Stock')} ({activeBranch?.name || activeBranchId || t('Branch')})</th>
                <th align="left">{t('Low Stock At')}</th>
                {visiblePriceTiers.map(tier => <th key={tier} align="left">{getPriceTierLabel(tier)}</th>)}
                <th align="left">{t('Status')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(product => (
                <tr key={product.id}>
                  <td>{product.image ? <img src={product.image} alt={product.name} style={{ width: 40, height: 40, objectFit: 'cover', borderRadius: 8 }} /> : <span style={{ color: '#94a3b8' }}>—</span>}</td>
                  <td>{product.brand ? `${product.name} (${product.brand})` : product.name}</td>
                  <td>{product.variantLabel || '—'}</td>
                  <td>{product.sku || '—'}</td>
                  <td>{product.stock}</td>
                  <td>{product.lowStock}</td>
                  {visiblePriceTiers.map(tier => <td key={tier}><span className="price-accent">{formatCurrency(getDisplayPrice(product, tier), settings)}</span></td>)}
                  <td>
                    <span style={{ display: 'inline-flex', padding: '4px 10px', borderRadius: 999, background: getStockStatus(product) === 'out' ? '#fecaca' : getStockStatus(product) === 'low' ? '#fee2e2' : '#dcfce7', color: getStockStatus(product) === 'out' ? '#991b1b' : getStockStatus(product) === 'low' ? '#b91c1c' : '#15803d', fontWeight: 700 }}>
                      {getStockStatus(product) === 'out' ? t('Out of stock') : getStockStatus(product) === 'low' ? t('Low stock') : t('Available')}
                    </span>
                  </td>
                </tr>
              ))}
              {rows.length === 0 && <tr><td colSpan={7 + visiblePriceTiers.length} style={{ padding: 12, color: '#64748b' }}>{t('No distribution goods found')}</td></tr>}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export default WholesaleGoodsPage;
