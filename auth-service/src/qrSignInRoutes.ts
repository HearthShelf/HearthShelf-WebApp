/**
 * HTTP wiring for "sign in with your phone" (QR code / short code). The state
 * machine and its reasoning live in ./qrSignIn.ts; this file binds it to Better
 * Auth's verification table, its magic link endpoint and its sessions.
 *
 *   POST /hs/qr-sign-in/start    { callbackURL, deviceLabel? }  requesting device
 *   POST /hs/qr-sign-in/poll     { requestId, pollSecret }      requesting device
 *   POST /hs/qr-sign-in/info     { code }                       signed-in approver
 *   POST /hs/qr-sign-in/approve  { code }                       signed-in approver
 *   POST /hs/qr-sign-in/deny     { code }                       signed-in approver
 *
 * Requesters are either the web app (a trusted Origin) or the native app (no
 * Origin at all - a TV has no browser origin to send). Approvers prove who they
 * are with their session: the web app's cookie, or the phone's bearer token.
 *
 * Never log a body here: every one carries a secret or a live code.
 */
import { createAuth, deviceName, type MagicLinkCapture } from './auth'
import * as flow from './qrSignIn'
import { describeError, reportError } from './logs'
import type { Env } from './types'

function webOrigins(env: Env): string[] {
  return (env.TRUSTED_ORIGINS || '')
    .split(',')
    .map((o) => o.trim().replace(/\/$/, ''))
    .filter(Boolean)
}

function coarseLocation(req: Request): string | undefined {
  const cf = req.cf as Record<string, unknown> | undefined
  const parts = [cf?.city, cf?.country].filter(
    (v): v is string => typeof v === 'string' && Boolean(v),
  )
  return parts.length ? parts.join(', ') : undefined
}

/** One poll a second per waiting screen is plenty; see linkSignInRoutes.ts. */
const lastPoll = new Map<string, number>()
function pollTooSoon(requestId: string): boolean {
  const now = Date.now()
  const last = lastPoll.get(requestId)
  if (last && now - last < 1000) return true
  lastPoll.set(requestId, now)
  if (lastPoll.size > 5000) {
    for (const [k, t] of lastPoll) if (now - t > 60_000) lastPoll.delete(k)
  }
  return false
}

async function setup(env: Env) {
  const capture: MagicLinkCapture = { email: '' }
  const auth = await createAuth(env, { captureMagicLink: capture })
  const ctx = await auth.$context

  const store: flow.QrStore = {
    async create(identifier, value, expiresAt) {
      await ctx.internalAdapter.createVerificationValue({ identifier, value, expiresAt })
    },
    async find(identifier) {
      const row = await ctx.internalAdapter.findVerificationValue(identifier)
      return row ? { value: row.value, expiresAt: new Date(row.expiresAt) } : null
    },
    async consume(identifier) {
      const row = await ctx.internalAdapter.consumeVerificationValue(identifier)
      return row ? { value: row.value, expiresAt: new Date(row.expiresAt) } : null
    },
    count: (identifier) =>
      ctx.adapter.count({
        model: 'verification',
        where: [{ field: 'identifier', value: identifier }],
      }),
  }

  const deps: flow.QrDeps = {
    store,
    allowedOrigins: webOrigins(env),
    appScheme: env.APP_SCHEME || 'hearthshelf',
    async mint(email, callbackURL) {
      // Better Auth's own magic link endpoint, called server-side; this
      // instance's sendMagicLink hands us the URL instead of mailing it.
      capture.email = email
      capture.url = undefined
      await auth.api.signInMagicLink({ body: { email, callbackURL }, headers: new Headers() })
      const url = capture.url
      capture.email = ''
      capture.url = undefined
      if (!url) throw new Error('magic link was not captured')
      return url
    },
  }

  /** The signed-in account approving, from a cookie or a bearer token. */
  async function approver(req: Request): Promise<flow.Approver | null> {
    const session = await auth.api.getSession({ headers: req.headers })
    if (!session?.user?.id || !session.user.email) return null
    return { userId: session.user.id, email: session.user.email }
  }

  return { deps, approver }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  })
}

function reply<T extends object>(result: flow.Result<T>): Response {
  if (!result.ok) return json({ error: result.error }, result.status)
  const { ok: _ok, ...body } = result
  return json(body)
}

export async function handleQrSignIn(req: Request, env: Env, action: string): Promise<Response> {
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)
  // A browser must be our web app. No Origin means a native client (the phone
  // or TV app), which cannot be driven by a web page: browsers always send
  // Origin on a cross-origin POST.
  const origin = (req.headers.get('Origin') || '').replace(/\/$/, '')
  if (origin && !webOrigins(env).includes(origin)) return json({ error: 'forbidden' }, 403)

  let body: Record<string, unknown>
  try {
    const parsed = await req.json()
    if (!parsed || typeof parsed !== 'object') throw new Error('not an object')
    body = parsed as Record<string, unknown>
  } catch {
    return json({ error: 'invalid_body' }, 400)
  }

  try {
    const { deps, approver } = await setup(env)
    switch (action) {
      case 'start':
        return reply(
          await flow.start(deps, {
            callbackURL: body.callbackURL,
            deviceLabel: body.deviceLabel,
            device: deviceName(req),
            location: coarseLocation(req),
            ip: req.headers.get('cf-connecting-ip') || undefined,
          }),
        )
      case 'poll':
        if (typeof body.requestId === 'string' && pollTooSoon(body.requestId)) {
          return json({ error: 'too_many_requests' }, 429)
        }
        return reply(await flow.poll(deps, body.requestId, body.pollSecret))
      case 'info':
      case 'approve':
      case 'deny': {
        const who = await approver(req)
        if (!who) return json({ error: 'unauthorized' }, 401)
        if (action === 'info') return reply(await flow.info(deps, who, body.code))
        if (action === 'approve') return reply(await flow.approve(deps, who, body.code))
        return reply(await flow.deny(deps, who, body.code))
      }
      default:
        return json({ error: 'not_found' }, 404)
    }
  } catch (err) {
    const { message, stack } = describeError(err)
    await reportError(env, {
      severity: 'error',
      event: 'qr_sign_in_failed',
      message,
      detail: { action, stack },
    })
    return json({ error: 'unavailable' }, 500)
  }
}
