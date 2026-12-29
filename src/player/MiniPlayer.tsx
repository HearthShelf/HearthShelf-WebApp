import { useState, useRef } from 'react'
import { useNavigate, useLocation } from 'react-router-dom'
import { usePlayer } from '@/player/PlayerProvider'
import { Icon } from '@/components/common/Icon'
import { tintFor } from '@/components/shared/Cover'
import { PlayerExtras, TransportControls } from '@/player/PlayerControls'

/**
 * Docked mini-player in the app shell. Rendered once by AppShell and never
 * unmounted on navigation, so playback (and its controls) persist across routes.
 * Hidden (per the design) until a playback session exists, and on Home while its
 * top card is the player (see .hero-player in design.css).
 *
 * This drives the global player from @/player/PlayerProvider:
 *  - title/author/cover/chapters/duration come from `now`
 *  - position/playing/rate and the transport actions come from the hook
 *
 * Parity gaps vs. the self-hosted PlayerBar (intentional):
 *  - Bookmarks/Queue panels + panel pre-select: the WebApp player has no
 *    requestPanel store, so the expand button just opens /player.
 */
export function MiniPlayer() {
  const { now, close } = usePlayer()

  // Swipe-to-dismiss: drag the bar horizontally; past the threshold on release it
  // dismisses (which stops playback). Tracked in a ref during the gesture and
  // mirrored to state only for the live transform, so we don't thrash renders.
  const swipeStartX = useRef<number | null>(null)
  const [dragX, setDragX] = useState(0)
  const DISMISS_PX = 90
  const onTouchStart = (e: React.TouchEvent) => {
    swipeStartX.current = e.touches[0].clientX
  }
  const onTouchMove = (e: React.TouchEvent) => {
    if (swipeStartX.current == null) return
    setDragX(e.touches[0].clientX - swipeStartX.current)
  }
  const onTouchEnd = () => {
    if (Math.abs(dragX) > DISMISS_PX) {
      close()
    }
    swipeStartX.current = null
    setDragX(0)
  }

  const navigate = useNavigate()
  const onPlayerRoute = useLocation().pathname === '/player'

  if (!now || !now.title) return null

  const dragging = dragX !== 0

  return (
    <div
      className={'playbar' + (onPlayerRoute ? ' hidden' : '')}
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
      style={
        dragging
          ? {
              transform: `translateX(${dragX}px)`,
              opacity: Math.max(0.3, 1 - Math.abs(dragX) / 240),
              transition: 'none',
            }
          : undefined
      }
    >
      <div className="pb-now" onClick={() => navigate('/player')} style={{ cursor: 'pointer' }}>
        {/* The mini-player is global chrome mounted OUTSIDE the MediaUI provider,
            so it can't use <Cover> (which reads useMediaUI). The now-playing
            descriptor already carries a tokenized coverUrl captured at load. */}
        <span className="cover pb-cover" style={{ ['--cv' as string]: tintFor(now.title) }}>
          {now.coverUrl ? (
            <img className="cv-img" src={now.coverUrl} alt={now.title} />
          ) : (
            <span className="cv-mono" aria-hidden>
              {(now.title || '?').trim()[0]}
            </span>
          )}
        </span>
        <div className="pb-meta">
          <div className="pb-title">{now.title}</div>
          <div className="pb-sub">{now.author}</div>
        </div>
      </div>

      <TransportControls now={now} />
      <PlayerExtras now={now}>
        <button
          className="icon-btn"
          title="Now playing"
          aria-label="Open full player"
          onClick={() => {
            navigate('/player')
          }}
        >
          <Icon name="open_in_full" />
        </button>
      </PlayerExtras>
    </div>
  )
}
