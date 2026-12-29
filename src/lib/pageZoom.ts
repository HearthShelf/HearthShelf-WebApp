import type { DisplayEnv } from '@/lib/displayScale'

/** This browser's numbers right now. */
export function readDisplayEnv(): DisplayEnv {
  return {
    userAgent: navigator.userAgent,
    dpr: window.devicePixelRatio || 1,
    screenWidth: window.screen.width,
    screenHeight: window.screen.height,
    touchOnly:
      window.matchMedia('(any-pointer: coarse)').matches &&
      !window.matchMedia('(any-pointer: fine)').matches,
  }
}

/** The zoom AppShell has put on the document root (1 when none). */
export function pageZoom(): number {
  return Number(document.documentElement.style.zoom) || 1
}

/**
 * Pointer positions, getBoundingClientRect and innerWidth/Height are in screen
 * pixels, but a `left` or `top` we write is multiplied by the page zoom. Run a
 * measured value through this before using it as a CSS length.
 */
export function toLayoutPx(screenPx: number): number {
  return screenPx / pageZoom()
}
