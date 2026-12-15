import { useEffect } from 'react';
import { LOGIN_URL, SUPPORT_EMAIL } from './config';
import SiteFooter from './SiteFooter';

const PAGES = {
  privacy: {
    title: 'Privacy Policy',
    documentTitle: 'Privacy Policy — BYZNOVA'
  },
  terms: {
    title: 'Terms and Conditions',
    documentTitle: 'Terms and Conditions — BYZNOVA'
  },
  delete: {
    title: 'Delete your account',
    documentTitle: 'Delete your account — BYZNOVA'
  }
};

export default function LegalPage({ kind = 'privacy' }) {
  const page = PAGES[kind] || PAGES.privacy;

  useEffect(() => {
    const previous = document.title;
    document.title = page.documentTitle;
    return () => { document.title = previous; };
  }, [page.documentTitle]);

  return (
    <div className="site legal">
      <header className="nav">
        <a className="brand" href="/">
          <img src="/byznova-logo.png" alt="BYZNOVA" />
        </a>
        <nav className="nav-links">
          <a href="/">Home</a>
          <a className="start-free" href="/start">Start free</a>
          <a className="login" href={LOGIN_URL}>Log in</a>
        </nav>
      </header>
      <main className="legal-main">
        <article className="legal-card">
          <p className="eyebrow">BYZNOVA</p>
          <h1>{page.title}</h1>
          <p className="legal-updated">Last updated: 15 December 2026</p>
          {kind === 'privacy' ? <PrivacyBody /> : null}
          {kind === 'terms' ? <TermsBody /> : null}
          {kind === 'delete' ? <DeleteBody /> : null}
        </article>
      </main>
      <SiteFooter />
    </div>
  );
}

function MailLink() {
  return <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>;
}

function PrivacyBody() {
  return (
    <>
      <p>
        This policy explains how Prynova Technologies (“BYZNOVA”, “we”, “us”) handles information when you use the BYZNOVA point-of-sale website, Android app, and related services.
      </p>

      <h2>Who this is for</h2>
      <p>
        BYZNOVA is a business POS. A shop creates a tenant (business account). Staff then sign in with a username and PIN. The shop is the controller of its own sales, stock, customer, and staff records. We process that data to run the service.
      </p>

      <h2>Information we collect</h2>
      <ul>
        <li>Account details: business name, tenant ID, admin name, username, phone number, and email if you give them during signup or support.</li>
        <li>Sign-in: a PIN you choose (stored in a form that is not readable as the original PIN), and a session token on the device after login.</li>
        <li>Signup verification: if you start a free account with a phone number or Google, Firebase Auth confirms that you control that phone or Google account.</li>
        <li>Shop records you enter: products, stock, sales, receipts, customers, suppliers, transfers, approvals, and similar operational data.</li>
        <li>Device and log data needed to keep the service up: app version, tenant ID, approximate time of requests, and error reports. We do not use the camera, contacts, or location unless a shop later uses a feature that needs them.</li>
        <li>Payments: if a shop pays for a subscription or takes a customer payment through a connected gateway, that provider processes the card or mobile-money details. We keep the status of the payment, not the full card number.</li>
      </ul>

      <h2>How we use it</h2>
      <ul>
        <li>To create and run the till, stock, and reports for the shop that owns the data.</li>
        <li>To authenticate staff, protect accounts, and recover access when an admin asks.</li>
        <li>To provide support, fix faults, and improve reliability.</li>
        <li>To bill subscriptions and send service notices.</li>
      </ul>
      <p>We do not sell personal information. We do not use shop customer lists for advertising.</p>

      <h2>Who can see it</h2>
      <p>
        Staff only see the branches and menus their admin assigns. Hosting, database, and authentication providers process data on our instructions. Payment providers process payments they are asked to take. We may disclose information if the law requires it.
      </p>

      <h2>Where it is stored</h2>
      <p>
        The live POS and databases are hosted in cloud infrastructure used by BYZNOVA. Firebase may store signup phone or Google identifiers. Shops in Ghana and elsewhere can use the service; data may be processed outside the country where the shop operates, with safeguards from those providers.
      </p>

      <h2>How long we keep it</h2>
      <p>
        We keep a tenant’s records while the account is active. If you ask us to delete a user or a whole business account, we follow the steps on the <a href="/delete">Delete account</a> page. Backup copies may remain for a short period, then they are removed. We may keep a minimal record of the deletion request, and invoices, where the law requires it.
      </p>

      <h2>Your choices</h2>
      <p>
        Shop admins can change or remove staff from Users in BYZNOVA. Anyone can ask us to correct or delete personal data we hold by emailing <MailLink />. Include the tenant ID and username. See also our <a href="/terms">Terms</a>.
      </p>

      <h2>Children</h2>
      <p>BYZNOVA is for businesses. It is not directed at children under 13, and we do not knowingly collect data from them.</p>

      <h2>Contact</h2>
      <p>
        Prynova Technologies · BYZNOVA · <MailLink />
      </p>
    </>
  );
}

