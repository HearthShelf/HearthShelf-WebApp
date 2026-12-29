import assert from 'node:assert/strict'
import { test } from 'node:test'
import { playerPanelLayout } from '../src/lib/playerLayout.ts'

test('the player and its panel never need more room than there is', () => {
  for (let width = 561; width <= 2600; width++) {
    const { mode, playerWidth, panelWidth } = playerPanelLayout(width)
    const gap = mode === 'wide' ? 48 : 24
    const used =
      mode === 'stacked' ? Math.max(playerWidth, panelWidth) : playerWidth + gap + panelWidth
    assert.ok(used + 48 <= width, `${width}px: ${mode} needs ${used + 48}`)
  }
})

test('picks a layout for the screens we care about', () => {
  // Window width less the sidebar.
  assert.equal(playerPanelLayout(773 - 200).mode, 'stacked') // Tesla, not scaled
  assert.equal(playerPanelLayout(1183 - 200).mode, 'snug') // Tesla, scaled
  assert.equal(playerPanelLayout(820 - 200).mode, 'stacked') // iPad upright
  assert.deepEqual(playerPanelLayout(1512 - 248), {
    mode: 'wide',
    playerWidth: 660,
    panelWidth: 440,
  }) // laptop: as it always was
})
