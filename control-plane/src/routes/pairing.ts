/**
 * Pairing-code exchange - the "link a server" plumbing.
 *
 * Two halves:
 *  1. POST /pairing/start  (called by the HS SERVER during setup; no Clerk auth)
 *     The HS server announces its identity + public URL and a freshly generated
 *     server secret. We record a short-lived pairing code bound to that server
 *     and return the code (HS shows it to the admin) plus our issuer URL and
 *     JWKS URL so HS can pin our key immediately.
 *
 *  2. POST /pairing/redeem  (called by the SPA; Clerk-authenticated)
 *     The signed-in user submits the code. We verify it is live and one-time,
 *     upsert the server, and create the link between this Clerk identity and
 *     the server. From then on the user can mint grants for it.
 *
 * The server secret never leaves as plaintext after start: we hash it at rest.
 * HS keeps the plaintext and presents it when requesting grants later.
 */
import { Hono } from 'hono'
import type { Env } from '../types'
import { bearer } from '../lib/clerk'
import { verifyIdentity, AuthError } from '../lib/identity'
import {
  createPairing,
  getPairing,
  markPairingRedeemed,
  updatePairingPublicUrl,
  updateServerPublicUrl,
  getOwnerLinkForServer,
  getServer,
  upsertServer,
  sweepOrphanServers,
  createLink,
} from '../lib/db'
import { pairingCode, serverSecret, sha256Hex, timingSafeEqual, uuid, now } from '../lib/ids'
import { validatePublicUrl, probeServer } from '../lib/reachability'

export const pairing = new Hono<{ Bindings: Env }>()

// --- pre-flight reachability check -----------------------------------------

// Best-effort per-IP rate limit for the unauthenticated /reachability/check
// endpoint, which triggers an outbound fetch. This bucket lives in the isolate's
// memory, so it only dampens abuse from a single warm isolate - it is NOT a hard
// global limit (Workers run many isolates). It is enough to stop a trivial flood;
// upgrade to a CF rate-limit binding or a D1/KV counter if stronger guarantees
// are needed. The real SSRF control is validate-then-probe-origin below.
const RL_WINDOW_MS = 60_000
const RL_MAX = 20
const rlHits = new Map<string, { count: number; resetAt: number }>()

function rateLimited(ip: string): boolean {
  const t = now()
  const cur = rlHits.get(ip)
  if (!cur || cur.resetAt < t) {
    rlHits.set(ip, { count: 1, resetAt: t + RL_WINDOW_MS })
    return false
  }
  cur.count++
  return cur.count > RL_MAX
}

// --- HS server initiates ---------------------------------------------------

const SERVER_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

pairing.post('/pairing/start', async (c) => {
  let body: { server_id?: string; public_url?: string; name?: string; server_secret?: string }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'invalid_body' }, 400)
  }
  const serverId = (body.server_id || '').trim()
  const publicUrl = (body.public_url || '').trim()
  const name = (body.name || '').trim() || null
  const presentedSecret = body.server_secret || ''
  if (!serverId || !publicUrl) {
    return c.json({ error: 'server_id and public_url required' }, 400)
  }
  // Basic URL sanity - must be an absolute http(s) URL.
  try {
    const u = new URL(publicUrl)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('scheme')
  } catch {
    return c.json({ error: 'public_url must be an absolute http(s) URL' }, 400)
  }

  // Re-key protection. server_id is NOT secret (it is disclosed to every linked
  // user in GET /servers, in the redeem response, and in invite URLs), so an
  // unauthenticated re-pair that overwrites the stored secret would let anyone who
  // knows the id mint themselves a valid server_secret for a box they don't own.
  // First-time pairing (no owner link yet) is open, as it must be - the box has no
  // secret to present. But once a server has a redeemed owner link, rotating its
  // secret requires proving possession of the CURRENT secret: a genuine box
  // self-healing a drift still holds it; a stranger who only knows the id does not.
  // server_ids are the box's own random UUID. Anything else is refused so a
  // caller cannot register an id that collides with another token audience.
  if (!SERVER_ID_RE.test(serverId)) {
    return c.json({ error: 'bad_server_id' }, 400)
  }

  // Once a server is registered, only the holder of its current secret may pair
  // it again - whether or not anyone is linked to it right now. The box keeps
  // trusting this control plane after its owner unlinks (or before the code is
  // redeemed), so letting a stranger re-pair a known server_id would let them
  // claim it, become its admin and mint grants the box accepts. A box that has
  // lost its secret deregisters (or the owner resets the secret) first.
  const existing = await getServer(c.env, serverId)
  if (existing) {
    const presentedHash = presentedSecret ? await sha256Hex(presentedSecret) : ''
    if (!presentedSecret || !timingSafeEqual(presentedHash, existing.server_secret_hash)) {
      return c.json({ error: 'already_paired', detail: 'server_secret required to re-pair' }, 403)
    }
  }

  // Secret lifecycle: always issue a FRESH secret (the box stores it) and
  // MATERIALIZE the servers row NOW. cert-grant is server-secret-authed and needs
  // the row to exist - both during this setup AND on every cert renewal after a
  // reboot (long after the pairing code expires). Creating the row only at redeem
  // (the old behavior) meant cert-grant 404'd, so the box could never get its
  // address before redeem - and redeem needs that address. Registering here
  // breaks that cycle. Ownership remains the LINKS table: a started-but-unredeemed
  // servers row is inert (lists nothing, mints nothing user-facing). upsertServer
  // is idempotent, so a re-pair rotates the secret hash in place (self-heals a
  // drifted box) once the caller has proven ownership above.
  const secret = serverSecret()
  const secretHash = await sha256Hex(secret)
  await upsertServer(c.env, { serverId, publicUrl, name, secretHash })

  // Opportunistically sweep abandoned (started-but-never-redeemed) servers rows
  // so they don't accumulate. Fire-and-forget so it never delays pairing.
  c.executionCtx?.waitUntil?.(sweepOrphanServers(c.env).catch(() => {}))

  const code = pairingCode()
  const ttl = Number(c.env.PAIRING_TTL_SECONDS || '900')
  const expiresAt = now() + ttl * 1000

  await createPairing(c.env, {
    code,
    serverId,
    publicUrl,
    name,
    secretHash,
    expiresAt,
  })

  // Return what HS needs: the code to display, the secret to keep, and our key
  // endpoints to pin.
  return c.json({
    code,
    expires_at: expiresAt,
    server_secret: secret,
    issuer: c.env.CP_ISSUER,
    jwks_url: `${c.env.CP_ISSUER}/.well-known/jwks.json`,
    grant_url: `${c.env.CP_ISSUER}/servers/grant`,
  })
})

