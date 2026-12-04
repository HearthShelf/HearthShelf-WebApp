import { useEffect, useState } from 'react'
import QRCode from 'qrcode'
import { pollQrSignIn, startQrSignIn, type StartedQrSignIn } from '@/auth/qrSignIn'
import { authBreadcrumb } from '@/lib/sentry'

/**
 * "Sign in with your phone": shows a QR code and a short code, and signs this
 * browser in once a signed-in phone approves it (see auth/qrSignIn.ts).
 *
 * Made for screens where typing is painful - a car's browser, a TV, a kiosk.
 * The code renews itself when it expires, so a screen left on this page keeps
 * a working code without anyone touching it.
 */
type State = 'loading' | 'waiting' | 'scanned' | 'approved' | 'denied' | 'error'

const POLL_MS = 2000

export function PhoneSignIn({ returnUrl, onBack }: { returnUrl: string; onBack: () => void }) {
  const [request, setRequest] = useState<StartedQrSignIn | null>(null)
  const [qr, setQr] = useState<string | null>(null)
  const [state, setState] = useState<State>('loading')
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let stopped = false
    setState('loading')
    setQr(null)
    startQrSignIn(returnUrl)
      .then(async (started) => {
        if (stopped) return
        setRequest(started)
        setState('waiting')
        const image = await QRCode.toDataURL(started.approveUrl, {
          width: 240,
          margin: 1,
          color: { dark: '#1b1a18', light: '#fffaf6' },
        })
        if (!stopped) setQr(image)
      })
      .catch(() => !stopped && setState('error'))
    return () => {
      stopped = true
    }
  }, [returnUrl, attempt])

  useEffect(() => {
    if (!request || (state !== 'waiting' && state !== 'scanned')) return
    let stopped = false
    let misses = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async () => {
      if (stopped) return
      // An expired code is replaced quietly; the screen just shows a new one.
      if (Date.now() > request.expiresAt) return setAttempt((n) => n + 1)
      try {
        const res = await pollQrSignIn(request.requestId, request.pollSecret)
        if (stopped) return
        if (res.status === 'approved' && res.url) {
          authBreadcrumb('sign-in accepted', { method: 'Phone (QR code)' })
          setState('approved')
          window.location.href = res.url
          return
        }
        if (res.status === 'denied') return setState('denied')
        if (res.status === 'scanned') setState('scanned')
        if (res.status === 'gone') {
          misses += 1
          if (misses >= 3) return setAttempt((n) => n + 1)
        } else misses = 0
      } catch {
        // A dropped poll is not an answer; keep waiting.
      }
      timer = setTimeout(tick, POLL_MS)
    }
    timer = setTimeout(tick, POLL_MS)
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [request, state])

  const linkHost = request ? new URL(request.approveUrl).host : 'app.hearthshelf.com'

  return (
    <>
      {(state === 'waiting' || state === 'scanned' || state === 'loading') && (
        <>
          <p className="text-sm text-neutral-300">
            Scan this with the camera on a phone that is signed in to HearthShelf, then tap Approve.
          </p>
          <div className="flex justify-center">
            <div className="flex size-[240px] items-center justify-center rounded-xl bg-[#fffaf6] p-2">
              {qr ? (
                <img src={qr} alt="QR code to approve this sign-in" width={224} height={224} />
              ) : (
                <span className="text-sm text-neutral-500">Making a code...</span>
              )}
            </div>
          </div>
          <div className="flex flex-col items-center gap-1 rounded-xl bg-white/5 px-4 py-3">
            <span className="text-xs text-neutral-400">
              Or open {linkHost}/link on your phone and enter
            </span>
            <span
              className="font-mono text-3xl font-bold tracking-[0.15em] text-neutral-100"
              aria-label={request ? `Code ${request.userCode.split('').join(' ')}` : undefined}
            >
              {request?.userCode ?? '....-....'}
            </span>
          </div>
          <p className="text-xs text-neutral-500" aria-live="polite">
            {state === 'scanned' ? 'Check your phone to approve.' : 'Waiting for your phone...'}
          </p>
        </>
      )}
      {state === 'approved' && (
        <p className="text-sm text-neutral-300" aria-live="polite">
          Approved. Signing you in...
        </p>
      )}
      {state === 'denied' && (
        <p className="rounded-md bg-red-500/15 px-3 py-2 text-sm text-red-300" role="alert">
          That sign-in was declined on your phone.
        </p>
      )}
      {state === 'error' && (
        <p className="rounded-md bg-red-500/15 px-3 py-2 text-sm text-red-300" role="alert">
          We could not make a sign-in code. Check your connection and try again.
        </p>
      )}
      {(state === 'denied' || state === 'error') && (
        <button
          className="auth-btn auth-btn-primary auth-btn-plain"
          onClick={() => setAttempt((n) => n + 1)}
        >
          Show a new code
        </button>
      )}
      {state !== 'approved' && (
        <button className="auth-link" onClick={onBack}>
          Back to all sign-in options
        </button>
      )}
    </>
  )
}
