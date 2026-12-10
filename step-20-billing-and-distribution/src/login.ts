/**
 * Minimal HTML sign-in and consent pages for Better Auth's OAuth flow.
 *
 * Better Auth's mcp() plugin redirects unauthenticated OAuth requests to
 * loginPage ("/login") and consent requests to consentPage ("/consent").
 * These pages post credentials to Better Auth's API endpoints; they are not
 * handled by Better Auth itself — the Worker must serve them.
 *
 * Security hardening:
 * - Clickjacking defense with X-Frame-Options: DENY and CSP frame-ancestors: 'none'.
 * - Open redirect mitigation: Validates target URLs before setting window.location.href.
 * - XSS defense: Escapes HTML in rendered fields and prevents script tag breakouts in inline scripts.
 */

/** HTML wrapper used by both pages with standard security headers. */
function page(title: string, body: string): Response {
  return new Response(
    `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title} — Stockroom</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: system-ui, -apple-system, sans-serif;
      background: #f5f5f5;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      padding: 1rem;
    }
    .card {
      background: #fff;
      border-radius: 12px;
      box-shadow: 0 2px 16px rgba(0,0,0,.08);
      padding: 2.5rem 2rem;
      width: 100%;
      max-width: 380px;
    }
    h1 { font-size: 1.3rem; margin-bottom: 1.5rem; color: #111; }
    label { display: block; font-size: .875rem; color: #444; margin-bottom: .25rem; }
    input {
      display: block;
      width: 100%;
      padding: .6rem .75rem;
      font-size: 1rem;
      border: 1px solid #ddd;
      border-radius: 8px;
      margin-bottom: 1rem;
    }
    input:focus { outline: 2px solid #2563eb; border-color: #2563eb; }
    button {
      width: 100%;
      padding: .7rem;
      background: #2563eb;
      color: #fff;
      font-size: 1rem;
      border: none;
      border-radius: 8px;
      cursor: pointer;
      margin-bottom: .75rem;
    }
    button:hover { background: #1d4ed8; }
    button.secondary { background: #e5e7eb; color: #111; }
    button.secondary:hover { background: #d1d5db; }
    .switch { font-size: .875rem; color: #555; text-align: center; }
    .switch a { color: #2563eb; text-decoration: none; }
    .error { color: #dc2626; font-size: .875rem; margin-bottom: 1rem; }
    .info { color: #555; font-size: .875rem; margin-bottom: 1.25rem; }
  </style>
</head>
<body>
  <div class="card">
    ${body}
  </div>
</body>
</html>`,
    {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "X-Frame-Options": "DENY",
        "Content-Security-Policy": "frame-ancestors 'none'; default-src 'self'; style-src 'unsafe-inline' 'self'; script-src 'unsafe-inline' 'self'",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "strict-origin-when-cross-origin",
      },
    }
  );
}

/**
 * Returns the query string from the current URL to forward through form
 * submissions, so the OAuth state params (code_challenge, client_id, etc.)
 * survive the sign-in / sign-up round-trip back to /api/auth/oauth2/authorize.
 */
function forwardParams(url: URL): string {
  const params = url.searchParams.toString();
  return params ? `?${params}` : "";
}

