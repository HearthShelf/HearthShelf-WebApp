import { useState, type ReactNode } from 'react'
import { usePlayer, type NowPlaying } from '@/player/PlayerProvider'
import { useSettingsStore } from '@/store/settingsStore'
import { useSleepTimer } from '@/hooks/useSleepTimer'
import { Icon } from '@/components/common/Icon'
import { SpeedPopover, SleepPopover, VolumePopover } from '@/components/player/PlayerPopovers'
import { Scrubber } from '@/components/player/Scrubber'
import { formatTimestamp } from '@hearthshelf/core'

/** The chapter being played, or -1 for a book without chapters. */
export function currentChapterIndex(now: NowPlaying, positionSec: number): number {
  const i = now.chapters.findIndex((c) => positionSec < c.endSec)
  return i === -1 ? now.chapters.length - 1 : i
}

/** Skip, play and scrub: shared by the docked bar and Home's top card. */
export function TransportControls({ now }: { now: NowPlaying }) {
  const { playing, positionSec, togglePlay, seekTo, skip } = usePlayer()
  const scrubber = useSettingsStore((s) => s.scrubber)
  const skipFwd = useSettingsStore((s) => s.skipForward)
  const skipBack = useSettingsStore((s) => s.skipBack)
  // Live scrubber drag target (0-1, null when not dragging) so the time
  // labels preview where you're scrubbing to.
  const [scrubDrag, setScrubDrag] = useState<number | null>(null)

  const chapters = now.chapters
  const duration = now.totalDurationSec
  const currentTime = positionSec

  const curIdx = currentChapterIndex(now, currentTime)

  // The scrubber tracks either the whole book or the current chapter, per the
  // Settings "scrubber" preference - matching the full player.
  let cur = { start: 0, end: duration }
  if (curIdx !== -1) {
    cur = { start: chapters[curIdx].startSec, end: chapters[curIdx].endSec }
  }
  const useChapter = scrubber === 'chapter' && chapters.length > 0
  const span = useChapter ? cur.end - cur.start : duration
  const offset = useChapter ? cur.start : 0
  // While dragging the scrubber, the labels preview the drag target.
  const localPos = scrubDrag === null ? Math.max(0, currentTime - offset) : scrubDrag * span
  const pct = span > 0 ? Math.min(100, (localPos / span) * 100) : 0

  const onScrub = (ratio: number) => {
    if (span <= 0) return
    seekTo(offset + ratio * span)
  }

  // chapterStep is not provided by PlayerProvider; implement it locally by
  // seeking to the start of the previous/next chapter relative to where we are.
  const chapterStep = (dir: -1 | 1) => {
    if (chapters.length === 0 || curIdx === -1) return
    if (dir === -1) {
      // If we're more than a moment into the current chapter, restart it;
      // otherwise jump to the previous chapter's start.
      const atStart = currentTime - chapters[curIdx].startSec < 2
      const target = atStart ? Math.max(0, curIdx - 1) : curIdx
      seekTo(chapters[target].startSec)
    } else {
      const target = Math.min(chapters.length - 1, curIdx + 1)
      seekTo(chapters[target].startSec)
    }
  }

  return (
    <div className="pb-center">
      <div className="pb-controls">
        <button
          className="pb-skip"
          onClick={() => chapterStep(-1)}
          aria-label="Previous chapter"
          disabled={chapters.length === 0}
        >
          <Icon name="skip_previous" fill />
        </button>
        <button
          className="pb-skip"
          onClick={() => skip(-skipBack)}
          aria-label={`Back ${skipBack} seconds`}
        >
          <Icon name="replay" />
          <small>{skipBack}</small>
        </button>
        <button className="pb-play" onClick={togglePlay} aria-label={playing ? 'Pause' : 'Play'}>
          <Icon name={playing ? 'pause' : 'play_arrow'} fill />
        </button>
        <button
          className="pb-skip"
          onClick={() => skip(skipFwd)}
          aria-label={`Forward ${skipFwd} seconds`}
        >
          <Icon name="replay" className="mirror" />
          <small>{skipFwd}</small>
        </button>
        <button
          className="pb-skip"
          onClick={() => chapterStep(1)}
          aria-label="Next chapter"
          disabled={chapters.length === 0}
        >
          <Icon name="skip_next" fill />
        </button>
      </div>
      <div className="pb-time">
        <Scrubber
          className="scrub"
          ratio={pct / 100}
          onDrag={setScrubDrag}
          onSeek={onScrub}
          elapsed={formatTimestamp(localPos)}
          remain={'-' + formatTimestamp(Math.max(0, span - localPos))}
        />
      </div>
    </div>
  )
}

