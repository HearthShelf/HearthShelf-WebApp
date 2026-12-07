/**
 * Share links.
 *
 *   POST   /share       create a link (authenticated)
 *   GET    /share/:id   resolve a link (PUBLIC, no auth, open CORS)
 *   GET    /share       the caller's own links (authenticated)
 *   DELETE /share/:id   revoke one of your own (authenticated)
 *
 * Read lib/share.ts and migrations/0020_share_links.sql first.
 *
 * THE RESOLVE ROUTE IS PUBLIC AND THAT IS THE WHOLE FEATURE. Every other route
 * in this Worker is pinned to app.hearthshelf.com by the CORS gate in index.ts;
 * this one must be readable from anywhere, because the recipient of a shared book
 * link is usually a stranger - possibly reading it through their OWN self-hosted
 * HearthShelf on a domain we have never heard of. index.ts therefore mounts
 * open CORS for `/share/*` BEFORE the pinned gate, next to /releases/* and
 * /stats/*. If that ordering is ever changed, sharing silently stops working for
 * everyone except app.hearthshelf.com itself.
 *
 * What the public route may return is correspondingly narrow: `toPublicShare`
 * drops `created_by` and `created_at`, so resolving a link tells the reader what
 * the book is and nothing about who sent it or where it came from. There is no
 * endpoint that lists links by book, so the id space cannot be walked for
 * "who shared what".
 */
import { Hono, type Context } from 'hono'
import type { Env } from '../types'
import { bearer } from '../lib/clerk'
import { verifyIdentity, AuthError, type AuthIdentity } from '../lib/identity'
import {
  cleanShareInput,
  createRateLimited,
  createShare,
  deleteShare,
  getShare,
  listSharesForUser,
  normalizeShareId,
  sweepExpiredShares,
  toPublicShare,
} from '../lib/share'

export const share = new Hono<{ Bindings: Env }>()

async function requireUser(c: Context<{ Bindings: Env }>): Promise<AuthIdentity | null> {
  const token = bearer(c.req.header('Authorization') ?? null)
  if (!token) return null
  try {
    return await verifyIdentity(c.env, token)
  } catch (err) {
    if (err instanceof AuthError) return null
    throw err
  }
}

/** The origin share URLs are built against. Configurable so a preview
 *  deployment mints links that resolve against itself rather than production. */
function appOrigin(env: Env): string {
  const first = (env.APP_ORIGINS || 'https://app.hearthshelf.com').split(',')[0]?.trim()
  return (first || 'https://app.hearthshelf.com').replace(/\/+$/, '')
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

/**
 * Any signed-in user may create a link. This is not an oversight: a share link
 * carries bibliographic facts and no audio, no library listing and no server
 * address, so it needs no privilege. It is deliberately unlike ABS's native
 * share, which is admin-only because it publishes the audio file.
 */
share.post('/share', async (c) => {
  const user = await requireUser(c)
  if (!user) return c.json({ error: 'unauthorized' }, 401)

  let body: unknown
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'invalid_json' }, 400)
  }
  if (!body || typeof body !== 'object') return c.json({ error: 'invalid_body' }, 400)

  const cleaned = cleanShareInput(body as Record<string, unknown>)
  if (!cleaned.ok) return c.json({ error: cleaned.reason }, 400)

  if (await createRateLimited(c.env, user.userId)) {
    return c.json({ error: 'rate_limited', detail: 'too many share links today' }, 429)
  }

  const row = await createShare(c.env, user.userId, cleaned.value)
  // Build the URL here rather than in the client so every surface emits the
  // same shape, and so a preview deployment self-references.
  const base = `${appOrigin(c.env)}/share/${row.id}`
  const url = row.start_time && row.start_time > 0 ? `${base}?t=${row.start_time}` : base
  return c.json({ id: row.id, url, share: toPublicShare(row) }, 201)
})

// ---------------------------------------------------------------------------
// Resolve (public)
// ---------------------------------------------------------------------------

share.get('/share/:id', async (c) => {
  // Normalize first: an id arrives from a URL that a human may have retyped or
  // a chat client may have appended punctuation to.
  const id = normalizeShareId(c.req.param('id'))
  if (!id) return c.json({ error: 'not_found' }, 404)

  const row = await getShare(c.env, id)
  if (!row) {
    // Unknown and expired are the same answer on purpose: distinguishing them
    // would confirm that an id once existed.
    return c.json({ error: 'not_found' }, 404)
  }

  // Clear out dead rows while we are here. Best-effort and never blocking.
  c.executionCtx?.waitUntil(sweepExpiredShares(c.env).catch(() => {}))

  // Cacheable: the row is immutable once written, so a popular link can be
  // served from the edge. Short enough that a revoke takes effect promptly.
  c.header('Cache-Control', 'public, max-age=300')
  return c.json(toPublicShare(row))
})

// ---------------------------------------------------------------------------
// Mine / revoke
// ---------------------------------------------------------------------------

share.get('/share', async (c) => {
  const user = await requireUser(c)
  if (!user) return c.json({ error: 'unauthorized' }, 401)
  const rows = await listSharesForUser(c.env, user.userId)
  const origin = appOrigin(c.env)
  return c.json({
    shares: rows.map((row) => ({
      ...toPublicShare(row),
      createdAt: row.created_at,
      url: `${origin}/share/${row.id}`,
    })),
  })
})

share.delete('/share/:id', async (c) => {
  const user = await requireUser(c)
  if (!user) return c.json({ error: 'unauthorized' }, 401)
  const id = normalizeShareId(c.req.param('id'))
  if (!id) return c.json({ error: 'not_found' }, 404)
  // Scoped to the creator in SQL, so this cannot delete someone else's link.
  const gone = await deleteShare(c.env, user.userId, id)
  if (!gone) return c.json({ error: 'not_found' }, 404)
  return c.json({ ok: true })
})
