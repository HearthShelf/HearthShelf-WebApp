/**
 * Anonymous, opt-in usage telemetry + the public aggregate stats it feeds.
 *
 *   POST /telemetry/report   a box (that has opted in) sends bucketed, anonymous
 *                            counts. NOT server_secret authed - deliberately not
 *                            correlated to the paired identity. Keyed by a random
 *                            per-install telemetry_id the box chooses.
 *   GET  /stats/public       aggregate-only rollup for hearthshelf.com/stats. Never
 *                            returns a single install's row.
 *
 * Design mirrors Home Assistant's analytics: off by default, transparent about
 * exactly what is sent, and only ever surfaced as fleet-wide aggregates.
 */
import { Hono } from 'hono'
import type { Env } from '../types'
import { ingestTelemetry, getPublicStats, type TelemetryInput } from '../lib/telemetry'

export const telemetry = new Hono<{ Bindings: Env }>()

telemetry.post('/telemetry/report', async (c) => {
  let body: TelemetryInput
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'invalid_body' }, 400)
  }
  if (!body || typeof body !== 'object') return c.json({ error: 'invalid_payload' }, 400)
  const ip = c.req.header('CF-Connecting-IP') ?? 'unknown'
  const result = await ingestTelemetry(c.env, body, ip)
  if (result === 'invalid') return c.json({ error: 'invalid_payload' }, 400)
  if (result === 'rate_limited') return c.json({ error: 'rate_limited' }, 429)
  return c.json({ ok: true })
})

telemetry.get('/stats/public', async (c) => {
  const stats = await getPublicStats(c.env)
  return c.json(stats)
})
