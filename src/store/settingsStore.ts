import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { QueueMode, AutoRuleId } from '@/store/queueStore'
import type {
  HomeSectionPref,
  HSNotifyPrefs,
  ReaderAlign,
  ReaderFont,
  ReaderLayout,
  ReaderLh,
  ReaderTheme,
  ReaderWidth,
  SettingChange,
  SettingScope,
  SettingValue,
} from '@hearthshelf/core'
import {
  SETTINGS_CATALOG,
  settingDefault,
  validateSetting,
  READER_DEFAULTS,
  DEFAULT_AUTO_RULES,
  normalizeAutoRules,
  DEFAULT_HOME_SECTIONS,
  DEFAULT_REC_SHELF_COUNT,
  normalizeHomeSections,
  DEFAULT_NOTIFY_PREFS,
  normalizeNotifyPrefs,
} from '@hearthshelf/core'

// Client-only player + appearance preferences. Rendered from localStorage for an
// instant first paint, then reconciled per-key with the active server's
// HearthShelf backend (useSettingsSync) so a user's settings follow them across
// devices. The store keeps flat fields as the read surface every component uses,
// and tracks a per-key updatedAt in `meta` so sync merges at the setting level
// (per-key last-writer-wins). The catalog in @hearthshelf/core is the shared
// definition of each key's scope + default.

export type ScrubberScope = 'chapter' | 'book'
export type Theme = 'dark' | 'flat' | 'light' | 'oled'
export type AccentMode = 'dynamic' | 'manual'
export type CoverStyle = 'floating' | 'cards'
export type GlowMode = 'gradient' | 'image'

// Car mode: a big-touch, glance-friendly player for in-car browsers (Tesla).
// 'auto' enables it when a Tesla user-agent is detected; 'on'/'off' force it.
export type CarMode = 'auto' | 'on' | 'off'
/** App scale: 'auto' derives it from the device pixel ratio, or a fixed percent. */
export type CarScale = 'auto' | 100 | 85 | 75 | 65 | 50

// The draggable/resizable car-mode player card, in viewport px. null until the
// user first moves or resizes it. Device-window geometry - stays local (not in
// the catalog, so it never syncs across devices).
export interface CarPlayerRect {
  x: number
  y: number
  w: number
  h: number
}

// The default hearth ember accent (matches tokens.css --primary).
export const EMBER = '#e0654a'

export interface AccentPreset {
  name: string
  hex: string
}

export const ACCENT_PRESETS: AccentPreset[] = [
  { name: 'Ember', hex: '#ea9648' },
  { name: 'Hearth', hex: '#e0654a' },
  { name: 'Cinder', hex: '#c4463a' },
  { name: 'Amber', hex: '#e8b54a' },
  { name: 'Sage', hex: '#7fa86b' },
  { name: 'Tide', hex: '#4f9db0' },
  { name: 'Dusk', hex: '#5e76c4' },
  { name: 'Plum', hex: '#9b6fb8' },
  { name: 'Rose', hex: '#d2689a' },
  { name: 'Slate', hex: '#6b7280' },
]

// Readable ink/cream over an accent hex, chosen by relative luminance.
//
// The threshold is where the two candidates tie on WCAG contrast against the
// same background, i.e. where (L+0.05)^2 == 1.05 * (L_ink + 0.05). For the
// #1a1509 ink that lands at ~0.196 - well below the midpoint you would guess,
// because dark ink outperforms white over any mid-tone. A higher threshold
// silently hands white text to every mid-tone accent: the ember (L 0.256) took
// white at 3.43:1 and failed WCAG AA, where ink gives 5.31:1. Raising this
// value re-breaks contrast for every accent a user can pick, not just the
// default one.
const ON_COLOR_CROSSOVER = 0.196

export function onColor(hex: string): string {
  const h = hex.replace('#', '')
  const r = parseInt(h.slice(0, 2), 16) / 255
  const g = parseInt(h.slice(2, 4), 16) / 255
  const b = parseInt(h.slice(4, 6), 16) / 255
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4))
  const L = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
  return L > ON_COLOR_CROSSOVER ? '#1a1509' : '#fff'
}

// An Auto-queue rule with its enabled flag. The array order is the priority.
export interface AutoRulePref {
  id: AutoRuleId
  on: boolean
}

