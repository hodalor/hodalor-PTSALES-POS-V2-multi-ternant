import { useEffect, useMemo, useState } from 'react';
import { LOGIN_URL } from './config';
import OnboardPage from './OnboardPage';

const CATALOG = [
  {
    id: 'phone',
    name: 'Nova Phone',
    brand: 'Nova',
    stock: 56,
    serials: ['356789104422118', '356712009911004'],
    image: '/nova-phone.jpg',
    packs: [{ name: 'Piece', qty: 1, price: 890 }]
  },
  {
    id: 'bites',
    name: 'Crunch Bites',
    brand: 'Crunch',
    stock: 120,
    serials: [],
    image: '/crunch-bites.jpg',
    packs: [
      { name: 'Piece', qty: 1, price: 4.5 },
      { name: 'Pack', qty: 6, price: 24 },
      { name: 'Carton', qty: 24, price: 90 }
    ]
  },
  {
    id: 'cable',
    name: 'USB-C Cable',
    brand: 'Line',
    stock: 40,
    serials: [],
    image: '/usb-cable.jpg',
    packs: [{ name: 'Piece', qty: 1, price: 18 }]
  }
];

const CORE = [
  { title: 'Checkout', copy: 'Search the product, add it, and take payment without leaving the till.', tone: 'plain', icon: 'cart' },
  { title: 'Piece, pack, carton', copy: 'The cart counts packs. The shelf still drops every piece.', tone: 'blue', icon: 'boxes' },
  { title: 'Receipts and invoices', copy: 'The brand prints with the item, including when you reprint the sale.', tone: 'plain', icon: 'receipt' },
  { title: 'Serial products', copy: 'Each phone stays on its product card. Search the IMEI and add that unit. Sellable stock is the units still in stock.', tone: 'violet', icon: 'serial' },
  { title: 'Refunds', copy: 'A refund waits for approval before the quantity comes back onto the shelf.', tone: 'plain', icon: 'refund' },
  { title: 'Cash', copy: 'The drawer and the day’s reconciliation sit next to the sale.', tone: 'teal', icon: 'cash' }
];

const MOVES = [
  { title: 'Purchases', copy: 'Receive goods into any branch, on retail, wholesale, or warehouse.' },
  { title: 'Transfers', copy: 'Move stock from any branch to any branch, across every inventory type. The destination department approves before it lands.' },
  { title: 'Adjustments', copy: 'Correct a quantity on the branch and inventory type that owns it. Stock does not change until both approval steps are finished.' }
];

const RUN = [
  { title: 'Dashboard', copy: 'See the day’s sales, the stock, and what is waiting for a decision, from one screen.', tone: 'plain', icon: 'chart' },
  { title: 'Credit', copy: 'Sell on credit, record repayments, and keep good clients apart from defaulters. The customer is always a name. Payments wait in their own approval queue.', tone: 'blue', icon: 'card' },
  { title: 'Labels', copy: 'A label is generated automatically for every product, ready to print.', tone: 'plain', icon: 'tag' },
  { title: 'Who can open it', copy: 'Cashiers, managers, and inventory staff only see the grants and branches you assign. Sign out and back in after a change.', tone: 'violet', icon: 'people' }
];

const COUNT_SEED = [
  { name: 'Nova Phone', expected: 56, actual: '56', cost: 420 },
  { name: 'Crunch Bites', expected: 48, actual: '40', cost: 3.2 },
  { name: 'USB-C Cable', expected: 20, actual: '23', cost: 7 }
];

