/**
 * Crash reporting.
 *
 * One chokepoint: nothing else imports @sentry/react directly, so the DSN, the
 * noise filtering and the sampling all live here.
 *
 * Reports go to a self-hosted GlitchTip instance, not a third party. Session
 * Replay is deliberately off -- the app shows a user's own library, and a
 * recording of that is more data than a crash report needs.
 */
import * as Sentry from '@sentry/react'
import type { MediaProbe } from './mediaProbe'

const DSN = import.meta.env.VITE_SENTRY_DSN as string | undefined

/** Errors that are control flow, not faults. */
function isNoise(event: Sentry.ErrorEvent): boolean {
  const value = event.exception?.values?.[0]?.value ?? ''
  // The user navigated away mid-request, or is offline.
  if (value.includes('Failed to fetch')) return true
  if (value.includes('NetworkError')) return true
  // A lazy route chunk 404'd after a deploy; a reload fixes it.
  if (value.includes('Failed to fetch dynamically imported module')) return true
  return false
}

/** Call once, before the app renders. No-ops in dev and without a DSN. */
export function initSentry(): void {
  if (import.meta.env.DEV) return
  if (!DSN) return

  Sentry.init({
    dsn: DSN,
    environment: 'production',
    // No personal data beyond what a crash report needs. Every one of these
    // defaults to "collect" in the SDK, so each is switched off explicitly:
    // no IP address inferred for events or sessions, no cookies, and of the
    // request headers only the browser and the page the user came from.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: { request: { allow: ['User-Agent', 'Referer'] }, response: false },
      httpBodies: [],
    },
    maxBreadcrumbs: 50,
    // Default integrations, deliberately. An earlier `integrations: []` turned
    // off Breadcrumbs and GlobalHandlers, which meant a report arrived with no
    // trail of what led to it - a sign-in bug that was three failing requests
    // in a row showed up as a single context-free error. Session Replay is
    // still off (it is opt-in, not a default).
    tracesSampleRate: 0,
    beforeSend(event) {
      return isNoise(event) ? null : event
    },
  })
}

/**
 * Record a step in the sign-in flow.
 *
 * Sign-in spans three services (this app, the accounts service, the control
 * plane) and fails in ways that all look identical from the outside: the user
 * lands back on the sign-in page. Only the SEQUENCE distinguishes them - which
 * request 404'd, whether a token was obtained, whether the control plane
 * rejected it - and that sequence is gone by the time anyone can ask.
 *
 * These breadcrumbs ride along on whatever error is eventually reported.
 */
export function authBreadcrumb(message: string, data?: Record<string, unknown>): void {
  if (!DSN) return
  Sentry.addBreadcrumb({ category: 'auth', level: 'info', message, data })
}

/**
 * Report that a user was bounced back to sign-in by an expired session.
 *
 * Deliberately reported rather than filtered as noise. It is control flow when
 * a session genuinely ages out, but it is ALSO the exact symptom of every
 * misconfiguration between the app, the accounts service and the control plane
 * - and treating it as noise is what made one such outage invisible. The rate
 * of this event is the signal: a trickle is normal, a spike is an outage.
 */
export function reportSessionExpired(path: string): void {
  if (!DSN) return
  Sentry.captureMessage('Session rejected, redirecting to sign-in', {
    level: 'warning',
    tags: { auth_flow: 'session_expired' },
    extra: { path },
  })
}

/**
 * Send a named problem. `captureMessage` titles an issue after the minified
 * function that called it ("nS", "Kv"), which says nothing in a list; a named
 * error puts the name and message there instead. `group` keeps one issue per
 * cause.
 */
function reportProblem(
  name: string,
  message: string,
  group: string[],
  context: { tags: Record<string, string | undefined>; extra: Record<string, unknown> },
): void {
  const err = new Error(message)
  err.name = name
  Sentry.captureException(err, { level: 'warning', fingerprint: [name, ...group], ...context })
}

