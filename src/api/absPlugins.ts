/**
 * Admin client for plugins (/hs/plugins on the connected server's HearthShelf
 * backend): features added to that server with a click.
 */
import { getAbsToken } from '@/lib/absTokens'
import type {
  HSAudioTextSettings,
  HSPluginAction,
  HSPluginHistory,
  HSPluginId,
  HSPluginsResponse,
  HSPluginStatus,
  HSReadAlongSettings,
  HSWrittenBookStatus,
} from '@hearthshelf/core'
import type { AbsTarget } from './absLibrary'

export const pluginKeys = {
  all: (serverId: string) => ['plugins', serverId] as const,
  history: (serverId: string, id: HSPluginId) => ['plugins', serverId, id, 'history'] as const,
  book: (serverId: string, itemId: string) => ['plugins', serverId, 'audio-text', itemId] as const,
}

async function request<T>(
  t: AbsTarget,
  path: string,
  method: 'GET' | 'POST' = 'GET',
  body?: unknown,
): Promise<T> {
  const token = getAbsToken(t.serverId)
  if (!token) throw new Error('no token')
  const res = await fetch(`${t.serverUrl.replace(/\/$/, '')}/hs/plugins${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const answer = (await res.json().catch(() => null)) as (T & { error?: string }) | null
  if (!res.ok) throw new Error(answer?.error ?? String(res.status))
  // A server without a HearthShelf backend can answer with a web page.
  if (!answer) throw new Error('not_found')
  return answer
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

export const savePluginSettings = (
  t: AbsTarget,
  id: HSPluginId,
  patch: Partial<HSAudioTextSettings & HSReadAlongSettings>,
) => request<HSPluginStatus>(t, `/${id}/settings`, 'POST', patch)

export const convertAllBooks = (t: AbsTarget, action: 'convert-all' | 'stop-all') =>
  request<HSPluginStatus>(t, `/audio-text/${action}`, 'POST')

export const getPluginHistory = (t: AbsTarget, id: HSPluginId) =>
  request<HSPluginHistory>(t, `/${id}/history`).then((r) => r.events)

const bookPath = (itemId: string) => `/audio-text/books/${encodeURIComponent(itemId)}`

export const getWrittenBook = (t: AbsTarget, itemId: string) =>
  request<HSWrittenBookStatus>(t, bookPath(itemId))

export const askForWrittenBook = (t: AbsTarget, itemId: string) =>
  request<HSWrittenBookStatus>(t, bookPath(itemId), 'POST')
