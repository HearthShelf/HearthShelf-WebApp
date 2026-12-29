/**
 * Admin client for plugins (/hs/plugins on the connected server's HearthShelf
 * backend): features added to that server with a click.
 */
import { getAbsToken } from '@/lib/absTokens'
import type {
  HSPluginAction,
  HSPluginId,
  HSPluginsResponse,
  HSPluginStatus,
  HSWrittenBookStatus,
} from '@hearthshelf/core'
import type { AbsTarget } from './absLibrary'

export const pluginKeys = {
  all: (serverId: string) => ['plugins', serverId] as const,
  book: (serverId: string, itemId: string) => ['plugins', serverId, 'audio-text', itemId] as const,
}

async function request<T>(t: AbsTarget, path: string, method: 'GET' | 'POST' = 'GET'): Promise<T> {
  const token = getAbsToken(t.serverId)
  if (!token) throw new Error('no token')
  const res = await fetch(`${t.serverUrl.replace(/\/$/, '')}/hs/plugins${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}` },
  })
  const body = (await res.json().catch(() => null)) as (T & { error?: string }) | null
  if (!res.ok) throw new Error(body?.error ?? String(res.status))
  // A server without a HearthShelf backend can answer with a web page.
  if (!body) throw new Error('not_found')
  return body
}

/** Null when the server's HearthShelf is too old to have plugins. */
export async function getPlugins(t: AbsTarget): Promise<HSPluginStatus[] | null> {
  try {
    return (await request<HSPluginsResponse>(t, '')).plugins ?? null
  } catch (err) {
    if (err instanceof Error && (err.message === 'not_found' || err.message === '404')) return null
    throw err
  }
}

export const pluginAction = (t: AbsTarget, id: HSPluginId, action: HSPluginAction) =>
  request<HSPluginStatus>(t, `/${id}/${action}`, 'POST')

const bookPath = (itemId: string) => `/audio-text/books/${encodeURIComponent(itemId)}`

export const getWrittenBook = (t: AbsTarget, itemId: string) =>
  request<HSWrittenBookStatus>(t, bookPath(itemId))

export const askForWrittenBook = (t: AbsTarget, itemId: string) =>
  request<HSWrittenBookStatus>(t, bookPath(itemId), 'POST')
