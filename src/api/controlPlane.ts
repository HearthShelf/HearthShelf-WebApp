/**
 * Client for the HearthShelf control plane (the CF Worker).
 *
 * Every call carries the Clerk session token as a bearer (see authToken.ts).
 * The control plane answers "which servers am I linked to?", mints short-lived
 * grants for a chosen server, links a server via a pairing code, and unlinks.
 */
import { CONTROL_PLANE_URL } from '@/lib/config'
import { getAuthToken } from '@/lib/authToken'
import type { LinkedServer } from '@/types/server'
import type { HSContactLink, HSContactSettings } from '@hearthshelf/core'

export class ApiError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

/**
 * Thrown when we held a token but the control plane rejected it (401) - i.e. the
 * session expired or was revoked mid-use. Distinct from "never signed in" so the
 * UI can react with a sign-out + message rather than a generic error toast.
 */
export class SessionExpiredError extends ApiError {
  constructor() {
    super(401, 'Your session expired - please sign in again')
  }
}

// The API layer must not import Clerk directly; the app registers what to do
// when a session expires (sign the user out + send them to /sign-in).
let onSessionExpired: (() => void) | null = null
export function setSessionExpiredHandler(fn: () => void): void {
  onSessionExpired = fn
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const token = await getAuthToken()
  const headers = new Headers(init?.headers)
  headers.set('Content-Type', 'application/json')
  if (token) headers.set('Authorization', `Bearer ${token}`)

  const res = await fetch(`${CONTROL_PLANE_URL}${path}`, { ...init, headers })
  if (!res.ok) {
    // A 401 while we DID present a token means the session is no longer valid.
    if (res.status === 401 && token) {
      onSessionExpired?.()
      throw new SessionExpiredError()
    }
    let detail = res.statusText
    try {
      const body = (await res.json()) as { error?: string; detail?: string }
      detail = body.detail || body.error || detail
    } catch {
      // non-JSON error body; keep statusText
    }
    throw new ApiError(res.status, detail)
  }
  return res.json() as Promise<T>
}

interface ServersResponse {
  servers: Array<{
    id: string
    name: string
    url: string
    role: 'admin' | 'user'
    is_default?: boolean
  }>
}

/** List the servers the signed-in user has linked. */
export async function fetchLinkedServers(): Promise<LinkedServer[]> {
  const data = await request<ServersResponse>('/servers')
  // The control plane doesn't track live reachability; the per-server view
  // probes the server directly. Mark unknown until then.
  return data.servers.map((s) => ({
    id: s.id,
    name: s.name,
    url: s.url,
    role: s.role,
    status: 'unknown' as const,
    ...(s.is_default ? { isDefault: true } : {}),
  }))
}

/** Set this server as the user's default (a fresh device auto-connects here). */
export async function setDefaultServer(serverId: string): Promise<void> {
  await request(`/servers/${encodeURIComponent(serverId)}/default`, { method: 'POST' })
}

/** Clear the user's default server (fresh devices return to the picker). */
export async function clearDefaultServer(serverId: string): Promise<void> {
  await request(`/servers/${encodeURIComponent(serverId)}/default`, { method: 'DELETE' })
}

export type UpdateSeverity = 'info' | 'recommended' | 'security' | 'critical'

export interface LatestRelease {
  version: string
  severity: UpdateSeverity
  notes_url: string | null
  published_at: number | null
  /** A box below this version is treated as force-update (sticky prompt). */
  min_supported: string | null
}

/**
 * The newest HearthShelf release the control plane knows about (cached from
 * GitHub Releases). Public - no auth - so it works even before sign-in and from
 * the marketing site. Returns null when the cache is empty (no releases yet).
 */
export async function getLatestRelease(): Promise<LatestRelease | null> {
  const res = await fetch(`${CONTROL_PLANE_URL}/releases/latest`)
  if (!res.ok) return null
  const data = (await res.json()) as { release: LatestRelease | null }
  return data.release
}

export type Plan = 'free' | 'pro'

/** The signed-in user's plan/entitlement (D1 is the sole source of truth). */
export async function fetchMyPlan(): Promise<Plan> {
  const data = await request<{ plan: Plan }>('/me/plan')
  return data.plan
}

interface GrantResponse {
  grant: string
  server: { id: string; url: string }
  expires_in: number
}

/** Mint a short-lived grant for one server (redeemed against the HS server). */
export async function mintGrant(serverId: string): Promise<GrantResponse> {
  return request<GrantResponse>(`/servers/${encodeURIComponent(serverId)}/grant`, {
    method: 'POST',
  })
}

