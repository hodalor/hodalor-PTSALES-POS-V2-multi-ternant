import { useEffect, useState } from 'react';
import { GoogleAuthProvider, RecaptchaVerifier, signInWithPhoneNumber, signInWithPopup } from 'firebase/auth';
import { firebaseAuth } from './firebase';
import { API_URL, LOGIN_URL } from './config';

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
  const [notice, setNotice] = useState('');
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
      setNotice('');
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
    setNotice('');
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
        idToken: phone ? googleIdToken : ''
      };
      setIdentity(next);
      if (next.adminName) setField('adminName', next.adminName);
      if (!phone) {
        setNotice('Google did not share a phone number. Verify the mobile number so we can follow up.');
        setStep('phone');
        return;
      }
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
      if (response.status === 422 && data.code === 'phone_required') {
        setNotice(data.error || 'Verify your phone number to continue.');
        setStep('phone');
        return;
      }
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
          <p className="lede">
            Verify a phone number, name the business, and choose the tenant ID, username, and PIN you will use at the till.
          </p>

          {error ? <p className="onboard-alert">{error}</p> : null}
          {notice ? <p className="onboard-note">{notice}</p> : null}

          {step === 'choose' ? (
            <div className="onboard-choices">
              <button className="btn btn-login" type="button" onClick={() => { setError(''); setStep('phone'); }}>
                Verify phone number
              </button>
              <button className="btn btn-ghost" type="button" disabled={busy} onClick={continueWithGoogle}>
                {busy ? 'Opening Google…' : 'Continue with Google'}
              </button>
              <p className="onboard-help">Phone verification comes first. Google sign-in still needs a phone number for follow-up.</p>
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
                />
              </label>
              <p className="onboard-help">A number starting with 0 is read as Ghana. Example: 0241234567 becomes +233241234567.</p>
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
                />
              </label>
              <p className="onboard-help">Sent to {phoneInput}.</p>
              <div className="onboard-actions">
                <button className="btn btn-ghost" type="button" onClick={() => setStep('phone')}>Change number</button>
                <button className="btn btn-login" type="submit" disabled={busy}>{busy ? 'Checking…' : 'Verify phone'}</button>
              </div>
            </form>
          ) : null}

          {step === 'details' ? (
            <form className="onboard-form" onSubmit={createAccount}>
              <p className="onboard-verified">
                {identity?.phone ? `Phone verified: ${identity.phone}` : 'Signed in'}
                {identity?.email ? ` · ${identity.email}` : ''}
              </p>
              <label>
                Business name
                <input value={form.businessName} onChange={(event) => setField('businessName', event.target.value)} placeholder="Ama Provisions" />
              </label>
              <label>
                Admin name
                <input value={form.adminName} onChange={(event) => setField('adminName', event.target.value)} placeholder="Ama Mensah" />
              </label>
              <label>
                Tenant ID
                <input
                  value={form.tenantId}
                  onChange={(event) => setField('tenantId', event.target.value.toLowerCase())}
                  placeholder={TENANT_EXAMPLE}
                  autoCapitalize="none"
                  spellCheck="false"
                />
              </label>
              <p className="onboard-help">Letters, numbers, and hyphens. Example: {TENANT_EXAMPLE}</p>
              <label>
                Admin username
                <input
                  value={form.adminUsername}
                  onChange={(event) => setField('adminUsername', event.target.value.replace(/\s/g, ''))}
                  placeholder={USERNAME_EXAMPLE}
                  autoCapitalize="none"
                  spellCheck="false"
                />
              </label>
              <p className="onboard-help">No spaces. Example: {USERNAME_EXAMPLE}</p>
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
                <div><dt>Phone</dt><dd>{account.phone}</dd></div>
              </dl>
              <p className="onboard-help">At login, enter the tenant ID, the username, and the PIN you just chose.</p>
              <a className="btn btn-login" href={LOGIN_URL}>Log in to BYZNOVA</a>
            </div>
          ) : null}
          <div id="recaptcha" />
        </section>
      </main>
    </div>
  );
}
