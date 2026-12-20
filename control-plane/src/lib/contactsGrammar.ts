// COPY of @hearthshelf/core src/lib/contacts.ts (HearthShelf-Core). The control
// plane does not take the core submodule, so the grammar is duplicated here -
// keep the two identical. The control plane is what cleans every stored link, so
// a drift here would let through (or drop) handles the apps disagree about.
// Kept free of imports so `node --test` can load it directly.

// Contact links: "find me elsewhere" handles a user adds to their HearthShelf
// account (Discord, Bluesky, ...) and chooses, server by server, whether to show.
//
// They live on the hosted account, not on any one box: one set of handles
// follows the person everywhere, and each linked server gets its own "show my
// contact links here" switch (off until turned on). A box asks the control plane
// for a member's links only when it builds that member's profile, and only gets
// them for servers the member switched on.
//
// This file is the one grammar every surface shares: which kinds exist, how a
// pasted value is cleaned, and what tapping one does. The control plane keeps a
// copy of `normalizeContactLink` (it does not take this submodule); the two MUST
// stay equal. See HearthShelf-WebApp/control-plane/src/lib/contacts.ts.

export type ContactKind =
  'discord' | 'bluesky' | 'mastodon' | 'storygraph' | 'goodreads' | 'website' | 'email'

export const CONTACT_KINDS: ContactKind[] = [
  'discord',
  'bluesky',
  'mastodon',
  'storygraph',
  'goodreads',
  'website',
  'email',
]

/** One handle. `value` is always the cleaned form (see normalizeContactLink).
 *  `discordId` is Discord's long numeric user id - optional, and the only thing
 *  Discord will open a profile from (it has no username links). */
export interface HSContactLink {
  kind: ContactKind
  value: string
  discordId?: string
}

/** How many links one account may keep. A profile row, not a link farm. */
export const MAX_CONTACT_LINKS = 10

export const CONTACT_LABELS: Record<ContactKind, string> = {
  discord: 'Discord',
  bluesky: 'Bluesky',
  mastodon: 'Mastodon',
  storygraph: 'StoryGraph',
  goodreads: 'Goodreads',
  website: 'Website',
  email: 'Email',
}

/** Placeholder text for the editor's input, one per kind. */
export const CONTACT_PLACEHOLDERS: Record<ContactKind, string> = {
  discord: 'your_username',
  bluesky: 'you.bsky.social',
  mastodon: '@you@mastodon.social',
  storygraph: 'your_username',
  goodreads: 'https://www.goodreads.com/user/show/12345-you',
  website: 'https://example.com',
  email: 'you@example.com',
}

// Core has no DOM lib; URL exists on every runtime we ship to (browsers, RN,
// Node, Workers), so describe just the parts used here.
interface URLLike {
  protocol: string
  hostname: string
  pathname: string
  hash: string
  toString(): string
}
declare const URL: { new (url: string): URLLike }

const DISCORD_NAME = /^[a-z0-9_.]{2,32}$/
const DISCORD_ID = /^\d{17,20}$/
const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/
const SIMPLE_NAME = /^[a-z0-9_.-]{1,40}$/i
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,253}\.[a-z]{2,63}$/i

function httpsUrl(raw: string): URLLike | null {
  let s = raw.trim()
  if (!s) return null
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s
  try {
    const u = new URL(s)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
    if (!HOST.test(u.hostname.toLowerCase())) return null
    u.protocol = 'https:'
    return u
  } catch {
    return null
  }
}

/**
 * Clean one pasted handle, or return null when it isn't a valid one. Accepts the
 * shapes people actually paste: "@name", full profile URLs, stray spaces.
 * The result is what gets stored and shown.
 */
