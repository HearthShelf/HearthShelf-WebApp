import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  CONTACT_KINDS,
  CONTACT_LABELS,
  CONTACT_PLACEHOLDERS,
  MAX_CONTACT_LINKS,
  normalizeContactLink,
  type ContactKind,
  type HSContactLink,
  type HSContactSettings,
} from '@hearthshelf/core'
import { Icon } from '@/components/common/Icon'
import { SelectField } from '@/components/common/SelectField'
import { Toggle } from '@/components/settings/controls'
import { Button } from '@/components/ui/Button'
import { ContactLinks } from '@/components/social/ContactLinks'
import { fetchContactSettings, saveContactLinks, setContactShare } from '@/api/controlPlane'
import { notify } from '@/lib/notify'

export const contactKeys = { settings: ['contactSettings'] as const }

interface Draft {
  kind: ContactKind
  value: string
  discordId: string
}

const toDraft = (l: HSContactLink): Draft => ({
  kind: l.kind,
  value: l.value,
  discordId: l.discordId ?? '',
})

const KIND_OPTIONS = CONTACT_KINDS.map((k) => ({ value: k, label: CONTACT_LABELS[k] }))

/**
 * Contact links: handles like a Discord name that other listeners can tap on
 * your profile. One list for the whole account, and a switch per server - a
 * server you haven't switched on never sees them.
 */
