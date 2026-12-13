/**
 * D1 now and then answers with a transient fault on Cloudflare's side
 * ("D1_ERROR: internal error; reference = ...", a reset storage object, a lost
 * network connection) that succeeds when sent again (HS-CONTROL-PLANE-1).
 *
 * Reads are retried once, after a short pause. Writes are not: a write that
 * failed this way may still have been applied, and sending it again could apply
 * it twice. A write that still fails reaches onError, which answers 503 so the
 * caller can try again.
 */
import type { Env } from '../types'

const TRANSIENT = /D1_ERROR: (internal error|Network connection lost)|storage caused object to be reset|D1 DB is overloaded/i

export function isTransientD1Error(err: unknown): boolean {
  return TRANSIENT.test(String(err))
}

const READ_ONLY = /^\s*(SELECT|WITH)\b/i
const RETRY_DELAY_MS = 150

function isReadOnly(sql: string): boolean {
  return READ_ONLY.test(sql) && !/\b(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql)
}

async function once<T>(readOnly: boolean, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (err) {
    if (!readOnly || !isTransientD1Error(err)) throw err
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS))
    return run()
  }
}

const SQL = Symbol('sql')
const RAW = Symbol('raw')
type Tagged = D1PreparedStatement & { [SQL]?: string; [RAW]?: D1PreparedStatement }

function wrapStatement(stmt: D1PreparedStatement, sql: string): D1PreparedStatement {
  const readOnly = isReadOnly(sql)
  const wrapped: Tagged = new Proxy(stmt, {
    get(target, prop, receiver) {
      if (prop === SQL) return sql
      if (prop === RAW) return target
      if (prop === 'bind') {
        return (...values: unknown[]) => wrapStatement(target.bind(...values), sql)
      }
      if (prop === 'first' || prop === 'all' || prop === 'run' || prop === 'raw') {
        const fn = Reflect.get(target, prop, target) as (...a: unknown[]) => Promise<unknown>
        return (...args: unknown[]) => once(readOnly, () => fn.apply(target, args))
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return wrapped
}

/** D1's batch() needs its own statement objects, not the proxies around them. */
function unwrap(stmt: D1PreparedStatement): D1PreparedStatement {
  return (stmt as Tagged)[RAW] ?? stmt
}

function wrapDb(db: D1Database): D1Database {
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === 'prepare') {
        return (sql: string) => wrapStatement(target.prepare(sql), sql)
      }
      if (prop === 'batch') {
        return <T>(stmts: D1PreparedStatement[]) => {
          const readOnly = stmts.every((s) => {
            const sql = (s as Tagged)[SQL]
            return typeof sql === 'string' && isReadOnly(sql)
          })
          return once(readOnly, () => target.batch<T>(stmts.map(unwrap)))
        }
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

const wrapped = new WeakMap<Env, Env>()

/** The same env, with a DB that retries transient read failures once. */
export function withD1Retry(env: Env): Env {
  const cached = wrapped.get(env)
  if (cached) return cached
  const next = env.DB ? ({ ...env, DB: wrapDb(env.DB) } as Env) : env
  wrapped.set(env, next)
  return next
}
