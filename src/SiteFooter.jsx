import { LOGIN_URL } from './config';

export default function SiteFooter() {
  return (
    <footer className="foot">
      <img src="/byznova-logo.png" alt="BYZNOVA" />
      <p>BYZNOVA POS for retail, wholesale, and warehouse teams.</p>
      <span className="foot-links">
        <a href="/privacy">Privacy</a>
        <a href="/terms">Terms</a>
        <a href="/delete">Delete account</a>
        <a href="/start">Start free</a>
        <a href={LOGIN_URL}>Log in</a>
      </span>
    </footer>
  );
}
