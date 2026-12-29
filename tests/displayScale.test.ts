import assert from 'node:assert/strict'
import { test } from 'node:test'
import { detectTesla, resolveDisplayScale, type DisplayEnv } from '../src/lib/displayScale.ts'

const LINUX =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.7339.207 Safari/537.36'
const env = (dpr: number, w: number, h: number, more: Partial<DisplayEnv> = {}): DisplayEnv => ({
  userAgent: LINUX,
  dpr,
  screenWidth: w,
  screenHeight: h,
  touchOnly: false,
  ...more,
})
const auto = (e: DisplayEnv, carMode = false) => resolveDisplayScale(e, 'auto', carMode)

test('a Tesla on 2026.26 is found and scaled with no car mode, UA token or touch pointer', () => {
  const y = auto(env(1.53, 1254, 784))
  assert.equal(y.trigger, 'zoomed-panel')
  assert.ok(Math.abs(y.scale - 1 / 1.53) < 1e-9)
  assert.equal(auto(env(1.56, 1410, 833)).trigger, 'zoomed-panel')
  assert.equal(auto(env(1.53, 1254, 784, { touchOnly: true })).trigger, 'touch-panel')
  assert.equal(
    auto(env(1.53, 900, 700, { userAgent: LINUX + ' Tesla/2026' })).trigger,
    'user-agent',
  )
})

test('a Tesla still at ratio 1.0 is not scaled', () => {
  assert.equal(auto(env(1, 1920, 1200, { touchOnly: true })).scale, 1)
  assert.equal(auto(env(1, 1920, 1200, { userAgent: 'X QtCarBrowser' }), true).scale, 1)
})

const WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140 Safari/537.36'
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/140 Safari/537.36'
const untouched: Record<string, DisplayEnv> = {
  'iPhone 15': env(3, 393, 852, { userAgent: 'Mozilla/5.0 (iPhone)', touchOnly: true }),
  'Pixel 8': env(2.625, 412, 915, { userAgent: 'Linux; Android 15; Pixel 8', touchOnly: true }),
  'iPad Air': env(2, 820, 1180, { userAgent: MAC, touchOnly: true }),
  '1920x1200 Android tablet': env(1.5, 1280, 800, {
    userAgent: 'Mozilla/5.0 (Linux; Android 14; SM-X200)',
    touchOnly: true,
  }),
  'MacBook Pro': env(2, 1512, 982, { userAgent: MAC }),
  'Windows laptop, 1920x1200 at 150%': env(1.5, 1280, 800, { userAgent: WIN }),
  'Windows laptop with the exact Tesla numbers': env(1.53, 1254, 784, { userAgent: WIN }),
  'Linux laptop, 1920x1200 at 100%': env(1, 1920, 1200),
  'Linux laptop, 1920x1200 at 125%': env(1.25, 1536, 960),
  'Linux laptop, 1920x1200 at 150%': env(1.5, 1280, 800),
  'Linux laptop, 2880x1800 at 200%': env(2, 1440, 900),
}
for (const [name, e] of Object.entries(untouched)) {
  test(`no change: ${name}`, () => {
    assert.equal(detectTesla(e), null)
    assert.deepEqual(auto(e), { scale: 1, trigger: 'none' })
  })
}

test('a size picked by hand wins everywhere', () => {
  const manual = { scale: 0.75, trigger: 'manual' }
  assert.deepEqual(resolveDisplayScale(env(1.53, 1254, 784), 75, false), manual)
  assert.deepEqual(resolveDisplayScale(env(1, 1920, 1080), 75, false), manual)
  assert.equal(resolveDisplayScale(env(1.53, 1254, 784), 100, true).scale, 1)
})

test('car mode turned on by hand still scales an unknown car screen, never below half', () => {
  assert.deepEqual(auto(env(1.25, 1000, 600), true), { scale: 0.8, trigger: 'car-mode' })
  assert.equal(auto(env(3, 1000, 600), true).scale, 0.5)
})
