import { useQuery } from '@tanstack/react-query'
import { getMediaProgress, type MediaProgress } from '@/api/absLibrary'
import { useActiveServer } from '@/hooks/useActiveServer'
import { useConnectActiveServer } from '@/hooks/useConnectActiveServer'

/**
 * A lookup of the user's listening progress for the active server, keyed by
 * libraryItemId for books and by episode id for podcast episodes. Backed by /api/me (mediaProgress[]); shared across
 * tiles, shelves, and detail pages. Refreshed when progress lands: the player
 * invalidates this key after each saveProgress, and mark-finished does too.
 */
export function useMediaProgress(): Map<string, MediaProgress> {
  const { target } = useActiveServer()
  const { connected } = useConnectActiveServer()

  const { data } = useQuery({
    queryKey: ['abs-media-progress', target?.serverId],
    queryFn: () => getMediaProgress(target as NonNullable<typeof target>),
    enabled: Boolean(target) && connected,
    staleTime: 60 * 1000,
  })

  const byId = new Map<string, MediaProgress>()
  for (const p of data ?? []) byId.set(p.episodeId ?? p.libraryItemId, p)
  return byId
}
