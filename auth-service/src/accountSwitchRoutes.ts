/**
 * Switch into a PIN-protected account remembered on a shared device.
 *
 *   POST /hs/account-switch  { handle, pin?, callbackURL }
 *
 * A PIN-protected account's session is NOT kept in the browser while someone
 * else is using it (the SPA revokes it on the way out), so there is nothing
 * local to switch to: the session has to be minted here, and only after the
 * control plane has accepted the PIN. The control plane owns the remembered
 * handles, the PIN hashes and the lockout counter; it answers with the target
 * user id only when the PIN is right.
 *
 * The caller must already be signed in (the control plane checks the bearer we
 * forward). The new session is created through Better Auth's own magic link
 * endpoint, so the multi-session cookies, two-factor challenge and every hook
 * run exactly as for any other sign-in.
 *
 * Never log a body here: it carries a PIN.
 */
import { createAuth, type MagicLinkCapture } from './auth'
import { describeError, reportError } from './logs'
import type { Env } from './types'

function webOrigins(env: Env): string[] {
  return (env.TRUSTED_ORIGINS || '')
    .split(',')
    .map((o) => o.trim().replace(/\/$/, ''))
    .filter(Boolean)
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  })
}

export async function handleAccountSwitch(req: Request, env: Env): Promise<Response> {
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)
  const origin = (req.headers.get('Origin') || '').replace(/\/$/, '')
  if (!webOrigins(env).includes(origin)) return json({ error: 'forbidden' }, 403)
  if (!env.CONTROL_PLANE_URL) return json({ error: 'not_configured' }, 503)

  let body: { handle?: unknown; pin?: unknown; callbackURL?: unknown }
  try {
    body = (await req.json()) as typeof body
  } catch {
    return json({ error: 'invalid_body' }, 400)
  }
  const handle = typeof body.handle === 'string' ? body.handle : ''
  const pin = typeof body.pin === 'string' ? body.pin : undefined
  const callbackURL = typeof body.callbackURL === 'string' ? body.callbackURL : ''
  if (!handle || !callbackURL) return json({ error: 'bad_request' }, 400)
  let callbackOrigin = ''
  try {
    callbackOrigin = new URL(callbackURL).origin
  } catch {
    return json({ error: 'bad_request' }, 400)
  }
  if (!webOrigins(env).includes(callbackOrigin)) return json({ error: 'bad_request' }, 400)

  try {
    const capture: MagicLinkCapture = { email: '' }
    const auth = await createAuth(env, { captureMagicLink: capture })
    const current = await auth.api.getSession({ headers: req.headers })
    if (!current) return json({ error: 'unauthorized' }, 401)

    const cp = await fetch(`${env.CONTROL_PLANE_URL.replace(/\/$/, '')}/accounts/switch-token`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${current.session.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ handle, pin }),
    })
    if (!cp.ok) {
      // Pass the control plane's verdict through unchanged: 403 wrong PIN (with
      // attempts_left), 410 locked out, 404 unknown handle.
      const text = await cp.text()
      return new Response(text, {
        status: cp.status,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      })
    }
    const { user_id: userId } = (await cp.json()) as { user_id?: string }
    if (!userId) return json({ error: 'server_error' }, 502)

    const ctx = await auth.$context
    const user = await ctx.internalAdapter.findUserById(userId)
    if (!user?.email) return json({ error: 'unknown_handle' }, 404)

    capture.email = user.email
    capture.url = undefined
    await auth.api.signInMagicLink({
      body: { email: user.email, callbackURL },
      headers: new Headers(),
    })
    const url = capture.url
    if (!url) throw new Error('magic link was not captured')
    return json({ url })
  } catch (err) {
    const { message, stack } = describeError(err)
    await reportError(env, {
      severity: 'error',
      event: 'account_switch_failed',
      message,
      detail: { stack },
    })
    return json({ error: 'server_error' }, 500)
  }
}
