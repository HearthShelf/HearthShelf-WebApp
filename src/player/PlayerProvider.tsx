import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { formatTimestamp, startSpeedFor } from '@hearthshelf/core'
import { Icon } from '@/components/common/Icon'
import { useAudioPlayer } from '@/hooks/useAudioPlayer'
import {
  saveProgress,
  syncPlaySession,
  closePlaySession,
  openPlaySession,
  openItemForPlay,
  getItemProgress,
  type AbsChapter,
  type AbsTrack,
  type AbsTarget,
} from '@/api/absLibrary'
import { useQueueStore } from '@/store/queueStore'
import { recomputeServerQueue } from '@/api/absQueue'
import { useSettingsStore } from '@/store/settingsStore'
import {
  syncStateStartSession,
  syncStateTick,
  syncStateSynced,
  syncStatePending,
  syncStateFailed,
  syncStateSeeked,
  syncStateClear,
  getSyncState,
} from '@/player/syncState'
import { recordLocalSession, flushPendingProgress } from '@/player/pendingProgress'
import { absMediaUrl } from '@/api/absClient'
import { reportPlaybackFailure } from '@/lib/sentry'
import { probeMedia, type MediaProbe } from '@/lib/mediaProbe'
import { notify } from '@/lib/notify'

/** Auto-dismiss the player after this long continuously PAUSED, to release the
 *  open ABS session and the tab's audio graph (memory watchdog, not a session
 *  age cap - active listening is never cut off). */
const IDLE_DISMISS_MS = 6 * 60 * 60 * 1000
// Real playback seconds a newly-started book must accrue before its Auto-queue
// recompute fires. Long enough to ignore an accidental tap you back out of,
// short enough that up-next isn't stale for long after a legit book change.
const QUEUE_RECOMPUTE_COOLDOWN_SEC = 120

/** What to tell the listener when a book's own file will not play. */
function playbackFailedMessage(title: string, probe: MediaProbe | null): string {
  if (probe?.status.startsWith('404')) {
    return `"${title}" can't play because its audio file is missing from the server.`
  }
  if (probe?.status.startsWith('fetch failed')) {
    return `"${title}" stopped because the server couldn't be reached. Check your connection.`
  }
  return `"${title}" couldn't be played.`
}

/**
 * App-level playback. The <audio> elements live here (via useAudioPlayer), so a
 * book keeps playing as the user navigates between pages. The item page and the
 * docked mini-player both drive and read THIS single player.
 *
 * `play()` swaps the now-playing book; useAudioPlayer re-inits on the new track
 * set. Progress saves go to the originating server (captured in the descriptor).
 */
export interface NowPlaying {
  serverId: string
  serverUrl: string
  itemId: string
  /** Set when a podcast episode is playing (itemId is then its show). */
  episodeId?: string
  /** The book's library, when known (picks its starting speed). */
  libraryId?: string
  title: string
  author?: string
  narrator?: string
  coverUrl: string | null
  tracks: AbsTrack[]
  /** The original file(s) when `tracks` are the server's quick-start parts.
   *  Playback switches to these if a part fails to load. */
  fallbackTracks?: AbsTrack[]
  /** Set once a failed part has been retried; the next failure falls back. */
  partsRetried?: boolean
  chapters: AbsChapter[]
  totalDurationSec: number
  startAtSec: number
  /** Start playing immediately on load (vs. load paused). */
  autoplay?: boolean
  /** Open ABS play session to sync listened time to (drives stats + sessions). */
  playSessionId?: string | null
}

// A seek at least this far from the playhead counts as a jump worth undoing,
// and the offer stays up this long.
const UNDO_JUMP_MIN_SEC = 60
const UNDO_JUMP_MS = 8000

