import { useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Wordmark } from '@/components/Wordmark'
import { useAuth } from '@/auth/useAuth'
import {
  QrSignInError,
  approveQrSignIn,
  denyQrSignIn,
  getQrRequest,
  type QrRequestInfo,
} from '@/auth/qrSignIn'

/**
 * /link?code=ABCD-EFGH: approve a sign-in on another screen.
 *
 * Where the QR code on a TV, car or shared computer points, and where someone
 * types the code by hand. The person here is already signed in; approving signs
 * the OTHER device into THIS account. So the page says so plainly, shows what
 * device asked and from roughly where, and warns against approving a code that
 * someone else sent you - that is the one way this flow can be abused.
 */
type View =
  | { kind: 'enter' }
  | { kind: 'loading' }
  | { kind: 'ask'; info: QrRequestInfo }
  | { kind: 'approved' }
  | { kind: 'denied' }

const whenText = (ms: number) =>
  new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })

function errorText(e: unknown): string {
  if (e instanceof QrSignInError) {
    if (e.code === 'too_many_requests') return 'Too many codes tried. Wait a few minutes.'
    if (e.status === 404 || e.status === 409)
      return 'That code did not work. It may have expired - check the code on the other screen.'
    if (e.status === 401) return 'Your session ended. Sign in again, then enter the code.'
  }
  return 'We could not reach HearthShelf. Check your connection and try again.'
}

export function LinkDevicePage() {
  const [params] = useSearchParams()
  const { user } = useAuth()
  const [code, setCode] = useState(params.get('code') ?? '')
  const [view, setView] = useState<View>({ kind: 'enter' })
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  async function lookUp(value = code) {
    if (!value.trim() || busy) return
    setBusy(true)
    setError(null)
    setView({ kind: 'loading' })
    try {
      setView({ kind: 'ask', info: await getQrRequest(value) })
    } catch (e) {
      setError(errorText(e))
      setView({ kind: 'enter' })
    } finally {
      setBusy(false)
    }
  }

  // Arriving from a scanned QR code: go straight to the question.
  const ran = useRef(false)
  useEffect(() => {
    if (ran.current) return
    ran.current = true
    const fromLink = params.get('code')
    if (fromLink) {
      window.history.replaceState(null, '', window.location.pathname)
      void lookUp(fromLink)
    }
  }, [])

  async function decide(approve: boolean) {
    if (view.kind !== 'ask' || busy) return
    setBusy(true)
    setError(null)
    try {
      if (approve) {
        await approveQrSignIn(view.info.userCode)
        setView({ kind: 'approved' })
      } else {
        await denyQrSignIn(view.info.userCode)
        setView({ kind: 'denied' })
      }
    } catch (e) {
      setError(errorText(e))
      setView({ kind: 'enter' })
    } finally {
      setBusy(false)
    }
  }

  const errorBanner = error ? (
    <p className="rounded-md bg-red-500/15 px-3 py-2 text-sm text-red-300" role="alert">
      {error}
    </p>
  ) : null

  return (
    <div className="flex min-h-full flex-col items-center justify-center gap-8 px-5 py-16">
      <div className="flex items-center gap-2.5">
        <img src="/flame.png" alt="" className="w-[3em]" />
        <Wordmark style={{ fontSize: '2.25em' }} />
      </div>
      <div className="flex w-full max-w-sm flex-col gap-3">
        {(view.kind === 'enter' || view.kind === 'loading') && (
          <>
            <h1 className="text-xl font-semibold text-neutral-100">Sign in another device</h1>
            <label className="text-sm text-neutral-400" htmlFor="link-code">
              Enter the code shown on the TV, car or computer you want to sign in.
            </label>
            <input
              id="link-code"
              className="auth-input text-center font-mono text-2xl tracking-[0.15em] uppercase"
              autoComplete="one-time-code"
              autoCapitalize="characters"
              spellCheck={false}
              placeholder="ABCD-EFGH"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && lookUp()}
            />
            {errorBanner}
            <button
              className="auth-btn auth-btn-primary auth-btn-plain"
              onClick={() => lookUp()}
              disabled={busy || !code.trim()}
            >
              {view.kind === 'loading' ? 'Checking...' : 'Continue'}
            </button>
            <a className="auth-link text-center" href="/">
              Cancel
            </a>
          </>
        )}

        {view.kind === 'ask' && (
          <>
            <h1 className="text-xl font-semibold text-neutral-100">Sign in on another device?</h1>
            <p className="text-sm text-neutral-300">
              Approving signs the device below into your account
              {user?.email ? (
                <>
                  {' '}
                  (<strong className="text-neutral-100">{user.email}</strong>)
                </>
              ) : null}
              . It will see your library and your listening history.
            </p>
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-xl bg-white/5 px-4 py-3 text-sm">
              <dt className="text-neutral-400">Code</dt>
              <dd className="text-right font-mono text-neutral-100">{view.info.userCode}</dd>
              <dt className="text-neutral-400">Device</dt>
              <dd className="text-right text-neutral-100">{view.info.device || 'Unknown'}</dd>
              {view.info.location && (
                <>
                  <dt className="text-neutral-400">Near</dt>
                  <dd className="text-right text-neutral-100">{view.info.location}</dd>
                </>
              )}
              <dt className="text-neutral-400">Asked at</dt>
              <dd className="text-right text-neutral-100">{whenText(view.info.requestedAt)}</dd>
            </dl>
            <p className="text-xs text-neutral-400">
              Only approve a code on a screen in front of you right now. If someone sent you this
              code or asked you to scan it, tap Deny.
            </p>
            {errorBanner}
            <button
              className="auth-btn auth-btn-primary auth-btn-plain"
              onClick={() => decide(true)}
              disabled={busy}
            >
              Approve
            </button>
            <button
              className="auth-btn auth-btn-provider auth-btn-plain"
              onClick={() => decide(false)}
              disabled={busy}
            >
              Deny
            </button>
          </>
        )}

        {view.kind === 'approved' && (
          <>
            <h1 className="text-xl font-semibold text-neutral-100">Approved</h1>
            <p className="text-sm text-neutral-300">
              The other device is signing in now. You can close this page.
            </p>
            <a className="auth-link text-center" href="/">
              Back to HearthShelf
            </a>
          </>
        )}

        {view.kind === 'denied' && (
          <>
            <h1 className="text-xl font-semibold text-neutral-100">Sign-in stopped</h1>
            <p className="text-sm text-neutral-300">
              Nothing was signed in. Your account is safe.
            </p>
            <a className="auth-link text-center" href="/">
              Back to HearthShelf
            </a>
          </>
        )}
      </div>
    </div>
  )
}