// Canonical default rules + order come from @hearthshelf/core, so this client
// never drifts from the shared rule set (e.g. book-club) again.
export const DEFAULT_AUTO_RULE_PREFS: AutoRulePref[] = DEFAULT_AUTO_RULES.map((r) => ({ ...r }))

export interface SettingsState {
  // Appearance
  theme: Theme
  accentMode: AccentMode
  accentHex: string
  glow: number
  glowMode: GlowMode
  coverStyle: CoverStyle
  cardBg: boolean
  // Tri-state: null = never chose (default on - Gravatar shows), true/false = the
  // user's own choice. Only written when the toggle is flipped, so no client bakes
  // in a default and the setting stays one account-wide value that syncs.
  useGravatar: boolean | null
  hearthBgPlayer: boolean

  // Social privacy (tri-state: null = never chose, follow the server's
  // community default). See docs/social-stats.md / docs/social.md.
  shareReadBooks: boolean | null
  shareCurrentlyListening: boolean | null

  // Left-menu rows and sections the user moved into More.
  webNavHidden: string[]

  // Playback
  scrubber: ScrubberScope
  defaultSpeed: number
  // Starting speed per library, overriding defaultSpeed: { [libraryId]: rate }.
  librarySpeeds: Record<string, number>
  skipForward: number
  skipForwardCustom: number
  skipBack: number
  skipBackCustom: number
  // Tap the full-screen player artwork to play/pause (off by default).
  tapArtworkTogglesPlay: boolean
  // Double-tap the margins beside the artwork to skip (on by default).
  skipHotspots: boolean
  // Hide the docked mini player. Off (default) keeps the bar; on hides it and the
  // full player is reached from the player nav / a book's Play button.
  hideMiniPlayer: boolean

  // Car mode (in-car browser player)
  carMode: CarMode
  carPlayerRect: CarPlayerRect | null
  carFadeEnabled: boolean
  carFadeSec: number
  // How much to shrink the app, as a percentage, or 'auto' to divide out the
  // device pixel ratio on car screens (see lib/displayScale). Local-only (like carPlayerRect): the right value is a
  // property of the screen in front of you, not of your account.
  carScale: CarScale

  // Reveal the Advanced panel (browser/UA diagnostics) on the Account page.
  showAdvanced: boolean

  // Show a toast when playback crosses a club note. Device-scoped so you can
  // silence pops on one device without leaving the club.
  notePops: boolean

  // Remembered Public/Personal choice for the general (non-club) note composer,
  // written on each post. Device-scoped (see docs/social.md).
  noteDefaultVisibility: 'public' | 'personal'

  // Queue
  queueMode: QueueMode
  queueAutoRules: AutoRulePref[]

  // Reading goal: books the user aims to finish this year (0 = no goal set).
  // Account-scoped so it follows the user; the Stats page shows progress against
  // booksThisYear.
  yearlyBookGoal: number

  // Library
  unifiedHome: boolean
  // The Home screen's section arrangement: array order is display order, `on`
  // is visibility. Written by Home's own arrange mode. Account-scoped, so a
  // listener's Home reads the same on web and mobile.
  homeSections: HomeSectionPref[]
  // How many taste-derived rows (genre / author / narrator) the "More picks for
  // you" block may spawn. 0 turns the block off.
  homeRecShelfCount: number
  // Notification delivery + per-type choices (account-scoped across every
  // client). One structured value rather than a key per toggle - see
  // HSNotifyPrefs in @hearthshelf/core. Read it through resolveChannels /
  // shouldNotify, which own the inheritance rules and the club-invite floor.
  notifyPrefs: HSNotifyPrefs
  // When on, Search also looks up titles you don't own via the Audible catalog
  // and shows them in a "Not in your library" section.
  // Upcoming page: leave out followed books with no release date yet.
  upcomingHideUndated: boolean
  searchExternalSources: boolean
  // Per-provider toggles for the search-link icons on a book's detail page.
  externalLinkGoodreads: boolean
  externalLinkAudible: boolean
  externalLinkHardcover: boolean

