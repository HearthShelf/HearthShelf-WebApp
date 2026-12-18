/**
 * The OAuth authorize + consent surface (the "default handler").
 *
 * This is what makes one-click setup possible. An MCP client (Claude, etc.)
 * discovers this Worker's metadata, registers itself dynamically, and sends the
 * user here. We:
 *
 *   1. Parse the authorization request (OAuthProvider does the OAuth 2.1 work).
 *   2. Bounce the user to the SPA to sign in - the identity they already
 *      have. The SPA posts the session token back to /callback.
 *   3. Show a consent screen naming the client and the exact (read-only) access.
 *   4. On approval, exchange the session for a connection credential from the
 *      control plane and seal it into the grant's encrypted props.
 *
 * The user never types a token or edits a config file. That is the entire
 * product requirement for "1-click setup for Claude".
 *
 * SECURITY NOTE: the consent screen is not decoration. An MCP client name is
 * attacker-controllable via dynamic registration, so we render it as TEXT
 * (escaped), never as markup, and we always show the real redirect host so a
 * user can spot a client that is not the one they think it is.
 */
import { Hono } from 'hono'
import type { AuthRequest } from '@cloudflare/workers-oauth-provider'
import type { Env, McpProps } from './types'
import { verifyIdentity, AuthError } from './lib/identity'
import { createConnection, CpAuthError } from './lib/controlPlane'

export const authorizeApp = new Hono<{ Bindings: Env }>()

/** Escape text for safe interpolation into HTML. */
function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Server-side state for the sign-in bounce and the consent screen.
 *
 * The parsed AuthRequest is stored here at /authorize and only its random id
 * travels through the SPA, so nobody can hand /callback or /approve an
 * authorization request (client id, redirect URI, scopes) that did not come
 * through OAuthProvider's own parsing. The consent screen likewise carries a
 * one-time consent id instead of the user's session token, so /approve can only
 * complete a grant the user actually saw, and the token never sits in HTML.
 * Prefixed keys share OAUTH_KV with the OAuth library without colliding.
 */
const AUTHREQ_PREFIX = 'hs-authreq:'
const CONSENT_PREFIX = 'hs-consent:'
const AUTHREQ_TTL_S = 900
const CONSENT_TTL_S = 600

interface ConsentRecord {
  reqId: string
  sessionToken: string
}

async function saveAuthRequest(env: Env, req: AuthRequest): Promise<string> {
  const id = crypto.randomUUID()
  await env.OAUTH_KV.put(AUTHREQ_PREFIX + id, JSON.stringify(req), { expirationTtl: AUTHREQ_TTL_S })
  return id
}

async function loadAuthRequest(env: Env, id: string): Promise<AuthRequest | null> {
  if (!/^[0-9a-f-]{36}$/.test(id)) return null
  const raw = await env.OAUTH_KV.get(AUTHREQ_PREFIX + id)
  return raw ? (JSON.parse(raw) as AuthRequest) : null
}

/** Pages served here must never be framed (clickjacking the Connect button). */
function noFrame(c: { header: (k: string, v: string) => void }): void {
  c.header('X-Frame-Options', 'DENY')
  c.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
  c.header('Referrer-Policy', 'no-referrer')
  c.header('Cache-Control', 'no-store')
}

/**
 * GET /authorize - entry point for the MCP client's OAuth flow.
 *
 * We do not have a session here (this is a fresh browser hop from the MCP
 * client), so we hand off to the SPA's connect page, which signs the user in and
 * POSTs the session token back to /callback.
 */