export function ContactLinksSettings() {
  const qc = useQueryClient()
  const { data, isLoading, error } = useQuery({
    queryKey: contactKeys.settings,
    queryFn: fetchContactSettings,
  })

  const [drafts, setDrafts] = useState<Draft[]>([])
  // Reset the editor whenever the saved list changes (first load, after a save).
  useEffect(() => {
    if (data) setDrafts(data.links.map(toDraft))
  }, [data])

  const cleaned = useMemo(
    () =>
      drafts.map((d) =>
        d.value.trim()
          ? normalizeContactLink({ kind: d.kind, value: d.value, discordId: d.discordId })
          : null,
      ),
    [drafts],
  )
  const invalid = drafts.some((d, i) => d.value.trim() && !cleaned[i])
  const dirty =
    JSON.stringify(
      drafts.filter((d) => d.value.trim()).map((d) => [d.kind, d.value, d.discordId]),
    ) !== JSON.stringify((data?.links ?? []).map((l) => [l.kind, l.value, l.discordId ?? '']))

  const save = useMutation({
    mutationFn: () => saveContactLinks(cleaned.filter((l): l is HSContactLink => Boolean(l))),
    onSuccess: (next) => {
      qc.setQueryData(contactKeys.settings, next)
      notify.success('Contact links saved')
    },
    onError: (err) => notify.error(notify.fromError(err, "Couldn't save your contact links")),
  })

  const share = useMutation({
    mutationFn: ({ serverId, shared }: { serverId: string; shared: boolean }) =>
      setContactShare(serverId, shared),
    onMutate: async ({ serverId, shared }) => {
      const prev = qc.getQueryData<HSContactSettings>(contactKeys.settings)
      if (prev) {
        qc.setQueryData<HSContactSettings>(contactKeys.settings, {
          ...prev,
          servers: prev.servers.map((s) => (s.serverId === serverId ? { ...s, shared } : s)),
        })
      }
      return { prev }
    },
    onError: (err, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(contactKeys.settings, ctx.prev)
      notify.error(notify.fromError(err, "Couldn't change that server"))
    },
    // Only the switches changed; keep the editor's unsaved text intact.
    onSuccess: (next) =>
      qc.setQueryData<HSContactSettings>(contactKeys.settings, (prev) =>
        prev ? { ...prev, servers: next.servers } : next,
      ),
  })

  const update = (i: number, patch: Partial<Draft>) =>
    setDrafts((ds) => ds.map((d, j) => (j === i ? { ...d, ...patch } : d)))

  const preview = cleaned.filter((l): l is HSContactLink => Boolean(l))

  return (
    <section>
      <div className="section-head">
        <Icon name="alternate_email" />
        <h2>Contact links</h2>
      </div>
      <p className="t-muted mb-5 text-[13px]">
        Add where people can find you, like your Discord name. Listeners on servers you turn on
        below see them on your profile and can tap to reach you.
      </p>

      {isLoading ? (
        <div className="cfg-card">
          <div className="cl-d">Loading...</div>
        </div>
      ) : error ? (
        <div className="cfg-card">
          <div className="cl-d">Couldn't load your contact links. Try again in a moment.</div>
        </div>
      ) : (
        <>
          <div className="cfg-card">
            {drafts.length === 0 && (
              <div className="cl-d" style={{ padding: 'var(--s2) 0' }}>
                No contact links yet.
              </div>
            )}
            {drafts.map((d, i) => {
              const bad = d.value.trim() !== '' && !cleaned[i]
              return (
                <div className="contact-edit-row" key={i}>
                  <div className="contact-edit-kind">
                    <SelectField
                      value={d.kind}
                      onChange={(v) => update(i, { kind: v as ContactKind })}
                      options={KIND_OPTIONS}
                      aria-label="Site"
                    />
                  </div>
                  <div className="contact-edit-fields">
                    <input
                      className={'fld' + (bad ? ' fld-bad' : '')}
                      placeholder={CONTACT_PLACEHOLDERS[d.kind]}
                      value={d.value}
                      aria-label={`${CONTACT_LABELS[d.kind]} handle`}
                      aria-invalid={bad}
                      onChange={(e) => update(i, { value: e.target.value })}
                    />
                    {d.kind === 'discord' && (
                      <input
                        className="fld"
                        inputMode="numeric"
                        placeholder="User ID (optional, lets a tap open your profile)"
                        value={d.discordId}
                        aria-label="Discord user ID"
                        onChange={(e) => update(i, { discordId: e.target.value.trim() })}
                      />
                    )}
                    {bad && (
                      <div className="contact-edit-err">
                        {d.kind === 'goodreads'
                          ? 'Paste the link to your Goodreads profile page.'
                          : d.kind === 'discord' && d.discordId && !/^\d{17,20}$/.test(d.discordId)
                            ? 'A Discord user ID is a long number, like 123456789012345678.'
                            : `That doesn't look like a ${CONTACT_LABELS[d.kind]} ${d.kind === 'email' ? 'address' : d.kind === 'website' ? 'link' : 'handle'}.`}
                      </div>
                    )}
                  </div>
                  <button
                    className="icon-btn"
                    aria-label="Remove"
                    onClick={() => setDrafts((ds) => ds.filter((_, j) => j !== i))}
                  >
                    <Icon name="close" />
                  </button>
                </div>
              )
            })}
            <div className="contact-edit-actions">
              <Button
                variant="secondary"
                disabled={drafts.length >= MAX_CONTACT_LINKS}
                onClick={() =>
                  setDrafts((ds) => [
                    ...ds,
                    {
                      kind: ds.some((d) => d.kind === 'discord') ? 'bluesky' : 'discord',
                      value: '',
                      discordId: '',
                    },
                  ])
                }
              >
                <Icon name="add" />
                Add a link
              </Button>
              <Button disabled={!dirty || invalid || save.isPending} onClick={() => save.mutate()}>
                {save.isPending ? 'Saving...' : 'Save'}
              </Button>
            </div>
            {drafts.some((d) => d.kind === 'discord') && (
              <details className="contact-help">
                <summary>Finding your Discord user ID</summary>
                <div className="cl-d">
                  Discord can't open a profile from a username, so without your user ID a tap copies
                  your name and opens Discord. To get the ID: in Discord, open Settings, then
                  Advanced, and turn on Developer Mode. Then right-click (or long-press) your name
                  and choose Copy User ID.
                </div>
              </details>
            )}
          </div>

          {preview.length > 0 && (
            <div className="cfg-card" style={{ marginTop: 'var(--s4)' }}>
              <div className="cl-t" style={{ marginBottom: 'var(--s2)' }}>
                How it looks on your profile
              </div>
              <ContactLinks links={preview} />
            </div>
          )}

          <div className="section-head" style={{ marginTop: 'var(--s6)' }}>
            <Icon name="dns" />
            <h2>Show them on</h2>
          </div>
          <p className="t-muted mb-4 text-[13px]">
            Off until you turn a server on. Turning one off hides your links there right away.
          </p>
          <div className="cfg-card">
            {(data?.servers ?? []).length === 0 ? (
              <div className="cl-d">
                Link a server first, then choose whether to show them there.
              </div>
            ) : (
              data!.servers.map((s) => (
                <div className="cfg-line" key={s.serverId}>
                  <Icon name="dns" style={{ color: 'var(--text-muted)' }} />
                  <div className="cl-meta" style={{ flex: 1 }}>
                    <div className="cl-t">{s.name}</div>
                    <div className="cl-d">
                      {s.shared ? 'Listeners here can see your links.' : 'Hidden on this server.'}
                    </div>
                  </div>
                  <Toggle
                    on={s.shared}
                    onChange={(v) => share.mutate({ serverId: s.serverId, shared: v })}
                  />
                </div>
              ))
            )}
          </div>
        </>
      )}
    </section>
  )
}
