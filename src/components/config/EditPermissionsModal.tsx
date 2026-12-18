import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { getLibrariesAdmin, getAllTagNames, adminKeys } from '@/api/absAdmin'
import type { ABSAdminUser, ABSUserPermissions, ABSUserType } from '@/api/absAdmin'
import type { AbsTarget } from '@/api/absLibrary'
import { getHsPermissions, hsDuplicateKeys } from '@/api/hsDuplicates'
import { Icon } from '@/components/common/Icon'
import { Modal } from '@/components/common/Modal'
import {
  PERM_TOGGLES,
  USER_TYPE_OPTIONS,
  defaultPermissions,
  reseedPermissions,
} from '@hearthshelf/core'

function Toggle({
  on,
  onChange,
  label,
  description,
  disabled,
}: {
  on: boolean
  onChange: (v: boolean) => void
  label: string
  description?: string
  disabled?: boolean
}) {
  return (
    <div className="field-row">
      <div className="fr-meta">
        <div className="fr-t">{label}</div>
        {description && <div className="fr-d">{description}</div>}
      </div>
      <div
        className={'toggle' + (on ? ' on' : '')}
        role="switch"
        aria-checked={on}
        aria-disabled={disabled || undefined}
        style={disabled ? { opacity: 0.5, cursor: 'not-allowed' } : undefined}
        onClick={() => {
          if (!disabled) onChange(!on)
        }}
      >
        <i />
      </div>
    </div>
  )
}

// Simple checkbox-list multi-select for libraries / tags.
function MultiSelect({
  options,
  selected,
  onToggle,
  empty,
}: {
  options: { id: string; label: string }[]
  selected: Set<string>
  onToggle: (id: string) => void
  empty: string
}) {
  if (options.length === 0) {
    return (
      <p className="hint" style={{ margin: '4px 0' }}>
        {empty}
      </p>
    )
  }
  return (
    <div
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        gap: 8,
        maxHeight: 160,
        overflowY: 'auto',
      }}
    >
      {options.map((o) => {
        const on = selected.has(o.id)
        return (
          <button
            key={o.id}
            type="button"
            className={'pill' + (on ? ' on' : '')}
            onClick={() => onToggle(o.id)}
          >
            {on && <Icon name="check" className="ms" />}
            {o.label}
          </button>
        )
      })}
    </div>
  )
}

export interface EditPermissionsValues {
  type: ABSUserType
  isActive: boolean
  permissions: ABSUserPermissions
  /** HearthShelf permissions the admin changed: { permission: granted }. */
  hsPermissions?: Record<string, boolean>
}

interface EditPermissionsModalProps {
  target: AbsTarget
  user: ABSAdminUser
  busy?: boolean
  error?: string | null
  onSubmit: (values: EditPermissionsValues) => void
  onClose: () => void
}

