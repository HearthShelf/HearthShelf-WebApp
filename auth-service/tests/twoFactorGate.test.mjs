// End-to-end check of twoFactorGate.ts against a real Better Auth instance on
// the in-memory adapter: email-code and email-link sign-in must stop at the
// authenticator step for an account that has one, and sign straight in for one
// that does not.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { betterAuth } from 'better-auth'
import { memoryAdapter } from 'better-auth/adapters/memory'
import { emailOTP, magicLink, twoFactor } from 'better-auth/plugins'
import {
  magicLinkTwoFactorRedirect,
  requireTwoFactorForEmailSignIn,
  twoFactorLanding,
} from '../src/twoFactorGate.ts'

const BASE = 'https://auth.example.test'
const APP = 'https://app.example.test'

function setup() {
  const db = { user: [], session: [], account: [], verification: [], twoFactor: [] }
  const sent = { otp: new Map(), link: new Map() }
  const auth = betterAuth({
    baseURL: BASE,
    secret: 'test-secret-test-secret-test-secret-0123',
    trustedOrigins: [APP],
    database: memoryAdapter(db),
    rateLimit: { enabled: false },
    plugins: [
      requireTwoFactorForEmailSignIn(twoFactor({ issuer: 'Test', allowPasswordless: true })),
      magicLinkTwoFactorRedirect(APP),
      emailOTP({ sendVerificationOTP: async ({ email, otp }) => sent.otp.set(email, otp) }),
      magicLink({ sendMagicLink: async ({ email, url }) => sent.link.set(email, url) }),
    ],
  })
  return { auth, db, sent }
}

function addUser(db, email, twoFactorEnabled) {
  const now = new Date()
  const id = `u-${email}`
  db.user.push({ id, email, name: email, emailVerified: true, twoFactorEnabled, createdAt: now, updatedAt: now })
  if (twoFactorEnabled) {
    db.twoFactor.push({ id: `tf-${id}`, userId: id, secret: 'x', backupCodes: 'x', verified: true })
  }
}

function cookies(res) {
  return (res.headers.getSetCookie?.() ?? []).join('\n')
}

async function post(auth, path, body) {
  return auth.handler(
    new Request(`${BASE}/api/auth${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: APP },
      body: JSON.stringify(body),
    }),
  )
}

async function emailOtpSignIn(ctx, email) {
  await post(ctx.auth, '/email-otp/send-verification-otp', { email, type: 'sign-in' })
  const otp = ctx.sent.otp.get(email)
  assert.ok(otp, 'otp was sent')
  return post(ctx.auth, '/sign-in/email-otp', { email, otp })
}

async function magicLinkSignIn(ctx, email) {
  const r = await post(ctx.auth, '/sign-in/magic-link', { email, callbackURL: `${APP}/library?x=1` })
  assert.equal(r.status, 200)
  const url = ctx.sent.link.get(email)
  assert.ok(url, 'link was sent')
  return ctx.auth.handler(new Request(url, { redirect: 'manual' }))
}

test('email code: 2FA account gets the challenge and no session', async () => {
  const ctx = setup()
  addUser(ctx.db, 'a@x.test', true)
  const res = await emailOtpSignIn(ctx, 'a@x.test')
  const body = await res.json()
  assert.equal(body.twoFactorRedirect, true)
  assert.deepEqual(body.twoFactorMethods, ['totp'])
  assert.doesNotMatch(cookies(res), /session_token=[^;]+/)
  assert.match(cookies(res), /two_factor=/)
  assert.equal(ctx.db.session.length, 0)
})

test('email code: account without 2FA signs straight in', async () => {
  const ctx = setup()
  addUser(ctx.db, 'b@x.test', false)
  const res = await emailOtpSignIn(ctx, 'b@x.test')
  const body = await res.json()
  assert.ok(body.token, 'session token issued')
  assert.equal(ctx.db.session.length, 1)
})

test('email link: 2FA account is sent back to the app authenticator step', async () => {
  const ctx = setup()
  addUser(ctx.db, 'c@x.test', true)
  const res = await magicLinkSignIn(ctx, 'c@x.test')
  assert.equal(res.status, 302)
  const loc = new URL(res.headers.get('location'))
  assert.equal(loc.origin, APP)
  assert.equal(loc.pathname, '/sign-in')
  assert.equal(loc.searchParams.get('two_factor'), '1')
  assert.equal(loc.searchParams.get('redirect_url'), '/library?x=1')
  assert.doesNotMatch(cookies(res), /session_token=[^;]+/)
  assert.match(cookies(res), /two_factor=/)
  assert.equal(ctx.db.session.length, 0)
})

test('email link: account without 2FA lands on the callback signed in', async () => {
  const ctx = setup()
  addUser(ctx.db, 'd@x.test', false)
  const res = await magicLinkSignIn(ctx, 'd@x.test')
  assert.equal(res.status, 302)
  assert.equal(res.headers.get('location'), `${APP}/library?x=1`)
  assert.match(cookies(res), /session_token=[^;]+/)
  assert.equal(ctx.db.session.length, 1)
})

test('landing URL falls back to the app origin', () => {
  assert.equal(twoFactorLanding(undefined, APP), `${APP}/sign-in?two_factor=1`)
  assert.equal(twoFactorLanding('/relative', APP), `${APP}/sign-in?two_factor=1`)
})
