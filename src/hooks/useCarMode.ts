import { useSettingsStore, type CarMode } from '@/store/settingsStore'
import { detectTesla } from '@/lib/displayScale'
import { readDisplayEnv } from '@/lib/pageZoom'

// Best-effort detection of an in-car browser (rules in lib/displayScale). An
// ENHANCEMENT signal, never a gate: what a car reports drifts across software
// updates, so the player must work when this is wrong. The manual setting
// ('on'/'off') always wins, and Account > Advanced shows the live numbers.
export function isCarBrowser(): boolean {
  if (typeof navigator === 'undefined') return false
  return detectTesla(readDisplayEnv()) !== null
}

// Resolve the effective car-mode state from a carMode setting. 'auto' defers to
// UA detection; 'on'/'off' force it regardless. Non-reactive, so it can be
// called outside React (e.g. when opening a play session).
export function resolveCarMode(mode: CarMode): boolean {
  if (mode === 'on') return true
  if (mode === 'off') return false
  return isCarBrowser()
}

// Read the effective car-mode state once, without subscribing. For play-session
// tagging where we just need the current value at call time.
export function isCarModeActive(): boolean {
  return resolveCarMode(useSettingsStore.getState().carMode)
}

// Whether car mode should be active right now. 'auto' defers to UA detection;
// 'on'/'off' force it regardless.
export function useCarMode(): boolean {
  const mode = useSettingsStore((s) => s.carMode)
  return resolveCarMode(mode)
}