/** GET /login — sign-in form with an inline sign-up toggle. */
export function loginPage(url: URL): Response {
  const fwd = forwardParams(url);
  // Sanitize JSON embedding to prevent <script> breakout attacks
  const safeFwd = JSON.stringify(fwd).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");

  return page(
    "Sign in",
    `<h1>🏬 Sign in to Stockroom</h1>

    <!-- Error / message banner injected by JS after a failed API call -->
    <div id="msg" class="error" style="display:none"></div>

    <div id="signin-form">
      <label for="email">Email</label>
      <input id="email" type="email" autocomplete="email" placeholder="you@example.com" required />

      <label for="password">Password</label>
      <input id="password" type="password" autocomplete="current-password" placeholder="••••••••" required />

      <button type="button" onclick="signIn()">Sign in</button>
      <div class="switch" style="margin-bottom:0.75rem"><a href="#" onclick="showForm('sso', event)">Sign in with Company SSO</a></div>
      <div class="switch">No account? <a href="#" onclick="showForm('signup', event)">Sign up</a></div>
    </div>

    <div id="sso-form" style="display:none">
      <label for="sso-email">Work Email or Domain</label>
      <input id="sso-email" type="text" autocomplete="email" placeholder="you@company.com" required />

      <button type="button" onclick="signInSSO()">Continue with SSO</button>
      <div class="switch">Back to <a href="#" onclick="showForm('signin', event)">Email Sign in</a></div>
    </div>

    <div id="signup-form" style="display:none">
      <label for="name">Name</label>
      <input id="name" type="text" autocomplete="name" placeholder="Your name" required />

      <label for="email2">Email</label>
      <input id="email2" type="email" autocomplete="email" placeholder="you@example.com" required />

      <label for="password2">Password</label>
      <input id="password2" type="password" autocomplete="new-password" placeholder="At least 8 characters" required />

      <button type="button" onclick="signUp()">Create account</button>
      <div class="switch">Already have an account? <a href="#" onclick="showForm('signin', event)">Sign in</a></div>
    </div>

  <script>
    const FWD = ${safeFwd};

    function safeRedirect(target) {
      if (!target || typeof target !== 'string') return false;
      try {
        const parsed = new URL(target, window.location.origin);
        // Only allow same-origin relative URLs without protocol-relative (//) bypasses
        if (parsed.origin === window.location.origin && !target.startsWith('//')) {
          window.location.href = parsed.pathname + parsed.search + parsed.hash;
          return true;
        }
      } catch {}
      return false;
    }

    function safeOAuthRedirect(target) {
      if (!target || typeof target !== 'string') return false;
      try {
        const parsed = new URL(target, window.location.origin);
        if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'))) {
          window.location.href = parsed.href;
          return true;
        }
        if (parsed.origin === window.location.origin && !target.startsWith('//')) {
          window.location.href = parsed.pathname + parsed.search + parsed.hash;
          return true;
        }
      } catch {}
      return false;
    }

    function showForm(id, e) {
      if (e) e.preventDefault();
      document.getElementById('signin-form').style.display = id === 'signin' ? '' : 'none';
      document.getElementById('sso-form').style.display = id === 'sso' ? '' : 'none';
      document.getElementById('signup-form').style.display = id === 'signup' ? '' : 'none';
      document.getElementById('msg').style.display = 'none';
    }

    function err(msg) {
      const el = document.getElementById('msg');
      el.textContent = msg;
      el.style.display = '';
    }

    async function signInSSO() {
      const email = document.getElementById('sso-email').value.trim();
      if (!email) { err('Please enter your work email or company domain.'); return; }
      try {
        const r = await fetch('/api/auth/sign-in/sso', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, callbackURL: '/api/auth/oauth2/authorize' + FWD }),
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) { err(data.message || data.error || 'SSO sign-in failed. Please verify your company domain.'); return; }
        if (data.url && safeOAuthRedirect(data.url)) return;
        window.location.href = '/api/auth/oauth2/authorize' + FWD;
      } catch (e) {
        err('Network error during SSO request.');
      }
    }

    async function signIn() {
      const email = document.getElementById('email').value.trim();
      const password = document.getElementById('password').value;
      if (!email || !password) { err('Please fill in both fields.'); return; }
      const r = await fetch('/api/auth/sign-in/email', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, callbackURL: '/api/auth/oauth2/authorize' + FWD }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) { err(data.message || data.error || 'Sign-in failed. Check your email and password.'); return; }
      if (data.url && safeRedirect(data.url)) return;
      window.location.href = '/api/auth/oauth2/authorize' + FWD;
    }

    async function signUp() {
      const name = document.getElementById('name').value.trim();
      const email = document.getElementById('email2').value.trim();
      const password = document.getElementById('password2').value;
      if (!name || !email || !password) { err('Please fill in all fields.'); return; }
      if (password.length < 8) { err('Password must be at least 8 characters.'); return; }
      const r = await fetch('/api/auth/sign-up/email', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, email, password, callbackURL: '/api/auth/oauth2/authorize' + FWD }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) { err(data.message || data.error || 'Sign-up failed. The email may already be in use.'); return; }
      if (data.url && safeRedirect(data.url)) return;
      window.location.href = '/api/auth/oauth2/authorize' + FWD;
    }
  <\/script>`
  );
}

