import { useQuery } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import type { AbsTarget } from '@/api/absLibrary'
import { getReadAlong, readAlongKey } from '@/api/absReadAlong'
import { Icon } from '@/components/common/Icon'
import { LoadingSpinner } from '@/components/common/LoadingSpinner'
import { PanelHead } from '@/components/player/PanelHead'
import { ReaderPage } from '@/pages/ReaderPage'

interface ReadAlongPanelProps {
  target: AbsTarget
  itemId: string
  onClose: () => void
  /** The page was touched, including inside the book's own frame. */
  onActivity?: () => void
}

/** The player's Read along panel: the book itself when it can follow the audio,
 *  otherwise a way to open it in the reader. */
export function ReadAlongPanel({ target, itemId, onClose, onActivity }: ReadAlongPanelProps) {
  const navigate = useNavigate()
  // The same question the reader asks, so opening it does not ask again.
  const { data: timings, isPending } = useQuery({
    queryKey: readAlongKey(target.serverId, itemId),
    queryFn: () => getReadAlong(target, itemId),
    staleTime: 10 * 60 * 1000,
  })

  if (timings) {
    return (
      <div className="pp-inner pp-reader">
        <ReaderPage itemId={itemId} inline onClose={onClose} onActivity={onActivity} />
      </div>
    )
  }
  return (
    <div className="pp-inner">
      <PanelHead icon="menu_book" title="Read along" onClose={onClose} />
      {isPending ? (
        <LoadingSpinner className="py-12" label="Opening book..." />
      ) : (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            textAlign: 'center',
            gap: 14,
            padding: '48px 24px',
            color: 'var(--text-muted)',
          }}
        >
          <Icon name="auto_stories" style={{ fontSize: 42, opacity: 0.5 }} />
          <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--text)' }}>Read in browser</div>
          <div style={{ fontSize: 13, maxWidth: 280, lineHeight: 1.5 }}>
            Open this book in the in-browser reader. Jump to where the audio is from inside the
            reader.
          </div>
          <button className="btn btn-primary" onClick={() => navigate(`/reader/${itemId}`)}>
            <Icon name="menu_book" fill /> Open reader
          </button>
        </div>
      )}
    </div>
  )
}
