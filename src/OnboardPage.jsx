import { useEffect, useState } from 'react';
import { GoogleAuthProvider, RecaptchaVerifier, signInWithPhoneNumber, signInWithPopup } from 'firebase/auth';
import { firebaseAuth } from './firebase';
import { API_URL, LOGIN_URL } from './config';
import SiteFooter from './SiteFooter';

const TENANT_EXAMPLE = 'ama-shop';
const USERNAME_EXAMPLE = 'ama.admin';

function toE164(value) {
  const raw = String(value || '').trim().replace(/[^\d+]/g, '');
  if (raw.startsWith('+')) return raw;
  if (raw.startsWith('00')) return `+${raw.slice(2)}`;
  if (raw.startsWith('0')) return `+233${raw.slice(1)}`;
  if (raw.startsWith('233')) return `+${raw}`;
  return raw ? `+${raw}` : '';
}

function firebaseMessage(error) {
  const code = String(error?.code || '');
  if (code === 'auth/invalid-phone-number') return 'Enter a real mobile number, for example +233241234567.';
  if (code === 'auth/too-many-requests') return 'Too many codes were sent. Wait a little, then try again.';
  if (code === 'auth/invalid-verification-code') return 'That code does not match. Check the SMS and try again.';
  if (code === 'auth/code-expired') return 'That code expired. Send a new one.';
  if (code === 'auth/popup-closed-by-user') return 'Google sign-in was closed before it finished.';
  if (code === 'auth/unauthorized-domain') return 'This website is not allowed in Firebase yet. Add the domain under Authentication, then Settings, then Authorized domains.';
  return error?.message || 'Verification failed. Try again.';
}

