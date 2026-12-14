/**
 * Two-factor for email sign-ins.
 *
 * Better Auth's twoFactor plugin only challenges password sign-ins
 * (/sign-in/email, /sign-in/username, /sign-in/phone-number). HearthShelf has
 * no password sign-in at all: people sign in with a passkey, a social account,
 * an emailed link or an emailed code. So an account with an authenticator
 * turned on was never asked for it, and anyone who could read the mailbox got
 * straight in.
 *
 * Passkeys and social accounts are left alone: each is already a strong,
 * separate factor. The two email paths are the ones covered here:
 *
 *   POST /sign-in/email-otp   the app gets `{ twoFactorRedirect: true }`, the
 *                             same answer a password sign-in gets, and shows
 *                             its authenticator step.
 *   GET  /magic-link/verify   a browser navigation, so a JSON answer would be
 *                             shown as raw text. It is turned into a redirect
 *                             back to the app with `two_factor=1`, where the
 *                             sign-in page opens on the authenticator step.
 *
 * In both cases the plugin has already deleted the session it would have
 * issued and set its short-lived two-factor cookie, so nothing is signed in
 * until /two-factor/verify-totp (or a backup code) succeeds.
 *
 * Email codes are deliberately NOT offered as the second factor (auth.ts sets
 * no otpOptions): an emailed second factor protects nothing when the first
 * factor was the same mailbox.
 */
import { createAuthMiddleware } from 'better-auth/api'

export const EMAIL_SIGN_IN_PATHS = ['/sign-in/email-otp', '/magic-link/verify']

interface HookContext {
  path?: string
}

interface AfterHook {
  matcher: (ctx: HookContext) => boolean
  handler: unknown
}

interface PluginWithAfterHooks {
  hooks?: { after?: AfterHook[] }
}

/** Extend the twoFactor plugin's sign-in challenge to the email sign-in paths. */
export function requireTwoFactorForEmailSignIn<T>(plugin: T): T {
  const p = plugin as unknown as PluginWithAfterHooks
  const after = p.hooks?.after
  if (!after?.length) throw new Error('twoFactor plugin has no after hook to extend')
  p.hooks!.after = after.map((h) => ({
    ...h,
    matcher: (ctx: HookContext) => h.matcher(ctx) || EMAIL_SIGN_IN_PATHS.includes(ctx.path ?? ''),
  }))
  return plugin
}

/** Is this the body the twoFactor plugin answers with when it wants a code? */
function isTwoFactorChallenge(returned: unknown): boolean {
  if (!returned || typeof returned !== 'object') return false
  if ((returned as { twoFactorRedirect?: unknown }).twoFactorRedirect === true) return true
  return false
}

/**
 * Where the app's sign-in page is, given the magic link's callbackURL (already
 * checked against the trusted origins by Better Auth before the endpoint ran).
 */
export function twoFactorLanding(callbackURL: string | undefined, fallbackOrigin: string): string {
  let origin = fallbackOrigin
  let redirect = '/'
  if (callbackURL) {
    try {
      const u = new URL(callbackURL)
      if (u.protocol === 'https:' || u.protocol === 'http:') {
        origin = u.origin
        redirect = `${u.pathname}${u.search}` || '/'
      }
    } catch {
      // relative or malformed: keep the fallback
    }
  }
  const target = new URL('/sign-in', origin)
  target.searchParams.set('two_factor', '1')
  if (redirect && redirect !== '/') target.searchParams.set('redirect_url', redirect)
  return target.toString()
}

/**
 * A small plugin, registered AFTER twoFactor, that turns its JSON challenge on
 * the magic-link GET into a redirect the browser can follow.
 */
export function magicLinkTwoFactorRedirect(fallbackOrigin: string) {
  return {
    id: 'hs-magic-link-two-factor',
    hooks: {
      after: [
        {
          matcher: (ctx: HookContext) => ctx.path === '/magic-link/verify',
          handler: createAuthMiddleware(async (ctx) => {
            if (!isTwoFactorChallenge(ctx.context.returned)) return
            const callbackURL = typeof ctx.query?.callbackURL === 'string' ? ctx.query.callbackURL : undefined
            throw ctx.redirect(twoFactorLanding(callbackURL, fallbackOrigin))
          }),
        },
      ],
    },
  }
}
