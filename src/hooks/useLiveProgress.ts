import { useEffect, useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { io } from 'socket.io-client'
import { ABS_SOCKET_EVENTS } from '@hearthshelf/core'
import { useActiveServer } from '@/hooks/useActiveServer'
import { usePlayer } from '@/player/PlayerProvider'
import { getAbsToken, clearAbsToken } from '@/lib/absTokens'
import { markSessionEnded } from '@/api/absLibrary'
import { connectServer } from '@/lib/connectServer'

interface ProgressEvent {
  sessionId?: string
  data?: { libraryItemId?: string; episodeId?: string | null; currentTime?: number }
}

// A remote move smaller than this is the same spot (sync rounding, rewind).
const MOVE_MIN_SEC = 5
const REFRESH_DEBOUNCE_MS = 1500

/**
 * Live progress from the listener's other devices, over the active server's
 * ABS socket (ABS allows any origin, so the hosted SPA connects straight to
 * it). Refreshes progress-backed queries, and moves a paused book to the spot
 * another device reached (seekTo shows Undo for a big move).
 */
export function useLiveProgress() {
  const { target } = useActiveServer()
  const player = usePlayer()
  const qc = useQueryClient()
  const playerRef = useRef(player)
  playerRef.current = player

  const serverId = target?.serverId
  const serverUrl = target?.serverUrl

  useEffect(() => {
    if (!serverId || !serverUrl) return
    let base: URL
    try {
      base = new URL(serverUrl)
    } catch {
      return
    }
    const socket = io(base.origin, {
      path: `${base.pathname.replace(/\/+$/, '')}/socket.io`,
      transports: ['websocket'],
      reconnectionAttempts: 10,
      reconnectionDelayMax: 30_000,
    })
    let refreshTimer: number | null = null
    let reauthed = false

    socket.on('connect', () => {
      const token = getAbsToken(serverId)
      if (token) socket.emit(ABS_SOCKET_EVENTS.auth, token)
    })
    socket.on('auth_failed', () => {
      // Expired token: mint a new one once, then authenticate again.
      if (reauthed) return
      reauthed = true
      clearAbsToken(serverId)
      void connectServer(serverId, serverUrl)
        .then((token) => socket.emit(ABS_SOCKET_EVENTS.auth, token))
        .catch(() => socket.disconnect())
    })
    socket.on(ABS_SOCKET_EVENTS.userSessionClosed, (sessionId: unknown) => {
      if (typeof sessionId === 'string') markSessionEnded(sessionId)
    })
    socket.on(ABS_SOCKET_EVENTS.userItemProgressUpdated, (ev: ProgressEvent) => {
      if (refreshTimer !== null) window.clearTimeout(refreshTimer)
      refreshTimer = window.setTimeout(() => {
        refreshTimer = null
        void qc.invalidateQueries({ queryKey: ['abs-me', serverId] })
        void qc.invalidateQueries({ queryKey: ['abs-items-in-progress', serverId] })
        void qc.invalidateQueries({ queryKey: ['abs-shelves', serverId] })
      }, REFRESH_DEBOUNCE_MS)

      const p = playerRef.current
      const now = p.now
      const data = ev.data
      if (!now || now.serverId !== serverId || !data || data.libraryItemId !== now.itemId) return
      if ((data.episodeId ?? undefined) !== now.episodeId) return
      if (ev.sessionId && ev.sessionId === now.playSessionId) return
      if (p.playing) return
      const at = data.currentTime
      if (typeof at !== 'number' || !Number.isFinite(at)) return
      if (Math.abs(at - p.positionSec) < MOVE_MIN_SEC) return
      p.seekTo(at)
    })

    // A browser that keeps the page for its Back button cuts the connection and
    // logs an error, so hang up first and reconnect if the page returns.
    const onPageHide = () => socket.disconnect()
    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted) socket.connect()
    }
    window.addEventListener('pagehide', onPageHide)
    window.addEventListener('pageshow', onPageShow)

    return () => {
      window.removeEventListener('pagehide', onPageHide)
      window.removeEventListener('pageshow', onPageShow)
      if (refreshTimer !== null) window.clearTimeout(refreshTimer)
      socket.removeAllListeners()
      socket.disconnect()
    }
  }, [serverId, serverUrl, qc])
}
