import assert from 'node:assert/strict'
import test from 'node:test'
import * as flow from '../src/qrSignIn.ts'

const APP = 'https://app.example'
const ME = { userId: 'user_me', email: 'me@example.com' }
const OTHER = { userId: 'user_other', email: 'other@example.com' }

function memoryStore() {
  const rows = []
  return {
    rows,
    async create(identifier, value, expiresAt) {
      rows.push({ identifier, value, expiresAt })
    },
    async find(identifier) {
      return rows.filter((r) => r.identifier === identifier).at(-1) ?? null
    },
    async consume(identifier) {
      const row = rows.filter((r) => r.identifier === identifier).at(-1)
      if (!row) return null
      for (let i = rows.length - 1; i >= 0; i--)
        if (rows[i].identifier === identifier) rows.splice(i, 1)
      return row
    },
    async count(identifier) {
      return rows.filter((r) => r.identifier === identifier).length
    },
  }
}

function harness() {
  const store = memoryStore()
  const minted = []
  let clock = Date.UTC(2026, 11, 4, 12)
  const deps = {
    store,
    allowedOrigins: [APP],
    appScheme: 'hearthshelf',
    now: () => clock,
    async mint(email, callbackURL) {
      minted.push({ email, callbackURL })
      return `https://auth.example/api/auth/magic-link/verify?token=t${minted.length}`
    },
  }
  return { deps, store, minted, advance: (ms) => (clock += ms) }
}

async function started(h, extra = {}) {
  const res = await flow.start(h.deps, {
    callbackURL: `${APP}/`,
    device: 'Chrome on Linux',
    location: 'Woodbury, US',
    ip: '192.0.2.1',
    ...extra,
  })
  assert.equal(res.ok, true)
  return res
}

test('user codes are 8 letters from the alphabet, shown as ABCD-EFGH', () => {
  for (let i = 0; i < 200; i++) {
    const code = flow.randomUserCode()
    assert.equal(code.length, 8)
    for (const ch of code) assert.ok(flow.CODE_ALPHABET.includes(ch))
  }
  assert.equal(flow.formatCode('BCDFGHJK'), 'BCDF-GHJK')
})

test('normalizeCode accepts spacing, dashes, lower case and the approve URL', () => {
  assert.equal(flow.normalizeCode('bcdf-ghjk'), 'BCDFGHJK')
  assert.equal(flow.normalizeCode(' BCDF GHJK '), 'BCDFGHJK')
  assert.equal(flow.normalizeCode(`${APP}/link?code=BCDF-GHJK`), 'BCDFGHJK')
  assert.equal(flow.normalizeCode('BCDF-GHJ'), null)
  assert.equal(flow.normalizeCode('BCDF-GHJ0'), null)
  assert.equal(flow.normalizeCode(42), null)
})

test('start returns a code and an approve URL on the web app', async () => {
  const h = harness()
  const res = await started(h)
  assert.match(res.userCode, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/)
  assert.equal(res.approveUrl, `${APP}/link?code=${res.userCode}`)
  // Only a hash of the poll secret is stored.
  assert.ok(!h.store.rows.some((r) => r.value.includes(res.pollSecret)))
})

test('start accepts the app scheme and refuses foreign callbacks', async () => {
  const h = harness()
  await started(h, { callbackURL: 'hearthshelf://sign-in' })
  for (const callbackURL of ['https://evil.example/', 'javascript:alert(1)', 'evil://x', 7]) {
    const res = await flow.start(h.deps, { callbackURL })
    assert.deepEqual(res, { ok: false, status: 400, error: 'invalid_callback' })
  }
})

test('a device label wins over the user agent and is cleaned', async () => {
  const h = harness()
  const res = await started(h, { deviceLabel: 'SHIELD <b>Android TV</b>' })
  const info = await flow.info(h.deps, ME, res.userCode)
  assert.equal(info.device, 'SHIELD bAndroid TV/b')
})

test('approve signs the requester into the APPROVER account, once', async () => {
  const h = harness()
  const res = await started(h)

  assert.deepEqual(await flow.poll(h.deps, res.requestId, res.pollSecret), {
    ok: true,
    status: 'pending',
  })
  const info = await flow.info(h.deps, ME, res.userCode.toLowerCase())
  assert.equal(info.ok, true)
  assert.equal(info.device, 'Chrome on Linux')
  assert.equal(info.location, 'Woodbury, US')
  assert.deepEqual(await flow.poll(h.deps, res.requestId, res.pollSecret), {
    ok: true,
    status: 'scanned',
  })

  assert.deepEqual(await flow.approve(h.deps, ME, res.userCode), { ok: true })
  assert.deepEqual(h.minted, [{ email: ME.email, callbackURL: `${APP}/` }])

  const first = await flow.poll(h.deps, res.requestId, res.pollSecret)
  assert.equal(first.status, 'approved')
  assert.match(first.url, /token=t1/)
  assert.deepEqual(await flow.poll(h.deps, res.requestId, res.pollSecret), {
    ok: true,
    status: 'gone',
  })
})

test('a wrong poll secret learns nothing', async () => {
  const h = harness()
  const res = await started(h)
  await flow.approve(h.deps, ME, res.userCode)
  assert.deepEqual(await flow.poll(h.deps, res.requestId, 'nope'), { ok: true, status: 'gone' })
  // ...and did not burn the real requester's result.
  assert.equal((await flow.poll(h.deps, res.requestId, res.pollSecret)).status, 'approved')
})

test('a code can only be decided once', async () => {
  const h = harness()
  const res = await started(h)
  assert.deepEqual(await flow.deny(h.deps, ME, res.userCode), { ok: true })
  assert.equal((await flow.approve(h.deps, OTHER, res.userCode)).ok, false)
  assert.deepEqual(await flow.poll(h.deps, res.requestId, res.pollSecret), {
    ok: true,
    status: 'denied',
  })
  assert.equal(h.minted.length, 0)
})

test('codes expire', async () => {
  const h = harness()
  const res = await started(h)
  h.advance(flow.REQUEST_TTL_MS + 1)
  assert.deepEqual(await flow.info(h.deps, ME, res.userCode), {
    ok: false,
    status: 404,
    error: 'not_found',
  })
  assert.equal((await flow.poll(h.deps, res.requestId, res.pollSecret)).status, 'gone')
})

test('guessing codes is rate limited per account', async () => {
  const h = harness()
  const res = await started(h)
  for (let i = 0; i < flow.LIMITS.missesPerUser; i++) {
    assert.equal((await flow.info(h.deps, OTHER, 'BCDF-GHJK')).status, 404)
  }
  assert.equal((await flow.info(h.deps, OTHER, res.userCode)).status, 429)
  // Someone else is not affected.
  assert.equal((await flow.info(h.deps, ME, res.userCode)).ok, true)
})

test('starting is rate limited per IP', async () => {
  const h = harness()
  for (let i = 0; i < flow.LIMITS.startPerIp; i++) await started(h)
  const res = await flow.start(h.deps, { callbackURL: `${APP}/`, ip: '192.0.2.1' })
  assert.deepEqual(res, { ok: false, status: 429, error: 'too_many_requests' })
})
