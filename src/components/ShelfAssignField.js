import { useMemo, useState } from 'react';
import { normalizeShelfIds, shelfLabelText } from '../utils/shelves';

export default function ShelfAssignField({
  shelves = [],
  value = [],
  onChange,
  onCreate,
  disabled = false,
  label = 'Shelf / Storage Location',
  hint = 'Optional. A product can stay unassigned, or sit on more than one shelf.'
}) {
  const selected = normalizeShelfIds(value);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const activeShelves = useMemo(
    () => (Array.isArray(shelves) ? shelves : []).filter((shelf) => shelf?.active !== false || selected.includes(String(shelf.id))),
    [shelves, selected]
  );

  async function createShelf() {
    const name = newName.trim();
    if (!name || !onCreate) return;
    setCreating(true);
    try {
      const created = await onCreate(name);
      if (created?.id) onChange?.(normalizeShelfIds([...selected, created.id]));
      setNewName('');
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="shelf-assign-field">
      <div className="field-label">{label}</div>
      {hint ? <div className="section-note" style={{ marginBottom: 8 }}>{hint}</div> : null}
      <div className="shelf-assign-options">
        {activeShelves.length === 0 && <span className="section-note">No shelves yet. Create one if this business uses shelf counting.</span>}
        {activeShelves.map((shelf) => {
          const id = String(shelf.id);
          const checked = selected.includes(id);
          return (
            <label key={id} className={`shelf-assign-option ${checked ? 'active' : ''}`}>
              <input
                type="checkbox"
                disabled={disabled}
                checked={checked}
                onChange={() => {
                  const next = checked ? selected.filter((item) => item !== id) : [...selected, id];
                  onChange?.(next);
                }}
              />
              <span>{shelf.name}{shelf.active === false ? ' (inactive)' : ''}</span>
            </label>
          );
        })}
      </div>
      {selected.length > 0 && (
        <div className="section-note" style={{ marginTop: 6 }}>Current: {shelfLabelText(selected, shelves)}</div>
      )}
      {onCreate && !disabled && (
        <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
          <input
            className="input"
            placeholder="Create shelf, e.g. Shelf A or Front Counter"
            value={newName}
            onChange={(event) => setNewName(event.target.value)}
          />
          <button className="btn" type="button" disabled={creating || !newName.trim()} onClick={createShelf}>
            {creating ? 'Creating…' : 'Create'}
          </button>
        </div>
      )}
    </div>
  );
}