type Pop = 'speed' | 'sleep' | 'chapters' | 'volume' | null

/** Volume, speed, chapters and sleep. `children` go after them. */
export function PlayerExtras({ now, children }: { now: NowPlaying; children?: ReactNode }) {
  const { positionSec, seekTo, rate, setRate, volume, setVolume } = usePlayer()
  const sleepCtl = useSleepTimer()
  const [pop, setPop] = useState<Pop>(null)
  const togglePop = (k: Pop) => setPop((c) => (c === k ? null : k))
  const chapters = now.chapters
  const curIdx = currentChapterIndex(now, positionSec)

  return (
    <div className="pb-right">
      <div className="pb-pop-wrap pb-volume">
        {pop === 'volume' && (
          <div className="p-pop pb-pop">
            <VolumePopover volume={volume} setVolume={setVolume} onClose={() => setPop(null)} />
          </div>
        )}
        <button
          className={'icon-btn' + (pop === 'volume' ? ' on' : '')}
          title="Volume"
          aria-label="Volume"
          onClick={() => togglePop('volume')}
        >
          <Icon name={volume <= 0 ? 'volume_off' : volume < 0.5 ? 'volume_down' : 'volume_up'} />
        </button>
      </div>

      <div className="pb-pop-wrap pb-speed">
        {pop === 'speed' && (
          <div className="p-pop pb-pop">
            <SpeedPopover speed={rate} setSpeed={setRate} onClose={() => setPop(null)} />
          </div>
        )}
        <button
          className={'pill' + (pop === 'speed' ? ' on' : '')}
          onClick={() => togglePop('speed')}
        >
          {rate}×
        </button>
      </div>

      <div className="pb-pop-wrap">
        {pop === 'chapters' && (
          <div
            className="p-pop pb-pop"
            style={{ width: 340, maxHeight: 'calc(var(--vh) * 70)', overflowY: 'auto' }}
          >
            <div className="pop-head">
              <Icon name="list" /> Chapters
              <span className="pop-x" onClick={() => setPop(null)}>
                <Icon name="close" style={{ fontSize: 18 }} />
              </span>
            </div>
            <div
              className="chap-list"
              style={{
                maxHeight: 420,
                overflowY: 'auto',
                border: '1px solid var(--hairline)',
                borderRadius: 'var(--r-card)',
                padding: 6,
              }}
            >
              {chapters.map((c, i) => (
                <button
                  type="button"
                  className={'chap' + (i === curIdx ? ' now' : '')}
                  key={c.id}
                  onClick={() => {
                    seekTo(c.startSec)
                    setPop(null)
                  }}
                >
                  <span className="n">{i + 1}</span>
                  <span className="ct">{c.title}</span>
                  <span className="cd">{formatTimestamp(c.startSec)}</span>
                </button>
              ))}
            </div>
          </div>
        )}
        <button
          className={'icon-btn' + (pop === 'chapters' ? ' on' : '')}
          title="Chapters"
          onClick={() => togglePop('chapters')}
          disabled={chapters.length === 0}
        >
          <Icon name="list" />
        </button>
      </div>

      <div className="pb-pop-wrap">
        {pop === 'sleep' && (
          <div
            className="p-pop pb-pop"
            style={{ maxHeight: 'calc(var(--vh) * 70)', overflowY: 'auto' }}
          >
            <SleepPopover ctl={sleepCtl} onClose={() => setPop(null)} />
          </div>
        )}
        <button
          className={'icon-btn' + (pop === 'sleep' || sleepCtl.active ? ' on' : '')}
          title="Sleep timer"
          onClick={() => togglePop('sleep')}
        >
          <Icon name="bedtime" />
        </button>
      </div>

      {children}
    </div>
  )
}
