import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSelector } from 'react-redux';
import { useAppLanguage } from '../utils/localization';
import * as stockCountsApi from '../api/stockCounts';
import * as storageLocationsApi from '../api/storageLocations';
import { normalizeShelfIds, shelfLabelText } from '../utils/shelves';

const PAGE_SIZES = [25, 50, 100];
const EMPTY_LINES = [];
const EMPTY_GRANTS = [];

function inventoryLabel(type) {
  if (type === 'wholesale') return 'Distribution';
  if (type === 'warehouse') return 'Warehouse';
  return 'Retail';
}

function lineStatus(line, draftValue) {
  const raw = draftValue !== undefined ? draftValue : line?.actualQty;
  if (raw == null || raw === '') return 'pending';
  const diff = Number(raw) - Number(line?.expectedQty || 0);
  if (!Number.isFinite(diff)) return 'pending';
  if (Math.abs(diff) < 0.0001) return 'matched';
  return diff < 0 ? 'shortage' : 'overage';
}

function differenceOf(line, draftValue) {
  const raw = draftValue !== undefined ? draftValue : line?.actualQty;
  if (raw == null || raw === '') return null;
  const diff = Number(raw) - Number(line?.expectedQty || 0);
  return Number.isFinite(diff) ? Math.round(diff * 1000) / 1000 : null;
}

