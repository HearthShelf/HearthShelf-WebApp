import { useEffect, useState, type CSSProperties, type ReactNode } from 'react'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { buildDuplicateIndex } from '@hearthshelf/core'
import { getMe, type AbsTarget } from '@/api/absLibrary'
import { HostedError } from '@/api/absHosted'
import {
  cleanUpDuplicates,
  getLibraryDuplicateGroups,
  type CleanupResult,
} from '@/api/absDuplicates'
import {
  getHsDuplicates,
  hsDuplicateKeys,
  runHsDuplicateCleanup,
  type HsCleanupResult,
  type HsDuplicateGroup,
} from '@/api/hsDuplicates'
import { learnDuplicates, useDuplicateIndex } from '@/lib/duplicates'
import { Icon } from '@/components/common/Icon'

const textMuted: CSSProperties = { fontSize: 14, color: 'var(--text-muted)' }

function refreshAfterCleanup(qc: QueryClient, serverId: string) {
  void qc.invalidateQueries({ queryKey: hsDuplicateKeys.duplicates(serverId) })
  void qc.invalidateQueries({ queryKey: ['abs-duplicate-groups', serverId] })
  void qc.invalidateQueries({ queryKey: ['abs-duplicates', serverId] })
  void qc.invalidateQueries({ queryKey: ['library-all-items', serverId] })
  void qc.invalidateQueries({ queryKey: ['abs-media-progress', serverId] })
  void qc.invalidateQueries({ queryKey: ['abs-items-in-progress', serverId] })
}

/**
 * Notice for books the server recorded twice (one folder, two entries), with a
 * "Clean up" button. Listeners already see one copy.
 *
 * On a HearthShelf box the cleanup runs on the box with its service account, so
 * it works for admins and for users an admin allowed to clean up duplicates,
 * with no ABS Delete permission needed. A box without that route falls back to
 * the old client-side cleanup (admins only, and the admin's own account needs
 * Delete). Files on disk are never touched either way.
 *
 * `libraryIds` enables that fallback; leave it out where only the box path
 * makes sense (the Library page notice for granted non-admins).
 */
export function DuplicateEntriesCard({
  target,
  libraryIds,
  style,
}: {
  target: AbsTarget
  libraryIds?: string[]
  style?: CSSProperties
}) {
  const { data: hs, isLoading } = useQuery({
    queryKey: hsDuplicateKeys.duplicates(target.serverId),
    queryFn: () => getHsDuplicates(target),
    staleTime: 60 * 1000,
    retry: false,
  })
  const cardStyle: CSSProperties = { marginTop: 'var(--s5)', ...style }

  if (isLoading) return null
  if (hs === null || hs === undefined) {
    // No box route (or it could not be reached): the client-side path, if offered.
    return libraryIds ? (
      <LegacyDuplicateCard target={target} libraryIds={libraryIds} style={cardStyle} />
    ) : null
  }
  if (!hs.canCleanUp) return null
  if (!hs.available) {
    return <NoServiceAccountCard target={target} libraryIds={libraryIds} style={cardStyle} />
  }
  return <ServerDuplicateCard target={target} groups={hs.groups} style={cardStyle} />
}

function CardTitle() {
  return (
    <h3 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <Icon name="content_copy" style={{ color: 'var(--accent)' }} />
      Duplicate entries found
    </h3>
  )
}

function BookList({ titles }: { titles: string[] }) {
  return (
    <ul style={{ fontSize: 14, margin: '0 0 12px', paddingLeft: 18 }}>
      {titles.slice(0, 8).map((t, i) => (
        <li key={i}>{t || 'Untitled'}</li>
      ))}
      {titles.length > 8 && <li>and {titles.length - 8} more</li>}
    </ul>
  )
}

function Summary({ books, extra }: { books: number; extra: number }) {
  return (
    <p style={{ ...textMuted, margin: '6px 0 12px' }}>
      Your server listed {books === 1 ? 'one book' : `${books} books`} twice ({extra} extra{' '}
      {extra === 1 ? 'entry' : 'entries'}). Listeners already see each book once. Cleaning up moves
      everyone&apos;s place to the copy that stays, then removes the extra entries. Your audio files
      are not touched.
    </p>
  )
}

