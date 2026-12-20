import { useState, useEffect, useMemo, useRef, useCallback } from 'react'
import type { CSSProperties } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { usePlayer } from '@/player/PlayerProvider'
import { useMediaUI } from '@/components/shared/MediaUIContext'
import { useActiveServer } from '@/hooks/useActiveServer'
import { useSettingsStore } from '@/store/settingsStore'
import { useIsMobile } from '@/hooks/useMediaQuery'
import { useSleepTimer } from '@/hooks/useSleepTimer'
import { SpeedPopover, SleepPopover, VolumePopover } from '@/components/player/PlayerPopovers'
import { SyncStatusPill } from '@/components/player/SyncStatusPill'
import { RecentListens } from '@/components/player/RecentListens'
import { MobilePlayer } from '@/components/player/MobilePlayer'
import { ManualQueueEditor } from '@/components/player/ManualQueueEditor'
import { RecomputeQueueButton } from '@/components/settings/AutoQueueInfo'
import { usePointerReorder } from '@/hooks/usePointerReorder'
import { CarPlayer } from '@/components/player/CarPlayer'
import { CarBookProgress } from '@/components/player/CarBookProgress'
import { CarCommentAlert } from '@/components/player/CarCommentAlert'
import { ReturnPositionPill } from '@/components/player/ReturnPositionPill'
import { Scrubber } from '@/components/player/Scrubber'
import { TimelineMarkers } from '@/components/player/TimelineMarkers'
import { PlayerClubCompanion } from '@/components/player/PlayerClubCompanion'
import { ReaderProgressMarkers } from '@/components/social/ReaderProgressMarkers'
import { PlayerPulseCard } from '@/components/player/PlayerPulseCard'
import { PlayerCoReaders } from '@/components/player/PlayerCoReaders'
import { useCarMode } from '@/hooks/useCarMode'
import { useVisualViewportSize } from '@/hooks/useVisualViewportSize'
import { useReturnPosition } from '@/hooks/useReturnPosition'
import { useCarScale } from '@/hooks/useCarScale'
import { useIdleFade } from '@/hooks/useIdleFade'
import { setCarFaded } from '@/hooks/useCarFaded'
import { useBookmarks } from '@/hooks/useBookmarks'
import { useToast } from '@/hooks/useToast'
import { useQueueStore, type QueueMode, type AutoRuleId } from '@/store/queueStore'
import { useItemsInProgress } from '@/hooks/useLibrary'
import { getItemDetail, type AbsChapter, type AbsTarget } from '@/api/absLibrary'
import { getNotes, notesKeys } from '@/api/absNotes'
import { getClubs, getClubDetail, clubsKeys } from '@/api/absClubs'
import { getCoReaders, socialKeys } from '@/api/absSocial'
import {
  formatTimestamp,
  stripHtml,
  clusterTimelineMarkers,
  queueLengthLabel,
} from '@hearthshelf/core'
import { Cover } from '@/components/shared/Cover'
import { Icon } from '@/components/common/Icon'
import cozyHearth from '@/assets/img/SittingInTheHearth.webp'

// A chapter normalized to start/end seconds for the player's local math.
interface Chap {
  id: number
  start: number
  end: number
  title: string
}

type Panel = 'club' | 'chapters' | 'details' | 'queue' | 'reader' | null
// Show a search box once a book has this many bookmarks.
const BOOKMARK_SEARCH_THRESHOLD = 6

type Pop = 'speed' | 'sleep' | 'bookmark' | 'recent' | 'volume' | null

function OverflowTitle({ children }: { children: string }) {
  const frame = useRef<HTMLDivElement>(null)
  const text = useRef<HTMLSpanElement>(null)
  const [travel, setTravel] = useState(0)

  useEffect(() => {
    const measure = () => {
      const frameWidth = frame.current?.clientWidth ?? 0
      const textWidth = text.current?.scrollWidth ?? 0
      setTravel(Math.max(0, textWidth - frameWidth))
    }
    measure()
    const observer = new ResizeObserver(measure)
    if (frame.current) observer.observe(frame.current)
    if (text.current) observer.observe(text.current)
    return () => observer.disconnect()
  }, [children])

  return (
    <div
      ref={frame}
      className={'p-title-scroll' + (travel > 0 ? ' overflowing' : '')}
      style={{ '--p-title-travel': `-${travel}px` } as CSSProperties}
      title={children}
    >
      <span ref={text}>{children}</span>
    </div>
  )
}

function PanelHead({
  icon,
  title,
  sub,
  onClose,
}: {
  icon: string
  title: string
  sub?: string
  onClose: () => void
}) {
  return (
    <div className="pp-head">
      <Icon name={icon} />
      <div className="pp-htext">
        <div className="pp-title">{title}</div>
        {sub && <div className="pp-sub">{sub}</div>}
      </div>
      <button className="icon-btn" onClick={onClose}>
        <Icon name="close" />
      </button>
    </div>
  )
}

function ChaptersPanel({
  chapters,
  curIdx,
  onSeek,
  onClose,
}: {
  chapters: Chap[]
  curIdx: number
  onSeek: (start: number) => void
  onClose: () => void
}) {
  const left = chapters.length - curIdx
  return (
    <div className="pp-inner">
      <PanelHead
        icon="list"
        title="Chapters"
        sub={`${chapters.length} chapters · ${left} left`}
        onClose={onClose}
      />
      <div className="chap-list pp-scroll">
        {chapters.map((c, i) => {
          const isNow = i === curIdx
          const done = i < curIdx
          return (
            <div
              className={'chap' + (isNow ? ' now' : '') + (done ? ' done' : '')}
              key={c.id}
              style={{ cursor: 'pointer' }}
              onClick={() => onSeek(c.start)}
            >
              <span className="n">
                {isNow ? (
                  <Icon name="graphic_eq" fill style={{ fontSize: 16 }} />
                ) : done ? (
                  <Icon name="check" style={{ fontSize: 15 }} />
                ) : (
                  i + 1
                )}
              </span>
              <span className="ct">{c.title}</span>
              <span className="cd">{formatTimestamp(c.end - c.start)}</span>
            </div>
          )
        })}
      </div>
    </div>
  )
}

