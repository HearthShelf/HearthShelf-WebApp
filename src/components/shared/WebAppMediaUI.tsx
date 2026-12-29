import { useMemo, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import { MediaUIProvider, type MediaUI } from '@/components/shared/MediaUIContext'
import { FinishPromptProvider, useFinishPrompt } from '@/components/shared/FinishPrompt'
import { ConfirmProvider } from '@/components/shared/ConfirmPrompt'
import { absMediaUrl } from '@/api/absClient'
import { openItemForPlay, setItemFinished, type AbsTarget } from '@/api/absLibrary'
import { usePlayer } from '@/player/PlayerProvider'
import { resolveForServer } from '@/lib/duplicates'

/**
 * WebApp's implementation of the shared MediaUI capabilities, scoped to one
 * connected server. Cover URLs are per-server (cross-origin + that server's
 * token); item routes are multi-server; play actually loads the book into the
 * global player and starts it.
 *
 * The HearthShelf app will mount its OWN provider (same-origin cover, /book/:id
 * routes, its own player) around the same shared components. Value is memoized
 * so it's referentially stable -> no context-driven re-renders.
 */
export function WebAppMediaUIProvider({
  target,
  children,
}: {
  target: AbsTarget
  children: ReactNode
}) {
  // FinishPromptProvider must wrap the MediaUI value builder so its markFinished
  // capability can open the "when did you finish?" prompt.
  return (
    <FinishPromptProvider>
      <ConfirmProvider>
        <MediaUIValue target={target}>{children}</MediaUIValue>
      </ConfirmProvider>
    </FinishPromptProvider>
  )
}

function MediaUIValue({ target, children }: { target: AbsTarget; children: ReactNode }) {
  const navigate = useNavigate()
  const player = usePlayer()
  const qc = useQueryClient()
  const { promptFinish } = useFinishPrompt()

  const value = useMemo<MediaUI>(
    () => ({
      coverUrl: (itemId, width = 240) =>
        absMediaUrl(target, `/api/items/${encodeURIComponent(itemId)}/cover?width=${width}`),
      // A book the server recorded twice opens (and plays) as the copy kept.
      openItem: (itemId) => navigate(`/book/${resolveForServer(target.serverId, itemId)}`),
      // Fetch the book and start it in the global player (no navigation needed -
      // the docked mini-player surfaces it). Falls back to opening the page if
      // the fetch fails.
      playItem: async (rawItemId, opts) => {
        const itemId = resolveForServer(target.serverId, rawItemId)
        const autoplay = opts?.autoplay ?? true
        try {
          const d = await openItemForPlay(target, itemId)
          player.play({
            serverId: target.serverId,
            serverUrl: target.serverUrl,
            itemId: d.id,
            libraryId: d.libraryId,
            title: d.title,
            author: d.author,
            narrator: d.narrator,
            coverUrl: d.coverUrl,
            tracks: d.tracks,
            fallbackTracks: d.fallbackTracks,
            chapters: d.chapters,
            totalDurationSec: d.durationSec,
            startAtSec: Math.max(0, opts?.startAtSec ?? d.progress?.currentTimeSec ?? 0),
            playSessionId: d.playSessionId,
            autoplay,
          })
          if (opts?.openPlayer) navigate('/player')
          return true
        } catch {
          // A paused pre-load is a background convenience - bouncing the
          // listener to the book page would be a surprise. Let the caller
          // decide (the player screen falls through to its empty state).
          if (autoplay) navigate(`/book/${itemId}`)
          return false
        }
      },
      markFinished: (itemId, finished) => {
        void (async () => {
          // Finishing asks when; unfinishing is instant.
          let finishedAt: number | undefined
          if (finished) {
            const choice = await promptFinish()
            if (!choice) return // dismissed
            finishedAt = choice.finishedAt ?? undefined
          }
          await setItemFinished(target, itemId, finished, finishedAt)
          // Refresh shelves/items so progress + finished state reflect the change.
          qc.invalidateQueries({ queryKey: ['abs-shelves', target.serverId] })
          qc.invalidateQueries({ queryKey: ['abs-item', target.serverId, itemId] })
        })()
      },
      // Clean, server-agnostic routes - the active server is ambient.
      authorHref: (authorId) => `/author/${authorId}`,
      seriesHref: (seriesId) => `/series/${seriesId}`,
      narratorHref: (narrator) => `/library?narrator=${encodeURIComponent(narrator)}`,
      genreHref: (genre) => `/library?genre=${encodeURIComponent(genre)}`,
    }),
    [target, navigate, player, qc, promptFinish],
  )

  return <MediaUIProvider value={value}>{children}</MediaUIProvider>
}
