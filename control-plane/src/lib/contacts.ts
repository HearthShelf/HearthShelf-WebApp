/**
 * Contact links - storage. Read migrations/0021_contact_links.sql for the model
 * (one list per account, a show/hide switch per linked server, off by default).
 * The grammar (kinds, cleaning, limits) is in ./contactsGrammar.
 */
import type { Env } from '../types'
import { normalizeContactLinks, type HSContactLink } from './contactsGrammar'

/** How many members one box may ask about in a single call. A profile asks for
 *  one; this leaves room for a member list without making the endpoint a bulk
 *  export. */
export const CONTACT_LOOKUP_MAX = 50

export async function getContactLinks(env: Env, userId: string): Promise<HSContactLink[]> {
  const row = await env.DB.prepare(`SELECT links_json FROM contact_links WHERE clerk_user_id = ?`)
    .bind(userId)
    .first<{ links_json: string }>()
  return parseLinks(row?.links_json)
}

export async function setContactLinks(
  env: Env,
  userId: string,
  input: unknown,
): Promise<HSContactLink[]> {
  const links = normalizeContactLinks(input)
  if (links.length === 0) {
    await deleteContactLinks(env, userId)
    return links
  }
  await env.DB.prepare(
    `INSERT INTO contact_links (clerk_user_id, links_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (clerk_user_id) DO UPDATE SET links_json = excluded.links_json,
       updated_at = excluded.updated_at`,
  )
    .bind(userId, JSON.stringify(links), Date.now())
    .run()
  return links
}

export async function deleteContactLinks(env: Env, userId: string): Promise<void> {
  await env.DB.prepare(`DELETE FROM contact_links WHERE clerk_user_id = ?`).bind(userId).run()
}

/** Turn showing on or off for one linked server. False when the account is not
 *  linked to that server (nothing to switch). */
export async function setContactShare(
  env: Env,
  userId: string,
  serverId: string,
  shared: boolean,
): Promise<boolean> {
  const r = await env.DB.prepare(
    `UPDATE links SET share_contacts = ? WHERE clerk_user_id = ? AND server_id = ?`,
  )
    .bind(shared ? 1 : 0, userId, serverId)
    .run()
  return (r.meta?.changes ?? 0) > 0
}

export interface ContactShareRow {
  server_id: string
  name: string | null
  share_contacts: number
}

export async function listContactShares(env: Env, userId: string): Promise<ContactShareRow[]> {
  const r = await env.DB.prepare(
    `SELECT l.server_id, COALESCE(l.display_name, s.name) AS name, l.share_contacts
       FROM links l JOIN servers s ON s.server_id = l.server_id
      WHERE l.clerk_user_id = ?
      ORDER BY l.created_at ASC`,
  )
    .bind(userId)
    .all<ContactShareRow>()
  return r.results ?? []
}

/** The links of the named members who show them on this server. Members who
 *  don't, or aren't linked here, are simply absent. */
export async function contactsForServer(
  env: Env,
  serverId: string,
  userIds: string[],
): Promise<Record<string, HSContactLink[]>> {
  const ids = [...new Set(userIds.filter((s) => typeof s === 'string' && s))].slice(
    0,
    CONTACT_LOOKUP_MAX,
  )
  const out: Record<string, HSContactLink[]> = {}
  if (!ids.length) return out
  const r = await env.DB.prepare(
    `SELECT l.clerk_user_id, c.links_json
       FROM links l JOIN contact_links c ON c.clerk_user_id = l.clerk_user_id
      WHERE l.server_id = ? AND l.share_contacts = 1
        AND l.clerk_user_id IN (${ids.map(() => '?').join(',')})`,
  )
    .bind(serverId, ...ids)
    .all<{ clerk_user_id: string; links_json: string }>()
  for (const row of r.results ?? []) {
    const links = parseLinks(row.links_json)
    if (links.length) out[row.clerk_user_id] = links
  }
  return out
}

function parseLinks(json: string | null | undefined): HSContactLink[] {
  if (!json) return []
  try {
    // Re-clean on read: a grammar tightened after a row was written must still
    // never hand a box something the apps would refuse.
    return normalizeContactLinks(JSON.parse(json))
  } catch {
    return []
  }
}