function money(value) {
  return `GH₵ ${Number(value || 0).toLocaleString('en-GH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export default function App() {
  const [menuOpen, setMenuOpen] = useState(false);
  const [cart, setCart] = useState([]);
  const [serialQuery, setSerialQuery] = useState('');
  const [paid, setPaid] = useState(false);
  const [rows, setRows] = useState(COUNT_SEED);
  const [stage, setStage] = useState('director');
  const [remark, setRemark] = useState('');
  const [decisionNote, setDecisionNote] = useState('');
  const [route, setRoute] = useState(() => window.location.pathname);

  useEffect(() => {
    const nodes = [...document.querySelectorAll('[data-reveal]')];
    const markVisible = () => {
      const viewH = window.innerHeight || document.documentElement.clientHeight;
      nodes.forEach((node) => {
        const rect = node.getBoundingClientRect();
        if (rect.bottom > 40 && rect.top < viewH - 40) node.classList.add('is-in');
      });
    };
    const observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) entry.target.classList.add('is-in');
      });
    }, { threshold: 0.08 });
    nodes.forEach((node) => observer.observe(node));
    markVisible();
    window.addEventListener('scroll', markVisible, { passive: true });
    window.addEventListener('resize', markVisible);
    return () => {
      observer.disconnect();
      window.removeEventListener('scroll', markVisible);
      window.removeEventListener('resize', markVisible);
    };
  }, []);

  useEffect(() => {
    const syncRoute = () => setRoute(window.location.pathname);
    window.addEventListener('popstate', syncRoute);
    return () => window.removeEventListener('popstate', syncRoute);
  }, []);

  const serialHits = useMemo(() => {
    const query = serialQuery.trim();
    if (!/^\d{4,}$/.test(query)) return [];
    return CATALOG.flatMap((product) => product.serials
      .filter((serial) => serial.includes(query))
      .map((serial) => ({ product, serial })));
  }, [serialQuery]);

  const piecesOut = cart.reduce((sum, line) => sum + line.pieces * line.qty, 0);
  const cartTotal = cart.reduce((sum, line) => sum + line.price * line.qty, 0);

  const countMath = useMemo(() => {
    return rows.map((row) => {
      const actual = Number(row.actual);
      const safeActual = Number.isFinite(actual) ? actual : 0;
      const diff = safeActual - row.expected;
      const amount = Math.abs(diff) * row.cost;
      let status = 'Pending';
      if (String(row.actual).trim() !== '' && Number.isFinite(actual)) {
        if (diff === 0) status = 'Matched';
        else if (diff < 0) status = 'Shortage';
        else status = 'Overage';
      }
      return { ...row, diff, amount, status };
    });
  }, [rows]);

  const shortageValue = countMath.filter((row) => row.status === 'Shortage').reduce((sum, row) => sum + row.amount, 0);
  const overageValue = countMath.filter((row) => row.status === 'Overage').reduce((sum, row) => sum + row.amount, 0);

  function addLine(product, pack) {
    setPaid(false);
    setCart((current) => {
      const key = `${product.id}:${pack.name}`;
      const existing = current.find((line) => line.key === key);
      if (existing) {
        return current.map((line) => line.key === key ? { ...line, qty: line.qty + 1 } : line);
      }
      return [...current, {
        key,
        name: product.name,
        brand: product.brand,
        pack: pack.name,
        qty: 1,
        pieces: pack.qty,
        price: pack.price
      }];
    });
  }

  function addSerial(hit) {
    addLine(hit.product, hit.product.packs[0]);
    setSerialQuery('');
  }

  function confirmDecision() {
    const note = remark.trim();
    if (!note) return;
    if (stage === 'director') {
      setDecisionNote(note);
      setRemark('');
      setStage('manager');
      return;
    }
    setDecisionNote(note);
    setRemark('');
    setStage('done');
  }

  function resetDecision() {
    setStage('director');
    setRemark('');
    setDecisionNote('');
  }

  if (route === '/start' || route === '/start/') return <OnboardPage />;

  return (
    <div className="site">
      <header className="nav">
        <a className="brand" href="#top">
          <img src="/byznova-logo.png" alt="BYZNOVA" />
        </a>
        <nav className={`nav-links ${menuOpen ? 'open' : ''}`}>
          <a href="#top" onClick={() => setMenuOpen(false)}>Dashboard</a>
          <a href="#till" onClick={() => setMenuOpen(false)}>The till</a>
          <a href="#checkout" onClick={() => setMenuOpen(false)}>Checkout</a>
          <a href="#moves" onClick={() => setMenuOpen(false)}>Stock moves</a>
          <a href="#after" onClick={() => setMenuOpen(false)}>After the sale</a>
          <a className="start-free" href="/start">Start free</a>
          <a className="login" href={LOGIN_URL}>Log in</a>
        </nav>
        <button className="menu" type="button" aria-label="Menu" onClick={() => setMenuOpen((open) => !open)}>
          <span />
          <span />
        </button>
      </header>

      <main>
        <section id="top" className="section dash-lead">
          <DashboardPreview />
        </section>

        <section className="hero">
          <div className="hero-copy">
            <p className="eyebrow">BYZNOVA POS</p>
            <h1>Sell from the till. The stock follows.</h1>
            <p className="lede">
              Take the piece, the pack, or the serial, print the brand on the receipt, and keep cash and the customer on the same sale.
            </p>
            <div className="hero-actions">
              <a className="btn btn-login" href="/start">Start a free account</a>
              <a className="btn btn-ghost" href={LOGIN_URL}>Log in</a>
              <a className="btn btn-ghost" href="#checkout">Try the till</a>
            </div>
          </div>
          <HeroBoard />
        </section>

        <section id="till" className="section showcase-wrap">
          <div className="showcase">
            <div className="showcase-copy" data-reveal>
              <p className="pill-badge"><FeatureGlyph name="cart" simple /> The point of sale</p>
              <h2>What the Cashier Uses <span className="word-mark">First.</span></h2>
              <p className="showcase-note">Quick and easy access to the most important features.</p>
            </div>
            <div className="feature-grid">
              {CORE.map((feature) => (
                <article key={feature.title} className={`feature-card ${feature.tone}`} data-reveal>
                  <span className="icon-bubble"><FeatureGlyph name={feature.icon} /></span>
                  <div>
                    <h3>{feature.title}</h3>
                    <p>{feature.copy}</p>
                  </div>
                  <span className="go" aria-hidden="true">→</span>
                </article>
              ))}
            </div>
          </div>
        </section>

        <section id="checkout" className="section band-tint">
          <div className="section-head" data-reveal>
            <p className="eyebrow">Checkout</p>
            <h2>Add a pack, or type an IMEI, then take payment.</h2>
          </div>
          <div className="till" data-reveal>
            <div className="catalog">
              <label className="serial-search">
                <span>IMEI search</span>
                <input
                  value={serialQuery}
                  onChange={(event) => setSerialQuery(event.target.value.replace(/\D/g, '').slice(0, 16))}
                  placeholder="Type 3567"
                  inputMode="numeric"
                />
              </label>
              {serialHits.length > 0 && (
                <div className="serial-strip">
                  <p>Matching serials</p>
                  {serialHits.map((hit) => (
                    <button key={hit.serial} type="button" onClick={() => addSerial(hit)}>
                      <span>{hit.serial}</span>
                      <strong>Add</strong>
                    </button>
                  ))}
                </div>
              )}
              <div className="product-grid">
                {CATALOG.map((product) => {
                  const soldPieces = cart
                    .filter((line) => line.name === product.name)
                    .reduce((sum, line) => sum + line.pieces * line.qty, 0);
                  return (
                    <article key={product.id} className="product">
                      <img className="product-photo" src={product.image} alt="" />
                      <h3>{product.name}</h3>
                      <p>{product.brand} · {Math.max(0, product.stock - soldPieces)} in stock</p>
                      <select
                        aria-label={`Add ${product.name}`}
                        value=""
                        onChange={(event) => {
                          if (event.target.value === '') return;
                          const pack = product.packs[Number(event.target.value)];
                          if (pack) addLine(product, pack);
                        }}
                      >
                        <option value="">Add</option>
                        {product.packs.map((pack, index) => (
                          <option key={pack.name} value={index}>{pack.name} · {money(pack.price)}</option>
                        ))}
                      </select>
                    </article>
                  );
                })}
              </div>
            </div>
            <aside className={`ticket ${paid ? 'is-printing' : ''}`}>
              {paid ? (
                <div className="printer">
                  <div className="printer-top">
                    <strong>BYZNOVA</strong>
                    <span className="printer-light" />
                  </div>
                  <div className="slip">
                    <header>
                      <strong>Receipt</strong>
                      <span>{piecesOut} pieces</span>
                    </header>
                    <ul>
                      {cart.map((line) => (
                        <li key={line.key}>
                          <span>{line.name}<small>{line.brand} · {line.pack} × {line.qty}</small></span>
                          <b>{money(line.price * line.qty)}</b>
                        </li>
                      ))}
                    </ul>
                    <footer>
                      <span>Total</span>
                      <strong>{money(cartTotal)}</strong>
                    </footer>
                    <button type="button" className="pay" onClick={() => { setPaid(false); setCart([]); }}>New sale</button>
                  </div>
                </div>
              ) : (
                <>
                  <header>
                    <strong>Receipt</strong>
                    <span>{piecesOut} pieces</span>
                  </header>
                  {cart.length === 0 && <p className="empty">The cart is clear.</p>}
                  <ul>
                    {cart.map((line) => (
                      <li key={line.key}>
                        <span>{line.name}<small>{line.brand} · {line.pack} × {line.qty}</small></span>
                        <b>{money(line.price * line.qty)}</b>
                      </li>
                    ))}
                  </ul>
                  <footer>
                    <span>Total</span>
                    <strong>{money(cartTotal)}</strong>
                  </footer>
                  <button type="button" className="pay" disabled={cart.length === 0} onClick={() => setPaid(true)}>Take payment</button>
                </>
              )}
            </aside>
          </div>
        </section>

        <section id="moves" className="section">
          <div className="section-head" data-reveal>
            <p className="eyebrow">Every branch · retail, wholesale, warehouse</p>
            <h2>Purchases, transfers, and adjustments use the same path.</h2>
          </div>
          <div className="core-grid">
            {MOVES.map((move) => (
              <article key={move.title} className="card" data-reveal>
                <h3>{move.title}</h3>
                <p>{move.copy}</p>
              </article>
            ))}
          </div>
          <p className="moves-note" data-reveal>A purchase, a transfer, an adjustment, a refund, and a stock count each wait for a director, then a different manager. Both steps need a remark. Quantity changes only when the manager confirms.</p>
        </section>

        <section id="after" className="section band-tint">
          <div className="section-head" data-reveal>
            <p className="eyebrow">After the sale</p>
            <h2>Count the shelf. Approve the change.</h2>
          </div>
          <div className="split">
            <div>
              <h3 className="split-title">Stock count</h3>
              <p className="split-copy">Shortage and overage stay on their own products. One does not pay for the other.</p>
          <div className="count" data-reveal>
            <div className="count-cards">
              <article>
                <span>Shortage amount</span>
                <strong>{money(shortageValue)}</strong>
                <em>To reimburse</em>
              </article>
              <article className="over">
                <span>Overage amount</span>
                <strong>{money(overageValue)}</strong>
                <em>Kept separate</em>
              </article>
            </div>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Product</th>
                    <th>Expected</th>
                    <th>Actual</th>
                    <th>Status</th>
                    <th>Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {countMath.map((row, index) => (
                    <tr key={row.name}>
                      <td>{row.name}</td>
                      <td>{row.expected}</td>
                      <td>
                        <input
                          aria-label={`Actual for ${row.name}`}
                          value={row.actual}
                          onChange={(event) => {
                            const value = event.target.value.replace(/[^\d]/g, '').slice(0, 4);
                            setRows((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, actual: value } : item));
                          }}
                        />
                      </td>
                      <td><span className={`pill ${row.status.toLowerCase()}`}>{row.status}</span></td>
                      <td>{row.status === 'Matched' || row.status === 'Pending' ? '—' : money(row.amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="count-note">Sales continue while a count is open. Everyone who starts, counts, or submits stays on the record.</p>
            </div>
            </div>
            <div>
              <h3 className="split-title">Approvals</h3>
              <p className="split-copy">Purchases, transfers, adjustments, refunds, and stock counts all stop here first. Stock stays put until the manager step.</p>
          <div className="approve" data-reveal>
            <ol>
              <li className={stage === 'director' ? 'now' : 'done'}>Director</li>
              <li className={stage === 'manager' ? 'now' : stage === 'done' ? 'done' : ''}>Manager</li>
              <li className={stage === 'done' ? 'now' : ''}>Posted</li>
            </ol>
            {stage === 'done' ? (
              <div className="remark-box done-box">
                <h3>Stock posted after the manager step.</h3>
                <p>Last remark: {decisionNote}</p>
                <button type="button" onClick={resetDecision}>Run it again</button>
              </div>
            ) : (
              <form className="remark-box" onSubmit={(event) => { event.preventDefault(); confirmDecision(); }}>
                <h3>{stage === 'director' ? 'Director approval' : 'Manager approval'}</h3>
                <p>{stage === 'director' ? 'This step records the remark. Stock does not move yet.' : 'A different person finishes it. Quantity updates only here.'}</p>
                <textarea
                  value={remark}
                  onChange={(event) => setRemark(event.target.value)}
                  placeholder="Write the remark"
                  rows={3}
                />
                <button type="submit" disabled={!remark.trim()}>Confirm {stage}</button>
              </form>
            )}
          </div>
            </div>
          </div>
        </section>

        <section id="control" className="section showcase-wrap">
          <div className="showcase">
            <div className="showcase-copy" data-reveal>
              <p className="pill-badge"><FeatureGlyph name="check" simple /> Around the till</p>
              <h2>Credit, Labels, and who can <span className="word-open">open</span> the till.</h2>
            </div>
            <div className="feature-grid two">
              {RUN.map((item) => (
                <article key={item.title} className={`feature-card ${item.tone}`} data-reveal>
                  <span className="icon-bubble"><FeatureGlyph name={item.icon} /></span>
                  <div>
                    <h3>{item.title}</h3>
                    <p>{item.copy}</p>
                  </div>
                  <span className="go" aria-hidden="true">→</span>
                </article>
              ))}
            </div>
            <a className="login-bar" href={LOGIN_URL}>
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <rect x="5" y="11" width="14" height="10" rx="2" />
                <path d="M8 11V8a4 4 0 018 0v3" />
              </svg>
              Log in →
            </a>
            <a className="free-account-link" href="/start">New here? Start a free account</a>
          </div>
        </section>
      </main>

      <footer className="foot">
        <img src="/byznova-logo.png" alt="BYZNOVA" />
        <p>BYZNOVA POS for retail, wholesale, and warehouse teams.</p>
        <span className="foot-links">
          <a href="/start">Start free</a>
          <a href={LOGIN_URL}>Log in</a>
        </span>
      </footer>
    </div>
  );
}

function FeatureGlyph({ name, simple = false }) {
  if (simple) {
    const common = { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' };
    if (name === 'cart') {
      return <svg {...common}><circle cx="9" cy="20" r="1" /><circle cx="17" cy="20" r="1" /><path d="M3 4h2l2.2 11h10.3l1.8-7H7" /></svg>;
    }
    return <svg {...common}><path d="M5 12l5 5L20 7" /></svg>;
  }
  if (name === 'cart') {
    return (
      <svg viewBox="0 0 48 48" aria-hidden="true">
        <path d="M10 12h4.2l2.4 16.2h16.8l2.6-11.2H18" fill="none" stroke="#2f6bff" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
        <circle cx="20" cy="36" r="2.4" fill="#2f6bff" />
        <circle cx="32" cy="36" r="2.4" fill="#2f6bff" />
      </svg>
    );
  }
  if (name === 'boxes') {
    return (
      <svg viewBox="0 0 48 48" aria-hidden="true">
        <path d="M8 28l8-4 8 4v8l-8 4-8-4z" fill="#f6b24a" />
        <path d="M16 24l8-4 8 4-8 4z" fill="#ffd27a" />
        <path d="M24 28v8l8 4v-8z" fill="#e8942a" />
        <path d="M18 16l7-3.5 7 3.5v7l-7 3.5-7-3.5z" fill="#ffb020" />
        <path d="M25 12.5l7 3.5v7l-7 3.5v-14z" fill="#f08a1a" />
      </svg>
    );
  }
  if (name === 'receipt') {
    return (
      <svg viewBox="0 0 48 48" aria-hidden="true">
        <path d="M16 8h14l4 4v24l-3-2-3 2-3-2-3 2-3-2-3 2V8z" fill="#eef4ff" stroke="#7aa2e3" strokeWidth="1.4" />
        <path d="M20 18h10M20 23h10M20 28h6" stroke="#8aa4c8" strokeWidth="1.6" strokeLinecap="round" />
        <circle cx="33" cy="30" r="6" fill="#22c55e" />
        <path d="M30.4 30.1l1.7 1.7 3.4-3.6" fill="none" stroke="white" strokeWidth="1.6" strokeLinecap="round" />
      </svg>
    );
  }
  if (name === 'serial') {
    return (
      <svg viewBox="0 0 48 48" aria-hidden="true">
        <path d="M12 16h18l6 6v14H12z" fill="#efe7ff" />
        <path d="M30 16v6h6" fill="#d9c8ff" />
        <path d="M17 28v8M20 28v8M23 28v8M26 28v8M29 28v8" stroke="#4c3f91" strokeWidth="1.6" />
      </svg>
    );
  }
  if (name === 'refund') {
    return (
      <svg viewBox="0 0 48 48" aria-hidden="true">
        <path d="M24 12a12 12 0 11-8.2 3.4" fill="none" stroke="#22a06b" strokeWidth="3" strokeLinecap="round" />
        <path d="M14 10v7h7" fill="none" stroke="#22a06b" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M24 36a12 12 0 018.2-3.4" fill="none" stroke="#3dcf8e" strokeWidth="3" strokeLinecap="round" />
      </svg>
    );
  }
  if (name === 'cash') {
    return (
      <svg viewBox="0 0 48 48" aria-hidden="true">
        <rect x="10" y="16" width="28" height="18" rx="3" fill="#dbeafe" />
        <rect x="14" y="12" width="16" height="6" rx="1.5" fill="#93c5fd" />
        <rect x="18" y="22" width="12" height="7" rx="1.5" fill="#2563eb" />
        <circle cx="24" cy="25.5" r="1.4" fill="#bfdbfe" />
      </svg>
    );
  }
  if (name === 'chart') {
    return (
      <svg viewBox="0 0 48 48" aria-hidden="true">
        <rect x="12" y="26" width="5" height="10" rx="1.5" fill="#93c5fd" />
        <rect x="21" y="18" width="5" height="18" rx="1.5" fill="#3b82f6" />
        <rect x="30" y="12" width="5" height="24" rx="1.5" fill="#1d4ed8" />
      </svg>
    );
  }
  if (name === 'card') {
    return (
      <svg viewBox="0 0 48 48" aria-hidden="true">
        <rect x="8" y="14" width="32" height="20" rx="4" fill="#e8f1ff" />
        <rect x="8" y="19" width="32" height="5" fill="#93c5fd" />
        <circle cx="20" cy="29" r="3.2" fill="#f59e0b" />
        <circle cx="25" cy="29" r="3.2" fill="#ef4444" />
      </svg>
    );
  }
  if (name === 'tag') {
    return (
      <svg viewBox="0 0 48 48" aria-hidden="true">
        <path d="M24 10l14 6-8 18-14-6z" fill="#f59e0b" />
        <path d="M24 10l-8 4 8 18 8-4z" fill="#fbbf24" />
        <circle cx="22" cy="18" r="1.6" fill="white" />
      </svg>
    );
  }
  if (name === 'people') {
    return (
      <svg viewBox="0 0 48 48" aria-hidden="true">
        <circle cx="16" cy="18" r="5" fill="#f59e0b" />
        <circle cx="28" cy="16" r="5" fill="#22c55e" />
        <circle cx="34" cy="22" r="4" fill="#3b82f6" />
        <path d="M8 34c1.2-5 4.4-7 8-7s6.6 2 8 7" fill="#fdba74" />
        <path d="M22 34c1-4 3.2-6 6.2-6 2.4 0 4.4 1.2 5.8 4" fill="#86efac" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 48 48" aria-hidden="true">
      <circle cx="24" cy="24" r="12" fill="#2f6bff" />
      <path d="M17 24l5 5 9-10" fill="none" stroke="white" strokeWidth="2.4" strokeLinecap="round" />
    </svg>
  );
}

function DashboardPreview() {
  const line = 'M8 118 C 40 110, 58 96, 78 100 S 118 70, 140 74 S 180 40, 210 48 S 250 22, 292 18';
  const slices = [
    { name: 'Phones', value: '46%', color: '#2563eb' },
    { name: 'Accessories', value: '28%', color: '#14b8a6' },
    { name: 'Snacks', value: '16%', color: '#f59e0b' },
    { name: 'Other', value: '10%', color: '#8b5cf6' }
  ];
  const bars = [
    { name: 'Nova Phone', width: '92%' },
    { name: 'USB-C Cable', width: '70%' },
    { name: 'Crunch Bites', width: '54%' },
    { name: 'Charger', width: '36%' }
  ];
  return (
    <figure className="dash" data-reveal>
      <figcaption>
        <div>
          <strong>Dashboard</strong>
          <span>Revenue, category mix, and top products</span>
        </div>
        <em>Last 30 days</em>
      </figcaption>
      <div className="dash-kpis">
        <article><span>Total sales</span><strong>GH₵ 48,200</strong></article>
        <article><span>Items sold</span><strong>1,284</strong></article>
        <article><span>Credit sales</span><strong>GH₵ 6,450</strong></article>
        <article><span>Refunded</span><strong>GH₵ 320</strong></article>
      </div>
      <div className="dash-charts">
        <div className="dash-panel wide">
          <h3>Revenue</h3>
          <svg viewBox="0 0 300 140" role="img" aria-label="Revenue line chart for the last 30 days">
            <path d="M8 128 H292" />
            <path className="area" d={`${line} L292 128 L8 128 Z`} />
            <path className="line" d={line} />
          </svg>
        </div>
        <div className="dash-panel">
          <h3>Units by category</h3>
          <div className="pie-row">
            <div className="pie" aria-hidden="true" />
            <ul>
              {slices.map((slice) => (
                <li key={slice.name}><i style={{ background: slice.color }} />{slice.name}<b>{slice.value}</b></li>
              ))}
            </ul>
          </div>
        </div>
        <div className="dash-panel">
          <h3>Top products</h3>
          <ul className="bars">
            {bars.map((bar) => (
              <li key={bar.name}>
                <span>{bar.name}</span>
                <i><b style={{ width: bar.width }} /></i>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </figure>
  );
}

function HeroBoard() {
  const [pulse, setPulse] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setPulse((value) => (value + 1) % 3), 2600);
    return () => clearInterval(timer);
  }, []);
  const tiles = [
    { label: 'Nova Phone', value: 'GH₵ 890', note: '1 piece' },
    { label: 'Crunch Bites', value: 'GH₵ 24', note: '1 pack' },
    { label: 'To pay', value: 'GH₵ 914', note: 'Receipt ready' }
  ];
  return (
    <div className="board" aria-hidden="true">
      <div className="board-top">
        <img src="/byznova-mark.png" alt="" />
        <span>Main Retail</span>
      </div>
      {tiles.map((tile, index) => (
        <div key={tile.label} className={`tile ${index === pulse ? 'live' : ''}`}>
          <span>{tile.label}</span>
          <strong>{tile.value}</strong>
          <em>{tile.note}</em>
        </div>
      ))}
    </div>
  );
}