export function EditPermissionsModal({
  target,
  user,
  busy,
  error,
  onSubmit,
  onClose,
}: EditPermissionsModalProps) {
  const isRoot = user.type === 'root'

  const { data: libsData } = useQuery({
    queryKey: adminKeys.libraries(target.serverId),
    queryFn: () => getLibrariesAdmin(target),
    staleTime: 5 * 60 * 1000,
  })
  const { data: tagsData } = useQuery({
    queryKey: adminKeys.tagNames(target.serverId),
    queryFn: () => getAllTagNames(target),
    staleTime: 5 * 60 * 1000,
  })

  // HearthShelf's own permissions (box-side). Null on a box without them: the
  // section is hidden.
  const { data: hsPerms } = useQuery({
    queryKey: hsDuplicateKeys.permissions(target.serverId),
    queryFn: () => getHsPermissions(target),
    staleTime: 60 * 1000,
    retry: false,
  })
  const [hsEdits, setHsEdits] = useState<Record<string, boolean>>({})
  const hsGranted = new Set(hsPerms?.grants?.[user.id] ?? [])

  const [type, setType] = useState<ABSUserType>((user.type as ABSUserType) ?? 'user')
  const [isActive, setIsActive] = useState(user.isActive)
  const [perms, setPerms] = useState<ABSUserPermissions>(
    user.permissions ?? defaultPermissions('user'),
  )

  const libOptions = useMemo(
    () => (libsData?.libraries ?? []).map((l) => ({ id: l.id, label: l.name })),
    [libsData],
  )
  const tagOptions = useMemo(
    () => (tagsData?.tags ?? []).map((t) => ({ id: t, label: t })),
    [tagsData],
  )
  const libSel = useMemo(() => new Set(perms.librariesAccessible), [perms.librariesAccessible])
  const tagSel = useMemo(() => new Set(perms.itemTagsSelected), [perms.itemTagsSelected])

  const setPerm = (key: keyof ABSUserPermissions, value: boolean) =>
    setPerms((p) => ({ ...p, [key]: value }))
  const toggleLib = (id: string) =>
    setPerms((p) => ({
      ...p,
      librariesAccessible: p.librariesAccessible.includes(id)
        ? p.librariesAccessible.filter((x) => x !== id)
        : [...p.librariesAccessible, id],
    }))
  const toggleTag = (id: string) =>
    setPerms((p) => ({
      ...p,
      itemTagsSelected: p.itemTagsSelected.includes(id)
        ? p.itemTagsSelected.filter((x) => x !== id)
        : [...p.itemTagsSelected, id],
    }))

  const submit = () => {
    const hsPermissions = Object.fromEntries(
      Object.entries(hsEdits).filter(([key, on]) => on !== hsGranted.has(key)),
    )
    onSubmit({
      type,
      isActive,
      permissions: perms,
      ...(Object.keys(hsPermissions).length ? { hsPermissions } : {}),
    })
  }

  return (
    <Modal
      title={`Edit permissions - ${user.username}`}
      onClose={onClose}
      foot={
        <>
          <div style={{ flex: 1 }} />
          <button className="btn-sm btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn-sm btn-green" disabled={busy} onClick={submit}>
            <Icon name="save" /> Save changes
          </button>
        </>
      }
    >
      {error && <p className="form-err">{error}</p>}
      {isRoot && (
        <p className="hint" style={{ marginTop: 0, color: 'var(--text-muted)' }}>
          This is a root account. Account type is locked.
        </p>
      )}

      <div className="field full">
        <label>Account type</label>
        <div className="seg seg-full seg-account-type">
          {USER_TYPE_OPTIONS.map((t) => (
            <button
              key={t.value}
              type="button"
              disabled={isRoot}
              className={type === t.value ? 'on' : ''}
              onClick={() => {
                setType(t.value)
                setPerms((p) => reseedPermissions(t.value, p))
              }}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      <Toggle label="Enabled" on={isActive} onChange={setIsActive} />

      <div className="section-head" style={{ marginTop: 18 }}>
        <Icon name="key" />
        <h2>Permissions</h2>
      </div>

      {PERM_TOGGLES.map((t) => (
        <Toggle
          key={t.key}
          label={t.label}
          on={!!perms[t.key]}
          onChange={(v) => setPerm(t.key, v)}
        />
      ))}

      {hsPerms && Object.keys(hsPerms.catalog).length > 0 && (
        <>
          <div className="section-head" style={{ marginTop: 18 }}>
            <Icon name="local_fire_department" />
            <h2>HearthShelf</h2>
          </div>
          {(isRoot || type === 'admin') && (
            <p className="hint" style={{ marginTop: 0, color: 'var(--text-muted)' }}>
              Admins can always do these.
            </p>
          )}
          {Object.entries(hsPerms.catalog).map(([key, info]) => {
            const admin = isRoot || type === 'admin'
            return (
              <Toggle
                key={key}
                label={info.label}
                description={info.description}
                disabled={admin}
                on={admin || (hsEdits[key] ?? hsGranted.has(key))}
                onChange={(v) => setHsEdits((e) => ({ ...e, [key]: v }))}
              />
            )
          })}
        </>
      )}

      {!perms.accessAllLibraries && (
        <div className="field full" style={{ marginTop: 14 }}>
          <label>Accessible libraries</label>
          <MultiSelect
            options={libOptions}
            selected={libSel}
            onToggle={toggleLib}
            empty="No libraries found."
          />
        </div>
      )}

      {!perms.accessAllTags && (
        <div className="field full" style={{ marginTop: 14 }}>
          <label>Accessible tags</label>
          <MultiSelect
            options={tagOptions}
            selected={tagSel}
            onToggle={toggleTag}
            empty="No tags in the library yet."
          />
          {perms.itemTagsSelected.length === 0 &&
            !(perms as { selectedTagsNotAccessible?: boolean }).selectedTagsNotAccessible && (
              <p className="hint" style={{ color: 'var(--warn, #c98a3a)', marginTop: 6 }}>
                With no tags picked, this user will not see any books. Pick at least one tag, or
                turn on access to all tags.
              </p>
            )}
        </div>
      )}
    </Modal>
  )
}