  // Sleep
  sleepRewindSec: number
  chapterBarrier: boolean
  sleepFade: boolean
  sleepFadeLen: number
  autoSleep: boolean
  autoSleepStart: string
  autoSleepEnd: string
  autoSleepDur: number

  // Device-scoped: when false, this device ignores account settings pulled from
  // the server and runs on its local values only (see useSettingsSync).
  useSharedSettings: boolean

  // Ebook reader typography (device-scoped, catalogued under
  // READER_SETTING_KEYS). Held here rather than in a private reader store so it
  // persists and syncs like every other setting - see readerPrefsStore.ts, which
  // is now just the reader-shaped view of these fields.
  readerTheme: ReaderTheme
  readerFont: ReaderFont
  readerSize: number
  readerLh: ReaderLh
  readerWidth: ReaderWidth
  readerAlign: ReaderAlign
  readerBrightness: number
  readerLayout: ReaderLayout

  // Per-key updatedAt (ms) for sync conflict resolution. Not a user setting.
  meta: Record<string, number>
  // Per-key updatedAt the SERVER has confirmed storing. A key whose `meta`
  // differs from its `pushed` entry is a local change the server hasn't taken
  // yet; that difference IS the pending-push queue. Persisted with the rest, so
  // an edit made offline still pushes after a reload instead of being dropped.
  // Only a server response (or adopting a server value) may write it.
  pushed: Record<string, number>
  // Stable per-install id for device-scoped settings. Generated once, persisted.
  deviceId: string

  set: <K extends keyof SettingsValues>(key: K, value: SettingsValues[K]) => void
  // Apply per-key values pulled from the server with their server updatedAt,
  // resolving each against the local value via last-writer-wins.
  applyServerKeys: (rows: Record<string, { value: SettingValue; updatedAt: number }>) => void
  // Record that the server now holds `updatedAt` for these keys, retiring them
  // from the pending set.
  markPushed: (entries: Record<string, number>) => void
}

type SettingsValues = Omit<
  SettingsState,
  'set' | 'applyServerKeys' | 'markPushed' | 'meta' | 'pushed' | 'deviceId'
>

// Keys that sync to the server (present in the catalog). carPlayerRect (window
// geometry) and carScale (a property of the screen in front of you) are
// local-only, so they're absent from the catalog and never sync.
export const SYNCED_KEYS = Object.keys(SETTINGS_CATALOG) as (keyof SettingsValues)[]

function newDeviceId(): string {
  try {
    return crypto.randomUUID()
  } catch {
    return `dev-${Date.now()}-${Math.floor(Math.random() * 1e9)}`
  }
}

