import { useState, useEffect, useRef, useCallback } from 'react'
import { useParams, useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import ePub, { type Book, type Rendition, type NavItem } from 'epubjs'
import DefaultViewManager from 'epubjs/src/managers/default/index'
import {
  ABS_ENDPOINTS,
  cfiStorageKey,
  readerDimOpacity,
  audioAnchorFraction,
  READ_ALONG_COLORS,
} from '@hearthshelf/core'
import { useActiveServer } from '@/hooks/useActiveServer'
import { getBookDetailFull } from '@/api/absBookDetail'
import { getAbsToken } from '@/lib/absTokens'
import { getReadAlong, readAlongKey } from '@/api/absReadAlong'
import { useReadAlong } from '@/hooks/useReadAlong'
import { useDisplayScale } from '@/hooks/useDisplayScale'
import { usePlayer } from '@/player/PlayerProvider'
import { useMediaUI } from '@/components/shared/MediaUIContext'
import {
  useReaderPrefs,
  READER_THEMES,
  READER_FONT_STACKS,
  READER_WIDTHS,
  READER_LINE_HEIGHTS,
  type ReaderPrefs,
} from '@/store/readerPrefsStore'
import { Icon } from '@/components/common/Icon'
import { LoadingSpinner } from '@/components/common/LoadingSpinner'
import { ErrorState } from '@/components/common/ErrorState'
import { ReaderSettingsPanel } from '@/components/reader/ReaderSettingsPanel'

// epub.js rejects with a mix of Errors, bare strings and plain objects, so pull
// out something readable rather than rendering "[object Object]".
function describeError(err: unknown): string {
  if (typeof err === 'string' && err.trim()) return err
  if (err instanceof Error && err.message) return err.message
  if (err && typeof err === 'object' && 'message' in err) {
    const m = (err as { message?: unknown }).message
    if (typeof m === 'string' && m.trim()) return m
  }
  return 'The file could not be read as an EPUB.'
}

// A two-page spread needs room for two readable columns; narrower stages show
// one page.
const MIN_SPREAD_WIDTH = 900
// Paged mode's viewer is two text widths plus the gap and outer padding.
const SPREAD_GUTTER = 160
// Horizontal swipe distance (px) that turns a page.
const SWIPE_MIN = 40
// After a wheel page turn, further wheel events are ignored until the wheel has
// been quiet this long, so one trackpad flick (with its inertia tail) turns one
// page rather than ten.
const WHEEL_QUIET_MS = 220

// epub.js cleans up on the page's `unload` event, which browsers now refuse and
// log. We destroy the rendition ourselves, so only its scroll listener is needed.
class ViewManager extends DefaultViewManager {
  addEventListeners() {
    const add = window.addEventListener
    window.addEventListener = (type: string, ...rest: unknown[]) => {
      if (type !== 'unload') Reflect.apply(add, window, [type, ...rest])
    }
    try {
      super.addEventListeners()
    } finally {
      window.addEventListener = add
    }
  }
}

// The reader never runs a book's own scripts. Taking them out keeps the browser
// from logging an error for each one it blocks.
function removeScripts(doc: Document) {
  for (const el of [...doc.scripts]) el.remove()
  doc.querySelectorAll('*').forEach((el) => {
    for (const { name, value } of [...el.attributes]) {
      if (/^on/i.test(name) || /^\s*javascript:/i.test(value)) el.removeAttribute(name)
    }
  })
}

interface ReaderPageProps {
  // When set, the reader renders as an inline "read along" panel (e.g. beside
  // the desktop player) instead of the full-screen route: a close (X) button,
  // a "Read along" eyebrow, and no audio-jump chrome. Falls back to the route
  // params + full-screen layout when omitted.
  itemId?: string
  inline?: boolean
  // With `inline`: only the text, for the space the cover takes in the phone
  // player. Its two buttons are full screen and back to the cover.
  textOnly?: boolean
  onClose?: () => void
  // Any touch on the book's text. Those land inside the content iframe, so a
  // host that fades when idle would never see them.
  onActivity?: () => void
}

export function ReaderPage({
  itemId: itemIdProp,
  inline,
  textOnly,
  onClose,
  onActivity,
}: ReaderPageProps = {}) {
  const params = useParams()
  const itemId = itemIdProp ?? params.itemId
  const navigate = useNavigate()
  const { target } = useActiveServer()
  const prefs = useReaderPrefs()
  const theme = READER_THEMES[prefs.theme]
  // epub.js and the follow-along engine compare sizes from inside the book's
  // iframe with sizes from our page, and a page zoom puts those in different
  // units: pages then turn late and the spoken word reads as off screen. So the
  // book surface cancels the zoom (see .reader-viewer below) and every size we
  // hand it is shrunk by the same factor instead.
  const { scale } = useDisplayScale()

  const viewerRef = useRef<HTMLDivElement>(null)
  const bookRef = useRef<Book | null>(null)
  const renditionRef = useRef<Rendition | null>(null)

  // The live rendition as state, so Read with audio can attach to each new one.
  const [rendition, setRendition] = useState<Rendition | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [toc, setToc] = useState<NavItem[]>([])
  const [progress, setProgress] = useState(0)
  const [chapterLabel, setChapterLabel] = useState('')
  const [panel, setPanel] = useState<'settings' | 'chapters' | null>(null)
  const isPaged = prefs.layout === 'paged'

  // Latest page-turn and key handlers, read by listeners that are attached once
  // per rendition (inside the content iframe) and so cannot close over state.
  const turnRef = useRef<(dir: 1 | -1) => void>(() => {})
  const keyRef = useRef<(e: KeyboardEvent) => void>(() => {})
  const activityRef = useRef(onActivity)
  activityRef.current = onActivity

  // Paged mode: the wheel turns pages instead of scrolling.
  const wheelRef = useRef({ locked: false, timer: 0 })
  const onWheel = useCallback((e: WheelEvent) => {
    const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX
    if (delta === 0) return
    e.preventDefault()
    const w = wheelRef.current
    window.clearTimeout(w.timer)
    w.timer = window.setTimeout(() => (w.locked = false), WHEEL_QUIET_MS)
    if (w.locked) return
    w.locked = true
    turnRef.current(delta > 0 ? 1 : -1)
  }, [])

  const { data: detail } = useQuery({
    queryKey: ['abs-book-detail', target?.serverId, itemId],
    queryFn: () => getBookDetailFull(target!, itemId as string),
    enabled: Boolean(target && itemId),
    staleTime: 10 * 60 * 1000,
  })
  const title = detail?.title ?? 'Reading'
  const author = detail?.author ?? ''

  // Read-along: when the same title is playing, offer a jump to the audio's
  // rough place. The two are never force-synced.
  const player = usePlayer()
  const ui = useMediaUI()
  const sessionId = player.now?.itemId ?? null
  const isPlaying = player.playing
  const audioCurrent = player.positionSec
  const audioDuration = player.now?.totalDurationSec ?? 0
  const audioOn = !!itemId && sessionId === itemId
  const hasAudio = (detail?.audioFiles.length ?? 0) > 0

  // Move the reading position to roughly where the audio is. epub.js maps a
  // percentage through the book to a CFI; the audio's elapsed fraction is the
  // best cross-medium anchor we have (no per-word sync).
  const jumpToAudioSpot = useCallback(() => {
    const book = bookRef.current
    const rendition = renditionRef.current
    if (!book || !rendition || audioDuration <= 0) return
    const pct = audioAnchorFraction(audioCurrent, audioDuration)
    const cfi = book.locations.cfiFromPercentage(pct)
    if (cfi) void rendition.display(cfi)
  }, [audioCurrent, audioDuration])

  // Read with audio: with sentence timings the page follows the narration exactly.
  const { data: timings } = useQuery({
    queryKey: readAlongKey(target?.serverId ?? '', itemId ?? ''),
    queryFn: () => getReadAlong(target!, itemId as string),
    enabled: Boolean(target && itemId && hasAudio),
    staleTime: 10 * 60 * 1000,
  })
  const readAlong = useReadAlong({
    rendition: loading ? null : rendition,
    timings,
    clock: audioOn ? { positionSec: audioCurrent, playing: isPlaying, rate: player.rate } : null,
    color: READ_ALONG_COLORS[prefs.theme],
    onSeek: (startAtSec) => {
      if (!itemId) return
      if (audioOn) player.seekTo(startAtSec)
      else void ui.playItem(itemId, { openPlayer: false, startAtSec })
    },
  })

  // ---- Build the epub.js book + rendition once we have an item + viewer ----
  useEffect(() => {
    if (!itemId || !target || !viewerRef.current) return
    const viewer = viewerRef.current
    let cancelled = false
    let book: Book | null = null
    let rendition: Rendition | null = null
    // A resize throws away the page being drawn, and epub.js only draws it again
    // once a first page has been shown. Resizing before that hangs the open.
    let opened = false
    const fitToStage = () => {
      if (cancelled || !opened || !rendition || renditionRef.current !== rendition) return
      rendition.resize()
    }
    const onOpened = () => {
      if (cancelled) return
      opened = true
      fitToStage()
      setLoading(false)
    }
    setLoading(true)
    setLoadError(null)

    // Fetch the EPUB as binary first. Passing an ArrayBuffer (rather than a URL)
    // avoids epub.js's URL-extension sniffing and lets us authenticate the
    // cross-origin request with the per-server ABS token (Bearer header) just
    // like any other absClient fetch.
    const origin = target.serverUrl.replace(/\/$/, '')
    const token = getAbsToken(target.serverId)
    const headers = new Headers({ Accept: 'application/epub+zip' })
    if (token) headers.set('Authorization', `Bearer ${token}`)

    fetch(`${origin}${ABS_ENDPOINTS.itemEbook(itemId)}`, { headers })
      .then((res) => {
        if (!res.ok) throw new Error(`ebook request failed: HTTP ${res.status}`)
        return res.arrayBuffer()
      })
      .then((buf) => {
        if (cancelled) return
        // ABS serves whatever ebook file the item has - epub, pdf, cbz, mobi.
        // epub.js only understands epub (a zip), and hands back an opaque
        // failure for anything else, so name the format in the error instead.
        const sig = new Uint8Array(buf.slice(0, 4))
        const isZip = sig[0] === 0x50 && sig[1] === 0x4b
        if (!isZip) {
          const isPdf = sig[0] === 0x25 && sig[1] === 0x50 && sig[2] === 0x44 && sig[3] === 0x46
          throw new Error(
            isPdf
              ? 'This is a PDF. The reader can only open EPUB files.'
              : 'This file is not an EPUB, so the reader cannot open it.',
          )
        }
        book = ePub(buf)
        bookRef.current = book
        book.spine.hooks.content.register(removeScripts)
        const paged = prefs.layout === 'paged'
        rendition = book.renderTo(viewer, {
          width: '100%',
          height: '100%',
          flow: paged ? 'paginated' : 'scrolled',
          spread: paged ? 'auto' : 'none',
          minSpreadWidth: MIN_SPREAD_WIDTH * scale,
          allowScriptedContent: false,
          manager: ViewManager,
        })
        renditionRef.current = rendition
        setRendition(rendition)

        // Wheel, swipe and keys over the text land inside the content iframe,
        // never reaching our own listeners, so attach them to each section's
        // document as it renders.
        rendition.hooks.content.register((contents) => {
          const doc = contents.document
          doc.addEventListener('keydown', (e) => keyRef.current(e))
          doc.addEventListener('pointerdown', () => activityRef.current?.(), { passive: true })
          if (!paged) return
          doc.addEventListener('wheel', onWheel, { passive: false })
          let startX = 0
          let startY = 0
          doc.addEventListener(
            'touchstart',
            (e) => {
              startX = e.changedTouches[0].clientX
              startY = e.changedTouches[0].clientY
            },
            { passive: true },
          )
          doc.addEventListener(
            'touchend',
            (e) => {
              const dx = e.changedTouches[0].clientX - startX
              const dy = e.changedTouches[0].clientY - startY
              if (Math.abs(dx) >= SWIPE_MIN && Math.abs(dx) > Math.abs(dy) * 1.5) {
                turnRef.current(dx < 0 ? 1 : -1)
              }
            },
            { passive: true },
          )
        })

        const savedCfi = localStorage.getItem(cfiStorageKey(itemId)) || undefined
        rendition
          .display(savedCfi)
          .then(onOpened)
          .catch((err: unknown) => {
            if (cancelled) return
            // A saved position can go stale if the file was replaced - fall
            // back to opening at the start rather than failing the whole book.
            if (savedCfi) {
              localStorage.removeItem(cfiStorageKey(itemId))
              rendition
                ?.display()
                .then(onOpened)
                .catch((e: unknown) => {
                  if (!cancelled) {
                    setLoadError(describeError(e))
                    setLoading(false)
                  }
                })
              return
            }
            setLoadError(describeError(err))
            setLoading(false)
          })

        book.ready
          .then(() => book?.locations.generate(1600))
          .then(() => {
            if (cancelled || !book) return
            setToc(book.navigation?.toc ?? [])
            // The first relocation fires before locations exist and reads 0%.
            const loc = rendition?.currentLocation()
            if (loc?.start) onRelocated({ start: loc.start })
          })
          .catch(() => {})

        rendition.on('relocated', onRelocated)
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          console.error('[reader] could not open ebook', itemId, err)
          setLoadError(describeError(err))
          setLoading(false)
        }
      })

    function onRelocated(loc: { start: { cfi: string; href: string } }) {
      if (cancelled || !book || !itemId) return
      localStorage.setItem(cfiStorageKey(itemId), loc.start.cfi)
      const pct = book.locations.percentageFromCfi(loc.start.cfi)
      if (typeof pct === 'number' && !Number.isNaN(pct)) setProgress(pct)
      const item = book.navigation?.get(loc.start.href)
      if (item?.label) setChapterLabel(item.label.trim())
    }

    // epub.js only re-lays out on window resize; the stage also changes size
    // when the sidebar collapses or the text width setting changes.
    let frame = 0
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(fitToStage)
    })
    observer.observe(viewer)

    return () => {
      cancelled = true
      observer.disconnect()
      cancelAnimationFrame(frame)
      rendition?.destroy()
      book?.destroy()
      bookRef.current = null
      renditionRef.current = null
      setRendition(null)
    }
    // Recreate when the book or the flow-affecting layout changes. The token is
    // read fresh (getAbsToken) so auth refreshes don't churn the rendition.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [itemId, target?.serverId, target?.serverUrl, prefs.layout, scale])

  // ---- Apply typographic prefs to the rendition without rebuilding it ----
  const applyTheme = useCallback(() => {
    const r = renditionRef.current
    if (!r) return
    const t = READER_THEMES[prefs.theme]
    r.themes.override('color', t.ink)
    r.themes.override('background', t.bg)
    r.themes.fontSize(`${prefs.size * scale}px`)
    r.themes.font(READER_FONT_STACKS[prefs.font])
    r.themes.override('line-height', String(READER_LINE_HEIGHTS[prefs.lh]))
    r.themes.override('text-align', prefs.align)
    // Scroll: one centered column. epub.js writes the body's margin (0) and
    // padding (1/12 of the width) inline on every section layout, replacing any
    // inline value of ours, important or not, so the column used to jump left
    // and shrink. A stylesheet !important rule outranks those inline writes.
    // Paged mode sizes the viewer instead: a body max-width breaks its columns.
    const column: Record<string, Record<string, string>> = isPaged
      ? {}
      : {
          body: {
            'max-width': `${READER_WIDTHS[prefs.width] * scale}px !important`,
            margin: '0 auto !important',
            padding: `0 ${24 * scale}px !important`,
          },
        }
    // Drop-cap on the opening paragraph of each chapter - a quiet print touch.
    // Injected into the rendered EPUB via epub.js's default-theme stylesheet so
    // it lands inside the content iframe (override() can't reach pseudo-elements).
    r.themes.default({
      ...column,
      'p:first-of-type::first-letter': {
        'font-size': '3.1em',
        'line-height': '0.82',
        float: 'left',
        'padding-right': '0.08em',
        'font-weight': '600',
        color: t.ink,
      },
      // Chapter titles are often links back to the contents page; the
      // browser's link blue is unreadable on the dark themes.
      'h1 a, h2 a, h3 a, h4 a, h5 a, h6 a': {
        color: 'inherit !important',
        'text-decoration': 'none !important',
      },
    })
  }, [prefs.theme, prefs.size, prefs.font, prefs.lh, prefs.align, prefs.width, isPaged, scale])

  useEffect(() => {
    applyTheme()
  }, [applyTheme, loading])

  // ---- Navigation ----
  const next = () => renditionRef.current?.next()
  const prev = () => renditionRef.current?.prev()
  const goHref = (href: string) => {
    setPanel(null)
    void renditionRef.current?.display(href)
  }
  const back = useCallback(
    () => (inline && onClose ? onClose() : navigate(-1)),
    [inline, onClose, navigate],
  )

  turnRef.current = (dir) => void (dir > 0 ? next() : prev())

  // Keyboard: arrows page, Escape closes panel / exits. Also fed from inside the
  // content iframe, which holds focus after the reader clicks the text.
  keyRef.current = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      if (panel) setPanel(null)
      else back()
    } else if (e.key === 'ArrowRight') void next()
    else if (e.key === 'ArrowLeft') void prev()
  }
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => keyRef.current(e)
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const setPref = <K extends keyof ReaderPrefs>(k: K, v: ReaderPrefs[K]) => prefs.set(k, v)

  const stageRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const stage = stageRef.current
    if (!stage || !isPaged) return
    stage.addEventListener('wheel', onWheel, { passive: false })
    return () => stage.removeEventListener('wheel', onWheel)
  }, [isPaged, onWheel])

  const rootStyle = {
    ['--rd-bg' as string]: theme.bg,
    ['--rd-ink' as string]: theme.ink,
    ['--rd-faint' as string]: theme.faint,
    ['--rd-line' as string]: theme.line,
    ['--rd-fill' as string]: theme.fill,
    ['--rd-surface' as string]: theme.surface,
  }
  const dim = readerDimOpacity(prefs.brightness)

  if (!itemId) return <ErrorState message="No book selected." />

  return (
    <div className={'reader fade-in' + (inline ? ' inline' : '')} style={rootStyle}>
      {!textOnly && (
        <div className="reader-top">
          <button
            className="rd-btn rd-icon"
            onClick={back}
            title={inline ? 'Close read-along' : 'Close reader'}
          >
            <Icon name={inline ? 'close' : 'arrow_back'} />
          </button>
          <div className="rt-title">
            <div className="rt-k">
              {inline ? 'Read along' : 'Reading'}
              {author ? ` · ${author}` : ''}
            </div>
            <div className="rt-t">{title}</div>
          </div>
          <div className="rt-spacer" />

          {/* In the inline player panel the player itself owns audio controls,
            so the reader hides its own audio-jump / open-player chrome. */}
          {!inline && audioOn ? (
            <>
              {audioDuration > 0 && (
                <button
                  className="rd-btn rd-icon"
                  onClick={readAlong.active ? readAlong.follow : jumpToAudioSpot}
                  title="Jump to where the audio is"
                >
                  <Icon name="my_location" />
                </button>
              )}
              <button
                className="rd-btn rd-icon"
                onClick={() => navigate('/player')}
                title={isPlaying ? 'Listening - open the player' : 'Open the player'}
              >
                <Icon name={isPlaying ? 'graphic_eq' : 'headphones'} fill={isPlaying} />
              </button>
            </>
          ) : !inline && hasAudio ? (
            <button
              className="rd-btn rd-icon"
              onClick={() => ui.playItem(itemId)}
              title="Switch to listening"
            >
              <Icon name="headphones" />
            </button>
          ) : null}

          {inline && (
            <button
              className="rd-btn rd-icon"
              onClick={() => navigate(`/reader/${itemId}`)}
              title="Open full screen"
            >
              <Icon name="open_in_full" />
            </button>
          )}
          <button
            className={'rd-btn rd-icon' + (panel === 'chapters' ? ' on' : '')}
            onClick={() => setPanel((p) => (p === 'chapters' ? null : 'chapters'))}
            title="Chapters"
            disabled={toc.length === 0}
          >
            <Icon name="list" />
          </button>
          <button
            className={'rd-btn rd-aa' + (panel === 'settings' ? ' on' : '')}
            onClick={() => setPanel((p) => (p === 'settings' ? null : 'settings'))}
            title="Display settings"
          >
            <b className="rd-aa-l">A</b>
            <b className="rd-aa-s">a</b>
          </button>

          <div className="rd-rail">
            <i style={{ width: Math.round(progress * 100) + '%' }} />
          </div>
        </div>
      )}

      {panel === 'settings' && (
        <ReaderSettingsPanel prefs={prefs} setPref={setPref} onClose={() => setPanel(null)} />
      )}
      {panel === 'chapters' && (
        <div className="rd-panel rd-chapters" onClick={(e) => e.stopPropagation()}>
          <div className="rp-sec">Chapters</div>
          <div className="rd-chap-list">
            {toc.map((c) => {
              const current = chapterLabel === c.label.trim()
              return (
                <button
                  key={c.href}
                  className={'rd-chap-item' + (current ? ' on' : '')}
                  onClick={() => goHref(c.href)}
                >
                  <span className="rd-chap-l">{c.label.trim()}</span>
                  {current && audioOn && isPlaying && (
                    <Icon name="graphic_eq" fill className="rd-chap-audio" title="Audio is here" />
                  )}
                </button>
              )
            })}
          </div>
        </div>
      )}

      <div ref={stageRef} className="reader-stage" onClick={() => panel && setPanel(null)}>
        {loading && <LoadingSpinner className="reader-loading" label="Opening book..." />}
        {loadError && (
          <div className="reader-loading">
            <ErrorState message={loadError} onRetry={() => navigate(0)} />
          </div>
        )}
        <div
          ref={viewerRef}
          className="reader-viewer"
          style={{
            zoom: 1 / scale,
            ...(isPaged && {
              maxWidth: (READER_WIDTHS[prefs.width] * 2 + SPREAD_GUTTER) * scale,
              margin: '0 auto',
            }),
          }}
        />
        <div className="reader-dim" style={{ opacity: dim }} />
        {textOnly && (
          <div className="absolute top-2 right-2 z-10 flex gap-2">
            {[
              {
                icon: 'open_in_full',
                title: 'Open full screen',
                on: () => navigate(`/reader/${itemId}`),
              },
              { icon: 'image', title: 'Show the cover', on: back },
            ].map((b) => (
              <button
                key={b.icon}
                type="button"
                className="rd-btn rd-icon"
                style={{ background: theme.surface, borderColor: theme.line, opacity: 0.9 }}
                onClick={b.on}
                title={b.title}
              >
                <Icon name={b.icon} />
              </button>
            ))}
          </div>
        )}
        {readAlong.active && !readAlong.following && (
          <button
            type="button"
            onClick={readAlong.follow}
            className="absolute bottom-4 left-1/2 z-10 flex -translate-x-1/2 items-center gap-2 rounded-full border px-4 py-2 text-sm font-medium shadow-lg"
            style={{ background: theme.surface, color: theme.ink, borderColor: theme.line }}
          >
            <Icon name="my_location" /> Back to the narration
          </button>
        )}
      </div>

      {!textOnly && (
        <div className="rd-pagebar">
          <button className="rd-pg" onClick={prev} title="Previous">
            <Icon name="chevron_left" />
          </button>
          <span className="rd-pgnum">
            {Math.round(progress * 100)}%{chapterLabel ? ` · ${chapterLabel}` : ''}
          </span>
          <button className="rd-pg" onClick={next} title="Next">
            <Icon name="chevron_right" />
          </button>
        </div>
      )}

      {!isPaged && <span className="rd-scroll-hint" aria-hidden="true" />}
    </div>
  )
}