/** Report that a server answered but would not connect this user. */
export function reportConnectFailure(info: {
  serverId: string
  serverUrl: string
  error: string
}): void {
  if (!DSN) return
  // The browser's own network wording would be dropped as noise (see isNoise),
  // but a server that answers and still cannot be read is a real fault.
  const reason = /failed to fetch|networkerror|load failed/i.test(info.error)
    ? 'reply blocked or lost'
    : info.error
  reportProblem('ServerConnectFailure', reason, [reason], {
    tags: { auth_flow: 'server_connect', connect_reason: reason.slice(0, 190) },
    extra: { ...info },
  })
}

let reportedMissingToken = false

/**
 * Report that the control plane turned away a request sent with no session
 * token, from inside the signed-in app.
 *
 * The app only reaches these calls after the accounts service says the user is
 * signed in, so a missing token there means the token could not be obtained -
 * the same kind of misconfiguration reportSessionExpired watches for. One
 * warning per page load keeps it visible without an error per failed request.
 */
export function reportMissingSessionToken(path: string): void {
  if (!DSN || reportedMissingToken) return
  reportedMissingToken = true
  Sentry.captureMessage('Control plane request sent without a session token', {
    level: 'warning',
    tags: { auth_flow: 'missing_token' },
    extra: { path },
  })
}

/**
 * Report a book or part that the browser could not play. Carries the browser's
 * own media error and which audio codecs it says it can decode, so a failure on
 * one device (a car browser, say) can be told apart from a broken file.
 */
export function reportPlaybackFailure(info: {
  itemId: string
  trackIno: string
  mediaError: string | null
  stage: 'part' | 'part-retry' | 'original'
  /** What a plain fetch of the same URL received (see lib/mediaProbe). */
  probe?: MediaProbe
}): void {
  if (!DSN) return
  const probe = document.createElement('audio')
  const codecs: Record<string, string> = {}
  for (const [name, type] of [
    ['aac', 'audio/mp4; codecs="mp4a.40.2"'],
    ['he-aac', 'audio/mp4; codecs="mp4a.40.5"'],
    ['xhe-aac', 'audio/mp4; codecs="mp4a.40.42"'],
    ['ac-3', 'audio/mp4; codecs="ac-3"'],
    ['ec-3', 'audio/mp4; codecs="ec-3"'],
    ['opus', 'audio/mp4; codecs="opus"'],
    ['flac', 'audio/mp4; codecs="flac"'],
  ] as const) {
    codecs[name] = probe.canPlayType(type) || 'no'
  }
  // The error and codec support go in tags (short, searchable, shown in issue
  // lists) as well as extra, so they are readable without opening the event.
  const status = info.probe?.status.match(/^\d{3}/)?.[0]
  const cause = status ? `HTTP ${status}` : 'no response'
  reportProblem('PlaybackFailure', `${info.stage} file, ${cause}`, [info.stage, cause], {
    tags: {
      playback_stage: info.stage,
      media_error: (info.mediaError ?? 'timeout').slice(0, 190),
      can_aac: codecs['aac'],
      can_he_aac: codecs['he-aac'],
      // xHE-AAC belongs in the tags, not just in extra. It is the codec the
      // conversion decision turns on (see needsConvert in api/absParts.ts), and
      // leaving it out of the tag set made the tags actively misleading:
      // HS-WEBAPP-A read as "can_aac: probably, can_he_aac: probably", which
      // looks like a codec-is-fine story, while the one value that mattered sat
      // unread in extra. That cost a wrong first diagnosis.
      can_xhe_aac: codecs['xhe-aac'],
      ...(info.probe
        ? {
            probe_status: info.probe.status.slice(0, 190),
            probe_type: info.probe.contentType.slice(0, 190),
            probe_boxes: info.probe.boxes.slice(0, 190),
          }
        : {}),
    },
    extra: { ...info, codecs, userAgent: navigator.userAgent },
  })
}

/** Tag the current user so an issue can be traced to an account. */
export function setSentryUser(userId: string | null): void {
  if (!DSN) return
  Sentry.setUser(userId ? { id: userId } : null)
}

export { Sentry }

/**
 * A page that crashed while rendering. The router's error screen catches these,
 * so they never reach the global handler: report them from there. Route
 * responses (a 404) are not faults and are left out.
 */
export function reportRouteError(error: unknown): void {
  if (!(error instanceof Error)) return
  Sentry.captureException(error, { tags: { source: 'route-error' } })
}