authorizeApp.get('/authorize', async (c) => {
  let authReq: AuthRequest
  try {
    authReq = await c.env.OAUTH_PROVIDER.parseAuthRequest(c.req.raw)
  } catch (err) {
    const message = (err as Error).message
    // The AI app is holding a registration this server no longer has (deleted
    // or expired). It will not re-register on its own, so tell the person how
    // to start fresh instead of showing a bare error code.
    if (/invalid client_id/i.test(message)) {
      return c.text(
        'This AI app is using an old HearthShelf connection that no longer exists.\n\n' +
          'To fix it, remove the HearthShelf connector in the app, then add it again ' +
          'with the address https://mcp.hearthshelf.com/mcp and sign in.',
        400,
      )
    }
    return c.text(`invalid_request: ${message}`, 400)
  }

  const client = await c.env.OAUTH_PROVIDER.lookupClient(authReq.clientId)
  if (!client) return c.text('invalid_client', 400)

  // Hand off to the SPA for sign-in. It returns the user here with a
  // session token. `mcp_state` is the id of the stored OAuth request.
  const reqId = await saveAuthRequest(c.env, authReq)
  const handoff = new URL('/connect-ai', c.env.APP_ORIGIN)
  handoff.searchParams.set('mcp_state', reqId)
  handoff.searchParams.set('mcp_callback', `${c.env.MCP_ISSUER}/callback`)
  handoff.searchParams.set('client_name', client.clientName || 'An AI client')
  return c.redirect(handoff.toString(), 302)
})

/**
 * POST /callback - the SPA posts the signed-in user's session token here.
 * Renders the consent screen. No grant exists yet; approval happens next.
 */
authorizeApp.post('/callback', async (c) => {
  const form = await c.req.formData()
  const reqId = String(form.get('mcp_state') ?? '')
  const sessionToken = String(form.get('session_token') ?? '')
  if (!reqId || !sessionToken) return c.text('missing_state_or_token', 400)

  const authReq = await loadAuthRequest(c.env, reqId)
  if (!authReq) return c.text('This connection request expired. Start again from your AI client.', 400)

  let identity
  try {
    identity = await verifyIdentity(c.env, sessionToken)
  } catch (err) {
    if (err instanceof AuthError) return c.text('unauthorized', 401)
    throw err
  }
  if (!identity.emailVerified) {
    return c.text('email_not_verified', 403)
  }

  const client = await c.env.OAUTH_PROVIDER.lookupClient(authReq.clientId)
  const clientName = client?.clientName || 'An AI client'
  const redirectHost = (() => {
    try {
      return new URL(authReq.redirectUri).host
    } catch {
      return authReq.redirectUri
    }
  })()

  const consentId = crypto.randomUUID()
  const record: ConsentRecord = { reqId, sessionToken }
  await c.env.OAUTH_KV.put(CONSENT_PREFIX + consentId, JSON.stringify(record), {
    expirationTtl: CONSENT_TTL_S,
  })

  noFrame(c)
  return c.html(
    consentPage({
      clientName,
      redirectHost,
      email: identity.email,
      consentId,
    }),
  )
})

/**
 * POST /approve - the user pressed Connect. Seal the identity into the grant.
 */
