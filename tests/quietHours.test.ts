import test from 'node:test'
import assert from 'node:assert/strict'
import { inQuietHours } from '../src/lib/quietHours.ts'

const at = (hhmm: string) => new Date(`2026-01-05T${hhmm}:00`)

test('a range across midnight covers both sides of it', () => {
  for (const t of ['22:00', '23:59', '00:00', '05:59'])
    assert.equal(inQuietHours(at(t), '22:00', '06:00'), true, t)
  for (const t of ['06:00', '12:00', '21:59'])
    assert.equal(inQuietHours(at(t), '22:00', '06:00'), false, t)
})

test('a range within one day', () => {
  assert.equal(inQuietHours(at('13:30'), '13:00', '14:00'), true)
  assert.equal(inQuietHours(at('14:00'), '13:00', '14:00'), false)
})

test('the same start and end means never', () => {
  assert.equal(inQuietHours(at('22:00'), '22:00', '22:00'), false)
})
