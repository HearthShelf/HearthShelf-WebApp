import { useSettingsStore } from '@/store/settingsStore'
import { useVisualViewportSize } from '@/hooks/useVisualViewportSize'
import { useCarMode } from '@/hooks/useCarMode'
import { resolveDisplayScale, type DisplayScale } from '@/lib/displayScale'
import { readDisplayEnv } from '@/lib/pageZoom'

/**
 * How much the whole app is shrunk on this screen, and why. AppShell applies it
 * once, as `zoom` on the document root; anything that does its own pixel math
 * (the reader, the car card) reads the same value from here.
 */
export function useDisplayScale(): DisplayScale {
  const setting = useSettingsStore((s) => s.carScale)
  const carMode = useCarMode()
  // Re-read on viewport changes so a pixel ratio change mid-session is picked up.
  useVisualViewportSize()
  return resolveDisplayScale(readDisplayEnv(), setting, carMode)
}