export function normalizeContactLink(input: {
  kind?: unknown
  value?: unknown
  discordId?: unknown
}): HSContactLink | null {
  const kind = input.kind as ContactKind
  if (!CONTACT_KINDS.includes(kind)) return null
  const raw = typeof input.value === 'string' ? input.value.trim() : ''
  if (!raw || raw.length > 300) return null

  switch (kind) {
    case 'discord': {
      // Discord dropped the #1234 tags; names are lowercase, 2-32 chars.
      const name = raw.replace(/^@/, '').toLowerCase()
      if (!DISCORD_NAME.test(name)) return null
      const id = typeof input.discordId === 'string' ? input.discordId.trim() : ''
      if (id && !DISCORD_ID.test(id)) return null
      return id ? { kind, value: name, discordId: id } : { kind, value: name }
    }
    case 'bluesky': {
      let h = raw.replace(/^@/, '')
      const m = h.match(/bsky\.app\/profile\/([^/?#]+)/i)
      if (m) h = m[1]
      h = h.toLowerCase()
      // A bare name is shorthand for the default host.
      if (!h.includes('.')) h += '.bsky.social'
      return HOST.test(h) ? { kind, value: h } : null
    }
    case 'mastodon': {
      // "@user@host", "user@host", or "https://host/@user".
      let user = ''
      let host = ''
      const url = /^https?:\/\//i.test(raw) ? httpsUrl(raw) : null
      if (url) {
        const m = url.pathname.match(/^\/@([^/]+)\/?$/)
        if (!m) return null
        user = m[1]
        host = url.hostname
      } else {
        const m = raw.match(/^@?([^@\s]+)@([^@\s]+)$/)
        if (!m) return null
        user = m[1]
        host = m[2]
      }
      host = host.toLowerCase()
      if (!/^[a-z0-9_]{1,30}$/i.test(user) || !HOST.test(host)) return null
      return { kind, value: `@${user}@${host}` }
    }
    case 'storygraph': {
      let name = raw.replace(/^@/, '')
      const m = name.match(/thestorygraph\.com\/profile\/([^/?#]+)/i)
      if (m) name = m[1]
      return SIMPLE_NAME.test(name) ? { kind, value: name } : null
    }
    case 'goodreads': {
      // Goodreads profiles are numbered ("/user/show/12345-name"), so only a
      // profile URL can open one.
      const url = httpsUrl(raw)
      if (!url || !/(^|\.)goodreads\.com$/.test(url.hostname.toLowerCase())) return null
      const m = url.pathname.match(/^\/(user\/show|author\/show)\/(\d+[^/]*)\/?$/)
      if (!m) return null
      return { kind, value: `https://www.goodreads.com/${m[1]}/${m[2]}` }
    }
    case 'website': {
      const url = httpsUrl(raw)
      if (!url) return null
      url.hash = ''
      return { kind, value: url.toString().replace(/\/$/, '') }
    }
    case 'email': {
      const e = raw.replace(/^mailto:/i, '')
      return EMAIL.test(e) ? { kind, value: e } : null
    }
  }
  return null
}

/** Clean a whole list: drops invalid and duplicate entries, keeps order, caps
 *  the length. */
export function normalizeContactLinks(input: unknown): HSContactLink[] {
  if (!Array.isArray(input)) return []
  const out: HSContactLink[] = []
  const seen = new Set<string>()
  for (const item of input) {
    if (!item || typeof item !== 'object') continue
    const link = normalizeContactLink(item as Record<string, unknown>)
    if (!link) continue
    const key = `${link.kind}|${link.value.toLowerCase()}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(link)
    if (out.length >= MAX_CONTACT_LINKS) break
  }
  return out
}

/**
 * What tapping a link does. `href` opens a page or app. `copy` is text to put on
 * the clipboard first: Discord has no way to open a profile from a username, so
 * without a `discordId` the best we can do is copy the name and open Discord.
 */
export interface ContactAction {
  href: string
  copy?: string
  /** Short line to show after a copy, e.g. "Username copied". */
  hint?: string
  /** Text shown on the chip. */
  display: string
}

export function contactAction(link: HSContactLink): ContactAction {
  const v = link.value
  switch (link.kind) {
    case 'discord':
      return link.discordId
        ? { href: `https://discord.com/users/${link.discordId}`, display: v }
        : {
            href: 'https://discord.com/app',
            copy: v,
            hint: 'Discord username copied',
            display: v,
          }
    case 'bluesky':
      return { href: `https://bsky.app/profile/${v}`, display: '@' + v }
    case 'mastodon': {
      const [, user, host] = v.split('@')
      return { href: `https://${host}/@${user}`, display: v }
    }
    case 'storygraph':
      return { href: `https://app.thestorygraph.com/profile/${v}`, display: v }
    case 'goodreads': {
      const slug = v.split('/').pop() || ''
      const name = slug.replace(/^\d+-?/, '').replace(/[-_]+/g, ' ')
      return { href: v, display: name || 'Goodreads profile' }
    }
    case 'website':
      return { href: v, display: v.replace(/^https?:\/\/(www\.)?/, '') }
    case 'email':
      return { href: `mailto:${v}`, display: v }
  }
}

/** Icon-font glyph per kind. Brand logos aren't in the font, so each uses the
 *  closest plain symbol. */
export const CONTACT_ICONS: Record<ContactKind, string> = {
  discord: 'forum',
  bluesky: 'cloud',
  mastodon: 'tag',
  storygraph: 'auto_stories',
  goodreads: 'menu_book',
  website: 'language',
  email: 'mail',
}

// --- Account API shapes (control plane, app.hearthshelf.com) ---------------

/** One linked server and whether this account shows its contact links there. */
export interface HSContactServerShare {
  serverId: string
  name: string
  shared: boolean
}

/** GET /account/contacts */
export interface HSContactSettings {
  links: HSContactLink[]
  servers: HSContactServerShare[]
}
