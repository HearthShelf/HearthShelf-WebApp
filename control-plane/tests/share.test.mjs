import assert from 'node:assert/strict'
import test from 'node:test'
import {
  cleanShareInput,
  isShareId,
  normalizeShareId,
  shareId,
  toPublicShare,
} from '../src/lib/share.ts'

test('minted ids avoid the characters people mis-copy', () => {
  for (let i = 0; i < 500; i++) {
    const id = shareId()
    assert.equal(id.length, 8)
    assert.ok(isShareId(id), `${id} should be a valid id`)
    // The whole point of the alphabet: none of these may ever appear.
    assert.doesNotMatch(id, /[OIL01]/, `${id} contains a confusable character`)
  }
})

test('ids are normalized the way a human would retype or paste them', () => {
  assert.equal(normalizeShareId('abcd2345'), 'ABCD2345')
  assert.equal(normalizeShareId('ABCD-2345'), 'ABCD2345')
  assert.equal(normalizeShareId('ABCD2345.'), 'ABCD2345', 'trailing punctuation from chat')
  assert.equal(normalizeShareId(' ABCD2345 '), 'ABCD2345')
  assert.equal(normalizeShareId('ABCD234'), '', 'too short')
  assert.equal(normalizeShareId('ABCD23456'), '', 'too long')
  // 0/1/O/I/L are not in the alphabet, so they cannot be disambiguated back to
  // what was meant. Rejecting beats resolving to the wrong book.
  assert.equal(normalizeShareId('ABCD2340'), '')
  assert.equal(normalizeShareId('ABCDI345'), '')
  assert.equal(normalizeShareId(null), '')
  assert.equal(normalizeShareId(''), '')
})

test('a title is the one thing a share link cannot do without', () => {
  assert.equal(cleanShareInput({}).ok, false)
  assert.equal(cleanShareInput({ title: '   ' }).ok, false)
  const bad = cleanShareInput({ title: 42 })
  assert.equal(bad.ok, false)
  assert.equal(bad.reason, 'title_required')
})

test('cover URLs must be https, so a link cannot smuggle a script or a private host', () => {
  const ok = cleanShareInput({ title: 'Dune', coverUrl: 'https://img.example/c.jpg' })
  assert.equal(ok.ok, true)
  assert.equal(ok.value.coverUrl, 'https://img.example/c.jpg')

  for (const bad of [
    'http://img.example/c.jpg',
    'javascript:alert(1)',
    'data:image/png;base64,AAAA',
    'file:///etc/passwd',
  ]) {
    const res = cleanShareInput({ title: 'Dune', coverUrl: bad })
    assert.equal(res.ok, false, `${bad} must be refused`)
    assert.equal(res.reason, 'cover_url_must_be_https')
  }
})

test('text fields are trimmed, stripped of control characters and capped', () => {
  const res = cleanShareInput({
    title: '  Dune\u0000\u001f  ',
    author: 'Frank Herbert\r\nBcc: bad@example.com',
    narrator: 'x'.repeat(1000),
  })
  assert.equal(res.ok, true)
  assert.equal(res.value.title, 'Dune')
  // Control characters become spaces rather than surviving into a log line.
  assert.doesNotMatch(res.value.author, /[\r\n]/)
  assert.ok(res.value.narrator.length <= 300, 'long fields are capped, not rejected')
})

test('position is whole seconds, and never past the end of the book', () => {
  assert.equal(cleanShareInput({ title: 'D', t: 4210 }).value.t, 4210)
  assert.equal(cleanShareInput({ title: 'D', t: '4210' }).value.t, 4210, 'numeric string')
  assert.equal(cleanShareInput({ title: 'D', t: 4210.9 }).value.t, 4210, 'floored')
  assert.equal(cleanShareInput({ title: 'D', t: -5 }).value.t, null, 'negative is no position')
  assert.equal(cleanShareInput({ title: 'D', t: 'abc' }).value.t, null)
  assert.equal(cleanShareInput({ title: 'D' }).value.t, null, 'absent means "the book"')
  // Clamped rather than refused: the link still works, it just opens at the end.
  assert.equal(cleanShareInput({ title: 'D', t: 9999, duration: 100 }).value.t, 100)
})

test('an ASIN is kept only when it actually looks like one', () => {
  assert.equal(cleanShareInput({ title: 'D', asin: 'b002v1of70' }).value.asin, 'B002V1OF70')
  assert.equal(cleanShareInput({ title: 'D', asin: 'not an asin!' }).value.asin, null)
  assert.equal(cleanShareInput({ title: 'D', asin: 'ab' }).value.asin, null, 'too short')
  assert.equal(cleanShareInput({ title: 'D', asin: 42 }).value.asin, null)
})

test('links do not expire unless asked, and never effectively forever', () => {
  assert.equal(cleanShareInput({ title: 'D' }).value.expiresAt, null, 'default is no expiry')
  assert.equal(cleanShareInput({ title: 'D', expiresInDays: 0 }).value.expiresAt, null)

  const week = cleanShareInput({ title: 'D', expiresInDays: 7 }).value.expiresAt
  const expected = Date.now() + 7 * 86_400_000
  assert.ok(Math.abs(week - expected) < 5000, 'seven days out')

  const capped = cleanShareInput({ title: 'D', expiresInDays: 100_000 }).value.expiresAt
  const maxOut = Date.now() + 1825 * 86_400_000
  assert.ok(capped <= maxOut + 5000, 'capped at ~5 years')
})

test('the public view of a link never says who shared it', () => {
  const pub = toPublicShare({
    id: 'ABCD2345',
    created_by: 'user_secret_id',
    title: 'Dune',
    author: 'Frank Herbert',
    narrator: null,
    asin: 'B002V1OF70',
    series: null,
    cover_url: null,
    duration: 50000,
    start_time: 4210,
    chapter_title: 'Chapter 4',
    created_at: 1234,
    expires_at: null,
  })
  const serialized = JSON.stringify(pub)
  assert.doesNotMatch(serialized, /user_secret_id/, 'creator must not leak')
  assert.equal('created_by' in pub, false)
  assert.equal('createdAt' in pub, false)
  // And it still carries everything a recipient needs to recognise the book.
  assert.equal(pub.title, 'Dune')
  assert.equal(pub.t, 4210)
  assert.equal(pub.chapterTitle, 'Chapter 4')
})