function TermsBody() {
  return (
    <>
      <p>
        These terms govern use of BYZNOVA, including the website at this domain, the Android app, and the POS at pos.byznova.com. By creating a tenant, signing in, or using the till, you agree to them.
      </p>

      <h2>The service</h2>
      <p>
        BYZNOVA is software for retail, wholesale, and warehouse teams to sell, move stock, approve changes, and report. Features depend on the plan and the grants an admin assigns. We may add or change features, and we will try to keep the till available, but we do not promise uninterrupted access.
      </p>

      <h2>Accounts</h2>
      <ul>
        <li>Each business has a tenant ID. The first admin is responsible for staff, PINs, branches, and what those staff can see.</li>
        <li>Keep usernames and PINs private. Do not share an admin PIN.</li>
        <li>A free trial, where offered, lasts for the days shown at signup. After that, access follows the subscription on the account.</li>
        <li>You must give accurate business details and only use BYZNOVA for lawful trade.</li>
      </ul>

      <h2>Your data and the till</h2>
      <p>
        Sales, stock, customers, and similar records belong to the shop that entered them. You are responsible for prices, tax, receipts, and that you have the right to store customer details. Our <a href="/privacy">Privacy Policy</a> explains how we process that information.
      </p>

      <h2>Acceptable use</h2>
      <p>
        Do not probe, overload, or break into the service. Do not use it to hide stolen goods, process illegal payments, or impersonate another business. We may suspend a tenant that harms the service or other shops.
      </p>

      <h2>Fees</h2>
      <p>
        Paid plans are billed as shown in the product. Taxes may apply. Failed payment can pause the tenant. Refunds, if any, follow the plan you bought and applicable law.
      </p>

      <h2>The Android app</h2>
      <p>
        The Play Store listing for package <code>com.ptsales.ptsales</code> is the BYZNOVA Android app. It talks to your BYZNOVA tenant over the internet. You need a supported Android version and a working connection for live sales.
      </p>

      <h2>Liability</h2>
      <p>
        BYZNOVA is provided as a tool. We are not liable for lost sales, stock differences, or business decisions made from the reports. To the extent Ghana law allows, our total liability for a claim is limited to the subscription fees you paid us for the three months before the claim. Nothing here limits liability that cannot be limited by law.
      </p>

      <h2>Ending use</h2>
      <p>
        You can stop using BYZNOVA at any time. Admins can remove staff. To delete a user or a whole business account, follow <a href="/delete">Delete your account</a>. We may close an account that stays unused after a subscription ends, after notice where we have a way to reach you.
      </p>

      <h2>Changes and law</h2>
      <p>
        We may update these terms. The date at the top will change. Continued use after that date means you accept the new terms. Ghana law governs these terms. If a court finds one clause unenforceable, the rest still apply.
      </p>

      <h2>Contact</h2>
      <p>
        Questions: <MailLink />
      </p>
    </>
  );
}

function DeleteBody() {
  return (
    <>
      <p>
        You can have a BYZNOVA login, or a whole business account, deleted. Staff ask their shop admin. Shop owners and anyone without an admin can ask us. There is no fee.
      </p>

      <h2>Delete a staff login</h2>
      <ol>
        <li>Tell your shop admin the username you want removed, and that you want the account deleted.</li>
        <li>The admin signs in at <a href={LOGIN_URL}>{LOGIN_URL.replace('https://', '')}</a>.</li>
        <li>They open <strong>Users</strong>, find that person, and choose <strong>Remove</strong>. They will be asked for a remark.</li>
        <li>That login can no longer sign in. The username is taken off the live staff list.</li>
      </ol>
      <p>
        If your admin is unavailable, email <MailLink /> from a number or address we can match to the tenant. Include:
      </p>
      <ul>
        <li>Tenant ID (the shop id used at login)</li>
        <li>Username to delete</li>
        <li>Your name and a phone or email we can use to confirm it is you</li>
        <li>The words “delete my BYZNOVA account”</li>
      </ul>

      <h2>Delete a whole business account</h2>
      <p>
        If you created the shop (the first admin), email <MailLink /> and ask us to delete the tenant. Include the tenant ID, admin username, and the phone or Google account used at signup. We will confirm with you before we remove the business.
      </p>

      <h2>What we delete</h2>
      <p>
        For a staff login we remove that user so they cannot sign in, and we drop their grants. Sales and stock they already posted stay with the shop, because those records belong to the business.
      </p>
      <p>
        For a whole tenant we delete the business account and the operational data stored for it, including products, sales, customers, and staff logins. We aim to finish this within 30 days of confirming the request. Backups may take a little longer to expire.
      </p>

      <h2>What we may keep</h2>
      <p>
        We may keep a short record of the deletion request, and billing records where tax or accounting law requires it. We do not keep your PIN.
      </p>

      <h2>How long it takes</h2>
      <p>
        An admin removal is immediate once they confirm it. Support requests are reviewed as soon as we can verify the tenant. After verification we complete deletion within 30 days.
      </p>
    </>
  );
}
