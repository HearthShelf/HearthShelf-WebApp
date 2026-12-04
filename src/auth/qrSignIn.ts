/**
 * Client for the auth service's "sign in with your phone" flow
 * (auth-service/src/qrSignIn.ts).
 *
 * Two sides:
 *  - REQUESTER: a browser with no session (a car, a TV, a shared computer)
 *    shows a QR code and a short code, then polls until a signed-in phone
 *    approves it, and finishes through Better Auth's own verify URL.
 *  - APPROVER: a signed-in browser opens /link?code=... (from the QR code or by
 *    typing the code), sees what device asked, and approves or denies it. The
 *    session travels as the bearer token, like every other cross-origin call.
 */
import { getBearerToken } from './bearerToken'

const AUTH_SERVICE_URL =
  (import.meta.env.VITE_AUTH_SERVICE_URL as string | undefined) ?? 'https://auth.hearthshelf.com'

export interface StartedQrSignIn {
  requestId: string
  pollSecret: string
  userCode: string
  approveUrl: string
  expiresAt: number
}

export type QrPollStatus = 'pending' | 'scanned' | 'approved' | 'denied' | 'gone'

export interface QrRequestInfo {
  userCode: string
  device?: string
  location?: string
  requestedAt: number
  expiresAt: number
}

export class QrSignInError extends Error {
  readonly code: string
  readonly status: number
  constructor(code: string, status: number) {
    super(code)
    this.code = code
    this.status = status
  }
}

async function qrCall<T>(action: string, body: object, signedIn = false): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (signedIn) {
    const token = await getBearerToken()
    if (token) headers.Authorization = `Bearer ${token}`
  }
  const res = await fetch(`${AUTH_SERVICE_URL}/hs/qr-sign-in${action}`, {
    method: 'POST',
    headers,
    credentials: signedIn ? 'include' : 'omit',
    body: JSON.stringify(body),
  })
  const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null
  if (!res.ok || !data) throw new QrSignInError(data?.error || 'unavailable', res.status)
  return data
}

export const startQrSignIn = (callbackURL: string) =>
  qrCall<StartedQrSignIn>('/start', { callbackURL })

export const pollQrSignIn = (requestId: string, pollSecret: string) =>
  qrCall<{ status: QrPollStatus; url?: string }>('/poll', { requestId, pollSecret })

export const getQrRequest = (code: string) => qrCall<QrRequestInfo>('/info', { code }, true)
export const approveQrSignIn = (code: string) => qrCall<object>('/approve', { code }, true)
export const denyQrSignIn = (code: string) => qrCall<object>('/deny', { code }, true)