export interface ServerStatusResponse {
  status: 'online' | 'offline'
  /** False when the stored public URL can never be reached from a browser. */
  reachable: boolean
  /** Why the URL is unreachable (when reachable === false). */
  reason?: string
  http_status?: number
  detail?: string
}

/** Live reachability of one linked server (control plane probes its health). */
export async function fetchServerStatus(serverId: string): Promise<ServerStatusResponse> {
  return request<ServerStatusResponse>(`/servers/${encodeURIComponent(serverId)}/status`)
}

interface RedeemResponse {
  ok: boolean
  server: { id: string; url: string; name: string | null }
}

/** Link a server to the signed-in user by redeeming a pairing code. */
export async function redeemPairingCode(
  code: string,
  displayName?: string,
): Promise<RedeemResponse> {
  return request<RedeemResponse>('/pairing/redeem', {
    method: 'POST',
    body: JSON.stringify({ code, display_name: displayName }),
  })
}

/** Unlink a server from the signed-in user. */
export async function unlinkServer(serverId: string): Promise<void> {
  await request(`/servers/${encodeURIComponent(serverId)}`, { method: 'DELETE' })
}

/**
 * Permanently delete the signed-in user's HearthShelf account: every linked
 * server, plan/entitlement, remembered device, and crash report, followed by
 * the Clerk identity itself. Irreversible. On success the Clerk session is no
 * longer valid - callers should sign out and redirect immediately.
 *
 * If the control plane purged our data but the Clerk identity delete failed,
 * this throws an ApiError(500) whose message is still user-facing ("your data
 * was deleted, but...") - the caller should surface it rather than retry
 * blindly, since retrying re-runs an already-empty purge.
 */
export async function deleteMyAccount(): Promise<void> {
  await request('/account/delete', { method: 'POST' })
}

interface ResetSecretResponse {
  ok: boolean
  server_id: string
  server_secret: string
}

/**
 * Rotate this server's connection secret in place (owner-admin only). Returns the
 * new secret ONCE - the operator pastes it into the box's "recover connection"
 * field. Recovery hatch for a box that lost/desynced its stored secret; links,
 * invites, and certs survive (unlike deregister + re-pair).
 */
export async function resetServerSecret(serverId: string): Promise<ResetSecretResponse> {
  return request<ResetSecretResponse>(`/servers/${encodeURIComponent(serverId)}/reset-secret`, {
    method: 'POST',
  })
}

interface InviteResponse {
  ok: boolean
  email: string
  role: 'admin' | 'user'
}

// --- platform admin -------------------------------------------------------
//
// The control plane gates all of these to the platform_admins D1 table (the same
// roster that gates the infra log viewer). Non-admins get ApiError(403); an
// absent/expired session is 401.

export interface AdminMe {
  clerk_user_id: string
  email: string
  role: string
}

/** Resolve whether the signed-in user is a platform admin (and their role). The
 *  control plane is the real gate; this just drives UI routing. Returns null for
 *  a signed-in user who is not an admin: every nav shell asks this on every page
 *  load, so the control plane's 403 is the normal answer for almost everyone,
 *  not a failure to toast or report. */
export async function fetchAdminMe(): Promise<AdminMe | null> {
  try {
    return await request<AdminMe>('/admin/me')
  } catch (e) {
    if (e instanceof ApiError && e.status === 403) return null
    throw e
  }
}

export interface AdminServer {
  id: string
  name: string | null
  url: string
  created_at: number
  last_seen_at: number | null
  cert: { status: string; not_after: number | null; hash: string } | null
  email_relay: { sent_this_window: number; monthly_cap: number }
}

export async function fetchAdminServers(): Promise<AdminServer[]> {
  const data = await request<{ servers: AdminServer[] }>('/admin/servers')
  return data.servers
}

export interface AdminServerDetail {
  id: string
  name: string | null
  url: string
  created_at: number
  last_seen_at: number | null
  cert: { status: string; not_after: number | null; hash: string } | null
  email_relay: { sent_this_window: number; monthly_cap: number }
}

export async function fetchAdminServer(serverId: string): Promise<AdminServerDetail> {
  return request<AdminServerDetail>(`/admin/servers/${encodeURIComponent(serverId)}`)
}

/** Hard-deregister a server (destructive, not reversible). Audited server-side. */
export async function deregisterServer(serverId: string): Promise<void> {
  await request(`/admin/servers/${encodeURIComponent(serverId)}`, { method: 'DELETE' })
}