// --- HS server updates its public URL (post-cert) --------------------------

// Called by the HS box after /pairing/start, once it has provisioned its
// hs.direct certificate and knows its real public hostname. At start the box
// only has a placeholder (it can't know the hs.direct address until it holds the
// server_secret), so it swaps it in here BEFORE the user redeems - so the redeem
// reachability gate validates the real address. Authenticated with the
// server_secret (the box never had a Clerk token), and only while the code is
// still live and unredeemed.
pairing.post('/pairing/update-url', async (c) => {
  let body: { code?: string; server_secret?: string; public_url?: string }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'invalid_body' }, 400)
  }
  const code = (body.code || '').trim().toUpperCase()
  const secret = body.server_secret || ''
  const publicUrl = (body.public_url || '').trim()
  if (!code || !secret || !publicUrl) {
    return c.json({ error: 'code, server_secret and public_url required' }, 400)
  }
  try {
    const u = new URL(publicUrl)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('scheme')
  } catch {
    return c.json({ error: 'public_url must be an absolute http(s) URL' }, 400)
  }

  const row = await getPairing(c.env, code)
  if (!row) return c.json({ error: 'invalid_code' }, 404)
  if (row.redeemed_at) return c.json({ error: 'code_already_used' }, 409)
  if (row.expires_at < now()) return c.json({ error: 'code_expired' }, 410)

  const presented = await sha256Hex(secret)
  if (!timingSafeEqual(presented, row.server_secret_hash)) {
    return c.json({ error: 'bad_server_secret' }, 401)
  }

  await updatePairingPublicUrl(c.env, code, publicUrl)
  // The servers row exists from /pairing/start, so keep its URL current too -
  // /servers/:id/grant and /status read server.public_url.
  await updateServerPublicUrl(c.env, row.server_id, publicUrl)
  return c.json({ ok: true })
})

// --- HS server polls for the claim ----------------------------------------

// The box polls this after showing the code, to learn when a signed-in user has
// redeemed it (claimed ownership). Lets the box stop showing the code and move on
// to diagnostics without the admin having to come back and click "finish".
// Authenticated with the server_secret (the box has no Clerk token). Returns the
// claim state + who claimed it + the stored name, so the box can say
// "Connected as <name>, owned by <email>".
pairing.post('/pairing/status', async (c) => {
  let body: { code?: string; server_secret?: string }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'invalid_body' }, 400)
  }
  const code = (body.code || '').trim().toUpperCase()
  const secret = body.server_secret || ''
  if (!code || !secret) {
    return c.json({ error: 'code and server_secret required' }, 400)
  }

  const row = await getPairing(c.env, code)
  if (!row) return c.json({ error: 'invalid_code' }, 404)

  const presented = await sha256Hex(secret)
  if (!timingSafeEqual(presented, row.server_secret_hash)) {
    return c.json({ error: 'bad_server_secret' }, 401)
  }

  const claimed = !!row.redeemed_at
  const owner = claimed ? await getOwnerLinkForServer(c.env, row.server_id) : null
  return c.json({
    claimed,
    expired: !claimed && row.expires_at < now(),
    name: row.name,
    claimedByEmail: owner?.email ?? null,
  })
})