function formatWhen(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, { day: '2-digit', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function formatDay(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleDateString(undefined, { month: 'short', year: 'numeric' });
}

function statusLabel(status) {
  if (status === 'pending_director' || status === 'pending_approval') return 'Pending Director';
  if (status === 'pending_manager') return 'Pending Manager';
  if (status === 'draft') return 'In Progress';
  if (status === 'paused') return 'Paused';
  if (status === 'approved') return 'Approved';
  if (status === 'rejected') return 'Rejected';
  return status || '';
}

const VIEW_GRANT = {
  retail: 'view_retail_stock_count',
  wholesale: 'view_distribution_stock_count',
  warehouse: 'view_warehouse_stock_count'
};

function lineMoney(line, draftValue) {
  const diff = differenceOf(line, draftValue);
  if (diff == null) return { shortage: null, overage: null };
  const amount = Math.round(Math.abs(diff) * Number(line?.costPrice || 0) * 100) / 100;
  if (diff < 0) return { shortage: amount, overage: 0 };
  if (diff > 0) return { shortage: 0, overage: amount };
  return { shortage: 0, overage: 0 };
}

function formatMoney(currency, amount) {
  return `${currency} ${Number(amount || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function peopleOnCount(count) {
  const names = (Array.isArray(count?.participants) ? count.participants : []).map((person) => person?.name).filter(Boolean);
  if (names.length) return names.join(', ');
  return count?.initiatorName || '—';
}

function approvalGrants(inventoryType) {
  if (inventoryType === 'warehouse') {
    return {
      director: ['approve_warehouse_director', 'approve_warehouse_stock_count_director'],
      manager: ['approve_warehouse_manager', 'approve_warehouse_stock_count_manager']
    };
  }
  if (inventoryType === 'wholesale') {
    return {
      director: ['approve_distribution_director', 'approve_distribution_stock_count_director'],
      manager: ['approve_distribution_manager', 'approve_distribution_stock_count_manager']
    };
  }
  return {
    director: ['approve_retail_director', 'approve_retail_stock_count_director'],
    manager: ['approve_retail_manager', 'approve_retail_stock_count_manager', 'approve_adjustments']
  };
}

export default function StockCountPage() {
  const { t } = useAppLanguage();
  const branches = useSelector((state) => state.branches.branches || []);
  const currentBranchId = useSelector((state) => state.settings.currentBranchId);
  const settings = useSelector((state) => state.settings);
  const auth = useSelector((state) => state.auth);
  const currency = settings?.currencySymbol || settings?.currencyCode || 'GHS';
  const [view, setView] = useState('home');
  const [rows, setRows] = useState([]);
  const [count, setCount] = useState(null);
  const [branchId, setBranchId] = useState(currentBranchId || '');
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [filter, setFilter] = useState('all');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [saveState, setSaveState] = useState('saved');
  const [pendingSubmit, setPendingSubmit] = useState(false);
  const [countMethod, setCountMethod] = useState('standard');
  const [shelves, setShelves] = useState([]);
  const [collapsedShelves, setCollapsedShelves] = useState({});
  const [decision, setDecision] = useState('');
  const [remark, setRemark] = useState('');
  const draftRef = useRef({});
  const [draft, setDraft] = useState({});
  const saveTimer = useRef(null);
  const requestRef = useRef(0);

  const role = String(auth?.role || '').toLowerCase();
  const grants = useMemo(() => (Array.isArray(auth?.grants) ? auth.grants : EMPTY_GRANTS), [auth?.grants]);
  const areaGrants = approvalGrants(count?.inventoryType);
  const canDirectorApprove = ['admin', 'superadmin', 'director'].includes(role) || areaGrants.director.some((grant) => grants.includes(grant));
  const canManagerApprove = ['admin', 'superadmin', 'manager'].includes(role) || areaGrants.manager.some((grant) => grants.includes(grant));
  const sameAsDirector = String(auth?.user?.name || '').trim().toLowerCase() === String(count?.directorApproverName || '').trim().toLowerCase();
  const canFinishManager = canManagerApprove && (!sameAsDirector || ['admin', 'superadmin'].includes(role));
  const countableBranches = useMemo(() => {
    const assigned = auth?.user?.assignedBranches || 'all';
    const seesEveryBranch = role === 'superadmin' || role === 'admin' || assigned === 'all';
    const allowed = new Set(
      (Array.isArray(assigned) ? assigned : [assigned]).map((id) => String(id || '')).filter(Boolean)
    );
    if (auth?.user?.branchId) allowed.add(String(auth.user.branchId));
    return branches.filter((branch) => {
      if (!seesEveryBranch && !allowed.has(String(branch.id))) return false;
      if (role === 'superadmin' || role === 'admin') return true;
      const type = branch.branchType === 'warehouse' ? 'warehouse' : branch.branchType === 'wholesale' ? 'wholesale' : 'retail';
      return grants.includes(VIEW_GRANT[type]);
    });
  }, [auth?.user, branches, grants, role]);
  const canWriteThis = !!count && countableBranches.some((branch) => String(branch.id) === String(count.branchId));

  const loadList = useCallback(async () => {
    const list = await stockCountsApi.listStockCounts();
    setRows(Array.isArray(list) ? list : []);
  }, []);

  useEffect(() => {
    loadList().catch((err) => setError(err.message || 'Could not load stock counts'));
  }, [loadList]);

  useEffect(() => {
    let ignore = false;
    storageLocationsApi.listStorageLocations({ includeInactive: true })
      .then((rows) => { if (!ignore) setShelves(Array.isArray(rows) ? rows : []); })
      .catch(() => { if (!ignore) setShelves([]); });
    return () => { ignore = true; };
  }, []);

  useEffect(() => {
    if (countableBranches.some((branch) => String(branch.id) === String(branchId))) return;
    const preferred = countableBranches.find((branch) => String(branch.id) === String(currentBranchId));
    setBranchId(preferred?.id || countableBranches[0]?.id || '');
  }, [branchId, countableBranches, currentBranchId]);

  const openCount = useCallback(async (id, { silent } = {}) => {
      const ticket = ++requestRef.current;
    if (!silent) {
        setLoading(true);
        setFilter('all');
        setPage(1);
        setError('');
      }
    try {
      const next = await stockCountsApi.getStockCount(id);
      if (ticket !== requestRef.current) return;
      setCount(next);
      if (!silent) setView('count');
    } catch (err) {
      setError(err.message || 'Could not open stock count');
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!count?._id || !['draft', 'paused', 'pending_approval'].includes(count.status)) return undefined;
    const timer = setInterval(() => {
      openCount(count._id, { silent: true });
    }, 20000);
    return () => clearInterval(timer);
  }, [count?._id, count?.status, openCount]);

  const flushDraft = useCallback(async () => {
    if (!count?._id) return;
    const snapshot = { ...draftRef.current };
    const lines = Object.entries(snapshot).map(([lineKey, actualQty]) => ({
      lineKey,
      actualQty: actualQty === '' ? null : Number(actualQty)
    }));
    if (!lines.length) return;
    setSaveState('saving');
    const saved = await stockCountsApi.saveStockCountLines(count._id, lines);
    const nextDraft = { ...draftRef.current };
    Object.keys(snapshot).forEach((key) => {
      if (nextDraft[key] === snapshot[key]) delete nextDraft[key];
    });
    draftRef.current = nextDraft;
    setDraft(nextDraft);
    setCount(saved);
    setSaveState('saved');
  }, [count?._id]);

  function scheduleSave() {
    setSaveState('saving');
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      flushDraft().catch((err) => {
        setSaveState('error');
        setError(err.message || 'Could not save the count');
      });
    }, 700);
  }

  function updateActual(lineKey, value) {
    if (value !== '' && !/^\d*\.?\d*$/.test(value)) return;
    draftRef.current = { ...draftRef.current, [lineKey]: value };
    setDraft(draftRef.current);
    scheduleSave();
  }

  async function startCount() {
    setBusy('start');
    setError('');
    try {
      const branch = branches.find((item) => String(item.id) === String(branchId));
      const created = await stockCountsApi.createStockCount({
        branchId,
        inventoryType: branch?.branchType || 'retail',
        countMethod,
        title: countMethod === 'location' ? 'Location-Based Stock Count' : 'Full Stock Count'
      });
      draftRef.current = {};
      setDraft({});
      setCount(created);
      setView('count');
      await loadList();
    } catch (err) {
      if (err.data?.countId) {
        setNotice('This branch already has an open count. Opening it.');
        await openCount(err.data.countId);
      } else {
        setError(err.message || 'Could not start stock count');
      }
    } finally {
      setBusy('');
    }
  }

  async function runAction(name, task) {
    setBusy(name);
    setError('');
    try {
      if (saveTimer.current) {
        clearTimeout(saveTimer.current);
        await flushDraft();
      }
      const next = await task();
      if (next) setCount(next);
      setNotice('');
      await loadList();
    } catch (err) {
      if (name === 'submit' && err.data?.pending) setPendingSubmit(true);
      setError(err.message || 'Request failed');
    } finally {
      setBusy('');
    }
  }

  async function confirmDecision() {
    const text = remark.trim();
    if (!text) {
      setError(decision === 'reject' ? 'Enter a remark before rejecting this count' : 'Enter a remark before approving this count');
      return;
    }
    const action = decision;
    setDecision('');
    await runAction(action, () => (
      action === 'approve'
        ? stockCountsApi.approveStockCount(count._id, text)
        : stockCountsApi.rejectStockCount(count._id, text)
    ));
  }

  function exportCsv() {
    const lines = count?.lines || [];
    const header = ['Product', 'SKU', 'Category', 'Shelf', 'Batch', 'Expiry', 'Selling Price', 'Cost Price', 'Opening', 'Received', 'Sold', 'Other', 'Expected', 'Actual', 'Difference', 'Variance Value', 'Shortage amount', 'Overage amount', 'Counted by', 'Counted at', 'Status'];
    const body = lines.map((line) => {
      const diff = differenceOf(line, draft[line.lineKey]);
      const money = lineMoney(line, draft[line.lineKey]);
      const variance = diff == null ? '' : Math.round(diff * Number(line.costPrice || 0) * 100) / 100;
      return [
        line.name, line.sku, line.category, shelfLabelText(line.shelfIds, shelves, 'Unassigned'), line.batchNumber || '', line.expiryDate ? formatDay(line.expiryDate) : '',
        line.sellingPrice ?? '', line.costPrice ?? '',
        line.openingQty, line.receivedQty, line.soldQty, line.otherQty, line.expectedQty,
        draft[line.lineKey] ?? (line.actualQty ?? ''), diff ?? '', variance, money.shortage ?? '', money.overage ?? '',
        line.countedByName || '', line.countedAt ? formatWhen(line.countedAt) : '', lineStatus(line, draft[line.lineKey])
      ];
    });
    const csv = [header, ...body].map((row) => row.map((cell) => `"${String(cell ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${count?.number || 'stock-count'}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  }

  const lines = useMemo(() => (Array.isArray(count?.lines) ? count.lines : EMPTY_LINES), [count]);
  const cards = useMemo(() => {
    const summary = { products: lines.length, counted: 0, matched: 0, shortages: 0, overages: 0, pending: 0, shortageValue: 0, overageValue: 0 };
    lines.forEach((line) => {
      const status = lineStatus(line, draft[line.lineKey]);
      const money = lineMoney(line, draft[line.lineKey]);
      if (status === 'pending') summary.pending += 1;
      else summary.counted += 1;
      if (status === 'matched') summary.matched += 1;
      if (status === 'shortage') summary.shortages += 1;
      if (status === 'overage') summary.overages += 1;
      summary.shortageValue += Number(money.shortage || 0);
      summary.overageValue += Number(money.overage || 0);
    });
    return summary;
  }, [lines, draft]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return lines.filter((line) => {
      const status = lineStatus(line, draft[line.lineKey]);
      if (filter === 'matched' && status !== 'matched') return false;
      if (filter === 'shortage' && status !== 'shortage') return false;
      if (filter === 'overage' && status !== 'overage') return false;
      if (filter === 'pending' && status !== 'pending') return false;
      if (filter === 'counted' && status === 'pending') return false;
      if (!needle) return true;
      return `${line.name} ${line.sku} ${line.category} ${shelfLabelText(line.shelfIds, shelves, 'Unassigned')}`.toLowerCase().includes(needle);
    });
  }, [lines, draft, filter, query, shelves]);

  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.min(page, pageCount);
  const visible = filtered.slice((safePage - 1) * pageSize, safePage * pageSize);
  const editable = canWriteThis && count?.status === 'draft';
  const locationMode = count?.countMethod === 'location';
  const shelfGroups = useMemo(() => {
    if (!locationMode) return [];
    const groups = [];
    const byId = new Map();
    const ensure = (id, name) => {
      if (!byId.has(id)) {
        const group = { id, name, lines: [] };
        byId.set(id, group);
        groups.push(group);
      }
      return byId.get(id);
    };
    (Array.isArray(shelves) ? shelves : [])
      .slice()
      .sort((a, b) => Number(a.sortOrder || 0) - Number(b.sortOrder || 0) || String(a.name).localeCompare(String(b.name)))
      .forEach((shelf) => ensure(String(shelf.id), `${shelf.name}${shelf.active === false ? ' (inactive)' : ''}`));
    ensure('__unassigned__', 'Unassigned Products');
    filtered.forEach((line) => {
      const ids = normalizeShelfIds(line.shelfIds);
      if (!ids.length) {
        byId.get('__unassigned__').lines.push(line);
        return;
      }
      ids.forEach((id) => {
        const shelf = shelves.find((row) => String(row.id) === id);
        ensure(id, shelf ? `${shelf.name}${shelf.active === false ? ' (inactive)' : ''}` : id).lines.push(line);
      });
    });
    return groups.filter((group) => group.lines.length > 0);
  }, [filtered, locationMode, shelves]);
  const openRows = rows.filter((row) => ['draft', 'paused', 'pending_approval', 'pending_director', 'pending_manager'].includes(row.status));
  const historyRows = rows.filter((row) => ['approved', 'rejected', 'pending_approval', 'pending_director', 'pending_manager'].includes(row.status));

  const totals = visible.reduce((acc, line) => {
    acc.opening += Number(line.openingQty || 0);
    acc.received += Number(line.receivedQty || 0);
    acc.sold += Number(line.soldQty || 0);
    acc.other += Number(line.otherQty || 0);
    acc.expected += Number(line.expectedQty || 0);
    const actualRaw = draft[line.lineKey] !== undefined ? draft[line.lineKey] : line.actualQty;
    if (actualRaw !== '' && actualRaw != null) acc.actual += Number(actualRaw);
    const diff = differenceOf(line, draft[line.lineKey]);
    if (diff != null && diff < 0) acc.shortageQty += Math.abs(diff);
    if (diff != null && diff > 0) acc.overageQty += diff;
    const money = lineMoney(line, draft[line.lineKey]);
    acc.shortageAmount += Number(money.shortage || 0);
    acc.overageAmount += Number(money.overage || 0);
    return acc;
  }, { opening: 0, received: 0, sold: 0, other: 0, expected: 0, actual: 0, shortageQty: 0, overageQty: 0, shortageAmount: 0, overageAmount: 0 });

  if (view === 'count' && count) {
    return (
      <div className="stock-count-page">
        <div className="stock-count-top">
          <div>
            <button className="btn" type="button" onClick={() => { requestRef.current += 1; setView('home'); setCount(null); }}>{t('Back')}</button>
            <div className="stock-count-title-row">
              <h2>{count.number}</h2>
              <span className={`stock-count-pill status-${count.status}`}>{t(statusLabel(count.status))}</span>
            </div>
            <div className="stock-count-sub">
              {count.title || t('Full Stock Count')} · {locationMode ? t('Location-Based') : t('Standard')} · {inventoryLabel(count.inventoryType)} · {count.branchName || t('Branch')} · {formatWhen(count.startedAt)}
            </div>
            <div className="stock-count-sub">
              {t('Worked on by')} {peopleOnCount(count)}
              {count.submittedByName ? ` · ${t('Submitted by')} ${count.submittedByName}` : ''}
              {count.directorApproverName ? ` · ${t('Director')} ${count.directorApproverName}` : ''}
              {count.managerApproverName ? ` · ${t('Manager')} ${count.managerApproverName}` : ''}
              {' · '}{saveState === 'saving' ? t('Saving…') : saveState === 'error' ? t('Not saved') : t('Saved')}
            </div>
          </div>
          <div className="stock-count-actions">
            {canWriteThis && count.status === 'paused' && (
              <button className="btn" type="button" disabled={!!busy} onClick={() => runAction('resume', () => stockCountsApi.resumeStockCount(count._id))}>{t('Continue')}</button>
            )}
            {canWriteThis && count.status === 'draft' && (
              <button className="btn" type="button" disabled={!!busy} onClick={() => runAction('pause', () => stockCountsApi.pauseStockCount(count._id))}>{t('Pause')}</button>
            )}
            {canWriteThis && ['draft', 'paused'].includes(count.status) && (
              <button className="btn" type="button" disabled={!!busy || saveState === 'saving'} onClick={() => flushDraft().catch((err) => setError(err.message || 'Could not save the count'))}>{t('Save Draft')}</button>
            )}
            <button className="btn" type="button" onClick={exportCsv}>{t('Export')}</button>
            {canWriteThis && ['draft', 'paused'].includes(count.status) && (
              <button className="btn btn-primary" type="button" disabled={!!busy} onClick={() => runAction('submit', () => stockCountsApi.submitStockCount(count._id, { allowPending: pendingSubmit }))}>
                {pendingSubmit ? t('Submit counted lines') : t('Submit for Approval')}
              </button>
            )}
            {['pending_approval', 'pending_director'].includes(count.status) && canDirectorApprove && (
              <>
                <button className="btn" type="button" disabled={!!busy} onClick={() => { setDecision('reject'); setRemark(''); }}>{t('Reject')}</button>
                <button className="btn btn-primary" type="button" disabled={!!busy} onClick={() => { setDecision('approve'); setRemark(''); }}>{t('Director Approve')}</button>
              </>
            )}
            {count.status === 'pending_manager' && canFinishManager && (
              <>
                <button className="btn" type="button" disabled={!!busy} onClick={() => { setDecision('reject'); setRemark(''); }}>{t('Reject')}</button>
                <button className="btn btn-primary" type="button" disabled={!!busy} onClick={() => { setDecision('approve'); setRemark(''); }}>{t('Manager Approve')}</button>
              </>
            )}
          </div>
        </div>
        {error && <div className="stock-count-banner error">{error}</div>}
        <div className="stock-count-banner info">
          {t('Sales and receipts continue while you count. Expected = Opening + Received − Sold + Other. A counted product keeps the expected quantity from the moment it was physically counted. Submit sends the count to the director, then a different manager. Stock updates only after the manager approves, and that difference is written into inventory history. Serialized phones are recorded only, so IMEIs are not created or removed.')}
        </div>
        {locationMode && (
          <div className="stock-count-banner info">
            {t('Shelves organise this worksheet. Quantities remain the branch totals, so a product on more than one shelf is counted once and is not added twice to inventory.')}
          </div>
        )}
        <div className="stock-count-cards">
          {[
            ['all', cards.products, 'Products', 'neutral'],
            ['counted', cards.counted, 'Counted', 'blue'],
            ['matched', cards.matched, 'Matched', 'green'],
            ['shortage', cards.shortages, 'Shortages', 'red'],
            ['overage', cards.overages, 'Overages', 'purple'],
            ['pending', cards.pending, 'Pending', 'amber']
          ].map(([key, value, label, tone]) => (
            <button key={key} type="button" className={`stock-count-card tone-${tone} ${filter === key ? 'active' : ''}`} onClick={() => { setFilter(key); setPage(1); }}>
              <span className="stock-count-card-value">{value}</span>
              <span>{t(label)}</span>
            </button>
          ))}
          <div className="stock-count-card tone-red">
            <span className="stock-count-card-value">{formatMoney(currency, cards.shortageValue)}</span>
            <span>{t('Shortage amount')}</span>
          </div>
          <div className="stock-count-card tone-purple">
            <span className="stock-count-card-value">{formatMoney(currency, cards.overageValue)}</span>
            <span>{t('Overage amount')}</span>
          </div>
          <div className="stock-count-card tone-blue">
            <span className="stock-count-card-value">{formatMoney(currency, cards.overageValue - cards.shortageValue)}</span>
            <span>{t('Net Variance Value')}</span>
          </div>
        </div>
        <div className="stock-count-toolbar">
          <div className="stock-count-tabs">
            {[
              ['all', locationMode ? 'All Locations' : 'All Products', cards.products],
              ['shortage', 'Shortages', cards.shortages],
              ['overage', 'Overages', cards.overages],
              ['pending', 'Pending', cards.pending]
            ].map(([key, label, value]) => (
              <button key={key} type="button" className={filter === key ? 'active' : ''} onClick={() => { setFilter(key); setPage(1); }}>
                {t(label)} ({value})
              </button>
            ))}
          </div>
          <input value={query} onChange={(event) => { setQuery(event.target.value); setPage(1); }} placeholder={t('Search product (name or SKU)')} />
        </div>
        {locationMode ? (
          <div className="stock-count-shelves">
            {shelfGroups.map((group) => {
              const counted = group.lines.filter((line) => lineStatus(line, draft[line.lineKey]) !== 'pending').length;
              const percent = group.lines.length ? Math.round((counted / group.lines.length) * 100) : 0;
              const collapsed = !!collapsedShelves[group.id];
              return (
                <section key={group.id} className="stock-count-shelf">
                  <button type="button" className="stock-count-shelf-head" onClick={() => setCollapsedShelves((prev) => ({ ...prev, [group.id]: !prev[group.id] }))}>
                    <div>
                      <strong>{group.name}</strong>
                      <span>{group.lines.length} {t('Products')}</span>
                    </div>
                    <div className="stock-count-shelf-progress">
                      <span>{counted}/{group.lines.length} {counted === group.lines.length ? t('Completed') : counted === 0 ? t('Not Started') : t('Counted')}</span>
                      <span className="stock-count-shelf-bar"><span style={{ width: `${percent}%` }} /></span>
                      <span>{percent}%</span>
                      <span>{collapsed ? '▾' : '▴'}</span>
                    </div>
                  </button>
                  {!collapsed && (
                    <div className="stock-count-table-wrap">
                      <table className="stock-count-table">
                        <thead>
                          <tr>
                            <th>#</th>
                            <th>{t('Product (SKU)')}</th>
                            <th>{t('Selling Price')}</th>
                            <th>{t('Cost Price')}</th>
                            <th>{t('Batch')}</th>
                            <th>{t('Expiry')}</th>
                            <th>{t('Opening Qty')}</th>
                            <th>{t('Received')}</th>
                            <th>{t('Sales')}</th>
                            <th>{t('Other')}</th>
                            <th>{t('Expected Qty')}</th>
                            <th>{t('Actual Qty')}</th>
                            <th>{t('Difference')}</th>
                            <th>{t('Variance Value')}</th>
                            <th>{t('Status')}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {group.lines.map((line, index) => {
                            const status = lineStatus(line, draft[line.lineKey]);
                            const diff = differenceOf(line, draft[line.lineKey]);
                            const actualValue = draft[line.lineKey] !== undefined ? draft[line.lineKey] : (line.actualQty ?? '');
                            const variance = diff == null ? null : Math.round(diff * Number(line.costPrice || 0) * 100) / 100;
                            const multi = normalizeShelfIds(line.shelfIds).length > 1;
                            return (
                              <tr key={`${group.id}-${line.lineKey}`}>
                                <td>{index + 1}</td>
                                <td>
                                  <div className="stock-count-product">{line.name}</div>
                                  <div className="stock-count-sku">{line.sku}{multi ? ` · ${t('Also on another shelf — counted once')}` : ''}{line.countedAt ? ` · ${formatWhen(line.countedAt)}` : ''}</div>
                                </td>
                                <td>{formatMoney(currency, line.sellingPrice || 0)}</td>
                                <td>{formatMoney(currency, line.costPrice || 0)}</td>
                                <td>{line.batchNumber || '—'}</td>
                                <td>{line.expiryDate ? formatDay(line.expiryDate) : '—'}</td>
                                <td>{line.openingQty}</td>
                                <td>{line.receivedQty}</td>
                                <td>{line.soldQty}</td>
                                <td>{line.otherQty || 0}</td>
                                <td>{line.expectedQty}</td>
                                <td>
                                  <input className="stock-count-actual" inputMode="decimal" disabled={!editable} value={actualValue} onChange={(event) => updateActual(line.lineKey, event.target.value)} />
                                </td>
                                <td className={diff == null ? '' : diff < 0 ? 'diff-down' : diff > 0 ? 'diff-up' : ''}>{diff == null ? '—' : (diff > 0 ? `+${diff}` : diff)}</td>
                                <td className={variance == null ? '' : variance < 0 ? 'diff-down' : variance > 0 ? 'diff-up' : ''}>{variance == null ? '—' : formatMoney(currency, variance)}</td>
                                <td><span className={`stock-count-status ${status}`}>{t(status === 'pending' ? 'Pending' : status === 'matched' ? 'Matched' : status === 'shortage' ? 'Shortage' : 'Overage')}</span></td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>
              );
            })}
            {shelfGroups.length === 0 && <div className="stock-count-empty">{loading ? t('Loading…') : t('No products in this view')}</div>}
          </div>
        ) : (
        <div className="stock-count-table-wrap">
          <table className="stock-count-table">
            <thead>
              <tr>
                <th>#</th>
                <th>{t('Product')}</th>
                <th>{t('Category')}</th>
                <th>{t('Shelf')}</th>
                <th>{t('Selling Price')}</th>
                <th>{t('Cost Price')}</th>
                <th>{t('Batch')}</th>
                <th>{t('Expiry')}</th>
                <th>{t('Opening')}</th>
                <th>{t('Received')}</th>
                <th>{t('Sold')}</th>
                <th>{t('Other')}</th>
                <th>{t('Expected')}</th>
                <th>{t('Actual')}</th>
                <th>{t('Difference')}</th>
                <th>{t('Variance Value')}</th>
                <th>{t('Shortage amount')}</th>
                <th>{t('Overage amount')}</th>
                <th>{t('Status')}</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((line, index) => {
                const status = lineStatus(line, draft[line.lineKey]);
                const diff = differenceOf(line, draft[line.lineKey]);
                const money = lineMoney(line, draft[line.lineKey]);
                const actualValue = draft[line.lineKey] !== undefined ? draft[line.lineKey] : (line.actualQty ?? '');
                return (
                  <tr key={line.lineKey}>
                    <td>{(safePage - 1) * pageSize + index + 1}</td>
                    <td>
                      <div className="stock-count-product">{line.name}</div>
                      <div className="stock-count-sku">{line.sku}{line.trackType === 'serialized' ? ' · IMEI' : ''}{line.batchNumber ? ` · ${line.batchNumber}` : ''}{line.countedByName ? ` · ${line.countedByName}` : ''}</div>
                    </td>
                    <td>{line.category || '—'}</td>
                    <td>{shelfLabelText(line.shelfIds, shelves, t('Unassigned'))}</td>
                    <td>{formatMoney(currency, line.sellingPrice || 0)}</td>
                    <td>{formatMoney(currency, line.costPrice || 0)}</td>
                    <td>{line.batchNumber || '—'}</td>
                    <td>{line.expiryDate ? formatDay(line.expiryDate) : '—'}</td>
                    <td>{line.openingQty}</td>
                    <td>{line.receivedQty}</td>
                    <td>{line.soldQty}</td>
                    <td>{line.otherQty || 0}</td>
                    <td>{line.expectedQty}</td>
                    <td>
                      <input
                        className="stock-count-actual"
                        inputMode="decimal"
                        disabled={!editable}
                        value={actualValue}
                        onChange={(event) => updateActual(line.lineKey, event.target.value)}
                      />
                    </td>
                    <td className={diff == null ? '' : diff < 0 ? 'diff-down' : diff > 0 ? 'diff-up' : ''}>{diff == null ? '—' : (diff > 0 ? `+${diff}` : diff)}</td>
                    <td className={diff == null ? '' : diff < 0 ? 'diff-down' : diff > 0 ? 'diff-up' : ''}>{diff == null ? '—' : formatMoney(currency, Math.round(diff * Number(line.costPrice || 0) * 100) / 100)}</td>
                    <td className={money.shortage ? 'diff-down' : ''}>{money.shortage == null ? '—' : formatMoney(currency, money.shortage)}</td>
                    <td className={money.overage ? 'diff-up' : ''}>{money.overage == null ? '—' : formatMoney(currency, money.overage)}</td>
                    <td><span className={`stock-count-status ${status}`}>{t(status === 'pending' ? 'Pending' : status === 'matched' ? 'Matched' : status === 'shortage' ? 'Shortage' : 'Overage')}</span></td>
                  </tr>
                );
              })}
              {visible.length === 0 && (
                <tr><td colSpan={19} className="stock-count-empty">{loading ? t('Loading…') : t('No products in this view')}</td></tr>
              )}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={9}>{t('Page totals')}</td>
                <td>{totals.opening}</td>
                <td>{totals.received}</td>
                <td>{totals.sold}</td>
                <td>{totals.other}</td>
                <td>{totals.expected}</td>
                <td>{totals.actual}</td>
                <td>
                  <div className="diff-down">-{totals.shortageQty}</div>
                  <div className="diff-up">+{totals.overageQty}</div>
                </td>
                <td>{formatMoney(currency, totals.overageAmount - totals.shortageAmount)}</td>
                <td className="diff-down">{formatMoney(currency, totals.shortageAmount)}</td>
                <td className="diff-up">{formatMoney(currency, totals.overageAmount)}</td>
                <td />
              </tr>
            </tfoot>
          </table>
        </div>
        )}
        {!locationMode && (
        <div className="stock-count-pager">
          <label>
            {t('Show')}
            <select value={pageSize} onChange={(event) => { setPageSize(Number(event.target.value)); setPage(1); }}>
              {PAGE_SIZES.map((size) => <option key={size} value={size}>{size}</option>)}
            </select>
          </label>
          <span>{t('of')} {filtered.length}</span>
          <button className="btn" type="button" disabled={safePage <= 1} onClick={() => setPage(safePage - 1)}>{t('Previous')}</button>
          <span>{safePage} / {pageCount}</span>
          <button className="btn" type="button" disabled={safePage >= pageCount} onClick={() => setPage(safePage + 1)}>{t('Next')}</button>
        </div>
        )}
        {decision && (
          <div className="stock-count-remark">
            <form onSubmit={(event) => { event.preventDefault(); confirmDecision(); }}>
              <strong>{decision === 'reject' ? t('Reject stock count') : t('Approve stock count')}</strong>
              <p>{t('A remark is required. It is saved with this decision.')}</p>
              <textarea value={remark} onChange={(event) => setRemark(event.target.value)} placeholder={t('Enter the remark')} autoFocus />
              <div className="stock-count-actions">
                <button className="btn" type="button" onClick={() => setDecision('')}>{t('Cancel')}</button>
                <button className="btn btn-primary" type="submit" disabled={!!busy || !remark.trim()}>{t('Confirm')}</button>
              </div>
            </form>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="stock-count-page">
      <div className="stock-count-title-row">
        <h2>{t('Stock Count')}</h2>
      </div>
      <p className="stock-count-sub">{t('Count a branch without stopping sales. The book quantity keeps moving, and approval posts the difference.')}</p>
      {error && <div className="stock-count-banner error">{error}</div>}
      {notice && <div className="stock-count-banner info">{notice}</div>}
      <div className="stock-count-choices">
        <button type="button" className={`stock-count-choice ${view !== 'history' ? 'active' : ''}`} onClick={() => setView('home')}>
          <strong>{t('New Stock Count')}</strong>
          <span>{t('Start a physical count for one branch. You can pause and continue later.')}</span>
        </button>
        <button type="button" className={`stock-count-choice ${view === 'history' ? 'active' : ''}`} onClick={() => setView('history')}>
          <strong>{t('Stock Count History')}</strong>
          <span>{t('Approved and submitted counts, with who counted, who approved, and the result.')}</span>
        </button>
      </div>
      {view !== 'history' && (
        <div className="stock-count-choices">
          <button type="button" className={`stock-count-choice ${countMethod === 'standard' ? 'active' : ''}`} onClick={() => setCountMethod('standard')}>
            <strong>{t('Standard Stock Count')}</strong>
            <span>{t('Count every product in one continuous table. This keeps the existing stock count method.')}</span>
          </button>
          <button type="button" className={`stock-count-choice ${countMethod === 'location' ? 'active' : ''}`} onClick={() => setCountMethod('location')}>
            <strong>{t('Location-Based Stock Count')}</strong>
            <span>{t('Group products by shelf. Every shelf stays in one worksheet, and unassigned products remain countable.')}</span>
          </button>
        </div>
      )}
      {view !== 'history' && (
        <div className="stock-count-start">
          <label>
            {t('Branch')}
            <select value={branchId} onChange={(event) => setBranchId(event.target.value)}>
              <option value="">{t('Select branch')}</option>
              {countableBranches.map((branch) => (
                <option key={branch.id} value={branch.id}>{branch.name} · {inventoryLabel(branch.branchType)}</option>
              ))}
            </select>
          </label>
          <button className="btn btn-primary" type="button" disabled={!branchId || busy === 'start'} onClick={startCount}>
            {busy === 'start' ? t('Starting…') : t('Start count')}
          </button>
          {countableBranches.length === 0 && <span>{t('You can only count the branches and departments assigned to you.')}</span>}
        </div>
      )}
      {view !== 'history' && openRows.length > 0 && (
        <div className="stock-count-list">
          <h3>{t('Continue a count')}</h3>
          {openRows.map((row) => (
            <button key={row._id} type="button" className="stock-count-history-row" onClick={() => openCount(row._id)}>
              <div>
                <strong>{row.number}</strong>
                <span>{row.branchName} · {row.countMethod === 'location' ? t('Location-Based') : t('Standard')} · {inventoryLabel(row.inventoryType)} · {formatWhen(row.startedAt)} · {t('Worked on by')} {peopleOnCount(row)}</span>
              </div>
              <span className={`stock-count-pill status-${row.status}`}>{t(statusLabel(row.status))}</span>
            </button>
          ))}
        </div>
      )}
      {view === 'history' && (
        <div className="stock-count-list">
          {historyRows.length === 0 && <div className="stock-count-empty">{t('No submitted stock counts yet')}</div>}
          {historyRows.map((row) => (
            <button key={row._id} type="button" className="stock-count-history-row" onClick={() => openCount(row._id)}>
              <div>
                <strong>{row.number}</strong>
                <span>
                  {formatWhen(row.approvedAt || row.submittedAt || row.startedAt)} · {row.branchName} · {inventoryLabel(row.inventoryType)}
                  {' · '}{t('Counted by')} {row.initiatorName || '—'}
                  {row.directorApproverName ? ` · ${t('Director')} ${row.directorApproverName}` : ''}
                  {row.managerApproverName ? ` · ${t('Manager')} ${row.managerApproverName}` : ''}
                </span>
                <span>
                  {t('Worked on by')} {peopleOnCount(row)}
                  {row.submittedByName ? ` · ${t('Submitted by')} ${row.submittedByName}` : ''}
                  {' · '}{t('Shortages')} {row.summary?.shortages || 0} ({formatMoney(currency, row.summary?.shortageValue || 0)})
                  {' · '}{t('Overages')} {row.summary?.overages || 0} ({formatMoney(currency, row.summary?.overageValue || 0)})
                </span>
              </div>
              <span className={`stock-count-pill status-${row.status}`}>{t(statusLabel(row.status))}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
