import assert from 'node:assert/strict'
import test from 'node:test'
import {
  contactAction,
  normalizeContactLink,
  normalizeContactLinks,
  MAX_CONTACT_LINKS,
} from '../src/lib/contactsGrammar.ts'

const clean = (kind, value, extra = {}) => normalizeContactLink({ kind, value, ...extra })

test('handles are cleaned from the shapes people paste', () => {
  assert.deepEqual(clean('discord', '@Some.Name'), { kind: 'discord', value: 'some.name' })
  assert.equal(clean('bluesky', 'jer').value, 'jer.bsky.social')
  assert.equal(clean('bluesky', 'https://bsky.app/profile/jer.dev').value, 'jer.dev')
  assert.equal(clean('mastodon', 'https://mastodon.social/@jer').value, '@jer@mastodon.social')
  assert.equal(clean('mastodon', 'jer@hachyderm.io').value, '@jer@hachyderm.io')
  assert.equal(clean('storygraph', 'https://app.thestorygraph.com/profile/jerm').value, 'jerm')
  assert.equal(
    clean('goodreads', 'goodreads.com/user/show/123-jer').value,
    'https://www.goodreads.com/user/show/123-jer',
  )
  assert.equal(clean('website', 'example.com/x/').value, 'https://example.com/x')
  assert.equal(clean('email', 'mailto:a@b.co').value, 'a@b.co')
})

test('junk is refused rather than stored', () => {
  assert.equal(clean('discord', 'has spaces'), null)
  assert.equal(clean('discord', 'ok_name', { discordId: '12' }), null)
  assert.equal(clean('goodreads', 'https://evil.example/user/show/1'), null)
  assert.equal(clean('website', 'javascript:alert(1)'), null)
  assert.equal(clean('email', 'not-an-email'), null)
  assert.equal(clean('myspace', 'x'), null)
})

test('lists drop duplicates and stop at the cap', () => {
  const many = Array.from({ length: 30 }, (_, i) => ({ kind: 'website', value: `site${i}.com` }))
  assert.equal(normalizeContactLinks(many).length, MAX_CONTACT_LINKS)
  const dupes = [
    { kind: 'discord', value: 'a_b' },
    { kind: 'discord', value: '@A_B' },
  ]
  assert.equal(normalizeContactLinks(dupes).length, 1)
  assert.deepEqual(normalizeContactLinks('nope'), [])
})

test('discord copies the name unless a numeric id is known', () => {
  const a = contactAction(clean('discord', 'jer'))
  assert.equal(a.copy, 'jer')
  const b = contactAction(clean('discord', 'jer', { discordId: '123456789012345678' }))
  assert.equal(b.href, 'https://discord.com/users/123456789012345678')
  assert.equal(b.copy, undefined)
})
