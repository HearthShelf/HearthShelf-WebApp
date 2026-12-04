/**
 * "Sign in with your phone": QR code and short-code sign-in.
 *
 * A TV, a car browser or a shared computer is a miserable place to type an
 * email address or a password. The phone in your pocket is already signed in.
 * This flow lets that phone vouch for the other screen:
 *
 *   1. start    The device that wants a session (the REQUESTER) asks. It gets a
 *               request id, a poll secret and a short user code (ABCD-EFGH),
 *               and shows the code plus a QR code of the approve URL
 *               (<app>/link?code=ABCD-EFGH).
 *   2. info     A signed-in phone or browser (the APPROVER) scans the QR code or
 *               types the code. It sees what device asked, from roughly where,
 *               and when. Looking a request up marks it "scanned", so the TV can
 *               say "Check your phone".
 *   3. approve  The approver taps Approve. We mint a real Better Auth magic link
 *               token for the APPROVER's account, kept only in a short-lived
 *               result row. Deny closes the request with nothing minted.
 *   4. poll     The requester polls with its secret. Once approved, the verify
 *               URL is handed over ONCE. A browser navigates to it; the native
 *               app posts its token to /magic-link/verify. Either way Better
 *               Auth sets the session itself, with every hook it normally runs.
 *
 * Differences from the email flow (./linkSignIn.ts), and why:
 *
 *  - The account is chosen by whoever APPROVES, not typed by whoever asks. The
 *    requester never names an email, so a stranger cannot start a request
 *    against your address and a TV never needs a keyboard.
 *  - So approval needs a signed-in session, and the user code is the only thing
 *    that ties the two screens together. It is 8 characters from a 28-letter
 *    alphabet (about 3.8e11 values), lives 10 minutes, can only be looked up by
 *    a signed-in account, and failed lookups are rate limited per account.
 *  - The risk worth naming is someone ELSE showing you their code ("scan this to
 *    claim your prize"): approving would sign THEIR screen into YOUR account.
 *    The approval screens say plainly that another device is being signed in,
 *    show its device and rough location, and tell people not to approve a code
 *    someone sent them. That is the same defence every TV sign-in relies on.
 *
 * Rows live in Better Auth's `verification` table (no migration). Only a hash of
 * the poll secret is stored. The user code is stored in clear because it is the
 * lookup key; it is useless without a signed-in account and expires quickly.
 *
 * This file has no runtime imports so the node test runner can load it as-is.
 */

/** How long a code can be scanned and approved. */
export const REQUEST_TTL_MS = 10 * 60_000
/** How long an approval waits for the requester to collect it. Matches Better
 *  Auth's default magic link life (300s), since the token expires then anyway. */
export const RESULT_TTL_MS = 5 * 60_000

export const LIMITS = {
  windowMs: 10 * 60_000,
  /** Requests a single IP may start per window. A TV that sits on the sign-in
   *  screen renews its code every 10 minutes, so this is generous. */
  startPerIp: 30,
  /** Codes a single account may look up and not find, per window. */
  missesPerUser: 10,
}

/** No vowels (no accidental words), no 0/O, 1/I/L. */
export const CODE_ALPHABET = 'BCDFGHJKMNPQRSTVWXZ23456789'
export const CODE_LENGTH = 8

const PREFIX = 'hs-qr-sign-in'
const reqId = (id: string) => `${PREFIX}:req:${id}`
const codeId = (code: string) => `${PREFIX}:code:${code}`
const seenId = (id: string) => `${PREFIX}:seen:${id}`
const doneId = (id: string) => `${PREFIX}:done:${id}`
const rateId = (key: string, bucket: number) => `${PREFIX}:rate:${key}:${bucket}`

export interface StoredRow {
  value: string
  expiresAt: Date
}

/** The slice of Better Auth's internal adapter this flow needs. */
export interface QrStore {
  create(identifier: string, value: string, expiresAt: Date): Promise<void>
  find(identifier: string): Promise<StoredRow | null>
  /** Atomic: the first caller gets the row, everyone after gets null. */
  consume(identifier: string): Promise<StoredRow | null>
  count(identifier: string): Promise<number>
}

export interface Approver {
  userId: string
  email: string
}

export interface QrDeps {
  store: QrStore
  /** Web origins a browser requester's callbackURL may point at. The first one
   *  is also where the approve URL in the QR code points. */
  allowedOrigins: string[]
  /** The mobile app's deep-link scheme, without "://". */
  appScheme: string
  /** Mint a Better Auth magic link for `email` and return its verify URL. */
  mint(email: string, callbackURL: string): Promise<string>
  now?: () => number
}

interface RequestRecord {
  v: 1
  callbackURL: string
  pollHash: string
  userCode: string
  device?: string
  location?: string
  requestedAt: number
}

type Outcome = 'approved' | 'denied'

interface ResultRecord {
  v: 1
  pollHash: string
  outcome: Outcome
  url?: string
}

export type Failure = { ok: false; status: number; error: string }
export type Result<T> = ({ ok: true } & T) | Failure

const fail = (status: number, error: string): Failure => ({ ok: false, status, error })

// ---------------------------------------------------------------- helpers

