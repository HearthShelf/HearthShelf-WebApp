/**
 * How the player shares its width with an open side panel (Read along, Queue,
 * Chapters). Worked out from the room the player really has, not from the
 * window: the sidebar's width varies, and media queries ignore the page zoom
 * used on car screens.
 */

export interface PlayerPanelLayout {
  /** wide: full size. snug: smaller artwork. stacked: panel under the controls. */
  mode: 'wide' | 'snug' | 'stacked'
  playerWidth: number
  panelWidth: number
}

/** .player's own left + right padding (var(--s6) each side). */
const PADDING = 48
const PLAYER_MAX = 660
const PLAYER_MIN = 480
const PANEL_MAX = 440
const PANEL_MIN = 360
/** Match the .p-panel.open margins in design.css. */
const GAP_WIDE = 48
const GAP_SNUG = 24

export function playerPanelLayout(containerWidth: number): PlayerPanelLayout {
  const room = Math.max(0, Math.floor(containerWidth) - PADDING)
  if (room >= PLAYER_MAX + GAP_WIDE + PANEL_MAX) {
    return { mode: 'wide', playerWidth: PLAYER_MAX, panelWidth: PANEL_MAX }
  }
  if (room < PLAYER_MIN + GAP_SNUG + PANEL_MIN) {
    return { mode: 'stacked', playerWidth: room, panelWidth: room }
  }
  const panelWidth = Math.min(PANEL_MAX, room - GAP_SNUG - PLAYER_MIN)
  const playerWidth = Math.min(PLAYER_MAX, room - GAP_SNUG - panelWidth)
  return { mode: 'snug', playerWidth, panelWidth }
}