export interface PlatformAdminEntry {
  clerk_user_id: string
  email: string | null
  role: string
  granted_by: string | null
  granted_at: number
}

export async function fetchPlatformAdmins(): Promise<PlatformAdminEntry[]> {
  const data = await request<{ admins: PlatformAdminEntry[] }>('/admin/admins')
  return data.admins
}

export async function addPlatformAdmin(input: {
  email?: string
  clerk_user_id?: string
  role?: 'admin' | 'support'
}): Promise<void> {
  await request('/admin/admins', { method: 'POST', body: JSON.stringify(input) })
}

export async function removePlatformAdmin(clerkUserId: string): Promise<void> {
  await request(`/admin/admins/${encodeURIComponent(clerkUserId)}`, { method: 'DELETE' })
}

export interface AuditEntry {
  id: string
  actor: string
  action: string
  target: string | null
  detail: string | null
  created_at: number
}

export async function fetchAuditLog(limit = 100): Promise<AuditEntry[]> {
  const data = await request<{ audit: AuditEntry[] }>(`/admin/audit?limit=${limit}`)
  return data.audit
}

/** Invite someone by email to a server (admin only). */
export async function inviteToServer(
  serverId: string,
  email: string,
  role: 'admin' | 'user' = 'user',
): Promise<InviteResponse> {
  return request<InviteResponse>(`/servers/${encodeURIComponent(serverId)}/invite`, {
    method: 'POST',
    body: JSON.stringify({ email, role }),
  })
}

/**
 * Accept an invite by its token (from the /invite?token= link). Relay-proof:
 * links the invited server to the signed-in user regardless of account email,
 * so Sign in with Apple "Hide My Email" users get connected. Returns the linked
 * server id so the caller can make it active.
 */
export async function acceptInvite(token: string): Promise<{ ok: boolean; serverId: string }> {
  return request<{ ok: boolean; serverId: string }>('/invite/accept', {
    method: 'POST',
    body: JSON.stringify({ token }),
  })
}

// --- account switcher (device-remembered accounts) -------------------------

interface RememberResponse {
  handle: string
  label: string
  has_pin: boolean
}

/** Remember the CURRENT signed-in user on this device; returns the opaque handle
 *  to store. An optional 4-digit PIN gates future switches into this account. */
export async function rememberCurrentUser(opts?: {
  pin?: string
  label?: string
  imageUrl?: string
}): Promise<RememberResponse> {
  return request<RememberResponse>('/accounts/remember', {
    method: 'POST',
    body: JSON.stringify({ pin: opts?.pin, label: opts?.label, image_url: opts?.imageUrl }),
  })
}

/**
 * Forget a remembered account on this device (server-side revoke). If the
 * handle has a PIN, it must be passed unless `confirmForgot` is set - which is
 * the "I forgot my PIN" escape hatch and skips the PIN check entirely. The
 * caller must have already shown an explicit confirmation before setting it;
 * this only removes the local handle, it never signs the account out elsewhere.
 * Throws ApiError(403, 'pin_required') on a wrong/missing PIN.
 */
export async function forgetRemembered(
  handle: string,
  opts?: { pin?: string; confirmForgot?: boolean },
): Promise<void> {
  await request(`/accounts/remembered/${encodeURIComponent(handle)}`, {
    method: 'DELETE',
    body: JSON.stringify({ pin: opts?.pin, confirm_forgot: opts?.confirmForgot }),
  })
}

interface RememberedSnapshot {
  handle: string
  label: string | null
  image_url: string | null
  has_pin: boolean
}

/** Refresh label/avatar/pin-presence for the handles the browser holds. Any
 *  handle the CP no longer knows is omitted, so the caller can prune it. */
export async function refreshRemembered(handles: string[]): Promise<RememberedSnapshot[]> {
  if (handles.length === 0) return []
  const q = encodeURIComponent(handles.join(','))
  const data = await request<{ accounts: RememberedSnapshot[] }>(
    `/accounts/remembered?handles=${q}`,
  )
  return data.accounts
}

// --- third-party app connections -------------------------------------------

/** A scope an app can request. Mirrors @hearthshelf/core's AppScope. */
export type AppScope =
  'library:read' | 'library:write' | 'progress:read' | 'progress:write' | 'admin'

export interface AppSummary {
  app_id: string
  name: string
  kind: 'instance' | 'cloud'
  family: string | null
  homepage_url: string | null
  requested_scopes: AppScope[]
  listing_status: 'unlisted' | 'pending' | 'listed'
}