function toBase64Url(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function randomToken(bytes: number): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(bytes)))
}

/**
 * Uniform over the alphabet: values that would bias the modulo are rejected
 * and redrawn rather than folded in.
 */
export function randomUserCode(): string {
  const n = CODE_ALPHABET.length
  const limit = 256 - (256 % n)
  let out = ''
  while (out.length < CODE_LENGTH) {
    for (const b of crypto.getRandomValues(new Uint8Array(CODE_LENGTH * 2))) {
      if (b < limit && out.length < CODE_LENGTH) out += CODE_ALPHABET[b % n]
    }
  }
  return out
}

/** "abcd efgh", "ABCD-EFGH" and a pasted approve URL all become "ABCDEFGH". */
export function normalizeCode(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 2000) return null
  let raw = input.trim()
  const fromUrl = /[?&#]code=([^&#\s]+)/i.exec(raw)
  if (fromUrl) raw = decodeURIComponent(fromUrl[1])
  const code = raw.toUpperCase().replace(/[^A-Z0-9]/g, '')
  if (code.length !== CODE_LENGTH) return null
  for (const ch of code) if (!CODE_ALPHABET.includes(ch)) return null
  return code
}

/** ABCDEFGH -> ABCD-EFGH, the way both screens show it. */
export function formatCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`
}

export async function hashSecret(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret))
  return toBase64Url(new Uint8Array(digest))
}

/** Compare two equal-length hashes without an early exit. */
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

async function secretMatches(secret: unknown, hash: string): Promise<boolean> {
  if (typeof secret !== 'string' || !secret || secret.length > 200) return false
  return safeEqual(await hashSecret(secret), hash)
}

function parse<T>(row: StoredRow | null, now: number): T | null {
  if (!row || row.expiresAt.getTime() <= now) return null
  try {
    return JSON.parse(row.value) as T
  } catch {
    return null
  }
}

const isId = (id: unknown): id is string =>
  typeof id === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(id)

/** Counts one hit against `key` and reports whether it was already full. */
async function overLimit(store: QrStore, key: string, max: number, now: number): Promise<boolean> {
  const bucket = Math.floor(now / LIMITS.windowMs)
  const id = rateId(key, bucket)
  if ((await store.count(id)) >= max) return true
  await store.create(id, '1', new Date((bucket + 2) * LIMITS.windowMs))
  return false
}

async function isLimited(store: QrStore, key: string, max: number, now: number): Promise<boolean> {
  const bucket = Math.floor(now / LIMITS.windowMs)
  return (await store.count(rateId(key, bucket))) >= max
}

/**
 * Where the session should land. A browser names a page on the web app; the
 * native app names its own scheme (it redeems the token itself and never
 * follows the redirect, but Better Auth still checks the callback's origin).
 */
function validCallback(callbackURL: unknown, deps: QrDeps): string | null {
  if (typeof callbackURL !== 'string' || callbackURL.length > 2000) return null
  if (callbackURL.startsWith(`${deps.appScheme}://`)) return callbackURL
  try {
    const url = new URL(callbackURL)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    return deps.allowedOrigins.includes(url.origin) ? callbackURL : null
  } catch {
    return null
  }
}