/** GET /select-company — post-login company picker when a user belongs to multiple organizations. */
export function selectCompanyPage(url: URL): Response {
  const fwd = forwardParams(url);
  const safeFwd = JSON.stringify(fwd).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");

  return page(
    "Select Company",
    `<h1>🏬 Choose a company</h1>
    <p class="info">Pick the company this connection will access. To work in a different company later, reconnect.</p>
    <div id="org-msg" class="error" style="display:none"></div>
    <div id="org-list" class="info">Loading your companies…</div>

  <script>
    const FWD = ${safeFwd};

    function safeOAuthRedirect(target) {
      if (!target || typeof target !== 'string') return false;
      try {
        const parsed = new URL(target, window.location.origin);
        if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'))) {
          window.location.href = parsed.href;
          return true;
        }
        if (parsed.origin === window.location.origin && !target.startsWith('//')) {
          window.location.href = parsed.pathname + parsed.search + parsed.hash;
          return true;
        }
      } catch {}
      return false;
    }

    function showErr(msg) {
      const el = document.getElementById('org-msg');
      el.textContent = msg;
      el.style.display = '';
    }

    async function chooseCompany(organizationId, btn) {
      const originalLabel = btn.textContent;
      const buttons = document.querySelectorAll('#org-list button');
      buttons.forEach((b) => { b.disabled = true; });
      btn.textContent = 'Selecting…';
      document.getElementById('org-msg').style.display = 'none';
      try {
        const setRes = await fetch('/api/auth/organization/set-active', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ organizationId }),
        });
        if (!setRes.ok) {
          const setErr = await setRes.json().catch(() => ({}));
          showErr(setErr.message || setErr.error || ('Could not select company (' + setRes.status + ').'));
          buttons.forEach((b) => { b.disabled = false; });
          btn.textContent = originalLabel;
          return;
        }
        const oauthQuery = window.location.search.slice(1);
        if (!oauthQuery) {
          showErr('Missing OAuth authorization state. Please restart sign-in from your MCP client.');
          buttons.forEach((b) => { b.disabled = false; });
          btn.textContent = originalLabel;
          return;
        }
        const contRes = await fetch('/api/auth/oauth2/continue', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ postLogin: true, oauth_query: oauthQuery }),
        });
        const data = await contRes.json().catch(() => ({}));
        const target = data.redirectURI || data.url;
        if (!contRes.ok || !target) {
          showErr(data.error_description || data.message || data.error || ('Could not continue authorization (' + contRes.status + ').'));
          buttons.forEach((b) => { b.disabled = false; });
          btn.textContent = originalLabel;
          return;
        }
        if (safeOAuthRedirect(target)) return;
        showErr('Invalid redirect target returned by authorization server.');
        buttons.forEach((b) => { b.disabled = false; });
        btn.textContent = originalLabel;
      } catch {
        showErr('Network error while selecting company.');
        buttons.forEach((b) => { b.disabled = false; });
        btn.textContent = originalLabel;
      }
    }

    (async function loadCompanies() {
      const container = document.getElementById('org-list');
      try {
        const res = await fetch('/api/auth/organization/list', {
          credentials: 'same-origin',
        });
        if (!res.ok) {
          showErr('Failed to load companies (' + res.status + ').');
          container.textContent = '';
          return;
        }
        const orgs = await res.json();
        container.textContent = '';
        if (!Array.isArray(orgs) || orgs.length === 0) {
          showErr('You do not belong to any company.');
          return;
        }
        for (const org of orgs) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.textContent = org.name || org.slug || org.id;
          btn.onclick = () => chooseCompany(org.id, btn);
          container.appendChild(btn);
        }
      } catch {
        showErr('Network error loading companies.');
      }
    })();
  <\/script>`
  );
}

/** GET /consent — OAuth consent page. Better Auth may redirect here before issuing a code. */
export function consentPage(url: URL): Response {
  const clientId = url.searchParams.get("client_id") ?? "unknown client";
  const scope = url.searchParams.get("scope") ?? "openid email profile";

  return page(
    "Authorize",
    `<h1>🏬 Authorize access</h1>
    <p class="info"><strong>${escapeHtml(clientId)}</strong> is requesting access to your Stockroom account with the following scopes:</p>
    <p class="info" style="font-family:monospace;background:#f3f4f6;padding:.5rem .75rem;border-radius:6px">${escapeHtml(scope)}</p>

    <div id="consent-msg" class="error" style="display:none"></div>
    <button type="button" id="allow-btn" onclick="allow()">Allow access</button>
    <button type="button" class="secondary" id="deny-btn" onclick="deny()">Deny</button>

  <script>
    function safeOAuthRedirect(target) {
      if (!target || typeof target !== 'string') return false;
      try {
        const parsed = new URL(target, window.location.origin);
        // Only allow valid https scheme or localhost/127.0.0.1 for local dev, or same-origin paths
        if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'))) {
          window.location.href = parsed.href;
          return true;
        }
        if (parsed.origin === window.location.origin && !target.startsWith('//')) {
          window.location.href = parsed.pathname + parsed.search + parsed.hash;
          return true;
        }
      } catch {}
      return false;
    }

    function consentErr(msg) {
      const el = document.getElementById('consent-msg');
      el.textContent = msg;
      el.style.display = '';
    }

    async function allow() {
      const allowBtn = document.getElementById('allow-btn');
      const denyBtn = document.getElementById('deny-btn');
      allowBtn.disabled = true;
      allowBtn.textContent = 'Authorizing…';
      denyBtn.disabled = true;
      try {
        const r = await fetch('/api/auth/oauth2/consent', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ accept: true, oauth_query: window.location.search.slice(1) }),
        });
        const data = await r.json().catch(() => ({}));
        const target = data.url || data.redirectURI;
        if (r.ok && target && safeOAuthRedirect(target)) return;
        consentErr(data.error_description || data.message || data.error || ('Authorization failed (' + r.status + '). Please try again.'));
        allowBtn.disabled = false;
        allowBtn.textContent = 'Allow access';
        denyBtn.disabled = false;
      } catch (e) {
        consentErr('Network error. Please try again.');
        allowBtn.disabled = false;
        allowBtn.textContent = 'Allow access';
        denyBtn.disabled = false;
      }
    }

    async function deny() {
      try {
        const r = await fetch('/api/auth/oauth2/consent', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ accept: false, oauth_query: window.location.search.slice(1) }),
        });
        const data = await r.json().catch(() => ({}));
        const target = data.url || data.redirectURI;
        if (target && safeOAuthRedirect(target)) return;
      } catch {}
      window.location.href = '/';
    }
  <\/script>`
  );
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
