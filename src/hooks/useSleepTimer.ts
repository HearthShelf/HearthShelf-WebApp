import { useCallback, useEffect, useRef } from 'react'
import { create } from 'zustand'
import { usePlayer } from '@/player/PlayerProvider'
import { useSettingsStore } from '@/store/settingsStore'
import { inQuietHours } from '@/lib/quietHours'

export type SleepTab = 'duration' | 'chapter' | 'time'
type StopAt = 'start' | 'end'

export interface SleepCtl {
  tab: SleepTab
  setTab: (t: SleepTab) => void
  // active = a stop point is armed (duration countdown, chapter, or clock)
  active: boolean
  sleeping: boolean // a live countdown is running (duration/time)
  left: number // seconds remaining on a countdown
  endsAt: string // human label for the stop point
  curIdx: number
  bounds: { id: number; start: number; end: number; title: string }[]
  // chapter mode
  eoc: { idx: number; at: StopAt } | null
  setDuration: (mins: number) => void
  setChapter: (idx: number, at: StopAt) => void
  setClock: (hhmm: string) => void
  addTime: (mins: number) => void
  cancel: () => void
  // stop-behavior settings (mirrored to the settings store)
  // Graduated rewind amount in seconds (0 = resume exactly where it stopped).
  rewindSec: number
  setRewindSec: (v: number) => void
  maxRewind: number
  chapterBarrier: boolean
  setBarrier: (v: boolean) => void
  fade: boolean
  setFade: (v: boolean) => void
  fadeLen: number
  setFadeLen: (v: number) => void
}

function clockLabel(addSeconds: number): string {
  const d = new Date(Date.now() + addSeconds * 1000)
  return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}

// One timer for the whole app: the player bar, the full player and the phone
// player all show and control the same one, and it outlives each of them.
interface SleepState {
  tab: SleepTab
  deadline: number | null // epoch ms
  left: number
  eoc: { idx: number; at: StopAt } | null
  // When the listener last turned a timer off, so quiet hours don't start
  // another one straight away.
  turnedOffAt: number
}
const useSleepStore = create<SleepState>(() => ({
  tab: 'duration',
  deadline: null,
  left: 0,
  eoc: null,
  turnedOffAt: 0,
}))

const startCountdown = (seconds: number) =>
  useSleepStore.setState({
    deadline: Date.now() + seconds * 1000,
    left: seconds,
    eoc: null,
    turnedOffAt: 0,
  })
const clearTimer = () => useSleepStore.setState({ deadline: null, left: 0, eoc: null })

const TURNED_OFF_MS = 12 * 60 * 60 * 1000

function maybeStartAuto() {
  const s = useSettingsStore.getState()
  const timer = useSleepStore.getState()
  if (!s.autoSleep || timer.deadline !== null || timer.eoc) return
  if (!inQuietHours(new Date(), s.autoSleepStart, s.autoSleepEnd)) {
    useSleepStore.setState({ turnedOffAt: 0 })
    return
  }
  if (Date.now() - timer.turnedOffAt < TURNED_OFF_MS) return
  startCountdown(s.autoSleepDur * 60)
}

