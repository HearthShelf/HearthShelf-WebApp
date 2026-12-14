/**
 * Account-switch orchestration for the device switcher.
 *
 * The browser holds SEVERAL signed-in sessions at once (the multi-session
 * plugin, see ./client.ts), so a swap is a local `setActive` - no round trip,
 * no ticket. That replaces the previous shape, which existed only because the
 * old provider charged for multi-session: mint a single-use sign-in ticket for
 * the target account server-side, redeem it, and replace the one session we
 * were allowed to hold.
 *
 * PIN-protected accounts are the exception. Their session is NOT kept in the
 * browser while someone else is using it: leaving one revokes its session, so
 * nobody at the keyboard can list the device's sessions and step into it. Coming
 * back goes through the auth service (POST /hs/account-switch), which asks the
 * control plane to check the PIN (it owns the attempt counter and lockout) and
 * only then mints a fresh session, through a one-time sign-in link the browser
 * follows. So the PIN is enforced by the server, not just by this screen.
 *
 * Every path keeps the "log in with password" escape hatch that drops the
 * session and forces a fresh sign-in.
 */
import { useCallback, useEffect, useState } from 'react'
import { authClient } from './client'
import { useAuth } from './useAuth'
import {
  forgetRemembered,
  rememberCurrentUser,
  ApiError,
} from '@/api/controlPlane'
import { useRememberedAccounts, type RememberedAccount } from '@/store/rememberedAccounts'

export type SwitchOutcome =
  /** `redirectTo`: where to send the browser next (a one-time sign-in link for
   *  a PIN-protected account); otherwise reload the app root. */
  | { ok: true; redirectTo?: string }
  | {
      ok: false
      reason: 'pin' | 'locked_out' | 'gone' | 'error' | 'needs_sign_in'
      message?: string
      attemptsLeft?: number
    }

/** A signed-in session held in this browser (multi-session), as the switcher shows it. */
export interface DeviceSession {
  userId: string
  label: string
  imageUrl?: string
}

type ListedSession = {
  session: { token: string }
  user: { id: string; name?: string; username?: string; email?: string; image?: string | null }
}

const AUTH_SERVICE_URL =
  (import.meta.env.VITE_AUTH_SERVICE_URL as string | undefined) ?? 'https://auth.hearthshelf.com'

/**
 * Ask the auth service to switch into a PIN-protected account. Answers the
 * one-time sign-in URL to follow, or throws ApiError with the control plane's
 * verdict (403 wrong PIN, 410 locked out, 404 unknown handle).
 */
async function requestPinSwitch(handle: string, pin: string | undefined): Promise<string> {
  const res = await fetch(`${AUTH_SERVICE_URL}/hs/account-switch`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ handle, pin, callbackURL: `${window.location.origin}/` }),
  })
  const body = (await res.json().catch(() => ({}))) as {
    url?: string
    error?: string
    attempts_left?: number
  }
  if (!res.ok || !body.url) throw new ApiError(res.status, body.error ?? 'switch_failed')
  return body.url
}

async function listSessions(): Promise<ListedSession[]> {
  const listed = await authClient.multiSession.listDeviceSessions()
  return (listed?.data ?? []) as ListedSession[]
}

/**
 * Every account signed in on this browser. The switcher shows these alongside the
 * remembered roster: a session can be live without a roster entry (signed in
 * through "Sign in another user", where only the account being left is
 * remembered), and hiding a live account made it look signed out.
 */
export function useDeviceSessions(): DeviceSession[] {
  const [sessions, setSessions] = useState<DeviceSession[]>([])
  useEffect(() => {
    let alive = true
    listSessions()
      .then((list) => {
        if (!alive) return
        setSessions(
          list
            .filter((s) => s.user?.id)
            .map((s) => ({
              userId: s.user.id,
              label: s.user.username || s.user.name || s.user.email || '?',
              imageUrl: s.user.image ?? undefined,
            })),
        )
      })
      .catch(() => {
        // Best-effort: the remembered roster still renders.
      })
    return () => {
      alive = false
    }
  }, [])
  return sessions
}

/**
 * The accounts the switcher offers: the remembered roster, plus any account
 * signed in on this browser that is not on it (no handle, so it switches through
 * its live session and has no PIN). Excludes whoever is active now.
 */
export function useSwitchableAccounts(currentUserId: string | undefined): RememberedAccount[] {
  const accounts = useRememberedAccounts((s) => s.accounts)
  const live = useDeviceSessions()
  return [
    ...accounts.filter((a) => a.userId !== currentUserId),
    ...live
      .filter((s) => s.userId !== currentUserId && !accounts.some((a) => a.userId === s.userId))
      .map((s) => ({
        handle: '',
        userId: s.userId,
        label: s.label,
        imageUrl: s.imageUrl,
        hasPin: false,
      })),
  ]
}