/** Free-text device label from the requester, kept short and printable. */
function cleanLabel(label: unknown): string | undefined {
  if (typeof label !== 'string') return undefined
  const cleaned = label.replace(/[^\p{L}\p{N} .,()'/+-]/gu, '').trim().slice(0, 60)
  return cleaned || undefined
}

// ---------------------------------------------------------------- start

export interface StartInput {
  callbackURL: unknown
  /** What the requester says it is ("Android TV", "SHIELD Android TV"). */
  deviceLabel?: unknown
  /** What the user agent says it is, used when there is no label. */
  device?: string
  location?: string
  ip?: string
}

export interface StartOutput {
  requestId: string
  pollSecret: string
  /** ABCD-EFGH, for display. */
  userCode: string
  /** What the QR code encodes. */
  approveUrl: string
  expiresAt: number
}

export async function start(deps: QrDeps, input: StartInput): Promise<Result<StartOutput>> {
  const now = deps.now?.() ?? Date.now()
  const callbackURL = validCallback(input.callbackURL, deps)
  if (!callbackURL) return fail(400, 'invalid_callback')
  const webOrigin = deps.allowedOrigins[0]
  if (!webOrigin) return fail(500, 'unavailable')

  if (
    input.ip &&
    (await overLimit(deps.store, `i:${await hashSecret(input.ip)}`, LIMITS.startPerIp, now))
  ) {
    return fail(429, 'too_many_requests')
  }

  const requestId = randomToken(16)
  const pollSecret = randomToken(32)
  const userCode = randomUserCode()
  const expiresAt = now + REQUEST_TTL_MS
  const device = cleanLabel(input.deviceLabel) ?? input.device
  const record: RequestRecord = {
    v: 1,
    callbackURL,
    pollHash: await hashSecret(pollSecret),
    userCode,
    ...(device ? { device } : {}),
    ...(input.location ? { location: input.location } : {}),
    requestedAt: now,
  }
  await deps.store.create(reqId(requestId), JSON.stringify(record), new Date(expiresAt))
  await deps.store.create(codeId(userCode), requestId, new Date(expiresAt))

  return {
    ok: true,
    requestId,
    pollSecret,
    userCode: formatCode(userCode),
    approveUrl: `${webOrigin}/link?code=${formatCode(userCode)}`,
    expiresAt,
  }
}

// ---------------------------------------------------------------- approver side

async function loadByCode(
  deps: QrDeps,
  approver: Approver,
  code: unknown,
): Promise<Result<{ requestId: string; record: RequestRecord; expiresAt: number }>> {
  const now = deps.now?.() ?? Date.now()
  const missKey = `u:${approver.userId}`
  if (await isLimited(deps.store, missKey, LIMITS.missesPerUser, now)) {
    return fail(429, 'too_many_requests')
  }
  const miss = async () => {
    await overLimit(deps.store, missKey, LIMITS.missesPerUser, now)
    return fail(404, 'not_found')
  }

  const normalized = normalizeCode(code)
  if (!normalized) return miss()
  const pointer = await deps.store.find(codeId(normalized))
  if (!pointer || pointer.expiresAt.getTime() <= now || !isId(pointer.value)) return miss()
  const row = await deps.store.find(reqId(pointer.value))
  const record = parse<RequestRecord>(row, now)
  if (!record || !row || record.userCode !== normalized) return miss()
  return { ok: true, requestId: pointer.value, record, expiresAt: row.expiresAt.getTime() }
}

export interface InfoOutput {
  userCode: string
  device?: string
  location?: string
  requestedAt: number
  expiresAt: number
}

export async function info(
  deps: QrDeps,
  approver: Approver,
  code: unknown,
): Promise<Result<InfoOutput>> {
  const loaded = await loadByCode(deps, approver, code)
  if (!loaded.ok) return loaded
  const { requestId, record, expiresAt } = loaded
  // Lets the waiting screen say "Check your phone". Best effort: a second look
  // just adds a row that expires with the request.
  await deps.store.create(seenId(requestId), '1', new Date(expiresAt))
  return {
    ok: true,
    userCode: formatCode(record.userCode),
    ...(record.device ? { device: record.device } : {}),
    ...(record.location ? { location: record.location } : {}),
    requestedAt: record.requestedAt,
    expiresAt,
  }
}

/**
 * Close a request. The request row is consumed atomically, so of two racing
 * decisions exactly one wins; the loser sees `already_used`.
 *
 * On approval the token is minted BEFORE the consume: a mint that fails leaves
 * the request open to try again, and a race loser only leaves an unused token
 * that nobody ever sees and that expires on its own.
 */
async function decide(
  deps: QrDeps,
  approver: Approver,
  code: unknown,
  outcome: Outcome,
): Promise<Result<object>> {
  const loaded = await loadByCode(deps, approver, code)
  if (!loaded.ok) return loaded
  const { requestId, record } = loaded
  const url =
    outcome === 'approved' ? await deps.mint(approver.email, record.callbackURL) : undefined
  const consumed = await deps.store.consume(reqId(requestId))
  if (!consumed) return fail(409, 'already_used')
  await deps.store.consume(codeId(record.userCode))
  const now = deps.now?.() ?? Date.now()
  const result: ResultRecord = {
    v: 1,
    pollHash: record.pollHash,
    outcome,
    ...(url ? { url } : {}),
  }
  await deps.store.create(doneId(requestId), JSON.stringify(result), new Date(now + RESULT_TTL_MS))
  return { ok: true }
}

export const approve = (deps: QrDeps, approver: Approver, code: unknown) =>
  decide(deps, approver, code, 'approved')

export const deny = (deps: QrDeps, approver: Approver, code: unknown) =>
  decide(deps, approver, code, 'denied')

// ---------------------------------------------------------------- requester side

export type PollStatus = 'pending' | 'scanned' | 'approved' | 'denied' | 'gone'

export async function poll(
  deps: QrDeps,
  requestId: unknown,
  pollSecret: unknown,
): Promise<Result<{ status: PollStatus; url?: string }>> {
  const now = deps.now?.() ?? Date.now()
  if (!isId(requestId)) return { ok: true, status: 'gone' }

  const done = parse<ResultRecord>(await deps.store.find(doneId(requestId)), now)
  if (done && (await secretMatches(pollSecret, done.pollHash))) {
    if (done.outcome !== 'approved') return { ok: true, status: done.outcome }
    // Released once: a second poll (or a copied secret) finds nothing.
    const taken = parse<ResultRecord>(await deps.store.consume(doneId(requestId)), now)
    if (!taken?.url) return { ok: true, status: 'gone' }
    return { ok: true, status: 'approved', url: taken.url }
  }

  const pending = parse<RequestRecord>(await deps.store.find(reqId(requestId)), now)
  if (pending && (await secretMatches(pollSecret, pending.pollHash))) {
    const seen = await deps.store.find(seenId(requestId))
    return { ok: true, status: seen && seen.expiresAt.getTime() > now ? 'scanned' : 'pending' }
  }

  return { ok: true, status: 'gone' }
}