export interface PendingAuthorization {
  app: AppSummary
  scopes: AppScope[]
  /** 'own_instance' = the user's own copy of a self-hosted app; 'store' = a
   *  reviewed cloud app. Informational framing for the consent screen - the
   *  actual gate is enforced by the control plane. */
  relationship: 'own_instance' | 'store'
  servers: Array<{ id: string; name: string; role: 'admin' | 'user' }>
}

export interface AppInstallationSummary {
  id: string
  app_id: string
  app_name: string
  kind: 'instance' | 'cloud'
  family: string | null
  scopes: AppScope[]
  server_ids: string[]
  created_at: number
  last_seen_at: number | null
}

/** What a pending user code is asking for. 403 = not this user's to authorize. */
export async function fetchPendingAuthorization(userCode: string): Promise<PendingAuthorization> {
  return request<PendingAuthorization>(`/apps/pending/${encodeURIComponent(userCode)}`)
}

export async function approveAuthorization(input: {
  userCode: string
  serverIds: string[]
  scopes?: AppScope[]
}): Promise<void> {
  await request('/apps/approve', {
    method: 'POST',
    body: JSON.stringify({
      user_code: input.userCode,
      server_ids: input.serverIds,
      ...(input.scopes ? { scopes: input.scopes } : {}),
    }),
  })
}

export async function denyAuthorization(userCode: string): Promise<void> {
  await request('/apps/deny', { method: 'POST', body: JSON.stringify({ user_code: userCode }) })
}

/** Connected apps. NOTE: this is the control plane's mirror - the server that
 *  holds the credential is authoritative, so a revoke can fail even though this
 *  listed the app. Never present a failed revoke as done. */
export async function fetchAppInstallations(): Promise<AppInstallationSummary[]> {
  const data = await request<{ installations: AppInstallationSummary[] }>('/apps/installations')
  return data.installations
}

/** Revoke an app everywhere. `unreachable` names servers that could NOT be told,
 *  which means the app still works there - surface it rather than hiding it. */