export const useSettingsStore = create<SettingsState>()(
  persist(
    (set, get) => ({
      theme: 'dark',
      accentMode: 'manual',
      accentHex: EMBER,
      glow: 60,
      glowMode: 'gradient',
      coverStyle: 'floating',
      cardBg: true,
      useGravatar: null,
      hearthBgPlayer: true,

      shareReadBooks: null,
      shareCurrentlyListening: null,

      webNavHidden: [],

      scrubber: 'chapter',
      defaultSpeed: 1,
      librarySpeeds: {},
      skipForward: 30,
      skipForwardCustom: 45,
      skipBack: 15,
      skipBackCustom: 20,
      tapArtworkTogglesPlay: false,
      skipHotspots: true,
      hideMiniPlayer: false,

      carMode: 'auto',
      carPlayerRect: null,
      carFadeEnabled: true,
      carFadeSec: 30,
      carScale: 'auto',
      showAdvanced: false,
      notePops: true,
      noteDefaultVisibility: 'public',

      queueMode: 'manual',
      queueAutoRules: DEFAULT_AUTO_RULE_PREFS,

      yearlyBookGoal: 0,

      unifiedHome: false,
      homeSections: DEFAULT_HOME_SECTIONS,
      homeRecShelfCount: DEFAULT_REC_SHELF_COUNT,
      notifyPrefs: DEFAULT_NOTIFY_PREFS,
      searchExternalSources: true,
      upcomingHideUndated: false,
      externalLinkGoodreads: true,
      externalLinkAudible: true,
      externalLinkHardcover: true,

      sleepRewindSec: 30,
      chapterBarrier: true,
      sleepFade: true,
      sleepFadeLen: 20,
      autoSleep: false,
      autoSleepStart: '22:00',
      autoSleepEnd: '06:00',
      autoSleepDur: 30,

      useSharedSettings: true,

      readerTheme: READER_DEFAULTS.theme,
      readerFont: READER_DEFAULTS.font,
      readerSize: READER_DEFAULTS.size,
      readerLh: READER_DEFAULTS.lh,
      readerWidth: READER_DEFAULTS.width,
      readerAlign: READER_DEFAULTS.align,
      readerBrightness: READER_DEFAULTS.brightness,
      readerLayout: READER_DEFAULTS.layout,

      meta: {},
      pushed: {},
      deviceId: newDeviceId(),

      set: (key, value) =>
        set((state) => {
          const meta = { ...state.meta }
          if (key in SETTINGS_CATALOG) meta[key as string] = Date.now()
          return { [key]: value, meta } as Partial<SettingsState>
        }),

      applyServerKeys: (rows) => {
        const state = get()
        const patch: Record<string, unknown> = {}
        const meta = { ...state.meta }
        const pushed = { ...state.pushed }
        for (const key of Object.keys(rows)) {
          if (!(key in SETTINGS_CATALOG)) continue
          const remote = rows[key]
          // The server holds this key at this updatedAt whether or not we adopt
          // it below. Keeping our own newer value leaves meta ahead of pushed,
          // so the key stays queued for the next push.
          pushed[key] = remote.updatedAt
          const localAt = state.meta[key] ?? -1
          if (remote.updatedAt >= localAt) {
            // Backfill entries added since the value was stored (e.g. book-club
            // rules, or a Home section shipped after the user last arranged
            // theirs) so neither picker hides something the shared set defines.
            patch[key] =
              key === 'queueAutoRules'
                ? normalizeAutoRules(remote.value)
                : key === 'homeSections'
                  ? normalizeHomeSections(remote.value)
                  : key === 'notifyPrefs'
                    ? normalizeNotifyPrefs(remote.value)
                    : remote.value
            meta[key] = remote.updatedAt
          }
        }
        set({ ...patch, meta, pushed } as Partial<SettingsState>)
      },

      markPushed: (entries) =>
        set((state) => ({ pushed: { ...state.pushed, ...entries } }) as Partial<SettingsState>),
    }),
    {
      name: 'hearthshelf:settings',
      // Backfill rules added since a value was persisted (book-club, manual) as
      // soon as localStorage rehydrates, so the picker shows the full rule set
      // without waiting for a server pull.
      onRehydrateStorage: () => (state) => {
        if (!state) return
        state.queueAutoRules = normalizeAutoRules(state.queueAutoRules)
        state.homeSections = normalizeHomeSections(state.homeSections)
        state.notifyPrefs = normalizeNotifyPrefs(state.notifyPrefs)
      },
    },
  ),
)

/**
 * Every local change the server hasn't confirmed yet, ready to PUT: a catalogued
 * key the user edited here (`meta` stamped) whose stamp differs from what the
 * server acknowledged (`pushed`). Both maps are persisted, so this includes
 * edits made while the backend was unreachable - they push on a later pull
 * instead of being silently forgotten.
 *
 * Values are validated against the catalog first, so a request is never spent on
 * something the server would only reject.
 */
export function pendingSettingChanges(): SettingChange[] {
  const s = useSettingsStore.getState()
  const values = s as unknown as Record<string, unknown>
  const out: SettingChange[] = []
  for (const key of Object.keys(SETTINGS_CATALOG)) {
    if (!(key in values)) continue // catalog key this client doesn't render
    const at = s.meta[key]
    if (at == null) continue // never edited here - leave it at the catalog default
    if (s.pushed[key] === at) continue // already stored server-side
    const check = validateSetting(key, values[key] as SettingValue)
    if (!check.ok) continue
    out.push({ scope: SETTINGS_CATALOG[key].scope, key, value: check.value, updatedAt: at })
  }
  return out
}

// The scope of a synced key from the catalog ('account' | 'device').
export function scopeOf(key: string): SettingScope | null {
  const d = SETTINGS_CATALOG[key]
  return d ? d.scope : null
}

// The catalog default for a key (used when resetting).
export function defaultOf(key: string): SettingValue | undefined {
  return settingDefault(key)
}
