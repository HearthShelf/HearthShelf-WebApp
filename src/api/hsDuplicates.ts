/**
 * Duplicate cleanup and HearthShelf's own user permissions, served by the
 * connected box's HearthShelf backend (/hs/duplicates, /hs/permissions).
 *
 * The box does the cleanup with its service account and moves every listener's
 * place itself, so the person pressing "Clean up" needs no ABS Delete
 * permission: admins can always do it, and an admin can grant it to a plain user
 * ('cleanDuplicates'). A box without these routes answers 404; callers get
 * `null` and fall back to the client-side cleanup in absDuplicates.ts.
 */
import { HostedError, hsFetch } from './absHosted'
import type { AbsTarget } from './absLibrary'

export interface HsDuplicateGroup {
  libraryId: string
  keeper: { id: string; title: string }
  duplicates: { id: string; isMissing: boolean }[]
}

export interface HsDuplicates {
  /** False on a box with no service account: cleanup cannot run there. */
  available: boolean
  canCleanUp: boolean
  groups: HsDuplicateGroup[]
}

export interface HsCleanupEntry {
  id: string
  title: string
  reason: string
}

export interface HsCleanupResult {
  removed: number
  kept: HsCleanupEntry[]
  failed: HsCleanupEntry[]
  movedPlaces: number
  movedBookmarks: number
}

export interface HsPermissionInfo {
  label: string
  description: string
}

export interface HsPermissions {
  catalog: Record<string, HsPermissionInfo>
  /** What the signed-in user holds (admins: every entry). */
  mine: string[]
  /** Admins only: { [absUserId]: permission[] }. */
  grants?: Record<string, string[]>
}

export const hsDuplicateKeys = {
  duplicates: (serverId: string) => ['hs-duplicates', serverId] as const,
  permissions: (serverId: string) => ['hs-permissions', serverId] as const,
}

function isMissingRoute(err: unknown): boolean {
  return err instanceof HostedError && (err.status === 404 || err.status === 405)
}

/**
 * The box's view of duplicate books, or null when the box has no such route
 * (an older HearthShelf, or plain AudiobookShelf answering with its own page).
 */
export async function getHsDuplicates(t: AbsTarget, fresh = false): Promise<HsDuplicates | null> {
  try {
    const data = await hsFetch<Partial<HsDuplicates>>(t, `/hs/duplicates${fresh ? '?fresh=1' : ''}`)
    if (typeof data.available !== 'boolean') return null
    return {
      available: data.available,
      canCleanUp: Boolean(data.canCleanUp),
      groups: Array.isArray(data.groups) ? data.groups : [],
    }
  } catch (err) {
    if (isMissingRoute(err)) return null
    throw err
  }
}

/** Run the cleanup on the box. Throws HostedError (403 forbidden, 503 no_service_account). */
export async function runHsDuplicateCleanup(t: AbsTarget): Promise<HsCleanupResult> {
  const data = await hsFetch<Partial<HsCleanupResult>>(t, '/hs/duplicates/cleanup', {
    method: 'POST',
  })
  return {
    removed: data.removed ?? 0,
    kept: data.kept ?? [],
    failed: data.failed ?? [],
    movedPlaces: data.movedPlaces ?? 0,
    movedBookmarks: data.movedBookmarks ?? 0,
  }
}

/** HearthShelf permissions, or null when the box has no such route. */
export async function getHsPermissions(t: AbsTarget): Promise<HsPermissions | null> {
  try {
    const data = await hsFetch<Partial<HsPermissions>>(t, '/hs/permissions')
    if (!data.catalog || typeof data.catalog !== 'object') return null
    return { catalog: data.catalog, mine: data.mine ?? [], grants: data.grants }
  } catch (err) {
    if (isMissingRoute(err)) return null
    throw err
  }
}

/** Admins only. Returns the user's permissions after the change. */
export async function setHsPermission(
  t: AbsTarget,
  userId: string,
  permission: string,
  granted: boolean,
): Promise<string[]> {
  const data = await hsFetch<{ userId: string; permissions?: string[] }>(
    t,
    `/hs/permissions/${encodeURIComponent(userId)}`,
    { method: 'PUT', body: JSON.stringify({ permission, granted }) },
  )
  return data.permissions ?? []
}
