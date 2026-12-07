import { useNavigate } from 'react-router-dom'
import { useActiveServer } from '@/hooks/useActiveServer'
import { useActiveLibrary } from '@/hooks/useActiveLibrary'
import { useLibrarySearch } from '@/hooks/useLibrary'
import { Button } from '@/components/ui/Button'
import { LoadingSpinner } from '@/components/common/LoadingSpinner'
import { matchSharedBook } from '@hearthshelf/core'
import type { SharedBookResponse } from '@/api/controlPlane'

/**
 * "Do I have this book?" for a signed-in visitor on a shared link.
 *
 * Split out of SharePage and imported lazily, because everything in here assumes
 * a session and an active server - and SharePage is the one page that has to
 * render without either.
 *
 * HOW THE MATCH IS DONE, AND WHY IT IS A SEARCH. ownedMatch.ts warns that
 * ownership must be decided against the WHOLE library, because the bug it was
 * written to fix was comparing two catalogs' result sets for the same typed
 * query. That reasoning does not transfer here: we are asking about ONE known
 * book, not reconciling two lists, and ABS's /search absorbs the punctuation and
 * spelling differences that broke the old key comparison. So a targeted search
 * for this title is the cheap, correct probe - pulling an entire library down to
 * answer one question would be far worse on a large shelf.
 *
 * The match itself still goes through `matchSharedBook`, so the normalizers stay
 * shared with the Request button.
 *
 * ONE HONEST LIMITATION: ABS's search projection (AbsListItem) carries no ASIN,
 * so the ASIN-first precedence inside matchSharedBook cannot fire here and the
 * decision rests on normalized title+author. That is the weaker of the two
 * signals, which is exactly why a miss offers a search rather than asserting
 * "you do not own this" - a wrong "no" still leads somewhere useful.
 */
export function SharedBookActions({
  book,
  position,
}: {
  book: SharedBookResponse
  position: number | null
}) {
  const navigate = useNavigate()
  const { target } = useActiveServer()
  const { activeId } = useActiveLibrary()

  // Search on title + author: the author disambiguates the many books that share
  // a title, and ABS tolerates the extra words.
  const query = [book.title, book.author].filter(Boolean).join(' ')
  // No active server means there is no library to ask. That is a real state for
  // a signed-in account that has not linked a box yet, so it must not crash the
  // page a stranger was sent.
  const { data, isLoading } = useLibrarySearch(
    target as NonNullable<typeof target>,
    activeId ?? undefined,
    query,
    Boolean(target) && Boolean(activeId),
  )

  if (isLoading) return <LoadingSpinner />

  const hits = data ?? []
  const mine = matchSharedBook(
    { title: book.title, author: book.author, asin: book.asin },
    hits.map((h) => ({ ...h, asin: null })),
  )

  if (mine) {
    // Straight into their own copy, at the shared moment when there is one. The
    // player decides whether to honour the position or ask - a shared `t` must
    // never silently overwrite someone's own progress (docs/share-links.md).
    const to = position !== null ? `/book/${mine.id}?t=${position}` : `/book/${mine.id}`
    return (
      <div className="flex flex-col gap-3 sm:flex-row">
        <Button variant="primary" onClick={() => navigate(to)}>
          {position !== null ? 'Open at that moment' : 'Open in my library'}
        </Button>
      </div>
    )
  }

  return (
    <div className="flex flex-col items-start gap-2">
      <p className="t-muted text-[14px]">
        This doesn&rsquo;t look like it&rsquo;s in your library.
      </p>
      <div className="flex flex-col gap-3 sm:flex-row">
        <Button
          variant="primary"
          onClick={() => navigate(`/search?q=${encodeURIComponent(query)}`)}
        >
          Search my library
        </Button>
      </div>
    </div>
  )
}
