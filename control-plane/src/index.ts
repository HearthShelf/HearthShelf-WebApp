/**
 * HearthShelf control plane - Cloudflare Worker entry.
 *
 * Routes:
 *   GET  /.well-known/jwks.json   public signing keys (HS verifies grants)
 *   POST /pairing/start           HS server begins pairing (server-to-server)
 *   POST /pairing/redeem          user links a server (Clerk-authenticated)
 *   GET  /servers                 user's linked servers (Clerk)
 *   POST /servers/:id/grant       mint a short-TTL grant (Clerk)
 *   DELETE /servers/:id           unlink (Clerk)
 *   POST /account/delete          purge all data + delete Clerk identity (Clerk)
 *   POST /share                   create a book share link (auth)
 *   GET  /share/:id               resolve a share link (PUBLIC)
 *   /mcp/*                        AI assistant connections (routes/mcp.ts)
 *   GET  /health                  liveness
 *
 * See ../ARCHITECTURE.md for the trust model and why the control plane is never
 * in the data path.
 */
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import type { Env } from './types'
import { wellKnown } from './routes/well-known'
import { pairing } from './routes/pairing'
import { servers } from './routes/servers'
import { releases } from './routes/releases'
import { telemetry } from './routes/telemetry'
import { refreshLatestRelease, refreshLatestMobileRelease } from './lib/releases'
import { pruneTelemetry } from './lib/telemetry'
import { email } from './routes/email'
import { admin } from './routes/admin'
import { accounts } from './routes/accounts'
import { account } from './routes/account'
import { apps } from './routes/apps'
import { share } from './routes/share'
import { mcp } from './routes/mcp'
import { contacts } from './routes/contacts'
import { forwardLog } from './lib/logs'
import { AuthUnavailableError } from './lib/betterAuth'
import { isTransientD1Error, withD1Retry } from './lib/d1Retry'

const app = new Hono<{ Bindings: Env }>()

// Public, non-sensitive read-only endpoints (latest-release info, aggregate
// stats) are readable from ANY origin - the marketing site (hearthshelf.com) and
// docs render them, and they expose nothing that isn't already public. Applied
// before the pinned-origin gate below so these two paths get open CORS.
app.use('/releases/*', cors({ origin: '*', allowMethods: ['GET', 'OPTIONS'] }))
app.use('/stats/*', cors({ origin: '*', allowMethods: ['GET', 'OPTIONS'] }))
// Resolving a share link must work from ANY origin: the recipient is usually a
// stranger, and may be reading the link through their own self-hosted HearthShelf
// on a domain we have never heard of. GET only - creating and revoking a link
// still go through the pinned-origin gate below, since those need a session.
// Must stay ABOVE that gate; moving it below silently breaks sharing everywhere
// except app.hearthshelf.com. See routes/share.ts.
app.use('/share/*', cors({ origin: '*', allowMethods: ['GET', 'OPTIONS'] }))

// The SPA (app.hearthshelf.com) calls this API with the Clerk bearer token.
// Allow only the configured app origin(s); never reflect arbitrary origins.
// APP_ORIGINS is a comma-separated allowlist (prod + any preview/localhost);
// defaults to the production app. Server-to-server endpoints (pairing/start,
// invite-from-server, oidc-config) don't rely on CORS and are unaffected.
app.use('*', (c, next) => {
  const allowed = (c.env.APP_ORIGINS || 'https://app.hearthshelf.com')
    .split(',')
    .map((o) => o.trim().replace(/\/$/, ''))
    .filter(Boolean)
  return cors({
    origin: (origin) => (origin && allowed.includes(origin.replace(/\/$/, '')) ? origin : null),
    allowMethods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Authorization', 'Content-Type'],
    maxAge: 86400,
  })(c, next)
})

app.get('/health', (c) => c.json({ ok: true }))

app.route('/', wellKnown)
app.route('/', pairing)
app.route('/', servers)
app.route('/', email)
app.route('/', admin)
app.route('/', accounts)
app.route('/', account)
app.route('/', releases)
app.route('/', telemetry)
app.route('/', apps)
app.route('/', share)
app.route('/', mcp)
app.route('/', contacts)

app.notFound((c) => c.json({ error: 'not_found' }, 404))
app.onError((err, c) => {
  if (err instanceof AuthUnavailableError) {
    return c.json({ error: 'auth_unavailable', detail: 'sign-in service unavailable' }, 503)
  }
  // A database fault on Cloudflare's side that a retry usually clears (reads
  // already retried once in d1Retry). Not a bug here: answer "try again" and keep
  // it out of the error reports (HS-CONTROL-PLANE-1).
  if (isTransientD1Error(err)) {
    console.warn('[control-plane] transient database error:', err)
    return c.json({ error: 'temporarily_unavailable', detail: 'database busy, try again' }, 503)
  }
  console.error('[control-plane] error:', err)
  // Forward the CP's own unhandled errors to the central collector (best-effort).
  c.executionCtx?.waitUntil(
    forwardLog(c.env, {
      source: 'cp',
      severity: 'error',
      event: 'cp_unhandled_error',
      message: String(err).slice(0, 500),
      detail: { path: new URL(c.req.url).pathname, method: c.req.method },
    }),
  )
  // The detail goes to the log collector above, never to the caller.
  return c.json({ error: 'server_error' }, 500)
})

// Cron: refresh the cached "latest release" rows (box from GitHub Releases,
// mobile from the mobile repo's tags) on a schedule so update prompts stay
// current without any request having to pay for the GitHub round-trip. Trigger
// configured in wrangler.toml ([triggers] crons).
async function scheduled(_event: ScheduledController, rawEnv: Env, ctx: ExecutionContext) {
  const env = withD1Retry(rawEnv)
  ctx.waitUntil(refreshLatestRelease(env).then(() => undefined))
  ctx.waitUntil(refreshLatestMobileRelease(env).then(() => undefined))
  ctx.waitUntil(pruneTelemetry(env))
}

export default {
  fetch: (req: Request, env: Env, ctx: ExecutionContext) => app.fetch(req, withD1Retry(env), ctx),
  scheduled,
}