const QUEUE_MODES: { v: QueueMode; l: string }[] = [
  { v: 'off', l: 'Off' },
  { v: 'manual', l: 'Manual' },
  { v: 'auto', l: 'Auto' },
  { v: 'playlist', l: 'Playlist' },
]
const QUEUE_MODE_SUB: Record<QueueMode, string> = {
  off: 'Playback stops when this book ends.',
  manual: 'Your hand-picked order — drag to arrange.',
  auto: "Filled automatically from what you're listening to.",
  playlist: 'Playing in order from a saved list.',
}
const RULE_COPY: Record<AutoRuleId, { label: string; desc: string }> = {
  'finish-series': {
    label: 'Finish the current series',
    desc: "Queue the next book whenever you're part-way through a series.",
  },
  'in-progress': {
    label: 'Anything in progress',
    desc: 'Keep going with books you already started.',
  },
  'new-in-series': {
    label: 'New books in a series',
    desc: 'Queue the next book from each series you have going.',
  },
  'new-in-series-all': {
    label: 'Include every book in the series',
    desc: 'Instead of just the next one, queue all the books left in each series you started.',
  },
  'book-club': {
    label: 'Books your clubs are reading',
    desc: 'Queue the current pick from each of your book clubs.',
  },
  manual: {
    label: 'Books you queued by hand',
    desc: 'Play the books you added to your queue. Edit them in the list below.',
  },
}

function QueuePanel({
  nowId,
  nowTitle,
  nowAuthor,
  onClose,
  onPlay,
}: {
  nowId: string
  nowTitle: string
  nowAuthor: string
  onClose: () => void
  onPlay: (id: string) => void
}) {
  const items = useQueueStore((s) => s.items)
  const remove = useQueueStore((s) => s.remove)
  const reorder = useQueueStore((s) => s.reorder)
  const setQueueMode = useQueueStore((s) => s.setMode)
  const queueMode = useSettingsStore((s) => s.queueMode)
  const setSetting = useSettingsStore((s) => s.set)
  const autoRules = useSettingsStore((s) => s.queueAutoRules)
  const { dragIndex, overIndex, getRowProps } = usePointerReorder(items.length, reorder)
  const [showRules, setShowRules] = useState(false)

  const reorderRules = useCallback(
    (from: number, to: number) => {
      const next = autoRules.slice()
      const [moved] = next.splice(from, 1)
      next.splice(to, 0, moved)
      setSetting('queueAutoRules', next)
    },
    [autoRules, setSetting],
  )
  const ruleDrag = usePointerReorder(autoRules.length, reorderRules)

  const setMode = (v: QueueMode) => {
    setSetting('queueMode', v)
    setQueueMode(v)
  }
  const toggleRule = (id: AutoRuleId) =>
    setSetting(
      'queueAutoRules',
      autoRules.map((r) => (r.id === id ? { ...r, on: !r.on } : r)),
    )

  // Count + total runtime of what's QUEUED, the same line the other queue
  // surfaces show. The now-playing book is listed above the queue rather than
  // being part of it, so it isn't counted here - the old "+1" counted it and
  // made this panel disagree with Home and the tray.
  const panelSub =
    queueMode === 'manual'
      ? `${queueLengthLabel(items)} · drag to reorder`
      : queueLengthLabel(items)

  return (
    <div className="pp-inner">
      <PanelHead icon="reorder" title="Up next" sub={panelSub} onClose={onClose} />

      <div style={{ padding: '8px 20px 0' }}>
        <div
          style={{
            display: 'flex',
            gap: 4,
            background: 'var(--fill)',
            border: '1px solid var(--hairline)',
            borderRadius: 999,
            padding: 4,
          }}
        >
          {QUEUE_MODES.map((m) => (
            <button
              key={m.v}
              className={'mp-seg' + (queueMode === m.v ? ' on' : '')}
              onClick={() => setMode(m.v)}
              style={{ flex: 1 }}
            >
              {m.l}
            </button>
          ))}
        </div>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            padding: '8px 4px 12px',
          }}
        >
          <span style={{ fontSize: 12, lineHeight: 1.4, color: 'var(--text-muted)' }}>
            {QUEUE_MODE_SUB[queueMode]}
          </span>
          {queueMode === 'auto' && (
            <button
              className={'pill' + (showRules ? ' on' : '')}
              style={{ flex: 'none', fontSize: 12 }}
              onClick={() => setShowRules((s) => !s)}
            >
              <Icon name="tune" style={{ fontSize: 15 }} /> Auto rules
            </button>
          )}
        </div>
        {queueMode === 'auto' && showRules && (
          <div style={{ marginBottom: 12 }}>
            {autoRules.map((r, i) => {
              const copy = RULE_COPY[r.id]
              // new-in-series-all is a sub-modifier of new-in-series: indent it
              // and dim/disable it while the parent is off (does nothing alone).
              const isSub = r.id === 'new-in-series-all'
              const parentOff = isSub && !autoRules.find((x) => x.id === 'new-in-series')?.on
              const { style: dragStyle, ...rowProps } = ruleDrag.getRowProps(i)
              return (
                <div
                  key={r.id}
                  className={
                    'pop-row' +
                    (ruleDrag.dragIndex === i ? ' dragging' : '') +
                    (ruleDrag.overIndex === i && ruleDrag.dragIndex !== i ? ' drag-over' : '')
                  }
                  {...rowProps}
                  style={{
                    ...dragStyle,
                    padding: '8px 4px',
                    paddingLeft: isSub ? 20 : 4,
                    gap: 12,
                    opacity: parentOff ? 0.45 : 1,
                  }}
                >
                  <span className="q-handle" aria-label={`Priority ${i + 1}`}>
                    <Icon name="drag_indicator" />
                  </span>
                  <div className="pr-t" style={{ flex: 1 }}>
                    {copy.label}
                    <div className="pr-d">{copy.desc}</div>
                  </div>
                  <button
                    type="button"
                    className={'toggle' + (r.on ? ' on' : '')}
                    style={{ border: 0, padding: 0 }}
                    disabled={parentOff}
                    aria-label={`${r.on ? 'Disable' : 'Enable'} ${copy.label}`}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={() => toggleRule(r.id)}
                  >
                    <i />
                  </button>
                </div>
              )
            })}
            <RecomputeQueueButton />
          </div>
        )}
      </div>

      <div className="pp-scroll">
        <div className="queue-row now">
          <span className="q-handle" style={{ opacity: 0.35, cursor: 'default' }}>
            <Icon name="graphic_eq" fill />
          </span>
          <Cover itemId={nowId} title={nowTitle} fs={3} />
          <div className="q-meta">
            <div className="q-t">{nowTitle}</div>
            <div className="q-s">Now playing · {nowAuthor}</div>
          </div>
        </div>
        {queueMode === 'off' ? (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              textAlign: 'center',
              gap: 8,
              padding: '32px 20px',
              color: 'var(--text-muted)',
            }}
          >
            <Icon name="do_not_disturb_on" style={{ fontSize: 36, opacity: 0.5 }} />
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)' }}>
              Nothing queued
            </div>
            <div style={{ fontSize: 12, maxWidth: 240, lineHeight: 1.45 }}>
              Playback stops when this book ends. Switch to Manual or Auto to keep going.
            </div>
          </div>
        ) : queueMode === 'auto' ? (
          // Auto: the merged up-next list. Inside pp-scroll so a long queue scrolls.
          <ManualQueueEditor mode="auto" onPlay={onPlay} />
        ) : items.length === 0 ? (
          <div className="pop-empty" style={{ marginTop: 12 }}>
            Nothing queued. Add books with "Add to list".
          </div>
        ) : (
          items.map((q, i) => {
            const draggable = queueMode === 'manual'
            const { style: dragStyle, ...rowProps } = getRowProps(i)
            return (
              <div
                className={'queue-row' + (draggable && dragIndex === i ? ' dragging' : '')}
                key={q.libraryItemId}
                {...(draggable ? rowProps : {})}
                style={
                  draggable
                    ? {
                        ...dragStyle,
                        opacity: dragIndex === i ? 0.5 : 1,
                        borderTop:
                          overIndex === i && dragIndex !== i
                            ? '2px solid var(--primary)'
                            : undefined,
                      }
                    : undefined
                }
              >
                <span
                  className="q-handle"
                  title={draggable ? 'Drag to reorder' : undefined}
                  style={!draggable ? { opacity: 0.3, cursor: 'default' } : undefined}
                >
                  <Icon name="drag_indicator" />
                </span>
                <Cover itemId={q.libraryItemId} title={q.title} fs={3} />
                <div
                  className="q-meta"
                  style={{ cursor: 'pointer' }}
                  onClick={() => onPlay(q.libraryItemId)}
                >
                  <div className="q-t">{q.title}</div>
                  <div className="q-s">{q.author}</div>
                </div>
                <span
                  className="bm-x"
                  title="Remove"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() => remove(q.libraryItemId)}
                >
                  <Icon name="close" />
                </span>
              </div>
            )
          })
        )}
      </div>
    </div>
  )
}