export async function revokeAppInstallation(
  id: string,
): Promise<{ ok: boolean; unreachable: string[] }> {
  return request<{ ok: boolean; unreachable: string[] }>(
    `/apps/installations/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
  )
}

/** Withdraw a single server from an app, leaving its other servers connected. */
export async function withdrawAppServer(id: string, serverId: string): Promise<void> {
  await request(
    `/apps/installations/${encodeURIComponent(id)}/servers/${encodeURIComponent(serverId)}`,
    { method: 'DELETE' },
  )
}

// --- AI assistant connections ------------------------------------------------

export interface AiConnectionSummary {
  id: string
  /** Self-reported by the AI client; display it as text, never trust it. */
  client_name: string | null
  created_at: number
  last_used_at: number | null
}

export async function fetchAiConnections(): Promise<AiConnectionSummary[]> {
  const data = await request<{ connections: AiConnectionSummary[] }>('/mcp/connections')
  return data.connections
}

export async function disconnectAiConnection(id: string): Promise<void> {
  await request(`/mcp/connections/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

// --- developer console ------------------------------------------------------

export async function fetchMyApps(): Promise<AppSummary[]> {
  const data = await request<{ apps: AppSummary[] }>('/apps/mine')
  return data.apps
}

/** Create an app. The secret is returned ONCE and never again - only rotatable. */
export async function createMyApp(input: {
  name: string
  kind: 'instance' | 'cloud'
  homepageUrl?: string
  scopes: AppScope[]
}): Promise<{ app: AppSummary; client_secret: string }> {
  return request<{ app: AppSummary; client_secret: string }>('/apps/mine', {
    method: 'POST',
    body: JSON.stringify({
      name: input.name,
      kind: input.kind,
      homepage_url: input.homepageUrl,
      scopes: input.scopes,
    }),
  })
}

export async function rotateMyAppSecret(appId: string): Promise<string> {
  const data = await request<{ client_secret: string }>(
    `/apps/mine/${encodeURIComponent(appId)}/secret`,
    { method: 'POST' },
  )
  return data.client_secret
}

export async function deleteMyApp(appId: string): Promise<void> {
  await request(`/apps/mine/${encodeURIComponent(appId)}`, { method: 'DELETE' })
}

/** Submit a cloud app for store review. Self-hosted instance apps are refused -
 *  each user runs their own, so there is nothing to list. */
export async function submitMyAppForReview(appId: string): Promise<void> {
  await request(`/apps/mine/${encodeURIComponent(appId)}/submit`, { method: 'POST' })
}

export async function fetchStoreApps(): Promise<AppSummary[]> {
  const data = await request<{ apps: AppSummary[] }>('/apps/store')
  return data.apps
}

// --- app store review (platform admin) --------------------------------------

/** Apps waiting on store review. Platform-admin only (403 otherwise). */
export async function fetchAppReviewQueue(): Promise<AppSummary[]> {
  const data = await request<{ apps: AppSummary[] }>('/apps/review/queue')
  return data.apps
}

/**
 * Decide a submission, or pull a listed app back out of the store.
 *
 * 'approve' lists it; 'reject' returns it to unlisted with a reason the
 * developer can see; 'unlist' removes an already-listed app from the store
 * WITHOUT breaking the connections people already granted it - the two are
 * deliberately separate, so delisting is not a mass revocation.
 */
export async function reviewApp(
  appId: string,
  action: 'approve' | 'reject' | 'unlist',
  reason?: string,
): Promise<void> {
  await request(`/apps/review/${encodeURIComponent(appId)}`, {
    method: 'POST',
    body: JSON.stringify({ action, ...(reason ? { reason } : {}) }),
  })
}

// ---------------------------------------------------------------------------
// Share links
// ---------------------------------------------------------------------------

/** The bibliographic facts a share link carries. Mirrors the control plane's
 *  public resolve response; see its docs/share-links.md. */
export interface SharedBookResponse {
  id: string
  title: string
  author: string | null
  narrator: string | null
  asin: string | null
  series: string | null
  coverUrl: string | null
  duration: number | null
  /** Seconds, or null for "the book" rather than "second 0". */
  t: number | null
  chapterTitle: string | null
  expiresAt: number | null
}

export interface CreateShareInput {
  title: string
  author?: string | null
  narrator?: string | null
  asin?: string | null
  series?: string | null
  coverUrl?: string | null
  duration?: number | null
  /** Seconds. Omit for a link to the book rather than a moment in it. */
  t?: number | null
  chapterTitle?: string | null
}

/** Create a share link. Any signed-in user may: the link carries no audio and
 *  no library listing, so it needs no privilege (unlike ABS's native share). */
export async function createShareLink(
  input: CreateShareInput,
): Promise<{ id: string; url: string; share: SharedBookResponse }> {
  return request('/share', { method: 'POST', body: JSON.stringify(input) })
}

/**
 * Resolve a share link.
 *
 * Deliberately a bare `fetch`, NOT `request`: this endpoint is public, and the
 * recipient of a shared link is usually signed out. Going through `request`
 * would attach a token when one happened to exist and, worse, fire the
 * session-expired handler on a 401 - signing someone out because they opened a
 * friend's book link.
 */
export async function resolveShareLink(id: string): Promise<SharedBookResponse | null> {
  const res = await fetch(`${CONTROL_PLANE_URL}/share/${encodeURIComponent(id)}`)
  if (res.status === 404) return null
  if (!res.ok) throw new ApiError(res.status, res.statusText)
  return (await res.json()) as SharedBookResponse
}

/** The caller's own links, newest first. */
export async function fetchMyShareLinks(): Promise<
  Array<SharedBookResponse & { createdAt: number; url: string }>
> {
  const data = await request<{
    shares: Array<SharedBookResponse & { createdAt: number; url: string }>
  }>('/share')
  return data.shares
}

/** Revoke a link you created. */
export async function deleteShareLink(id: string): Promise<void> {
  await request(`/share/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

// --- Contact links ("find me elsewhere") -----------------------------------
// One list per account, shown only on the linked servers the user switches on.
// See control-plane/migrations/0021_contact_links.sql.

/** My contact links and, per linked server, whether they show there. */
export async function fetchContactSettings(): Promise<HSContactSettings> {
  return request<HSContactSettings>('/account/contacts')
}

/** Replace my contact links. The control plane cleans them; the reply is what
 *  it kept. */
export async function saveContactLinks(links: HSContactLink[]): Promise<HSContactSettings> {
  return request<HSContactSettings>('/account/contacts', {
    method: 'PUT',
    body: JSON.stringify({ links }),
  })
}

/** Show or hide my contact links on one linked server. */
export async function setContactShare(
  serverId: string,
  shared: boolean,
): Promise<HSContactSettings> {
  return request<HSContactSettings>(`/account/contacts/servers/${encodeURIComponent(serverId)}`, {
    method: 'PUT',
    body: JSON.stringify({ shared }),
  })
}