interface PlayerApi {
  now: NowPlaying | null
  play: (n: NowPlaying) => void
  /** Stop playback and dismiss the now-playing book (clears the mini-player). */
  close: () => void
  playing: boolean
  positionSec: number
  togglePlay: () => void
  seekTo: (s: number) => void
  skip: (d: number) => void
  rate: number
  setRate: (r: number) => void
  volume: number
  setVolume: (v: number) => void
  setSleepMinutes: (m: number | null) => void
  sleepArmed: boolean
  sleepRemainingMs: number | null
  /** Push the current spot + any banked listened-time to the server now, and
   *  flush offline-banked sessions. Resolves true when something reached the
   *  server. Drives the sync-status pill's "Sync now" button. */
  forceSyncNow: () => Promise<boolean>
}

const PlayerContext = createContext<PlayerApi | null>(null)

export function PlayerProvider({ children }: { children: ReactNode }) {
  const [now, setNow] = useState<NowPlaying | null>(null)
  const qc = useQueryClient()
  const skipForward = useSettingsStore((s) => s.skipForward)
  const skipBack = useSettingsStore((s) => s.skipBack)
  const defaultSpeed = useSettingsStore((s) => s.defaultSpeed)
  const librarySpeeds = useSettingsStore((s) => s.librarySpeeds)

  const target: AbsTarget | null = now ? { serverId: now.serverId, serverUrl: now.serverUrl } : null

  const play = useCallback((n: NowPlaying) => {
    setNow(n)
  }, [])

  // Wall-clock ms when playback last paused (or the book was opened paused), so
  // the pre-resume check can tell "just tapped pause/play" from "sat paused for
  // hours while I listened on another device". Reset when a new book loads.
  const pausedSinceRef = useRef<number>(Date.now())
  // Live copies of position + seekTo so the stable onBeforeResume callback (it
  // must not re-subscribe the hook's media-key handlers on every tick) can read
  // the current position and seek without depending on `player`, which is
  // defined below and changes identity each render.
  const positionRef = useRef(0)
  const seekToRef = useRef<(s: number) => void>(() => {})

  // Sync-status bookkeeping for the live "Now" session (drives the header pill and
  // the live Recent Listens row). `startedAt` stamps when this listen began;
  // `unsynced` is listened-time reported to a sync that failed, banked for retry.
  const sessionStartedAtRef = useRef<number>(Date.now())
  const unsyncedRef = useRef<number>(0)
  // True while a play-session reopen (after a 404) is in flight, so overlapping
  // ticks don't each fire their own POST /play - which would make ABS close the
  // prior reopen's session and 404 the next sync, looping forever and hammering
  // the server (this took down the all-in-one box once).
  const reopeningRef = useRef(false)
  // Latest `now`, so the visibilitychange / flush closures can read the current
  // book without re-subscribing on every field change.
  const nowRef = useRef<NowPlaying | null>(null)
  nowRef.current = now
  // Play-cooldown: accrued playback seconds for the current book, and whether
  // the current book arrived via a book-end auto-advance (which must NOT arm a
  // recompute) vs. an explicit play (which arms one). See the cooldown effect.
  const cooldownItemRef = useRef<string | null>(null)
  const cooldownAccruedRef = useRef(0)
  const cooldownLastPosRef = useRef(0)
  const cooldownFiredRef = useRef(false)
  const advancedByEndRef = useRef(false)

  // Start (or restart) the live sync session whenever a new book loads. Green to
  // begin with - a fresh session has nothing outstanding yet.
  useEffect(() => {
    if (!now) {
      syncStateClear()
      return
    }
    sessionStartedAtRef.current = Date.now()
    unsyncedRef.current = 0
    syncStateStartSession(now.itemId, sessionStartedAtRef.current, now.startAtSec)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [now?.itemId, now?.serverId])

  // After progress lands on ABS, refresh the views that read it (home hero,
  // shelves, in-progress) so they don't serve a stale snapshot.
  const refreshProgress = useCallback(
    (serverId: string) => {
      void qc.invalidateQueries({ queryKey: ['abs-media-progress', serverId] })
      void qc.invalidateQueries({ queryKey: ['abs-items-in-progress', serverId] })
    },
    [qc],
  )

  // Push the current position + any banked listened-time to the server right now
  // (the sync pill's "Sync now" tap). Always sends, even with zero fresh
  // listened-time, so a seek-while-paused lands the new spot. Also flushes any
  // offline-banked sessions. Returns true when something reached the server.
  // Listened time not yet reported, handed over exactly once (to a closing session).
  const takeUnsynced = useCallback(() => {
    const listened = unsyncedRef.current
    unsyncedRef.current = 0
    return listened
  }, [])

  const forceSyncNow = useCallback(async (): Promise<boolean> => {
    const cur = nowRef.current
    const t: AbsTarget | null = cur ? { serverId: cur.serverId, serverUrl: cur.serverUrl } : null
    if (!t) return false
    let live = false
    if (cur?.playSessionId) {
      const sync = (sessionId: string) =>
        syncPlaySession(
          t,
          sessionId,
          positionRef.current,
          unsyncedRef.current,
          cur.totalDurationSec,
        )
      let res = await sync(cur.playSessionId)
      if (res === 'gone' && !reopeningRef.current) {
        reopeningRef.current = true
        const newId = await openPlaySession(t, cur.itemId, cur.episodeId).finally(() => {
          reopeningRef.current = false
        })
        if (newId) {
          setNow((n) =>
            n && n.itemId === cur.itemId && n.playSessionId === cur.playSessionId
              ? { ...n, playSessionId: newId }
              : n,
          )
          res = await sync(newId)
        }
      }
      if (res === 'ok') {
        unsyncedRef.current = 0
        syncStateSynced(Date.now())
        refreshProgress(t.serverId)
        live = true
      } else if (res === 'failed') {
        syncStateFailed()
      }
    }
    const flushed = await flushPendingProgress(t)
    return live || flushed
  }, [refreshProgress])

  // When a book finishes, auto-advance to the next queued item (unless the queue
  // is off). We pop the head of the queue we ALREADY hold and autoplay it - no
  // re-pull, no recompute. Recomputing here would rebuild in the instant the
  // just-finished book is still settling: the server's "current item" heuristic
  // would skip it and jump to a stale in-progress book, dropping the next book in
  // the series (the "book ended and it jumped away" bug). The new book's own
  // play-cooldown recomputes once it's genuinely playing.
  const onBookEnded = useCallback(() => {
    if (!target) return
    const t = target
    void (async () => {
      if (useQueueStore.getState().mode === 'off') return
      const nextEntry = useQueueStore.getState().next()
      if (!nextEntry) return
      // Mark this play as an auto-advance so the cooldown effect doesn't arm a
      // recompute for it (only explicit plays should).
      advancedByEndRef.current = true
      try {
        const d = await openItemForPlay(t, nextEntry.libraryItemId)
        play({
          serverId: t.serverId,
          serverUrl: t.serverUrl,
          itemId: d.id,
          libraryId: d.libraryId,
          title: d.title,
          author: d.author,
          coverUrl: d.coverUrl,
          tracks: d.tracks,
          fallbackTracks: d.fallbackTracks,
          chapters: d.chapters,
          totalDurationSec: d.durationSec,
          startAtSec: d.progress?.currentTimeSec ?? 0,
          playSessionId: d.playSessionId,
          autoplay: true,
        })
      } catch {
        /* next item failed to load; stop rather than loop */
      }
    })()
  }, [target, play])

  // Re-tokenize a track's URL right before it loads: a long book reaches later
  // tracks hours after it was opened, by which time the token baked into
  // `track.url` may have been replaced.
  const serverId = now?.serverId
  const serverUrl = now?.serverUrl
  const resolveUrl = useCallback(
    (track: AbsTrack) =>
      track.path && serverId && serverUrl ? absMediaUrl({ serverId, serverUrl }, track.path) : null,
    [serverId, serverUrl],
  )

  // A quick-start part failed to load. The usual cause is a cold part that took
  // longer to cut than a proxy would wait; the server keeps cutting it, so the
  // first failure re-inits the player at the same spot and gives it another go.
  // A second failure means parts really don't work here (server can't cut them,
  // box too old, ...): switch this book to its original file, the way the phone
  // app plays it, instead of leaving the player stuck. One-way: fallbackTracks
  // is dropped after the swap.
  //
  // Note what the first retry does NOT do: `tracks: [...cur.tracks]` is a fresh
  // ARRAY, not a fresh part LIST. The URLs are identical, so the retry re-reads
  // the same bytes and cannot pick up a corrected plan from the server. This
  // comment used to claim it "reloads the parts", which it never did - and that
  // wording sent the first investigation of HS-WEBAPP-A looking for a stale
  // cached plan.
  //
  // Left as-is deliberately. It is the right behaviour for the cold-part case
  // this path exists for (the bytes genuinely do appear on a later read), and a
  // real re-resolve means re-running the resolver in api/absLibrary.ts rather
  // than calling getBookParts directly. If a wrong plan ever needs correcting
  // mid-session, that is the change to make.
  const onLoadFailed = useCallback(
    ({
      trackIndex,
      positionSec,
      wantPlay,
      mediaError,
    }: {
      trackIndex: number
      positionSec: number
      wantPlay: boolean
      mediaError: string | null
    }) => {
      const failed = nowRef.current
      if (failed) {
        const track = failed.tracks[trackIndex]
        const url = track ? resolveUrl(track) : null
        const report = {
          itemId: failed.itemId,
          trackIno: track?.ino ?? '',
          mediaError,
          stage: !failed.fallbackTracks?.length
            ? ('original' as const)
            : failed.partsRetried
              ? ('part-retry' as const)
              : ('part' as const),
        }
        // Look at what the same URL actually returns, then report both. With no
        // other file to fall back on the book just stops, so say why.
        void (async () => {
          const probe = url ? await probeMedia(url) : null
          reportPlaybackFailure({ ...report, ...(probe ? { probe } : {}) })
          if (report.stage === 'original') notify.error(playbackFailedMessage(failed.title, probe))
        })()
      }
      setNow((cur) => {
        if (!cur?.fallbackTracks?.length) return cur
        if (!cur.partsRetried) {
          return {
            ...cur,
            tracks: [...cur.tracks],
            partsRetried: true,
            startAtSec: positionSec,
            autoplay: wantPlay,
          }
        }
        return {
          ...cur,
          tracks: cur.fallbackTracks,
          fallbackTracks: undefined,
          startAtSec: positionSec,
          autoplay: wantPlay,
        }
      })
    },
    [resolveUrl],
  )

  const player = useAudioPlayer({
    // Empty until something is playing; the hook tolerates an empty track set.
    tracks: now?.tracks ?? [],
    resolveUrl,
    onLoadFailed,
    totalDurationSec: now?.totalDurationSec ?? 0,
    startAtSec: now?.startAtSec ?? 0,
    autoplayOnLoad: now?.autoplay ?? false,
    seekBackwardSec: skipBack,
    seekForwardSec: skipForward,
    onSaveProgress: useCallback(
      (sec: number, listened: number) => {
        if (!target || !now) return
        const t = target
        const item = now
        // Keep the live "Now" row's position + accrued listened-time current
        // every tick (no status change - a normal tick doesn't flip the pill).
        const liveTotal = (getSyncState().live?.timeListening ?? 0) + listened
        syncStateTick(sec, liveTotal)
        // The session sync below ALSO writes the resume point (currentTime) into
        // mediaProgresses, so the stateless PATCH is redundant whenever a session
        // is open - firing both was two concurrent writes to the SAME row every
        // tick, doubling ABS's write load and inviting SQLITE_BUSY lock
        // contention (which crashed the all-in-one box). Only PATCH as a fallback
        // when there's NO open session to carry the position.
        if (!item.playSessionId) {
          void saveProgress(t, item.itemId, sec, item.totalDurationSec, item.episodeId).then(() =>
            refreshProgress(t.serverId),
          )
          return
        }
        // Sync the open play session: ABS accrues listening time, records a
        // session, AND advances the resume point. `listened` is real wall-clock
        // played-time, which ABS ADDS to the session total - reporting a position
        // delta here counted seeks as listening and inflated history.
        // Fold this tick's listened-time into the outstanding total, so a sync
        // that failed earlier retries its banked time on the next tick.
        unsyncedRef.current += listened
        const outstanding = unsyncedRef.current
        // Nothing new to send AND we're already synced: don't churn the pill.
        if (outstanding <= 0 && getSyncState().status === 'synced') return
        syncStatePending()
        void syncPlaySession(t, item.playSessionId, sec, outstanding, item.totalDurationSec).then(
          (res) => {
            if (res === 'ok') {
              unsyncedRef.current = 0
              syncStateSynced(Date.now())
              // The sync moved the resume point on the server; refresh the views
              // that read it (formerly done by the now-removed redundant PATCH).
              refreshProgress(t.serverId)
            } else if (res === 'gone') {
              // ABS forgot this session (restart/expiry). Reopen ONCE and re-point
              // so the next tick syncs against a live id instead of failing
              // forever. Guard against overlapping reopens: a second POST /play
              // makes ABS close the first reopen's session, 404-ing the next sync
              // and looping. Null the id while reopening so in-flight ticks skip
              // the sync (onSaveProgress bails when playSessionId is null).
              if (reopeningRef.current) return
              reopeningRef.current = true
              setNow((cur) =>
                cur && cur.itemId === item.itemId && cur.playSessionId === item.playSessionId
                  ? { ...cur, playSessionId: null }
                  : cur,
              )
              void openPlaySession(t, item.itemId, item.episodeId)
                .then((newId) => {
                  if (!newId) {
                    syncStateFailed()
                    return
                  }
                  setNow((cur) =>
                    cur && cur.itemId === item.itemId && cur.playSessionId === null
                      ? { ...cur, playSessionId: newId }
                      : cur,
                  )
                })
                .finally(() => {
                  reopeningRef.current = false
                })
            } else if (res === 'failed') {
              // Connection dropped: keep the listened-time banked (unsyncedRef is
              // untouched) AND bank a replayable offline session, then go red.
              recordLocalSession({
                id: `play_local_${item.episodeId ?? item.itemId}_${sessionStartedAtRef.current}`,
                libraryItemId: item.itemId,
                episodeId: item.episodeId,
                mediaType: item.episodeId ? 'podcast' : 'book',
                displayTitle: item.title,
                duration: item.totalDurationSec,
                currentTime: sec,
                timeListening: liveTotal,
                startedAt: sessionStartedAtRef.current,
                updatedAt: Date.now(),
              })
              syncStateFailed()
            }
          },
        )
      },
      [target, now, refreshProgress],
    ),
    onBookEnded,
    // Before resuming from a pause, re-check the server's resume point. The user
    // may have listened elsewhere (phone, another PC, the car) since this tab
    // last played, leaving our in-memory position stale. If the server is
    // meaningfully ahead of (or behind) where we're about to resume, jump there
    // so we pick up where they actually left off - and don't clobber that newer
    // progress by saving our stale position on the next pause. Fires on every
    // resume path (app button, media keys, in-car transport widget).
    //
    // Only after a 5 min pause, and only when the gap is > 30s, so ordinary
    // pause/resume and tiny clock skew never yank the position.
    onBeforeResume: async () => {
      if (!target || !now) return
      if (Date.now() - pausedSinceRef.current < 5 * 60_000) return
      try {
        const server = await getItemProgress(target, now.itemId, now.episodeId)
        if (server && !server.isFinished) {
          if (Math.abs(server.currentTimeSec - positionRef.current) > 30) {
            // The book moved on another device while this tab sat paused. ABS
            // only auto-closes an open session on the SAME device, so our open
            // session on this device is now stale and would keep a session alive
            // in ABS memory. Rotate it: close ours at the old spot, then (since
            // the user IS resuming here - a legit new stint on this device) open
            // a fresh session. The seek below lands us at the newer position.
            const t = target
            const item = now
            if (item.playSessionId && !reopeningRef.current) {
              reopeningRef.current = true
              void closePlaySession(
                t,
                item.playSessionId,
                positionRef.current,
                takeUnsynced,
                item.totalDurationSec,
              )
              // Null the id first so ticks don't sync a dead session while the
              // reopen is in flight.
              setNow((cur) =>
                cur && cur.itemId === item.itemId && cur.playSessionId === item.playSessionId
                  ? { ...cur, playSessionId: null }
                  : cur,
              )
              void openPlaySession(t, item.itemId, item.episodeId)
                .then((newId) => {
                  if (!newId) return
                  sessionStartedAtRef.current = Date.now()
                  unsyncedRef.current = 0
                  setNow((cur) =>
                    cur && cur.itemId === item.itemId && cur.playSessionId === null
                      ? { ...cur, playSessionId: newId }
                      : cur,
                  )
                })
                .finally(() => {
                  reopeningRef.current = false
                })
            }
            seekToRef.current(server.currentTimeSec)
          }
        }
      } catch {
        // Offline / unreachable: resume from the local position.
      }
    },
  })

  // Keep the refs the onBeforeResume closure reads in sync with the live player.
  positionRef.current = player.positionSec
  seekToRef.current = player.seekTo

  // Wrap seek so a manual scrub moves the server's position out of date: go
  // ember (pending) and slide the live row's spot, matching the mobile app.
  const [undoPosition, setUndoPosition] = useState<number | null>(null)
  const seekTo = useCallback(
    (s: number) => {
      const from = positionRef.current
      player.seekTo(s)
      syncStateSeeked(s)
      // A jump of a minute or more gets an "Undo" toast for a few seconds.
      setUndoPosition(Math.abs(s - from) >= UNDO_JUMP_MIN_SEC ? from : null)
    },
    [player],
  )
  const undoJump = useCallback(() => {
    if (undoPosition === null) return
    player.seekTo(undoPosition)
    syncStateSeeked(undoPosition)
    setUndoPosition(null)
  }, [player, undoPosition])
  useEffect(() => {
    if (undoPosition === null) return
    const id = window.setTimeout(() => setUndoPosition(null), UNDO_JUMP_MS)
    return () => window.clearTimeout(id)
  }, [undoPosition])
  useEffect(() => setUndoPosition(null), [now?.itemId])
  const skip = useCallback(
    (d: number) => {
      player.skip(d)
      syncStateSeeked(positionRef.current + d)
    },
    [player],
  )
  // Track when we entered a paused state, for the long-pause resync threshold.
  useEffect(() => {
    if (!player.playing) pausedSinceRef.current = Date.now()
  }, [player.playing])
  useEffect(() => {
    pausedSinceRef.current = Date.now()
  }, [now?.itemId])

  // Play-cooldown, part 1: a new book loaded. Reset the accrual and decide
  // whether this play should arm a recompute. An explicit play arms it; a book-
  // end auto-advance (advancedByEndRef) does not - it plays the queue head we
  // already hold and defers recompute to when the NEW book has been listened to.
  useEffect(() => {
    const armed = !advancedByEndRef.current
    advancedByEndRef.current = false
    cooldownItemRef.current = armed ? (now?.itemId ?? null) : null
    cooldownAccruedRef.current = 0
    cooldownLastPosRef.current = player.positionSec
    cooldownFiredRef.current = false
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [now?.itemId])

  // Play-cooldown, part 2: accrue real playback seconds each tick; once past the
  // threshold, recompute the Auto queue (stamping this book as current) and adopt
  // it. Only counts small forward steps so seeks/rewinds don't count. Fires once.
  useEffect(() => {
    const armedItem = cooldownItemRef.current
    if (!armedItem || cooldownFiredRef.current) return
    if (!target || useQueueStore.getState().mode !== 'auto') return
    if (now?.itemId !== armedItem) return
    const pos = player.positionSec
    if (player.playing) {
      const delta = pos - cooldownLastPosRef.current
      if (delta > 0 && delta < 5) cooldownAccruedRef.current += delta
    }
    cooldownLastPosRef.current = pos
    if (cooldownAccruedRef.current >= QUEUE_RECOMPUTE_COOLDOWN_SEC) {
      cooldownFiredRef.current = true
      const t = target
      void recomputeServerQueue(t, armedItem)
        .then((res) => {
          // Don't stomp an in-flight Manual edit; Auto is server-authoritative.
          if (useQueueStore.getState().mode === 'manual') return
          useQueueStore.getState().adoptServer(res.items, res.manual, res.playlistId, res.updatedAt)
        })
        .catch(() => {
          // Best-effort; the nightly job backstops.
        })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [player.positionSec, player.playing, now?.itemId, target])

  // OS/car media-widget metadata (title, author, cover art). Lives here - not on
  // the book detail page - because playback (and the mini-player) outlives that
  // page: navigating away used to null out mediaSession.metadata while audio
  // kept playing, which is why Tesla's widget degraded to a bare stop button
  // with no track info once you left the "now playing" screen.
  useEffect(() => {
    if (!now || !('mediaSession' in navigator)) return
    navigator.mediaSession.metadata = new MediaMetadata({
      title: now.title,
      artist: now.author,
      album: now.narrator ? `Narrated by ${now.narrator}` : undefined,
      artwork: now.coverUrl ? [{ src: now.coverUrl, sizes: '480x480' }] : undefined,
    })
    return () => {
      navigator.mediaSession.metadata = null
    }
  }, [now])

  // Dismiss the current book: pause first (so the <audio> stops and a final
  // progress save fires on pause), then clear now-playing so the mini-player
  // hides. Used by the swipe-to-dismiss gesture on the mini-player.
  useEffect(() => {
    if (now) player.setRate(startSpeedFor(librarySpeeds, now.libraryId, defaultSpeed))
  }, [now?.itemId, now?.libraryId, defaultSpeed, librarySpeeds, player.setRate])

  const close = useCallback(() => {
    if (player.playing) player.togglePlay()
    // Closing reports the final position and any listened time still unsent.
    if (target && now?.playSessionId) {
      void closePlaySession(
        target,
        now.playSessionId,
        player.positionSec,
        takeUnsynced,
        now.totalDurationSec,
      )
      refreshProgress(target.serverId)
    }
    syncStateClear()
    setNow(null)
  }, [player, target, now, refreshProgress, takeUnsynced])

  // Session lifecycle across tab hides and teardown.
  //
  // A pause - even a long one (a meeting, stepping away) - must NOT split the
  // session: one listening stint is one session. So we do NOT close on
  // `visibilitychange`->hidden anymore (tab switch, minimize, screen off). We
  // only SYNC on hide, banking the current position + outstanding listened-time
  // via `fetch(..., {keepalive:true})` so it survives a hide that turns into a
  // real teardown moments later. The session stays open across the hide, so
  // there's nothing to reopen on return.
  //
  // The ONLY thing that closes the session here is `pagehide` (real unload:
  // closing the tab, navigating off-site, the Tesla browser tearing down on
  // power-off), so the stint still lands in "Previous sessions". A hard-killed
  // tab that never fires pagehide just leaves the session open until ABS's 36h
  // reaper - no stats are lost (the hidden-sync already banked the time; the
  // stateless position PATCH in onSaveProgress keeps resume-elsewhere working).
  useEffect(() => {
    if (!target || !now?.playSessionId) return
    const sessionId = now.playSessionId
    const t = target
    const durationSec = now.totalDurationSec
    const onVisibility = () => {
      if (document.visibilityState !== 'hidden') return
      if (unsyncedRef.current <= 0 && getSyncState().status === 'synced') return
      // Bank progress + outstanding listened-time; do not close.
      const outstanding = unsyncedRef.current
      void syncPlaySession(t, sessionId, positionRef.current, outstanding, durationSec, {
        keepalive: true,
      }).then((res) => {
        if (res === 'ok') unsyncedRef.current = 0
      })
    }
    // `visibilitychange` follows `pagehide`, so the unsent time has to go with
    // the close: there is no session left to sync by then. If the browser keeps
    // the page and brings it back, the next sync opens a fresh session.
    const closeSession = () => {
      void closePlaySession(t, sessionId, positionRef.current, takeUnsynced, durationSec, {
        leaving: true,
      })
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', closeSession)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pagehide', closeSession)
    }
  }, [target, now?.itemId, now?.playSessionId, now?.totalDurationSec, takeUnsynced])

  // Idle memory watchdog. A tab left open and PAUSED overnight would otherwise
  // hold an open ABS session plus this tab's live <audio> element/timers/buffers
  // until ABS's 36h reaper - hours of leaked RAM. So after ~6h of continuous
  // PAUSE we auto-dismiss the player (close() releases the session and drops
  // now-playing, which unmounts the audio graph). This is keyed off pause time,
  // NOT session age: active continuous listening is never interrupted.
  useEffect(() => {
    if (!now || player.playing) return
    const id = setInterval(() => {
      if (Date.now() - pausedSinceRef.current >= IDLE_DISMISS_MS) close()
    }, 60_000)
    return () => clearInterval(id)
  }, [now, player.playing, close])

  // Flush offline-banked sessions when the browser reports it's back online (and
  // once on mount, in case a prior tab banked sessions the server never received).
  // Best-effort: a failed flush leaves everything banked for the next reconnect.
  useEffect(() => {
    const flush = () => {
      const cur = nowRef.current
      const t: AbsTarget | null = cur ? { serverId: cur.serverId, serverUrl: cur.serverUrl } : null
      if (t) void flushPendingProgress(t)
    }
    flush()
    window.addEventListener('online', flush)
    return () => window.removeEventListener('online', flush)
  }, [])

  const api = useMemo<PlayerApi>(
    () => ({
      now,
      play,
      close,
      playing: player.playing,
      positionSec: player.positionSec,
      togglePlay: player.togglePlay,
      seekTo,
      skip,
      rate: player.rate,
      setRate: player.setRate,
      volume: player.volume,
      setVolume: player.setVolume,
      setSleepMinutes: player.setSleepMinutes,
      sleepArmed: player.sleepArmed,
      sleepRemainingMs: player.sleepRemainingMs,
      forceSyncNow,
    }),
    [now, play, close, player, seekTo, skip, forceSyncNow],
  )

  return (
    <PlayerContext.Provider value={api}>
      {children}
      {undoPosition !== null && (
        <div className="p-toast" style={{ bottom: 128 }} role="status">
          <Icon name="undo" /> Jumped from {formatTimestamp(undoPosition)}
          <button
            type="button"
            onClick={undoJump}
            style={{ fontWeight: 700, color: 'var(--accent)', marginLeft: 4 }}
          >
            Undo
          </button>
        </div>
      )}
    </PlayerContext.Provider>
  )
}

export function usePlayer(): PlayerApi {
  const ctx = useContext(PlayerContext)
  if (!ctx) throw new Error('usePlayer must be used within a <PlayerProvider>')
  return ctx
}