authorizeApp.post('/approve', async (c) => {
  // The Connect button is a same-origin form. Browsers that send Fetch
  // Metadata tell us when a POST came from anywhere else; refuse those.
  const site = c.req.header('Sec-Fetch-Site')
  if (site && site !== 'same-origin') return c.text('forbidden', 403)

  const form = await c.req.formData()
  const consentId = String(form.get('consent_id') ?? '')
  if (!/^[0-9a-f-]{36}$/.test(consentId)) return c.text('missing_consent', 400)

  // One-time: read and drop, so a consent page can only ever approve once.
  const key = CONSENT_PREFIX + consentId
  const raw = await c.env.OAUTH_KV.get(key)
  if (!raw) return c.text('This connection request expired. Start again from your AI client.', 400)
  await c.env.OAUTH_KV.delete(key)
  const { reqId, sessionToken } = JSON.parse(raw) as ConsentRecord

  const authReq = await loadAuthRequest(c.env, reqId)
  if (!authReq) return c.text('This connection request expired. Start again from your AI client.', 400)
  await c.env.OAUTH_KV.delete(AUTHREQ_PREFIX + reqId)

  // Re-verify: the session may have ended while the consent page was open.
  let identity
  try {
    identity = await verifyIdentity(c.env, sessionToken)
  } catch (err) {
    if (err instanceof AuthError) return c.text('unauthorized', 401)
    throw err
  }
  if (!identity.emailVerified) return c.text('email_not_verified', 403)

  const clientName = (await c.env.OAUTH_PROVIDER.lookupClient(authReq.clientId))?.clientName ?? null

  // The session token goes no further than this request. The grant carries the
  // connection's own credential, which outlives the session.
  let connection
  try {
    connection = await createConnection(c.env, sessionToken, clientName)
  } catch (err) {
    if (err instanceof CpAuthError) return c.text('unauthorized', 401)
    return c.text('Could not reach HearthShelf. Please try connecting again.', 502)
  }

  const props: McpProps = {
    userId: identity.userId,
    email: identity.email,
    username: identity.username,
    connectionId: connection.id,
    cpToken: connection.token,
  }

  const { redirectTo } = await c.env.OAUTH_PROVIDER.completeAuthorization({
    request: authReq,
    userId: identity.userId,
    metadata: {
      connectedAt: Date.now(),
      clientName,
      connectionId: connection.id,
    },
    // Read-only surface: one scope, no write scope exists to request.
    scope: ['library:read'],
    props,
  })

  return c.redirect(redirectTo, 302)
})

/** The consent screen. Plain, self-contained HTML - no external assets (CSP). */
function consentPage(v: {
  clientName: string
  redirectHost: string
  email: string
  consentId: string
}): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect to HearthShelf</title>
<style>
  :root { color-scheme: light dark; }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center;
    font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
    background: #faf7f2; color: #2b2724; padding: 1.5rem;
  }
  @media (prefers-color-scheme: dark) {
    body { background: #1a1715; color: #ece7e1; }
    .card { background: #241f1c !important; border-color: #3a322d !important; }
    .row { background: #1f1b19 !important; }
  }
  .card {
    background: #fff; border: 1px solid #e6ddd2; border-radius: 1rem;
    padding: 2rem; max-width: 26rem; width: 100%;
    box-shadow: 0 4px 24px rgb(0 0 0 / 0.06);
  }
  h1 { font-size: 1.25rem; margin: 0 0 .5rem; }
  p { line-height: 1.55; margin: 0 0 1rem; font-size: .95rem; }
  .row {
    background: #f7f3ee; border-radius: .6rem; padding: .75rem .9rem;
    font-size: .85rem; margin-bottom: 1rem;
  }
  .row b { font-weight: 600; }
  ul { margin: 0 0 1.25rem; padding-left: 1.1rem; font-size: .9rem; line-height: 1.7; }
  .muted { color: #7a6f66; font-size: .8rem; }
  button {
    width: 100%; padding: .8rem; border: 0; border-radius: .6rem;
    background: #e0654a; color: #fff; font-size: 1rem; font-weight: 600;
    cursor: pointer;
  }
  button:hover { background: #cf5a41; }
</style>
</head>
<body>
  <div class="card">
    <h1>Connect ${esc(v.clientName)} to HearthShelf?</h1>
    <p><b>${esc(v.clientName)}</b> wants to read your HearthShelf library so it can
    answer questions about your books.</p>

    <div class="row">
      Signed in as <b>${esc(v.email)}</b><br>
      <span class="muted">Returns to ${esc(v.redirectHost)}</span>
    </div>

    <p><b>It will be able to:</b></p>
    <ul>
      <li>See your libraries and search your books</li>
      <li>See what you have read, finished and rated</li>
      <li>See your recommendations and listening stats</li>
    </ul>
    <p class="muted">Read-only. It cannot change, delete or upload anything, and
    it cannot play audio or see your password.</p>

    <form method="POST" action="/approve">
      <input type="hidden" name="consent_id" value="${esc(v.consentId)}">
      <button type="submit">Connect</button>
    </form>
  </div>
</body>
</html>`
}