/**
 * Full-screen, immersive now-playing view. The shell hides the AppBar on
 * /player. Drives the single global player (usePlayer): cover, transport,
 * scrubber, chapters, speed, sleep timer, bookmarks, recent listens, queue, and
 * a book-details panel.
 */
export function PlayerPage() {
  const navigate = useNavigate()
  const ui = useMediaUI()
  const { target } = useActiveServer()
  // Cold-start resume source: the most recent in-progress book. Landing here
  // with nothing loaded auto-loads it (paused) rather than asking - see the
  // resolver effect below.
  const {
    data: inProgress,
    isPending: inProgressPending,
    isError: inProgressError,
  } = useItemsInProgress(target as AbsTarget, undefined, Boolean(target))
  const resumeBook = inProgress?.[0]
  const { now, playing, positionSec, togglePlay, seekTo, rate, setRate, volume, setVolume } =
    usePlayer()

  const libraryItemId = now?.itemId ?? null
  const title = now?.title ?? ''
  const author = now?.author ?? ''
  const duration = now?.totalDurationSec ?? 0
  const rawChapters = now?.chapters ?? []
  const speed = rate
  const setSpeed = setRate
  const pos = positionSec
  const isPlaying = playing

  const skipFwd = useSettingsStore((s) => s.skipForward)
  const skipBack = useSettingsStore((s) => s.skipBack)
  const scrubber = useSettingsStore((s) => s.scrubber)
  const hearthBgPlayer = useSettingsStore((s) => s.hearthBgPlayer)
  const isMobile = useIsMobile()
  const carMode = useCarMode()
  // Lock the car-mode surface to the VISUAL viewport so Tesla's play/pause
  // "video not available" banner (which nudges the layout viewport) can't
  // reflow the hearth background under the player. See useVisualViewportSize.
  const vv = useVisualViewportSize()
  // The raw setting ('auto'/'on'/'off'), not the derived carMode boolean above -
  // needed so the normal player's "Car mode" toggle can force it back on
  // (setting 'on') regardless of whether it's currently 'off' or 'auto'-off.
  const carModeSetting = useSettingsStore((s) => s.carMode)
  // Tapping the big car progress bar opens the club chat. The bar renders here
  // but the sheet lives inside CarPlayer, so the open is passed down as a
  // counter (see CarPlayer's openClubSignal).
  const [openClubSignal, setOpenClubSignal] = useState(0)
  const [clubChatOpen, setClubChatOpen] = useState(false)
  // The zoom itself is applied once for the whole app in AppShell; this is just
  // the value, which the card's rect math and the pinned background need.
  const carScale = useCarScale()
  // Offers a jump back to the furthest spot after a big backwards seek.
  const returnPos = useReturnPosition()
  // Listening forward past the remembered spot retires the offer on its own.
  const notePosition = returnPos.notePosition
  useEffect(() => {
    notePosition(pos)
  }, [pos, notePosition])
  const carFadeEnabled = useSettingsStore((s) => s.carFadeEnabled)
  const carFadeSec = useSettingsStore((s) => s.carFadeSec)
  const setSetting = useSettingsStore((s) => s.set)
  // Owned here (not inside CarPlayer) so the hearth background behind the
  // card can also wake the chrome on tap - both need the same fade state.
  // Settings > Playback > Car mode controls whether this fades at all and
  // after how long; disabling it just keeps faded permanently false. Also
  // gated on something actually playing: the "Nothing playing" empty state
  // has no card/background to tap and wake it back up, so if the timer ran
  // there the chrome would fade and get permanently stuck hidden with no way
  // back in.
  const carIdleFade = useIdleFade(
    carMode && carFadeEnabled && Boolean(libraryItemId),
    carFadeSec * 1000,
  )
  // Mirror into the shared store so AppShell's sidebar fades in step with the
  // rest of the car player's chrome instead of hard-hiding/showing. Reset on
  // unmount so leaving /player always restores the sidebar immediately.
  useEffect(() => {
    setCarFaded(carMode && carIdleFade.faded)
    return () => setCarFaded(false)
  }, [carMode, carIdleFade.faded])

  // Full sleep-timer controller (three modes + stop behaviours).
  const sleepCtl = useSleepTimer()

  const [panel, setPanel] = useState<Panel>(null)
  const [focusedClubNoteId, setFocusedClubNoteId] = useState<string | null>(null)
  const [pop, setPop] = useState<Pop>(null)
  // Live scrubber drag target (0-1, null when not dragging) so the time
  // labels preview where you're scrubbing to.
  const [dragRatio, setDragRatio] = useState<number | null>(null)
  const [bookmarkQuery, setBookmarkQuery] = useState('')
  const { toast, show: setToast } = useToast()

  const { bookmarks, addBookmark: addBookmarkApi, removeBookmark } = useBookmarks(libraryItemId)

  // Full metadata for the details panel (narrator, year, genre, series,
  // description) - the player descriptor only carries title/author/duration.
  const { data: detail } = useQuery({
    queryKey: ['abs-item', target?.serverId, libraryItemId],
    queryFn: () => getItemDetail(target as AbsTarget, libraryItemId as string),
    enabled: Boolean(target) && Boolean(libraryItemId),
    staleTime: 5 * 60 * 1000,
  })

  // Read along only works for an epub - the in-browser reader can't open a pdf
  // or any other ebook format ABS may hold, so hide the action entirely rather
  // than open a panel that dead-ends.
  const canReadAlong = detail?.ebookFormat === 'epub'

  // Close the read-along panel if the player moves to a book with no epub -
  // otherwise the panel stays open over a book it can't read.
  useEffect(() => {
    if (!canReadAlong) setPanel((p) => (p === 'reader' ? null : p))
  }, [canReadAlong])

  // Public note markers for the full-book scrubber (unlocked notes + locked
  // ahead-stubs, gated server-side by position). Refreshed on the same 30s
  // cadence progress already syncs on - no new timer. Desktop-only surface
  // (mobile/car skip markers; see docs/social.md).
  const { data: playerNotes } = useQuery({
    queryKey: notesKeys.list(target?.serverId ?? '', libraryItemId ?? '', ''),
    queryFn: () => getNotes(target as AbsTarget, libraryItemId as string, { position: pos }),
    enabled: Boolean(target) && Boolean(libraryItemId),
    staleTime: 30 * 1000,
    refetchInterval: 30 * 1000,
  })
  // If the playing book is a club's CURRENT book, fold that club's gated notes
  // into the scrubber too - same 30s poll cadence, degrades to nothing (no
  // club, older server, disabled) so the public-notes markers above are
  // unaffected.
  const { data: myClubs } = useQuery({
    queryKey: clubsKeys.list(target?.serverId ?? '', libraryItemId ?? ''),
    queryFn: () => getClubs(target as AbsTarget, libraryItemId as string),
    enabled: Boolean(target) && Boolean(libraryItemId),
    staleTime: 30 * 1000,
    refetchInterval: 30 * 1000,
  })
  const activeClubId =
    myClubs?.enabled && libraryItemId
      ? (myClubs.mine.find((c) => c.currentBook?.libraryItemId === libraryItemId)?.id ?? null)
      : null

  const { data: clubDetail } = useQuery({
    queryKey: clubsKeys.detail(target?.serverId ?? '', activeClubId ?? '', libraryItemId ?? ''),
    queryFn: () => getClubDetail(target as AbsTarget, activeClubId as string, { position: pos }),
    enabled: Boolean(target) && Boolean(activeClubId),
    staleTime: 30 * 1000,
    refetchInterval: 30 * 1000,
  })

  // Other people partway through this book, when no club of yours is reading
  // it: the nudge to read together (PlayerCoReaders).
  const { data: coReaders = [] } = useQuery({
    queryKey: socialKeys.coReaders(target?.serverId ?? '', libraryItemId ?? ''),
    queryFn: () => getCoReaders(target as AbsTarget, libraryItemId as string),
    enabled: Boolean(target) && Boolean(libraryItemId) && myClubs !== undefined && !activeClubId,
    staleTime: 60 * 1000,
    refetchInterval: 60 * 1000,
  })
  const showCoReaders = !activeClubId && coReaders.length > 0

  const timelineMarkers = useMemo(() => {
    if (duration <= 0) return []
    const items: {
      id: string
      timeSec: number
      kind: 'note' | 'stub'
      userId?: string
      username?: string
    }[] = []
    if (playerNotes?.enabled) {
      items.push(
        ...playerNotes.notes
          .filter((n) => n.timeSec != null)
          .map((n) => ({
            id: n.id,
            timeSec: n.timeSec as number,
            kind: 'note' as const,
            userId: n.userId,
            username: n.username,
          })),
        ...playerNotes.locked.map((s) => ({ id: s.id, timeSec: s.timeSec, kind: 'stub' as const })),
      )
    }
    if (activeClubId && clubDetail?.enabled) {
      items.push(
        ...clubDetail.notes.notes
          .filter((n) => n.timeSec != null)
          .map((n) => ({
            id: n.id,
            timeSec: n.timeSec as number,
            kind: 'note' as const,
            userId: n.userId,
            username: n.username,
          })),
        ...clubDetail.notes.locked.map((s) => ({
          id: s.id,
          timeSec: s.timeSec,
          kind: 'stub' as const,
        })),
      )
    }
    if (items.length === 0) return []
    return clusterTimelineMarkers(items, duration)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playerNotes, clubDetail, activeClubId, duration])

  // Normalize chapters to start/end seconds for the local math.
  const chapters = useMemo<Chap[]>(
    () =>
      rawChapters.map((c: AbsChapter) => ({
        id: c.id,
        start: c.startSec,
        end: c.endSec,
        title: c.title,
      })),
    [rawChapters],
  )

  // Reset player-only UI when the book CHANGES (not on first mount).
  const firstSession = useRef(true)
  useEffect(() => {
    if (firstSession.current) {
      firstSession.current = false
      return
    }
    setPanel(null)
    setPop(null)
    setFocusedClubNoteId(null)
  }, [libraryItemId])

  // Derived chapter position
  const { ci, cur } = useMemo(() => {
    if (chapters.length === 0)
      return { ci: 0, cur: { id: 0, start: 0, end: duration, title: 'Full book' } as Chap }
    let idx = chapters.findIndex((b) => pos < b.end)
    if (idx === -1) idx = chapters.length - 1
    return { ci: idx, cur: chapters[idx] }
  }, [chapters, pos, duration])

  // Keyboard shortcuts (player route only)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return
      if (e.key === ' ') {
        e.preventDefault()
        togglePlay()
      } else if (e.key === 'ArrowLeft') {
        seekTo(Math.max(0, pos - skipBack))
      } else if (e.key === 'ArrowRight') {
        seekTo(Math.min(duration, pos + skipFwd))
      } else if (e.key === 'Escape') {
        setPanel(null)
        setPop(null)
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [togglePlay, seekTo, pos, duration, skipBack, skipFwd])

  // Cold-start resolver: landing on the player with nothing loaded shouldn't
  // dead-end on a "pick something" screen. Load the most recent in-progress
  // book, else the head of the up-next queue - PAUSED, so arriving here never
  // makes noise on its own and never opens an ABS play session (which would
  // leave a phantom 0:00 row in Recent Listens). Browse is only offered when
  // there is genuinely nothing to resume.
  const queueHead = useQueueStore((s) => s.items[0] ?? s.manual[0] ?? null)
  // 'idle' until we know what to load; flips to the item id we asked for so a
  // re-render (or a resolve that lands on nothing) can't fire a second load.
  const resolveRef = useRef<string | null>(null)
  const [resolveFailed, setResolveFailed] = useState(false)
  // The queue is only a fallback AFTER the server has answered which book was
  // most recently in progress. The queue store hydrates locally first, so using
  // its head while this query is pending races the resume request and loads the
  // first queued book on a hard refresh.
  const resumeId = inProgressPending ? null : (resumeBook?.id ?? queueHead?.libraryItemId ?? null)
  // Hold the loading state while the in-progress query settles. This keeps a
  // hydrated queue entry from briefly becoming (and then remaining) Now Playing.
  const resolving =
    !now && Boolean(target) && !resolveFailed && (inProgressPending || resumeId !== null)

  useEffect(() => {
    if (now || !target || !resumeId) return
    if (resolveRef.current === resumeId) return
    resolveRef.current = resumeId
    void (async () => {
      const ok = await ui.playItem(resumeId, { autoplay: false })
      // Fall through to the empty state rather than spinning forever if the
      // book can't be fetched (deleted, server down, no permission).
      if (ok === false) setResolveFailed(true)
    })()
  }, [now, target, resumeId, ui])

  // Nothing to resume and nothing left to wait on -> show Browse.
  useEffect(() => {
    if (!now && !inProgressPending && !resumeId && !inProgressError) setResolveFailed(true)
  }, [now, inProgressPending, resumeId, inProgressError])

  if (resolving) {
    return (
      <div className="page fade-in cozy-page">
        <div
          className="cozy-bg"
          aria-hidden="true"
          style={{ backgroundImage: `url("${cozyHearth}")` }}
        />
        <div className="cozy-veil" aria-hidden="true" />
        <div className="cozy-empty">
          <div className="eyebrow">By the hearth</div>
          <h1 className="cozy-h">Warming up the hearth</h1>
          <p className="cozy-sub">
            {(resumeBook?.media.metadata.title ?? queueHead?.title)
              ? `Bringing ${resumeBook?.media.metadata.title ?? queueHead?.title} back to your chair.`
              : 'Finding where you left off.'}
          </p>
        </div>
      </div>
    )
  }

  if (!now || !libraryItemId) {
    return (
      <div className="page fade-in cozy-page">
        <div
          className="cozy-bg"
          aria-hidden="true"
          style={{ backgroundImage: `url("${cozyHearth}")` }}
        />
        <div className="cozy-veil" aria-hidden="true" />
        <div className="cozy-empty">
          <div className="eyebrow">By the hearth</div>
          <h1 className="cozy-h">Nothing playing</h1>
          <p className="cozy-sub">
            The fire's lit and the chair's yours. Pull something off the shelf and settle in.
          </p>
          <div className="cozy-actions">
            <button className="btn btn-primary" onClick={() => navigate('/library')}>
              <Icon name="auto_stories" fill /> Browse the library
            </button>
          </div>
        </div>
      </div>
    )
  }

  // Mobile gets the dedicated full-screen Shelf-Queue player; desktop keeps the
  // two-pane immersive layout below.
  if (isMobile) {
    return (
      <>
        <MobilePlayer
          libraryItemId={libraryItemId}
          title={title}
          author={author}
          duration={duration}
          pos={pos}
          isPlaying={isPlaying}
          chapters={rawChapters}
          speed={speed}
          setSpeed={setSpeed}
          genre={detail?.genre ?? ''}
          detail={detail}
          toggle={togglePlay}
          seek={seekTo}
          minimize={() => navigate(-1)}
          onToast={setToast}
        />
        {toast && (
          <div className="p-toast">
            <Icon name="check_circle" fill /> {toast}
          </div>
        )}
      </>
    )
  }

  const chSpan = cur.end - cur.start
  // While dragging the scrubber, labels preview the drag target; otherwise
  // they track the live play position.
  const previewPos = dragRatio === null ? pos : cur.start + dragRatio * chSpan
  const chPos = Math.max(0, previewPos - cur.start)
  const chRatio = chSpan > 0 ? Math.min(1, chPos / chSpan) : 0
  const bookRatio = duration > 0 ? previewPos / duration : 0

  const seekClamp = (sec: number) => {
    const target = Math.max(0, Math.min(duration, sec))
    returnPos.noteSeek(pos, target)
    seekTo(target)
  }
  const prevCh = () =>
    seekClamp(chPos > 4 ? cur.start : (chapters[Math.max(0, ci - 1)]?.start ?? 0))
  const nextCh = () =>
    seekClamp(chapters[Math.min(chapters.length - 1, ci + 1)]?.start ?? cur.start)

  // Car mode: a draggable big-touch player floating over the (brightened) hearth
  // background. Replaces the two-pane desktop layout when an in-car browser is
  // detected or the user forces it on.
  if (carMode) {
    // visualViewport reports unzoomed pixels, but `zoom` means the layout is
    // laid out in larger CSS pixels - so the pinned background has to be
    // divided by the scale or it covers only part of the screen.
    const carVw = vv.width ? Math.ceil(vv.width / carScale) : 0
    const carVh = vv.height ? Math.ceil(vv.height / carScale) : 0
    return (
      <div
        className="player car-mode hearth-bg"
        style={carVw ? { width: carVw, height: carVh } : undefined}
      >
        <div
          className="player-hearth-bg car-bg"
          aria-hidden="true"
          style={{
            backgroundImage: `url("${cozyHearth}")`,
            ...(carVw ? { width: carVw, height: carVh } : {}),
          }}
          // Tapping the background (not the card) should also reveal faded
          // chrome, same as tapping the card itself.
          onPointerDown={carIdleFade.wake}
        />
        <CarBookProgress
          position={pos}
          duration={duration}
          chapterIndex={ci}
          chapterCount={chapters.length}
          members={clubDetail?.enabled ? clubDetail.members : showCoReaders ? coReaders : undefined}
          markers={timelineMarkers}
          target={target ?? undefined}
          onOpenClub={
            clubDetail?.enabled && target ? () => setOpenClubSignal((n) => n + 1) : undefined
          }
        />
        <CarCommentAlert
          markers={timelineMarkers}
          position={pos}
          rate={speed}
          suppressed={clubChatOpen}
        />
        {returnPos.returnPosition !== null && (
          <div className="car-return-pill">
            <ReturnPositionPill
              position={returnPos.returnPosition}
              onJump={() => {
                const target = returnPos.returnPosition as number
                returnPos.dismiss()
                seekTo(Math.max(0, Math.min(duration, target)))
              }}
              onDismiss={returnPos.dismiss}
            />
          </div>
        )}
        <CarPlayer
          libraryItemId={libraryItemId}
          title={title}
          author={author}
          chapters={chapters}
          ci={ci}
          cur={cur}
          pos={pos}
          duration={duration}
          isPlaying={isPlaying}
          rate={speed}
          setRate={setSpeed}
          togglePlay={togglePlay}
          seekClamp={seekClamp}
          prevCh={prevCh}
          nextCh={nextCh}
          onExit={() => setSetting('carMode', 'off')}
          scrubber={scrubber}
          faded={carIdleFade.faded}
          wake={carIdleFade.wake}
          tick={carIdleFade.tick}
          canReadAlong={canReadAlong}
          target={target ?? undefined}
          clubDetail={clubDetail?.enabled ? clubDetail : undefined}
          openClubSignal={openClubSignal}
          onClubOpenChange={setClubChatOpen}
          carScale={carScale}
          onToast={setToast}
        />
        {toast && (
          <div className="p-toast">
            <Icon name="check_circle" fill /> {toast}
          </div>
        )}
      </div>
    )
  }

  const togglePanel = (p: Exclude<Panel, null>) => {
    setPop(null)
    setPanel((c) => (c === p ? null : p))
  }
  const togglePop = (p: Exclude<Pop, null>) => {
    setPanel(null)
    setPop((c) => (c === p ? null : p))
  }
  const open = panel !== null

  // Match the bookmark's name or its time as shown ("1:02:13").
  const bookmarkNeedle = bookmarkQuery.trim().toLowerCase()
  const shownBookmarks = bookmarkNeedle
    ? bookmarks.filter(
        (b) =>
          (b.title || '').toLowerCase().includes(bookmarkNeedle) ||
          formatTimestamp(b.time).includes(bookmarkNeedle),
      )
    : bookmarks

  const addBookmark = () => {
    const label = formatTimestamp(pos)
    if (bookmarks.some((b) => Math.abs(b.time - pos) < 2)) {
      setToast('Already bookmarked here')
      return
    }
    addBookmarkApi(pos, cur.title)
    setToast(`Bookmark saved at ${label}`)
  }

  return (
    <div className={'player' + (open ? ' with-panel' : '') + (hearthBgPlayer ? ' hearth-bg' : '')}>
      {hearthBgPlayer && (
        <>
          <div
            className="player-hearth-bg"
            aria-hidden="true"
            style={{ backgroundImage: `url("${cozyHearth}")` }}
          />
          <div className="player-hearth-veil" aria-hidden="true" />
        </>
      )}
      <div className="player-col player-col-redesign">
        <div className="p-head">
          <button
            className="p-minimize"
            onClick={() => navigate(-1)}
            aria-label="Minimize player"
            title="Minimize"
          >
            <Icon name="keyboard_arrow_down" />
          </button>
          <div className="p-head-title">
            <OverflowTitle>{title}</OverflowTitle>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <SyncStatusPill compact />
            {carModeSetting !== 'on' && (
              <button
                className="pill"
                onClick={() => setSetting('carMode', 'on')}
                title="Switch to car mode"
              >
                <Icon name="directions_car" /> Car mode
              </button>
            )}
            <button
              className={'pill' + (panel === 'queue' ? ' on' : '')}
              onClick={() => togglePanel('queue')}
            >
              <Icon name="reorder" /> Queue
            </button>
          </div>
        </div>

        {returnPos.returnPosition !== null && (
          <div className="p-return-pill">
            <ReturnPositionPill
              position={returnPos.returnPosition}
              onJump={() => {
                const target = returnPos.returnPosition as number
                returnPos.dismiss()
                seekTo(Math.max(0, Math.min(duration, target)))
              }}
              onDismiss={returnPos.dismiss}
            />
          </div>
        )}

        <div className="p-book-progress">
          <div className="p-prog-row">
            <div className="p-pct">
              {Math.round(bookRatio * 100)}
              <small>%</small>
            </div>
            <div className="p-ch">
              Ch {ci + 1} / {chapters.length || 1}
            </div>
          </div>
          <div className="p-overall-progress">
            <Scrubber
              className="prog-line"
              knob={false}
              ratio={bookRatio}
              onSeek={(r) => seekClamp(r * duration)}
            />
            {clubDetail?.enabled && target && (
              <ReaderProgressMarkers
                readers={clubDetail.members}
                target={target}
                label="Book Club reader progress"
              />
            )}
            {showCoReaders && target && (
              <ReaderProgressMarkers
                readers={coReaders}
                target={target}
                label="Other readers' progress"
              />
            )}
            <TimelineMarkers
              markers={timelineMarkers}
              onOpenNote={(id) => {
                setFocusedClubNoteId(id)
                activeClubId ? setPanel('club') : navigate(`/book/${libraryItemId}`)
              }}
              onOpenTeaser={(timeSec) => setToast(`A note awaits at ${formatTimestamp(timeSec)}`)}
            />
          </div>
          <div className="p-times">
            <span>{formatTimestamp(previewPos)} elapsed</span>
            <span>{formatTimestamp(duration - previewPos)} left</span>
          </div>
        </div>

        <div className="p-main-stage">
          <div className="p-artwork-column">
            <div className="p-cover-wrap">
              <Cover
                itemId={libraryItemId}
                title={title}
                author={author || undefined}
                fs={26}
                onClick={() => navigate(`/book/${libraryItemId}`)}
              />
            </div>
          </div>

          <div className="p-control-column">
            <button className="p-chapter-title" onClick={() => togglePanel('chapters')}>
              <span>{cur.title}</span>
              <Icon name="expand_more" />
            </button>
            <Scrubber
              className="scrub"
              ratio={chRatio}
              onDrag={setDragRatio}
              onSeek={(r) => seekClamp(cur.start + r * chSpan)}
              elapsed={formatTimestamp(chPos)}
              chapter={cur.title}
              remain={'-' + formatTimestamp(chSpan - chPos)}
            />

            <div className="p-transport">
              <button className="p-skip lite" title="Previous chapter" onClick={prevCh}>
                <Icon name="skip_previous" fill />
              </button>
              <button
                className="p-skip"
                title={`Back ${skipBack} seconds`}
                onClick={() => seekClamp(pos - skipBack)}
              >
                <Icon name="replay" />
                <small>{skipBack}</small>
              </button>
              <button className="p-play" onClick={togglePlay}>
                <Icon name={isPlaying ? 'pause' : 'play_arrow'} fill />
              </button>
              <button
                className="p-skip"
                title={`Forward ${skipFwd} seconds`}
                onClick={() => seekClamp(pos + skipFwd)}
              >
                <Icon name="replay" style={{ transform: 'scaleX(-1)' }} />
                <small>{skipFwd}</small>
              </button>
              <button className="p-skip lite" title="Next chapter" onClick={nextCh}>
                <Icon name="skip_next" fill />
              </button>
            </div>
          </div>
        </div>

        {clubDetail?.enabled && (
          <PlayerPulseCard
            icon="groups"
            kicker={`Reading with ${clubDetail.club.name}`}
            title={
              clubDetail.members.filter((member) => member.listeningNow).length > 0
                ? `${clubDetail.members.filter((member) => member.listeningNow).length} listening now`
                : `${clubDetail.members.length} readers · open the conversation`
            }
            badge={clubDetail.unreadCount}
            on={panel === 'club'}
            onClick={() => togglePanel('club')}
          />
        )}
        {showCoReaders && target && libraryItemId && (
          <PlayerCoReaders
            target={target}
            readers={coReaders}
            libraryItemId={libraryItemId}
            bookTitle={title}
            onToast={setToast}
          />
        )}

        <div className="p-actions">
          {pop === 'speed' && (
            <div className="p-pop">
              <SpeedPopover speed={speed} setSpeed={setSpeed} onClose={() => setPop(null)} />
            </div>
          )}
          {pop === 'sleep' && (
            <div className="p-pop">
              <SleepPopover ctl={sleepCtl} onClose={() => setPop(null)} />
            </div>
          )}
          {pop === 'volume' && (
            <div className="p-pop volume-pop">
              <VolumePopover volume={volume} setVolume={setVolume} onClose={() => setPop(null)} />
            </div>
          )}
          {pop === 'bookmark' && (
            <div className="p-pop">
              <div className="pop-head">
                <Icon name="bookmark" /> Bookmarks
                <span className="pop-x" onClick={() => setPop(null)}>
                  <Icon name="close" style={{ fontSize: 18 }} />
                </span>
              </div>
              <button
                className="btn-sm btn-green"
                style={{
                  width: '100%',
                  justifyContent: 'center',
                  marginBottom: bookmarks.length ? 12 : 0,
                }}
                onClick={addBookmark}
              >
                <Icon name="bookmark_add" /> Bookmark {formatTimestamp(pos)}
              </button>
              {bookmarks.length >= BOOKMARK_SEARCH_THRESHOLD && (
                <input
                  className="fld"
                  style={{ width: '100%', marginBottom: 10 }}
                  placeholder="Find a bookmark"
                  value={bookmarkQuery}
                  onChange={(e) => setBookmarkQuery(e.target.value)}
                />
              )}
              {bookmarks.length === 0 ? (
                <div className="pop-empty">No bookmarks yet</div>
              ) : shownBookmarks.length === 0 ? (
                <div className="pop-empty">No bookmarks match</div>
              ) : (
                <div className="pop-scroll">
                  {shownBookmarks.map((b) => {
                    const label = formatTimestamp(b.time)
                    const jump = () => {
                      seekTo(b.time)
                      setToast(`Jumped to ${label}`)
                    }
                    return (
                      <div className="bm-row" key={b.time}>
                        <span className="bm-t" onClick={jump}>
                          {label}
                        </span>
                        <span className="bm-n" onClick={jump}>
                          {b.title}
                        </span>
                        <span className="bm-x" onClick={() => removeBookmark(b.time)}>
                          <Icon name="delete" style={{ fontSize: 17 }} />
                        </span>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )}
          {pop === 'recent' && (
            <div className="p-pop">
              <div className="pop-head">
                <Icon name="history" /> Recent Listens
                <span className="pop-x" onClick={() => setPop(null)}>
                  <Icon name="close" style={{ fontSize: 18 }} />
                </span>
              </div>
              <div className="pop-scroll">
                <RecentListens
                  libraryItemId={libraryItemId}
                  chapters={chapters}
                  onSeek={(sec) => {
                    seekClamp(sec)
                    setToast(`Jumped to ${formatTimestamp(sec)}`)
                    setPop(null)
                  }}
                />
              </div>
            </div>
          )}

          <div className="action-grid">
            {clubDetail?.enabled && (
              <button
                className={'pill' + (panel === 'club' ? ' on' : '')}
                onClick={() => togglePanel('club')}
              >
                <Icon name="groups" /> Book club
                {clubDetail.unreadCount > 0 && (
                  <span className="badge-dot">{clubDetail.unreadCount}</span>
                )}
              </button>
            )}
            <button
              className={'pill' + (panel === 'chapters' ? ' on' : '')}
              onClick={() => togglePanel('chapters')}
            >
              <Icon name="list" /> Chapters
            </button>
            <button
              className={'pill' + (panel === 'details' ? ' on' : '')}
              onClick={() => togglePanel('details')}
            >
              <Icon name="info" /> Book details
            </button>
            {canReadAlong && (
              <button
                className={'pill' + (panel === 'reader' ? ' on' : '')}
                onClick={() => togglePanel('reader')}
              >
                <Icon name="menu_book" /> Read along
              </button>
            )}
            <button
              className={'pill' + (pop === 'speed' ? ' on' : '')}
              onClick={() => togglePop('speed')}
            >
              <Icon name="speed" /> {speed}×
            </button>
            <button
              className={'pill' + (pop === 'volume' ? ' on' : '')}
              onClick={() => togglePop('volume')}
            >
              <Icon
                name={volume <= 0 ? 'volume_off' : volume < 0.5 ? 'volume_down' : 'volume_up'}
              />{' '}
              {Math.round(volume * 100)}%
            </button>
            <button
              className={'pill' + (pop === 'sleep' || sleepCtl.active ? ' on' : '')}
              onClick={() => togglePop('sleep')}
            >
              <Icon name="bedtime" />{' '}
              {sleepCtl.sleeping
                ? `Sleep · ${formatTimestamp(sleepCtl.left)}`
                : sleepCtl.active
                  ? `Sleep · ${sleepCtl.endsAt}`
                  : 'Sleep timer'}
            </button>
            <button
              className={'pill' + (pop === 'bookmark' ? ' on' : '')}
              onClick={() => togglePop('bookmark')}
            >
              <Icon name="bookmark_add" /> Bookmark
              {bookmarks.length > 0 && <span className="badge-dot">{bookmarks.length}</span>}
            </button>
            <button
              className={'pill' + (pop === 'recent' ? ' on' : '')}
              onClick={() => togglePop('recent')}
            >
              <Icon name="history" /> Recent Listens
            </button>
          </div>
        </div>
      </div>

      <div className={'p-panel' + (open ? ' open' : '')} aria-hidden={!open}>
        {panel === 'club' && target && clubDetail?.enabled && (
          <PlayerClubCompanion
            target={target}
            detail={clubDetail}
            libraryItemId={libraryItemId}
            position={pos}
            duration={duration}
            focusNoteId={focusedClubNoteId}
            onSeek={seekClamp}
            onClose={() => setPanel(null)}
            onOpenClub={() => navigate(`/club/${clubDetail.club.id}`)}
            onOpenBook={(itemId) => navigate(`/book/${itemId}`)}
            onToast={setToast}
          />
        )}
        {panel === 'chapters' && (
          <ChaptersPanel
            chapters={chapters}
            curIdx={ci}
            onSeek={(start) => seekTo(start)}
            onClose={() => setPanel(null)}
          />
        )}
        {panel === 'reader' && (
          <div className="pp-inner pp-reader">
            <PanelHead icon="menu_book" title="Read along" onClose={() => setPanel(null)} />
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                textAlign: 'center',
                gap: 14,
                padding: '48px 24px',
                color: 'var(--text-muted)',
              }}
            >
              <Icon name="auto_stories" style={{ fontSize: 42, opacity: 0.5 }} />
              <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--text)' }}>
                Read in browser
              </div>
              <div style={{ fontSize: 13, maxWidth: 280, lineHeight: 1.5 }}>
                Open this book in the in-browser reader. Jump to where the audio is from inside the
                reader.
              </div>
              <button
                className="btn btn-primary"
                onClick={() => navigate(`/reader/${libraryItemId}`)}
              >
                <Icon name="menu_book" fill /> Open reader
              </button>
            </div>
          </div>
        )}
        {panel === 'details' && (
          <div className="pp-inner">
            <PanelHead icon="info" title="Book details" onClose={() => setPanel(null)} />
            <div className="pp-scroll" style={{ padding: '0 4px' }}>
              <div style={{ display: 'flex', gap: 18, marginBottom: 18 }}>
                <Cover
                  itemId={libraryItemId}
                  title={title}
                  fs={9}
                  style={{ width: 116, height: 116, borderRadius: 12, flex: 'none' }}
                />
                <div style={{ minWidth: 0 }}>
                  <h2
                    style={{
                      fontSize: 19,
                      fontWeight: 700,
                      margin: '0 0 6px',
                      lineHeight: 1.15,
                    }}
                  >
                    {title}
                  </h2>
                  <div className="by">
                    by <b>{author}</b>
                  </div>
                  {detail?.narrator && (
                    <div className="by" style={{ marginTop: 2 }}>
                      Read by <b>{detail.narrator}</b>
                    </div>
                  )}
                </div>
              </div>
              <div className="meta-chips" style={{ margin: '0 0 18px' }}>
                <span className="chip">
                  <Icon name="schedule" /> {formatTimestamp(duration)}
                </span>
                <span className="chip">
                  <Icon name="list" /> {chapters.length} chapters
                </span>
                {detail?.publishedYear && (
                  <span className="chip">
                    <Icon name="calendar_today" /> {detail.publishedYear}
                  </span>
                )}
                {detail?.genre && (
                  <span className="chip">
                    <Icon name="category" /> {detail.genre}
                  </span>
                )}
              </div>
              {detail?.series && (
                <div
                  className="pp-series-row"
                  onClick={() => navigate(`/series/${detail.series!.id}`)}
                >
                  <Icon name="auto_stories" />
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div className="pp-series-name">{detail.series.name}</div>
                    {detail.series.sequence && (
                      <div className="pp-series-seq">Book {detail.series.sequence}</div>
                    )}
                  </div>
                  <Icon name="chevron_right" />
                </div>
              )}
              {detail?.description && (
                <p className="desc" style={{ margin: '0 0 18px', whiteSpace: 'pre-line' }}>
                  {stripHtml(detail.description)}
                </p>
              )}
              <button
                className="btn-sm btn-ghost"
                onClick={() => navigate(`/book/${libraryItemId}`)}
              >
                <Icon name="open_in_new" /> Open full details
              </button>
            </div>
          </div>
        )}
        {panel === 'queue' && (
          <QueuePanel
            nowId={libraryItemId}
            nowTitle={title}
            nowAuthor={author}
            onClose={() => setPanel(null)}
            onPlay={(id) => ui.playItem(id)}
          />
        )}
      </div>

      {toast && (
        <div className="p-toast">
          <Icon name="check_circle" fill /> {toast}
        </div>
      )}
    </div>
  )
}
