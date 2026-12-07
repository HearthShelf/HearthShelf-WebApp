/**
 * Share links - storage and validation.
 *
 * Read migrations/0020_share_links.sql first: it carries the reasoning for why a
 * row describes a BOOK rather than a copy of one, and why this lives on the
 * hosted plane at all.
 *
 * The URL grammar itself is NOT defined here - it lives in @hearthshelf/core
 * (src/lib/share.ts) so the Worker that mints ids, the SPA that resolves them and
 * the mobile app that does both cannot drift. This file owns only what the
 * database needs: minting an id, writing a row, reading it back, and refusing
 * input that would make the public endpoint a liability.
 */
import type { Env } from '../types'

/** `Date.now()` inlined rather than imported from ./ids.
 *
 *  Not a style preference: the validation half of this file (cleanShareInput,
 *  normalizeShareId, shareId) is unit-tested by `node --test` importing the
 *  TypeScript source directly, and Node's ESM resolver will not follow this
 *  repo's extensionless `./ids` specifier the way wrangler's bundler does. The
 *  rest of the file keeps the repo convention; this one function is small
 *  enough that inlining it costs nothing and keeps the module testable without
 *  a loader hook. */
function now(): number {
  return Date.now()
}

/** Mirrors SHARE_ID_ALPHABET in @hearthshelf/core. Duplicated rather than
 *  imported because the control plane does not take the core submodule - but the
 *  two MUST stay equal, and `isShareId` in core is what validates reads. */
const SHARE_ID_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const SHARE_ID_LENGTH = 8

/** How many links one account may create per rolling day. Generous for a human
 *  recommending books; low enough that a stolen token cannot turn the table into
 *  free hosting. */
const CREATE_PER_DAY = 100
const CREATE_WINDOW_MS = 24 * 60 * 60 * 1000

/** Field caps. These are bibliographic strings, not prose: anything longer is a
 *  mistake or an attempt to use the row as storage. Values are truncated rather
 *  than rejected, so a book with a genuinely enormous subtitle still shares. */
const MAX_TITLE = 500
const MAX_FIELD = 300
const MAX_URL = 2000

export interface ShareRow {
  id: string
  created_by: string
  title: string
  author: string | null
  narrator: string | null
  asin: string | null
  series: string | null
  cover_url: string | null
  duration: number | null
  start_time: number | null
  chapter_title: string | null
  created_at: number
  expires_at: number | null
}

/** What the public resolve endpoint returns. Deliberately omits `created_by`
 *  and `created_at`: a recipient learns what the book is, not who sent it. */
export interface PublicShare {
  id: string
  title: string
  author: string | null
  narrator: string | null
  asin: string | null
  series: string | null
  coverUrl: string | null
  duration: number | null
  /** Seconds, or null for "the book" rather than "second 0". */
  t: number | null
  chapterTitle: string | null
  expiresAt: number | null
}

export function toPublicShare(row: ShareRow): PublicShare {
  return {
    id: row.id,
    title: row.title,
    author: row.author,
    narrator: row.narrator,
    asin: row.asin,
    series: row.series,
    coverUrl: row.cover_url,
    duration: row.duration,
    t: row.start_time,
    chapterTitle: row.chapter_title,
    expiresAt: row.expires_at,
  }
}

/** Mint a public share id from the unambiguous alphabet via Web Crypto.
 *
 *  Modulo over a 31-char alphabet from 256 values is very slightly biased; that
 *  is irrelevant here because the id is a lookup key, not a secret - guessing is
 *  defended against by the fact that a hit reveals only a book title. */
export function shareId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(SHARE_ID_LENGTH))
  let out = ''
  for (let i = 0; i < SHARE_ID_LENGTH; i++) {
    out += SHARE_ID_ALPHABET[bytes[i] % SHARE_ID_ALPHABET.length]
  }
  return out
}

/** Validate an id arriving from a URL before it reaches the database. */
export function isShareId(value: string | null | undefined): boolean {
  if (!value || value.length !== SHARE_ID_LENGTH) return false
  for (const ch of value) {
    if (!SHARE_ID_ALPHABET.includes(ch)) return false
  }
  return true
}

/** Uppercase and strip separators so a hand-typed or chat-mangled id resolves.
 *  Returns '' when the result is not a well-formed id. */
export function normalizeShareId(raw: string | null | undefined): string {
  if (!raw) return ''
  const bare = raw.toUpperCase().replace(/[^A-Z0-9]/g, '')
  // 0/1 are not in the alphabet, so they can only be a mis-copy of O/I - which
  // are not in it either. Unrecoverable, so reject rather than guess.
  if (/[OIL01]/.test(bare)) return ''
  return isShareId(bare) ? bare : ''
}

export interface CreateShareInput {
  title?: unknown
  author?: unknown
  narrator?: unknown
  asin?: unknown
  series?: unknown
  coverUrl?: unknown
  duration?: unknown
  t?: unknown
  chapterTitle?: unknown
  expiresInDays?: unknown
}

export interface CleanShare {
  title: string
  author: string | null
  narrator: string | null
  asin: string | null
  series: string | null
  coverUrl: string | null
  duration: number | null
  t: number | null
  chapterTitle: string | null
  expiresAt: number | null
}

/**
 * Clean a create request into exactly what the row may hold.
 *
 * Everything is treated as hostile: the body comes from a client, and whatever
 * survives here is later served to strangers from a public, CORS-open endpoint.
 * Strings are trimmed, capped and kept as text (never interpolated into markup
 * by the Worker); numbers are floored and clamped; the cover URL must be https.
 *
 * Returns a reason string instead of throwing when the input cannot be used at
 * all, so the route can answer 400 with something a client can log.
 */
