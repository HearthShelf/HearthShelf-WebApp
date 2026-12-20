/**
 * Contact links ("find me elsewhere").
 *
 * User-facing (bearer token):
 *   GET  /account/contacts                    - my links + per-server show/hide
 *   PUT  /account/contacts                    - replace my links { links }
 *   PUT  /account/contacts/servers/:serverId  - show/hide on one server { shared }
 *
 * Server-to-server (HS authenticates with its server secret):
 *   POST /servers/contacts-for-server  { server_id, server_secret, user_ids }
 *        -> { contacts: { [userId]: links } } for members who show them there.
 *
 * Model and reasoning: migrations/0021_contact_links.sql.
 */
import { Hono, type Context } from 'hono'
import type { Env } from '../types'
import { bearer } from '../lib/clerk'
import { verifyIdentity, AuthError, type AuthIdentity } from '../lib/identity'
import { getServer } from '../lib/db'
import { sha256Hex, timingSafeEqual } from '../lib/ids'
import {
  contactsForServer,
  getContactLinks,
  listContactShares,
  setContactLinks,
  setContactShare,
} from '../lib/contacts'

export const contacts = new Hono<{ Bindings: Env }>()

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

async function settingsFor(env: Env, userId: string) {
  const [links, shares] = await Promise.all([
    getContactLinks(env, userId),
    listContactShares(env, userId),
  ])
  return {
    links,
    servers: shares.map((s) => ({
      serverId: s.server_id,
      name: s.name || 'HearthShelf server',
      shared: s.share_contacts === 1,
    })),
  }
}

contacts.get('/account/contacts', async (c) => {
  const user = await requireUser(c)
  if (!user) return c.json({ error: 'unauthorized' }, 401)
  return c.json(await settingsFor(c.env, user.userId))
})

contacts.put('/account/contacts', async (c) => {
  const user = await requireUser(c)
  if (!user) return c.json({ error: 'unauthorized' }, 401)
  let body: { links?: unknown }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'invalid_body' }, 400)
  }
  if (!Array.isArray(body.links)) return c.json({ error: 'links_required' }, 400)
  await setContactLinks(c.env, user.userId, body.links)
  return c.json(await settingsFor(c.env, user.userId))
})

contacts.put('/account/contacts/servers/:serverId', async (c) => {
  const user = await requireUser(c)
  if (!user) return c.json({ error: 'unauthorized' }, 401)
  let body: { shared?: unknown }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'invalid_body' }, 400)
  }
  if (typeof body.shared !== 'boolean') return c.json({ error: 'shared_required' }, 400)
  const ok = await setContactShare(c.env, user.userId, c.req.param('serverId'), body.shared)
  if (!ok) return c.json({ error: 'not_linked' }, 404)
  return c.json(await settingsFor(c.env, user.userId))
})

contacts.post('/servers/contacts-for-server', async (c) => {
  let body: { server_id?: string; server_secret?: string; user_ids?: unknown }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'invalid_body' }, 400)
  }
  const serverId = (body.server_id || '').trim()
  const secret = body.server_secret || ''
  if (!serverId || !secret) return c.json({ error: 'server_id and server_secret required' }, 400)
  const server = await getServer(c.env, serverId)
  if (!server) return c.json({ error: 'server_unknown' }, 404)
  if (!timingSafeEqual(await sha256Hex(secret), server.server_secret_hash)) {
    return c.json({ error: 'bad_server_secret' }, 401)
  }
  const ids = Array.isArray(body.user_ids) ? (body.user_ids as unknown[]) : []
  const contacts = await contactsForServer(
    c.env,
    serverId,
    ids.filter((x): x is string => typeof x === 'string'),
  )
  return c.json({ contacts })
})