function keptReason(reason: string): string {
  if (reason === 'other-listener-progress') {
    return "a listener's place couldn't be moved to the copy that stays yet"
  }
  if (reason === 'library-mismatch') return "it's in a different library than the copy that stays"
  return reason
}

function cleanupErrorText(err: unknown): string {
  if (err instanceof HostedError) {
    if (err.status === 403) return "You're no longer allowed to clean up duplicates on this server."
    if (err.code === 'no_service_account') {
      return "Cleaning up needs HearthShelf's service account, and this server doesn't have one set up."
    }
  }
  return 'Could not finish cleaning up. Nothing was lost - try again.'
}

/** The box does the work: every listener's place is moved, the service account deletes. */
function ServerDuplicateCard({
  target,
  groups,
  style,
}: {
  target: AbsTarget
  groups: HsDuplicateGroup[]
  style: CSSProperties
}) {
  const qc = useQueryClient()
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<HsCleanupResult | null>(null)
  const [error, setError] = useState<string | null>(null)

  // What the box found also hides the extra copies in this app straight away.
  useEffect(() => {
    const index: Record<string, string> = {}
    for (const g of groups) for (const d of g.duplicates) index[d.id] = g.keeper.id
    if (Object.keys(index).length) learnDuplicates(target.serverId, index)
  }, [groups, target.serverId])

  if (groups.length === 0 && !result) return null
  const extra = groups.reduce((n, g) => n + g.duplicates.length, 0)

  const cleanUp = async () => {
    setBusy(true)
    setError(null)
    try {
      setResult(await runHsDuplicateCleanup(target))
      refreshAfterCleanup(qc, target.serverId)
    } catch (err) {
      setError(cleanupErrorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="cfg-card" style={style}>
      <CardTitle />
      {groups.length > 0 && (
        <>
          <Summary books={groups.length} extra={extra} />
          <BookList titles={groups.map((g) => g.keeper.title)} />
          <button className="btn-sm btn-accent" disabled={busy} onClick={() => void cleanUp()}>
            <Icon name={busy ? 'hourglass_empty' : 'auto_fix_high'} />
            {busy ? 'Cleaning up...' : 'Clean up'}
          </button>
        </>
      )}
      {result && (
        <div style={{ fontSize: 14, marginTop: 12 }}>
          {result.removed > 0 && (
            <p>
              Removed {result.removed} extra {result.removed === 1 ? 'entry' : 'entries'}
              {result.movedPlaces > 0 &&
                ` and moved ${result.movedPlaces} listener place${result.movedPlaces === 1 ? '' : 's'} to the copy that stays`}
              . Your books and files are untouched.
            </p>
          )}
          {result.kept.length > 0 && (
            <div style={textMuted}>
              <p>Kept {result.kept.length} for now:</p>
              <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                {result.kept.map((k) => (
                  <li key={k.id}>
                    {k.title || 'Untitled'}: {keptReason(k.reason)}.
                  </li>
                ))}
              </ul>
            </div>
          )}
          {result.failed.length > 0 && (
            <div style={{ ...textMuted, marginTop: 8 }}>
              <p>{result.failed.length} could not be removed:</p>
              <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                {result.failed.map((f) => (
                  <li key={f.id}>
                    {f.title || 'Untitled'}: {f.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {result.removed === 0 && result.kept.length === 0 && result.failed.length === 0 && (
            <p>Nothing left to clean up.</p>
          )}
        </div>
      )}
      {error && <p style={{ fontSize: 14, color: 'var(--destructive)', marginTop: 12 }}>{error}</p>}
    </div>
  )
}

/**
 * The box knows the caller may clean up, but has no service account to do it
 * with. Admins still get the client-side cleanup (needs their own Delete);
 * anyone else only hears why it can't run, and only when duplicates are known.
 */
function NoServiceAccountCard({
  target,
  libraryIds,
  style,
}: {
  target: AbsTarget
  libraryIds?: string[]
  style: CSSProperties
}) {
  const known = useDuplicateIndex(target.serverId)
  const note = (
    <p style={textMuted}>
      Cleaning up without the Delete permission needs HearthShelf&apos;s service account, and this
      server doesn&apos;t have one set up.
    </p>
  )
  if (libraryIds) {
    return (
      <LegacyDuplicateCard target={target} libraryIds={libraryIds} style={style} footer={note} />
    )
  }
  if (Object.keys(known).length === 0) return null
  return (
    <div className="cfg-card" style={style}>
      <CardTitle />
      <p style={{ ...textMuted, margin: '6px 0 0' }}>
        Your server listed some books twice. Cleaning them up needs HearthShelf&apos;s service
        account, which this server doesn&apos;t have set up yet. Ask your server&apos;s admin.
      </p>
    </div>
  )
}

/**
 * Older boxes: the admin's browser reads every listener's progress and deletes
 * as the admin, so it needs admin and the admin account's own Delete permission
 * (ABS checks user.canDelete even for admins and root).
 */
function LegacyDuplicateCard({
  target,
  libraryIds,
  style,
  footer,
}: {
  target: AbsTarget
  libraryIds: string[]
  style: CSSProperties
  footer?: ReactNode
}) {
  const qc = useQueryClient()
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<CleanupResult | null>(null)
  const [error, setError] = useState<string | null>(null)

  const { data: me } = useQuery({
    queryKey: ['abs-me', target.serverId],
    queryFn: () => getMe(target),
    staleTime: 10 * 60 * 1000,
  })
  const canClean = me?.type === 'admin' || me?.type === 'root'
  const canDelete = me?.permissions?.delete === true

  const { data: groups = [] } = useQuery({
    queryKey: ['abs-duplicate-groups', target.serverId, ...libraryIds],
    queryFn: async () => {
      const all: Awaited<ReturnType<typeof getLibraryDuplicateGroups>> = []
      for (const id of libraryIds) all.push(...(await getLibraryDuplicateGroups(target, id)))
      learnDuplicates(target.serverId, buildDuplicateIndex(all))
      return all
    },
    enabled: canClean && libraryIds.length > 0,
    staleTime: 60 * 1000,
  })

  if (!canClean || (groups.length === 0 && !result)) return null
  const extra = groups.reduce((n, g) => n + g.duplicates.length, 0)

  const cleanUp = async () => {
    setBusy(true)
    setError(null)
    try {
      setResult(await cleanUpDuplicates(target, groups))
      refreshAfterCleanup(qc, target.serverId)
    } catch {
      setError('Could not finish cleaning up. Nothing was lost - try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="cfg-card" style={style}>
      <CardTitle />
      {groups.length > 0 && (
        <>
          <Summary books={groups.length} extra={extra} />
          <BookList titles={groups.map((g) => g.keeper.title || g.keeper.path || '')} />
          {canDelete ? (
            <button className="btn-sm btn-accent" disabled={busy} onClick={() => void cleanUp()}>
              <Icon name={busy ? 'hourglass_empty' : 'auto_fix_high'} />
              {busy ? 'Cleaning up...' : 'Clean up'}
            </button>
          ) : (
            <p style={textMuted}>
              To clean up, turn on the Delete permission for your user in the server&apos;s user
              settings. Even admins need it to remove books.
            </p>
          )}
          {footer && <div style={{ marginTop: 8 }}>{footer}</div>}
        </>
      )}
      {result && (
        <div style={{ fontSize: 14, marginTop: 12 }}>
          {result.removed > 0 && (
            <p>
              Removed {result.removed} extra {result.removed === 1 ? 'entry' : 'entries'}. Your
              books and files are untouched.
            </p>
          )}
          {result.kept.length > 0 && (
            <p style={textMuted}>
              Kept {result.kept.length} for now: another listener&apos;s place is only saved on that
              copy. It moves over the next time they open HearthShelf. Run this again after.
            </p>
          )}
          {result.failed.length > 0 && (
            <p style={textMuted}>
              {result.failed.length} could not be removed. {[...new Set(result.failed)].join(' ')}
            </p>
          )}
          {result.removed === 0 && result.kept.length === 0 && result.failed.length === 0 && (
            <p>Nothing left to clean up.</p>
          )}
        </div>
      )}
      {error && <p style={{ fontSize: 14, color: 'var(--destructive)', marginTop: 12 }}>{error}</p>}
    </div>
  )
}