/** Runs the timer. Mounted once, in AppShell. */
export function useSleepTimerEngine() {
  const player = usePlayer()
  const { now, positionSec, playing } = player
  const running = useSleepStore((s) => s.deadline !== null)
  const eoc = useSleepStore((s) => s.eoc)

  // Latest player, so the countdown doesn't restart on every position tick.
  const playerRef = useRef(player)
  playerRef.current = player
  // The listener's own volume, put back once a fade ends.
  const volumeRef = useRef<number | null>(null)
  const restoreVolume = useCallback(() => {
    if (volumeRef.current === null) return
    playerRef.current.setVolume(volumeRef.current)
    volumeRef.current = null
  }, [])

  // The stop sequence: rewind, pause, then restore the volume the fade lowered.
  const fireStop = useCallback(() => {
    clearTimer()
    const p = playerRef.current
    // Already paused: rewinding now would only lose the listener's place.
    if (p.playing) {
      const s = useSettingsStore.getState()
      if (s.sleepRewindSec > 0) {
        const back = Math.max(0, p.positionSec - s.sleepRewindSec)
        const cur = s.chapterBarrier
          ? p.now?.chapters.find((c) => p.positionSec < c.endSec)
          : undefined
        p.seekTo(cur ? Math.max(cur.startSec, back) : back)
      }
      p.togglePlay()
    }
    restoreVolume()
  }, [restoreVolume])

  useEffect(() => {
    if (playing) maybeStartAuto()
  }, [playing])

  // When fade is on, the last `sleepFadeLen` seconds of a countdown ease the
  // volume down to silence before the stop.
  useEffect(() => {
    if (!running) {
      restoreVolume()
      return
    }
    const id = window.setInterval(() => {
      const { deadline } = useSleepStore.getState()
      if (deadline === null) return
      const left = Math.round((deadline - Date.now()) / 1000)
      if (left <= 0) {
        fireStop()
        return
      }
      const s = useSettingsStore.getState()
      if (s.sleepFade && left < s.sleepFadeLen && playerRef.current.playing) {
        volumeRef.current ??= playerRef.current.volume
        playerRef.current.setVolume(volumeRef.current * (left / s.sleepFadeLen))
      } else restoreVolume()
      useSleepStore.setState({ left })
    }, 1000)
    return () => window.clearInterval(id)
  }, [running, fireStop, restoreVolume])

  // Chapter mode: stop when playback crosses the target.
  const itemId = now?.itemId
  const last = useRef({ itemId, positionSec, totalSec: now?.totalDurationSec ?? 0 })
  useEffect(() => {
    const prev = last.current
    last.current = { itemId, positionSec, totalSec: now?.totalDurationSec ?? 0 }
    if (!eoc) return
    if (prev.itemId !== itemId) {
      // The target went with the old book. Stop if that book just played out,
      // rather than run on into the next one.
      const playedOut = prev.totalSec > 0 && prev.totalSec - prev.positionSec < 30
      if (playedOut && itemId) fireStop()
      else clearTimer()
      return
    }
    const target = now?.chapters[eoc.idx]
    if (target && positionSec >= (eoc.at === 'start' ? target.startSec : target.endSec)) fireStop()
  }, [eoc, itemId, now, positionSec, fireStop])
}

/** The sleep timer as the player surfaces show and control it. */
export function useSleepTimer(): SleepCtl {
  const { now, positionSec } = usePlayer()
  const chapters = (now?.chapters ?? []).map((c) => ({
    id: c.id,
    start: c.startSec,
    end: c.endSec,
    title: c.title,
  }))
  const s = useSettingsStore()
  const set = s.set
  const { tab, left, eoc, deadline } = useSleepStore()

  const sleeping = deadline !== null
  let curIdx = chapters.findIndex((c) => positionSec < c.end)
  if (curIdx === -1) curIdx = Math.max(0, chapters.length - 1)

  return {
    tab,
    setTab: (next) => useSleepStore.setState({ tab: next }),
    active: sleeping || eoc !== null,
    sleeping,
    left,
    endsAt: sleeping ? clockLabel(left) : eoc ? `ch ${eoc.idx + 1} ${eoc.at}` : '',
    curIdx,
    bounds: chapters,
    eoc,
    setDuration: (mins) => startCountdown(mins * 60),
    setChapter: (idx, at) =>
      useSleepStore.setState({ deadline: null, left: 0, eoc: { idx, at }, turnedOffAt: 0 }),
    setClock: (hhmm) => {
      if (!hhmm) return
      const [h, m] = hhmm.split(':').map(Number)
      const target = new Date()
      target.setHours(h, m, 0, 0)
      if (target.getTime() <= Date.now()) target.setDate(target.getDate() + 1)
      startCountdown(Math.round((target.getTime() - Date.now()) / 1000))
    },
    addTime: (mins) => startCountdown(Math.max(0, left) + mins * 60),
    cancel: () => {
      clearTimer()
      useSleepStore.setState({ turnedOffAt: Date.now() })
    },
    rewindSec: s.sleepRewindSec,
    setRewindSec: (v) => set('sleepRewindSec', v),
    maxRewind: 300,
    chapterBarrier: s.chapterBarrier,
    setBarrier: (v) => set('chapterBarrier', v),
    fade: s.sleepFade,
    setFade: (v) => set('sleepFade', v),
    fadeLen: s.sleepFadeLen,
    setFadeLen: (v) => set('sleepFadeLen', v),
  }
}