async function readGooglePhone(accessToken) {
  if (!accessToken) return '';
  try {
    const response = await fetch('https://people.googleapis.com/v1/people/me?personFields=phoneNumbers', {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    if (!response.ok) return '';
    const body = await response.json();
    const first = (Array.isArray(body.phoneNumbers) ? body.phoneNumbers : [])[0] || {};
    return String(first.canonicalForm || first.value || '').trim();
  } catch {
    return '';
  }
}

export default function OnboardPage() {
  const [step, setStep] = useState('choose');
  const [trialDays, setTrialDays] = useState(7);
  const [phoneInput, setPhoneInput] = useState('');
  const [code, setCode] = useState('');
  const [confirmation, setConfirmation] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [identity, setIdentity] = useState(null);
  const [form, setForm] = useState({
    businessName: '',
    adminName: '',
    tenantId: '',
    adminUsername: '',
    adminPin: '',
    confirmPin: ''
  });
  const [account, setAccount] = useState(null);

  useEffect(() => {
    let ignore = false;
    fetch(`${API_URL}/api/auth/self-onboard-info`)
      .then((response) => response.json())
      .then((data) => {
        if (!ignore && Number(data?.defaultTrialDays) > 0) setTrialDays(Number(data.defaultTrialDays));
      })
      .catch(() => {});
    return () => {
      ignore = true;
    };
  }, []);

  useEffect(() => () => {
    window.recaptchaVerifier?.clear?.();
    window.recaptchaVerifier = undefined;
  }, []);

  function setField(key, value) {
    setForm((current) => ({ ...current, [key]: value }));
  }

  async function verifier() {
    if (!window.recaptchaVerifier) {
      window.recaptchaVerifier = new RecaptchaVerifier(firebaseAuth, 'recaptcha', { size: 'invisible' });
    }
    return window.recaptchaVerifier;
  }

  async function sendCode(event) {
    event.preventDefault();
    const phone = toE164(phoneInput);
    if (!/^\+\d{8,15}$/.test(phone)) {
      setError('Enter the mobile number with the country code. Example: +233241234567.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const widget = await verifier();
      const result = await signInWithPhoneNumber(firebaseAuth, phone, widget);
      setConfirmation(result);
      setPhoneInput(phone);
      setStep('code');
    } catch (caught) {
      window.recaptchaVerifier?.clear?.();
      window.recaptchaVerifier = undefined;
      setError(firebaseMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  async function confirmCode(event) {
    event.preventDefault();
    if (!confirmation) return;
    setBusy(true);
    setError('');
    try {
      const credential = await confirmation.confirm(String(code || '').trim());
      const idToken = await credential.user.getIdToken();
      setIdentity((current) => ({
        ...(current || {}),
        idToken,
        phone: credential.user.phoneNumber || phoneInput,
        method: current?.googleIdToken ? 'google' : 'phone'
      }));
      setStep('details');
    } catch (caught) {
      setError(firebaseMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  async function continueWithGoogle() {
    setBusy(true);
    setError('');
    const provider = new GoogleAuthProvider();
    provider.addScope('https://www.googleapis.com/auth/user.phonenumbers.read');
    provider.setCustomParameters({ prompt: 'select_account' });
    try {
      const result = await signInWithPopup(firebaseAuth, provider);
      const credential = GoogleAuthProvider.credentialFromResult(result);
      const googleIdToken = await result.user.getIdToken();
      const googleAccessToken = credential?.accessToken || '';
      const phone = await readGooglePhone(googleAccessToken);
      const next = {
        googleIdToken,
        googleAccessToken,
        email: result.user.email || '',
        adminName: result.user.displayName || '',
        phone,
        method: 'google',
        idToken: googleIdToken
      };
      setIdentity(next);
      if (next.adminName) setField('adminName', next.adminName);
      setStep('details');
    } catch (caught) {
      setError(firebaseMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  async function createAccount(event) {
    event.preventDefault();
    const tenantId = form.tenantId.trim().toLowerCase();
    const adminUsername = form.adminUsername.trim();
    if (form.businessName.trim().length < 2) {
      setError('Enter the business name.');
      return;
    }
    if (form.adminName.trim().length < 2) {
      setError('Enter the admin name.');
      return;
    }
    if (!/^[a-z][a-z0-9-]{1,30}$/.test(tenantId)) {
      setError(`Tenant ID uses letters, numbers, and hyphens. Example: ${TENANT_EXAMPLE}`);
      return;
    }
    if (/\s/.test(adminUsername) || !/^[A-Za-z][A-Za-z0-9._-]{1,31}$/.test(adminUsername)) {
      setError(`Admin username cannot contain spaces. Example: ${USERNAME_EXAMPLE}`);
      return;
    }
    if (!/^\d{4,6}$/.test(form.adminPin)) {
      setError('PIN must be 4 to 6 digits.');
      return;
    }
    if (form.adminPin !== form.confirmPin) {
      setError('The two PINs do not match.');
      return;
    }
    if (!identity?.idToken && !identity?.googleIdToken) {
      setError('Verify your phone or Google account first.');
      setStep('choose');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const response = await fetch(`${API_URL}/api/auth/self-onboard`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          idToken: identity.idToken || identity.googleIdToken,
          googleIdToken: identity.googleIdToken || '',
          googleAccessToken: identity.googleAccessToken || '',
          businessName: form.businessName.trim(),
          adminName: form.adminName.trim(),
          tenantId,
          adminUsername,
          adminPin: form.adminPin
        })
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        if (data.tenantId) {
          setError(`${data.error} Tenant ID: ${data.tenantId}`);
          return;
        }
        setError(data.error || 'Could not create the account.');
        return;
      }
      setAccount(data);
      setStep('done');
    } catch {
      setError('Unable to reach the server. Check the connection and try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="site onboard">
      <header className="nav">
        <a className="brand" href="/">
          <img src="/byznova-logo.png" alt="BYZNOVA" />
        </a>
        <a className="login" href={LOGIN_URL}>Log in</a>
      </header>
      <main className="onboard-main">
        <section className="onboard-card">
          <p className="eyebrow">Free account</p>
          <h1>Open your till for {trialDays} days.</h1>

          {error ? <p className="onboard-alert">{error}</p> : null}

          {step === 'choose' ? (
            <div className="onboard-choices">
              <button className="btn btn-login" type="button" onClick={() => { setError(''); setStep('phone'); }}>
                Verify phone number
              </button>
              <button className="btn btn-ghost google-btn" type="button" disabled={busy} onClick={continueWithGoogle}>
                <svg viewBox="0 0 48 48" aria-hidden="true">
                  <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.3 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 8 3.1l5.7-5.7C34.2 6.1 29.4 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.7-.4-3.5z" />
                  <path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 16 19 12 24 12c3.1 0 5.8 1.2 8 3.1l5.7-5.7C34.2 6.1 29.4 4 24 4 16.3 4 9.6 8.3 6.3 14.7z" />
                  <path fill="#4CAF50" d="M24 44c5.2 0 10-2 13.6-5.2l-6.3-5.3C29.3 35.1 26.8 36 24 36c-5.3 0-9.7-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z" />
                  <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-1.1 3.2-3.5 5.7-6.7 7.1l.1.1 6.3 5.3C37.4 38.3 44 34 44 24c0-1.3-.1-2.7-.4-3.5z" />
                </svg>
                {busy ? 'Opening Google…' : 'Continue with Google'}
              </button>
            </div>
          ) : null}

          {step === 'phone' ? (
            <form className="onboard-form" onSubmit={sendCode}>
              <label>
                Mobile number
                <input
                  value={phoneInput}
                  onChange={(event) => setPhoneInput(event.target.value)}
                  placeholder="+233241234567"
                  inputMode="tel"
                  autoComplete="tel"
                  required
                />
              </label>
              <div className="onboard-actions">
                <button className="btn btn-ghost" type="button" onClick={() => setStep('choose')}>Back</button>
                <button className="btn btn-login" type="submit" disabled={busy}>{busy ? 'Sending code…' : 'Send code'}</button>
              </div>
            </form>
          ) : null}

          {step === 'code' ? (
            <form className="onboard-form" onSubmit={confirmCode}>
              <label>
                SMS code
                <input
                  value={code}
                  onChange={(event) => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="6 digit code"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  required
                />
              </label>
              <div className="onboard-actions">
                <button className="btn btn-ghost" type="button" onClick={() => setStep('phone')}>Change number</button>
                <button className="btn btn-login" type="submit" disabled={busy}>{busy ? 'Checking…' : 'Verify phone'}</button>
              </div>
            </form>
          ) : null}

          {step === 'details' ? (
            <form className="onboard-form" onSubmit={createAccount}>
              <p className="onboard-verified">
                {identity?.method === 'google'
                  ? `Signed in with Google${identity.email ? `: ${identity.email}` : ''}${identity.phone ? ` · ${identity.phone}` : ''}`
                  : `Phone verified: ${identity?.phone || ''}`}
              </p>
              <label>
                Business name
                <input value={form.businessName} onChange={(event) => setField('businessName', event.target.value)} placeholder="Ama Provisions" required />
              </label>
              <label>
                Admin name
                <input value={form.adminName} onChange={(event) => setField('adminName', event.target.value)} placeholder="Ama Mensah" required />
              </label>
              <label>
                Tenant ID
                <input
                  value={form.tenantId}
                  onChange={(event) => setField('tenantId', event.target.value.toLowerCase())}
                  placeholder={TENANT_EXAMPLE}
                  autoCapitalize="none"
                  spellCheck="false"
                  required
                />
              </label>
              <label>
                Admin username
                <input
                  value={form.adminUsername}
                  onChange={(event) => setField('adminUsername', event.target.value.replace(/\s/g, ''))}
                  placeholder={USERNAME_EXAMPLE}
                  autoCapitalize="none"
                  spellCheck="false"
                  required
                />
              </label>
              <div className="onboard-split">
                <label>
                  PIN
                  <input
                    value={form.adminPin}
                    onChange={(event) => setField('adminPin', event.target.value.replace(/\D/g, '').slice(0, 6))}
                    placeholder="4-6 digits"
                    inputMode="numeric"
                    type="password"
                    autoComplete="new-password"
                    required
                  />
                </label>
                <label>
                  Confirm PIN
                  <input
                    value={form.confirmPin}
                    onChange={(event) => setField('confirmPin', event.target.value.replace(/\D/g, '').slice(0, 6))}
                    placeholder="Repeat PIN"
                    inputMode="numeric"
                    type="password"
                    autoComplete="new-password"
                    required
                  />
                </label>
              </div>
              <div className="onboard-actions">
                <button className="btn btn-ghost" type="button" onClick={() => setStep('choose')}>Back</button>
                <button className="btn btn-login" type="submit" disabled={busy}>{busy ? 'Creating…' : 'Create free account'}</button>
              </div>
            </form>
          ) : null}

          {step === 'done' && account ? (
            <div className="onboard-done">
              <h2>{account.businessName} is ready.</h2>
              <p>The free trial runs until {new Date(account.trialEndsAt).toLocaleDateString()}.</p>
              <dl>
                <div><dt>Tenant ID</dt><dd>{account.tenantId}</dd></div>
                <div><dt>Username</dt><dd>{account.adminUsername}</dd></div>
                {account.email ? <div><dt>Email</dt><dd>{account.email}</dd></div> : null}
                {account.phone ? <div><dt>Phone</dt><dd>{account.phone}</dd></div> : null}
              </dl>
              <a className="btn btn-login" href={LOGIN_URL}>Log in to BYZNOVA</a>
            </div>
          ) : null}
          <div id="recaptcha" />
        </section>
      </main>
      <SiteFooter />
    </div>
  );
}
