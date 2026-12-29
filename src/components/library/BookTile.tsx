import { useNavigate } from 'react-router-dom'
import type { AbsLibraryItem } from '@/api/absLibrary'
import { Cover, tintFor } from '@/components/shared/Cover'
import { useReadAlongBooks } from '@/hooks/useReadAlongBooks'
import { READ_ALONG_GOLD } from '@hearthshelf/core'
import { Icon } from '@/components/common/Icon'
import { AvatarStack } from '@/components/common/AvatarStack'
import { useMediaUI } from '@/components/shared/MediaUIContext'
import { useReadersOf, useReadersTarget } from '@/components/shared/ReadersContext'
import { usePromptedMarkFinished } from '@/hooks/useMarkFinished'
import { useIsMobile } from '@/hooks/useMediaQuery'

interface BookTileProps {
  item: AbsLibraryItem
  fs?: number
  progress?: number
  finished?: boolean
  compact?: boolean
  selected?: boolean
  anySelected?: boolean
  onToggleSelect?: () => void
  // When the parent can resolve the author to an ID, the name becomes a link
  // to the author page. Falls back to plain text otherwise.
  authorId?: string
  // Surface a confirmation toast (e.g. after marking finished).
  onToast?: (msg: string) => void
}

// Library/shelf tile: cover with hover-reveal actions, title, author, and a
// progress bar when the book is in progress. Supports compact sizing and a
// multi-select checkbox.
export function BookTile({
  item,
  fs = 15,
  progress = 0,
  finished,
  compact,
  selected,
  anySelected,
  onToggleSelect,
  authorId,
  onToast,
}: BookTileProps) {
  const navigate = useNavigate()
  const ui = useMediaUI()
  const readers = useReadersOf(item.id)
  const readersTarget = useReadersTarget()
  const { markFinishedPrompted } = usePromptedMarkFinished()
  // Touch UIs can't hover, so the reveal-on-hover action buttons are dropped -
  // tapping the tile opens the book detail page instead.
  const isMobile = useIsMobile()
  const { title, authorName } = item.media.metadata
  const hasEbook = !!item.media.ebookFormat
  const ebookOnly = hasEbook && item.media.numAudioFiles === 0
  const followsAudio = useReadAlongBooks().has(item.id)
  const open = () => ui.openItem(item.id)
  const authorHref = authorId ? (ui.authorHref?.(authorId) ?? `/author/${authorId}`) : null
  const stop = (fn: () => void) => (e: React.MouseEvent) => {
    e.stopPropagation()
    fn()
  }

  // In selection mode the whole tile toggles selection instead of opening.
  const onClick = () => {
    if (anySelected && onToggleSelect) onToggleSelect()
    else open()
  }

  return (
    // Not a <button>: the tile contains its own play / mark-finished buttons,
    // and nesting buttons is invalid. role + tabIndex + key handling give the
    // same keyboard and screen-reader behaviour without the nesting.
    <div
      className={'book fade-in' + (compact ? ' compact' : '') + (selected ? ' sel' : '')}
      data-cv={tintFor(item.id)}
      role="button"
      tabIndex={0}
      aria-label={title ?? 'Untitled'}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onClick()
        }
      }}
    >
      <Cover
        itemId={item.id}
        title={title ?? 'Untitled'}
        author={authorName || undefined}
        fs={fs}
        finished={finished}
        overlay={
          <>
            {hasEbook && !anySelected && (
              <button
                className={'cv-fmt' + (ebookOnly ? ' solo' : '')}
                title={
                  ebookOnly
                    ? 'Read - ebook'
                    : followsAudio
                      ? 'Audiobook + ebook that follows the audio'
                      : 'Audiobook + ebook'
                }
                style={followsAudio ? { color: READ_ALONG_GOLD } : undefined}
                onClick={stop(open)}
              >
                <Icon name={ebookOnly ? 'menu_book' : 'auto_stories'} fill />
                {ebookOnly ? 'Read' : null}
              </button>
            )}
            {onToggleSelect && (
              <button
                className={'b-check' + (selected ? ' on' : '')}
                onClick={stop(onToggleSelect)}
                title={selected ? 'Deselect' : 'Select'}
              >
                <Icon name="check" fill style={{ opacity: selected ? 1 : 0 }} />
              </button>
            )}
            {compact && readers.length > 0 && (
              <div className="cv-readers">
                <AvatarStack
                  users={readers}
                  target={readersTarget}
                  max={3}
                  size={18}
                  ring="rgba(8,6,4,0.55)"
                />
              </div>
            )}
            {!anySelected && !isMobile && (
              <div className="hover-actions">
                <button
                  className="ha-play"
                  title={ebookOnly ? 'Read' : 'Play'}
                  onClick={stop(() => (ebookOnly ? open() : ui.playItem(item.id)))}
                >
                  <Icon name={ebookOnly ? 'menu_book' : 'play_arrow'} fill />
                </button>
                <button
                  className="ha-btn"
                  title={finished ? 'Mark not finished' : 'Mark finished'}
                  onClick={stop(() => {
                    void markFinishedPrompted([item.id], !finished).then((ok) => {
                      if (ok) onToast?.(finished ? 'Marked not finished' : 'Marked finished')
                    })
                  })}
                >
                  <Icon name="check" fill={finished} />
                </button>
              </div>
            )}
          </>
        }
      />
      <div className="b-meta">
        <div className="b-title">{title ?? 'Untitled'}</div>
        {authorHref ? (
          <div className="b-author b-author-link" onClick={stop(() => navigate(authorHref))}>
            {authorName || 'Unknown author'}
          </div>
        ) : (
          <div className="b-author">{authorName || 'Unknown author'}</div>
        )}
        {progress > 0 && !finished && (
          <div className="b-prog">
            <i style={{ width: Math.min(100, progress * 100) + '%' }} />
          </div>
        )}
        {!compact && readers.length > 0 && (
          <div className="b-readers">
            <AvatarStack users={readers} target={readersTarget} max={4} size={21} />
          </div>
        )}
      </div>
    </div>
  )
}