// --- pre-flight reachability check (called before pairing) -----------------

// The self-hosted setup wizard calls this (via its own backend proxy) to learn,
// BEFORE committing to pairing, whether its public URL is a valid HTTPS host and
// reachable from the public internet. The check must run here on the Worker, not
// on the box: the box can reach itself on the LAN even when the internet can't.
// Advisory only - the hard gate stays at /pairing/redeem. Always 200; valid/
// reachable false are normal results, not errors.
pairing.post('/reachability/check', async (c) => {
  const ip = c.req.header('CF-Connecting-IP') || 'unknown'
  if (rateLimited(ip)) return c.json({ error: 'rate_limited' }, 429)

  let body: { public_url?: string }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'invalid_body' }, 400)
  }
  const publicUrl = (body.public_url || '').trim()
  if (!publicUrl) return c.json({ error: 'public_url required' }, 400)

  // Validate first. Only probe the NORMALIZED origin, and only when valid - this
  // is the load-bearing SSRF control (validatePublicUrl rejects bare IPs, dotless
  // hosts, and non-https, so the probe can never target an internal address).
  const check = validatePublicUrl(publicUrl)
  if (!check.ok) {
    return c.json({
      valid: false,
      validReason: check.reason ?? null,
      reachable: null,
      probeStatus: null,
      probeDetail: null,
      httpStatus: null,
    })
  }

  const probe = await probeServer(check.origin as string)
  return c.json({
    valid: true,
    validReason: null,
    reachable: probe.status === 'online',
    probeStatus: probe.status,
    probeDetail: probe.detail ?? null,
    httpStatus: probe.httpStatus ?? null,
  })
})

// --- user redeems on app.hs.com -------------------------------------------

pairing.post('/pairing/redeem', async (c) => {
  const token = bearer(c.req.header('Authorization') ?? null)
  if (!token) return c.json({ error: 'unauthorized' }, 401)

  let identity
  try {
    identity = await verifyIdentity(c.env, token)
  } catch (err) {
    if (err instanceof AuthError) return c.json({ error: 'unauthorized', detail: err.message }, 401)
    throw err
  }
  if (!identity.emailVerified) {
    return c.json({ error: 'email_unverified' }, 403)
  }

  let body: { code?: string; display_name?: string }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'invalid_body' }, 400)
  }
  const code = (body.code || '').trim().toUpperCase()
  if (!code) return c.json({ error: 'code required' }, 400)

  const row = await getPairing(c.env, code)
  if (!row) return c.json({ error: 'invalid_code' }, 404)
  if (row.redeemed_at) return c.json({ error: 'code_already_used' }, 409)
  if (row.expires_at < now()) return c.json({ error: 'code_expired' }, 410)

  // Reachability gate (design doc 7, Option A): the browser will connect to this
  // server's public origin directly for OIDC + data, so it must be a real
  // CA-valid HTTPS host - not plain HTTP, not a bare IP, not a dotless LAN name.
  // Reject early with an actionable error rather than linking a server the user
  // could never open.
  const urlCheck = validatePublicUrl(row.public_url)
  if (!urlCheck.ok) {
    return c.json(
      {
        error: 'public_url_not_reachable',
        reason: urlCheck.reason,
        detail:
          'This server must be published at a public HTTPS address with a valid certificate before it can be linked. A bare IP or http:// URL will not work from app.hearthshelf.com.',
      },
      422,
    )
  }

  // Claim the code first and atomically; the loser of a concurrent redeem stops
  // here instead of also becoming an admin.
  if (!(await markPairingRedeemed(c.env, code, identity.userId))) {
    return c.json({ error: 'code_already_used' }, 409)
  }

  // Materialise the server and the link. The first redeemer is treated as the
  // server's admin owner; later redeemers (invitees) default to 'user'.
  await upsertServer(c.env, {
    serverId: row.server_id,
    publicUrl: row.public_url,
    name: row.name,
    secretHash: row.server_secret_hash,
  })
  await createLink(c.env, {
    id: uuid(),
    clerkUserId: identity.userId,
    serverId: row.server_id,
    email: identity.email,
    role: 'admin',
    displayName: (body.display_name || row.name || '').trim() || null,
  })

  // Hosted sign-in is HS-owned: the box mints a per-user ABS token on demand from
  // a control-plane grant (POST <box>/hs/hosted/connect), so there is NO per-server
  // Clerk OAuth client and no ABS-OIDC config step. Redeeming the code (the link
  // created above) is all that's needed to connect.
  return c.json({
    ok: true,
    server: { id: row.server_id, url: row.public_url, name: row.name },
  })
})
