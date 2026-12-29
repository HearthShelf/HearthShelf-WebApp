/**
 * The one place that decides whether this is a car browser and how much to
 * shrink the app for it. Pure on purpose, so tests/ can feed it real numbers
 * from real screens. See useDisplayScale for the React side.
 *
 * Tesla 2026.26 turned on a fixed page zoom of about 1.53x: same panel, but
 * devicePixelRatio went 1.0 -> 1.53 and the CSS viewport shrank to match, so
 * everything draws about half again too large.
 */

export interface DisplayEnv {
  userAgent: string
  dpr: number
  /** screen.width / screen.height, in CSS px. */
  screenWidth: number
  screenHeight: number
  /** A coarse pointer and no fine one: a touchscreen with no mouse. */
  touchOnly: boolean
}

export type TeslaSignal = 'user-agent' | 'touch-panel' | 'zoomed-panel'

export type ScaleTrigger = 'manual' | TeslaSignal | 'car-mode' | 'none'

export interface DisplayScale {
  /** CSS zoom factor for the document root. 1 = as authored. */
  scale: number
  trigger: ScaleTrigger
}

const TESLA_UA = /Tesla|QtCarBrowser/i

// A Tesla never claims to be one of these, and laptops and tablets that do can
// share its panel size.
const OTHER_PLATFORM = /Windows|Macintosh|CrOS|Android|iPhone|iPad/i

const TESLA_PANELS: [number, number][] = [
  [1920, 1200], // Model 3 / Y
  [2200, 1300], // Model S / X (2021+)
]
/** Panel sizes are matched within this many physical px per axis. */
const PANEL_TOLERANCE = 24

// The ratios reported since 2026.26 are 1.53 (3/Y) and 1.56 (S). The floor sits
// above 1.5 because a 1920x1200 Linux laptop at 150% reports exactly that.
const ZOOMED_DPR_MIN = 1.51
const ZOOMED_DPR_MAX = 1.6

/** Never shrink past this: below it buttons stop being safe car targets. */
const MIN_SCALE = 0.5

function hasTeslaPanel(env: DisplayEnv): boolean {
  // Screen size is in CSS px, so it moves with the ratio. Physical px do not.
  const w = env.screenWidth * env.dpr
  const h = env.screenHeight * env.dpr
  const near = (a: number, b: number) => Math.abs(a - b) <= PANEL_TOLERANCE
  return TESLA_PANELS.some(
    ([pw, ph]) => (near(w, pw) && near(h, ph)) || (near(w, ph) && near(h, pw)),
  )
}

/** What identifies this as a Tesla, or null. Best effort: never a hard gate. */
export function detectTesla(env: DisplayEnv): TeslaSignal | null {
  if (TESLA_UA.test(env.userAgent)) return 'user-agent'
  if (OTHER_PLATFORM.test(env.userAgent) || !hasTeslaPanel(env)) return null
  if (env.touchOnly) return 'touch-panel'
  // 2026.26 reports a mouse-like pointer, so touch alone no longer finds it.
  if (env.dpr >= ZOOMED_DPR_MIN && env.dpr <= ZOOMED_DPR_MAX) return 'zoomed-panel'
  return null
}

/**
 * How much to shrink the app. A size picked by hand always wins. Otherwise the
 * pixel ratio is divided back out, so if Tesla reverses the change the ratio
 * returns to 1 and so does this.
 */
export function resolveDisplayScale(
  env: DisplayEnv,
  setting: 'auto' | number,
  carMode: boolean,
): DisplayScale {
  if (setting !== 'auto') return { scale: setting / 100, trigger: 'manual' }
  const trigger = detectTesla(env) ?? (carMode ? 'car-mode' : 'none')
  if (trigger === 'none') return { scale: 1, trigger }
  return { scale: Math.min(1, Math.max(MIN_SCALE, 1 / (env.dpr || 1))), trigger }
}