export function cleanShareInput(input: CreateShareInput): { ok: true; value: CleanShare } | { ok: false; reason: string } {
  const title = text(input.title, MAX_TITLE)
  if (!title) return { ok: false, reason: 'title_required' }

  const coverUrl = text(input.coverUrl, MAX_URL)
  if (coverUrl && !/^https:\/\//i.test(coverUrl)) {
    // http:// would be a mixed-content image on the landing page, and a
    // javascript:/data: URL would be an injection vector the moment any client
    // put it in an href rather than an <img src>. https or nothing.
    return { ok: false, reason: 'cover_url_must_be_https' }
  }

  const duration = positiveInt(input.duration)
  let t = positiveInt(input.t)
  // A position past the end of the book is a client bug; clamp rather than
  // refuse, so the link still works and just opens at the end.
  if (t !== null && duration !== null && t > duration) t = duration

  const days = positiveInt(input.expiresInDays)
  // No expiry is the default: a link someone texted a year ago should still
  // open the book. A caller that wants one is capped at ~5 years, past which
  // "expires" is a fiction anyway.
  const expiresAt = days === null || days === 0 ? null : now() + Math.min(days, 1825) * 86_400_000

  return {
    ok: true,
    value: {
      title,
      author: text(input.author, MAX_FIELD),
      narrator: text(input.narrator, MAX_FIELD),
      // ASINs are alphanumeric; anything else is not an ASIN and would only
      // pollute the one identity we match on first.
      asin: asinOrNull(input.asin),
      series: text(input.series, MAX_FIELD),
      coverUrl,
      duration,
      t,
      chapterTitle: text(input.chapterTitle, MAX_FIELD),
      expiresAt,
    },
  }
}

function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  // Strip control characters: they render as nothing but can break a log line
  // or a terminal that echoes the value.
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim()
  if (!clean) return null
  return clean.length > max ? clean.slice(0, max) : clean
}

function positiveInt(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
  if (!Number.isFinite(n) || n < 0) return null
  return Math.floor(n)
}

function asinOrNull(value: unknown): string | null {
  const raw = text(value, 32)
  if (!raw) return null
  return /^[A-Za-z0-9]{6,20}$/.test(raw) ? raw.toUpperCase() : null
}

/** True when this account has already created its daily allowance. Counts real
 *  rows rather than a separate attempts table: a create that produced a link is
 *  the thing worth limiting, and deleting links frees allowance, which is fine. */
export async function createRateLimited(env: Env, userId: string): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM share_links WHERE created_by = ? AND created_at > ?`,
  )
    .bind(userId, now() - CREATE_WINDOW_MS)
    .first<{ n: number }>()
  return (row?.n ?? 0) >= CREATE_PER_DAY
}

/** Insert a link. Retries on the astronomically unlikely id collision rather
 *  than failing the user's share. */
export async function createShare(
  env: Env,
  userId: string,
  value: CleanShare,
): Promise<ShareRow> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const id = shareId()
    const row: ShareRow = {
      id,
      created_by: userId,
      title: value.title,
      author: value.author,
      narrator: value.narrator,
      asin: value.asin,
      series: value.series,
      cover_url: value.coverUrl,
      duration: value.duration,
      start_time: value.t,
      chapter_title: value.chapterTitle,
      created_at: now(),
      expires_at: value.expiresAt,
    }
    try {
      await env.DB.prepare(
        `INSERT INTO share_links
           (id, created_by, title, author, narrator, asin, series, cover_url,
            duration, start_time, chapter_title, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          row.id,
          row.created_by,
          row.title,
          row.author,
          row.narrator,
          row.asin,
          row.series,
          row.cover_url,
          row.duration,
          row.start_time,
          row.chapter_title,
          row.created_at,
          row.expires_at,
        )
        .run()
      return row
    } catch (err) {
      // Only a primary-key clash is worth retrying; anything else is a real
      // failure the caller must see.
      if (!/UNIQUE|PRIMARY KEY/i.test(String(err))) throw err
    }
  }
  throw new Error('could not mint a unique share id')
}

/** Read a link. Returns null for unknown AND for expired, so a caller cannot
 *  accidentally serve a dead link by forgetting to check. */
export async function getShare(env: Env, id: string): Promise<ShareRow | null> {
  const row = await env.DB.prepare(`SELECT * FROM share_links WHERE id = ?`)
    .bind(id)
    .first<ShareRow>()
  if (!row) return null
  if (row.expires_at !== null && row.expires_at < now()) return null
  return row
}

/** The creator's own links, newest first. */
export async function listSharesForUser(env: Env, userId: string, limit = 50): Promise<ShareRow[]> {
  const res = await env.DB.prepare(
    `SELECT * FROM share_links WHERE created_by = ? ORDER BY created_at DESC LIMIT ?`,
  )
    .bind(userId, Math.min(Math.max(limit, 1), 200))
    .all<ShareRow>()
  return res.results ?? []
}

/** Revoke. Scoped to the creator in SQL, so a wrong id cannot delete someone
 *  else's link even if the route's check were ever removed. Returns whether a
 *  row went away. */
export async function deleteShare(env: Env, userId: string, id: string): Promise<boolean> {
  const res = await env.DB.prepare(`DELETE FROM share_links WHERE id = ? AND created_by = ?`)
    .bind(id, userId)
    .run()
  return (res.meta?.changes ?? 0) > 0
}

/** Opportunistic cleanup of expired rows, same pattern as sweepDeviceCodes.
 *  Best-effort: called from a resolve via waitUntil, never blocking a response. */
export async function sweepExpiredShares(env: Env): Promise<void> {
  await env.DB.prepare(`DELETE FROM share_links WHERE expires_at IS NOT NULL AND expires_at < ?`)
    .bind(now())
    .run()
}