export function useAccountSwitch() {
  const { user, isLoaded, signOut } = useAuth()
  const accounts = useRememberedAccounts((s) => s.accounts)
  const remember = useRememberedAccounts((s) => s.remember)
  const forget = useRememberedAccounts((s) => s.forget)

  /**
   * Put the signed-in account on this device's roster before leaving it, so it
   * is still in the menu to switch back to. Best-effort: offline or with the
   * control plane down the switch still happens, and the live session still
   * shows through useDeviceSessions.
   */
  const rememberCurrent = useCallback(async () => {
    if (!user || accounts.some((a) => a.userId === user.id)) return
    const name = user.username || user.firstName || user.primaryEmailAddress?.emailAddress || '?'
    try {
      const res = await rememberCurrentUser({ label: name, imageUrl: user.imageUrl ?? undefined })
      remember({
        handle: res.handle,
        userId: user.id,
        label: res.label,
        imageUrl: user.imageUrl ?? undefined,
        hasPin: res.has_pin,
      })
    } catch {
      // See above.
    }
  }, [user, accounts, remember])

  /**
   * The session token of the signed-in account when it is PIN-protected on this
   * device, else null. Such a session must not stay in the browser once we
   * leave it, or anyone here could step back in without the PIN.
   */
  const currentLockedToken = useCallback(async (): Promise<string | null> => {
    if (!user) return null
    const entry = useRememberedAccounts.getState().accounts.find((a) => a.userId === user.id)
    if (!entry?.hasPin) return null
    const match = (await listSessions()).find((s) => s.user?.id === user.id)
    return match?.session.token ?? null
  }, [user])

  /** Revoke the current session if it is PIN-protected (see currentLockedToken). */
  const dropCurrentIfLocked = useCallback(async () => {
    const token = await currentLockedToken()
    if (token) await authClient.multiSession.revoke({ sessionToken: token }).catch(() => {})
  }, [currentLockedToken])

  /**
   * Swap into a remembered account. If it has a PIN, pass the entered `pin`.
   *
   * Returns a discriminated outcome so the UI can react: re-prompt on 'pin',
   * fall back to a password sign-in on 'locked_out' / 'gone' / 'error', and on
   * 'needs_sign_in' send the user through a normal sign-in - that last one
   * means the account is remembered on this device but has no live session
   * here (a new browser, or one that was signed out), which the ticket flow
   * used to paper over by minting a session on demand.
   */
  const switchTo = useCallback(
    async (account: RememberedAccount, pin?: string): Promise<SwitchOutcome> => {
      if (!isLoaded) return { ok: false, reason: 'error' }

      // A PIN-protected account has no session in this browser (it was dropped
      // when we left it), so the server checks the PIN and mints a new one.
      if (account.hasPin) {
        let url: string
        try {
          url = await requestPinSwitch(account.handle, pin)
        } catch (e) {
          if (e instanceof ApiError) {
            if (e.status === 403) return { ok: false, reason: 'pin', message: e.message }
            if (e.status === 410) {
              forget(account.handle)
              return { ok: false, reason: 'locked_out' }
            }
            if (e.status === 404) {
              forget(account.handle)
              return { ok: false, reason: 'gone' }
            }
          }
          return { ok: false, reason: 'error', message: (e as Error).message }
        }
        await rememberCurrent()
        await dropCurrentIfLocked()
        return { ok: true, redirectTo: url }
      }

      try {
        const match = (await listSessions()).find((s) => s.user?.id === account.userId)
        if (!match) return { ok: false, reason: 'needs_sign_in' }

        await rememberCurrent()
        const leaving = await currentLockedToken()

        const res = await authClient.multiSession.setActive({ sessionToken: match.session.token })
        if (res?.error) return { ok: false, reason: 'error', message: res.error.message }
        if (leaving) await authClient.multiSession.revoke({ sessionToken: leaving }).catch(() => {})
        return { ok: true }
      } catch (e) {
        return { ok: false, reason: 'error', message: (e as Error).message }
      }
    },
    [isLoaded, forget, rememberCurrent, currentLockedToken, dropCurrentIfLocked],
  )

  /**
   * The "log in with password" escape hatch. Drops the current session and
   * sends the user to a fresh sign-in (whatever method they use). The
   * always-available fallback when a swap fails, a PIN is forgotten, or the
   * user explicitly wants to re-authenticate. Does NOT remember the current
   * user first - that is the point of the distinct action below.
   */
  const loginWithPassword = useCallback(async () => {
    await signOut({ redirectUrl: '/sign-in' })
  }, [signOut])

  /**
   * "Sign in another user": remembers the CURRENT account on this device (if it
   * isn't already), then sends the browser to a fresh sign-in.
   *
   * Unlike before, this does NOT sign the current user out: multi-session means
   * the new sign-in ADDS a session rather than replacing one, so both accounts
   * end up live and switching between them afterwards is instant. Remembering
   * the current user first keeps them in the roster with their label and photo.
   */
  const signInAnotherUser = useCallback(async () => {
    await rememberCurrent()
    await dropCurrentIfLocked()
    window.location.href = '/sign-in'
  }, [rememberCurrent, dropCurrentIfLocked])

  /** Forget a remembered account (server revoke + local prune + drop its session). */
  const forgetAccount = useCallback(
    async (account: RememberedAccount) => {
      try {
        // A live session with no roster entry has no handle to revoke.
        if (account.handle) await forgetRemembered(account.handle)
      } finally {
        forget(account.handle)
        // Also drop any live session for that account on this device, or the
        // account would keep appearing in the switcher's own session list after
        // the user asked to forget it.
        try {
          const match = (await listSessions()).find((s) => s.user?.id === account.userId)
          if (match) await authClient.multiSession.revoke({ sessionToken: match.session.token })
        } catch {
          // Best-effort - the local roster entry is already gone.
        }
      }
    },
    [forget],
  )

  return { switchTo, loginWithPassword, signInAnotherUser, forgetAccount, ready: isLoaded }
}
