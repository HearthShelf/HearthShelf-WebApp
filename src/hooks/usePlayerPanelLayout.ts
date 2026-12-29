import { useLayoutEffect, useState } from 'react'
import { playerPanelLayout, type PlayerPanelLayout } from '@/lib/playerLayout'

/** Tracks the player's own width and splits it with the open panel. Attach
 *  `ref` to the .player element. */
export function usePlayerPanelLayout(): {
  ref: (el: HTMLDivElement | null) => void
  layout: PlayerPanelLayout
} {
  const [el, ref] = useState<HTMLDivElement | null>(null)
  const [width, setWidth] = useState(() => window.innerWidth)
  useLayoutEffect(() => {
    if (!el) return
    const measure = () => setWidth(el.clientWidth)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [el])
  return { ref, layout: playerPanelLayout(width) }
}
