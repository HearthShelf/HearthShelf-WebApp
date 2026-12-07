import { useEffect, useMemo, useState } from 'react'
import { Link, useParams, useSearchParams } from 'react-router-dom'
import { resolveShareLink, type SharedBookResponse } from '@/api/controlPlane'
import { useAuth } from '@/auth/useAuth'
import { Button } from '@/components/ui/Button'
import { LoadingSpinner } from '@/components/common/LoadingSpinner'
import {
  formatSharePosition,
  formatTimestamp,
  normalizeShareId,
  parseSharePosition,
} from '@hearthshelf/core'

/**
 * A shared book: `/share/<id>?t=<seconds>`.
 *
 * THE ONLY PAGE IN THIS APP THAT RENDERS FOR A SIGNED-OUT VISITOR, and that is
 * the entire point. The recipient of a shared book link is usually a stranger -
 * often someone who has never heard of HearthShelf - so this page must stand on
 * its own: what the book is, who wrote and read it, and where to get it.
 *
 * It therefore must NOT call anything that assumes a session or an active
 * server. `resolveShareLink` is a bare fetch against the public control-plane
 * endpoint for exactly that reason (see its comment: going through the
 * authenticated client would sign a visitor out on a 401).
 *
 * Three outcomes, in order of how good they are:
 *   1. Signed in and the book is in their library -> open their own copy.
 *   2. Signed in, not in the library            -> search, which offers Request.
 *   3. Signed out                               -> the book, and what this is.
 *
 * Deciding (1) needs the visitor's library, which only the signed-in half of the
 * app can read, so the match is done by <SharedBookActions>, loaded lazily and
 * only when there is a session. Keeping it out of this component is what lets
 * the page render at all with no server attached.
 */
export function SharePage() {
  const params = useParams<{ id: string }>()
  const [search] = useSearchParams()
  const { isLoaded, isSignedIn } = useAuth()

  const id = normalizeShareId(params.id)
  // The link's own position wins over the one baked into the row: a sharer may
  // have hand-edited `?t=` after the fact, and the URL is the more specific
  // statement of intent.
  const urlPosition = parseSharePosition(search.toString())

  const [state, setState] = useState<
    | { kind: 'loading' }
    | { kind: 'missing' }
    | { kind: 'error' }
    | { kind: 'ok'; book: SharedBookResponse }
  >({ kind: 'loading' })

  useEffect(() => {
    if (!id) {
      setState({ kind: 'missing' })
      return
    }
    let alive = true
    resolveShareLink(id)
      .then((book) => {
        if (!alive) return
        setState(book ? { kind: 'ok', book } : { kind: 'missing' })
      })
      .catch(() => alive && setState({ kind: 'error' }))
    return () => {
      alive = false
    }
  }, [id])

  const position = useMemo(() => {
    if (state.kind !== 'ok') return null
    return urlPosition ?? state.book.t ?? null
  }, [state, urlPosition])

  if (state.kind === 'loading') {
    return (
      <Centered>
        <LoadingSpinner />
      </Centered>
    )
  }

  if (state.kind === 'missing' || state.kind === 'error') {
    // Unknown and expired are deliberately the same message: the control plane
    // does not distinguish them either, so claiming "expired" could be a lie.
    return (
      <Centered>
        <h1 className="t-h1">This link isn&rsquo;t available</h1>
        <p className="t-muted mt-2 max-w-sm text-[14px]">
          {state.kind === 'error'
            ? 'Something went wrong opening this link. Try again in a moment.'
            : 'The link may have been mistyped, or taken back by whoever sent it.'}
        </p>
        <Link to="/" className="mt-6 inline-block">
          <Button variant="primary">Go to HearthShelf</Button>
        </Link>
      </Centered>
    )
  }

  const { book } = state
  const byline = [
    book.author && `by ${book.author}`,
    book.narrator && `narrated by ${book.narrator}`,
  ]
    .filter(Boolean)
    .join(', ')

  return (
    <div className="mx-auto flex max-w-2xl flex-col items-center px-4 py-10 sm:py-16">
      <p className="t-muted text-[13px] uppercase tracking-wide">Someone shared a book with you</p>

      <div className="mt-6 flex flex-col items-center gap-6 sm:flex-row sm:items-start">
        {/* A URL, never bytes we proxied. If it points at a private box it just
            fails to load, so onError falls back rather than showing a broken
            image icon. */}
        {book.coverUrl ? (
          <img
            src={book.coverUrl}
            alt=""
            className="h-56 w-40 flex-none rounded-lg border border-border object-cover shadow-lg"
            onError={(e) => {
              e.currentTarget.style.display = 'none'
            }}
          />
        ) : (
          <div className="flex h-56 w-40 flex-none items-center justify-center rounded-lg border border-border bg-card">
            <span className="t-muted text-[32px]">{book.title.slice(0, 1).toUpperCase()}</span>
          </div>
        )}

        <div className="min-w-0 text-center sm:text-left">
          <h1 className="t-h1 break-words">{book.title}</h1>
          {byline && <p className="t-muted mt-1 text-[15px]">{byline}</p>}
          {book.series && <p className="t-muted mt-1 text-[14px]">{book.series}</p>}

          {position !== null && (
            <p className="mt-4 rounded-md border border-border bg-card px-3 py-2 text-[14px]">
              Starts at <span className="font-mono">{formatSharePosition(book, position)}</span>
              {book.duration ? (
                <span className="t-muted"> of {formatTimestamp(book.duration)}</span>
              ) : null}
            </p>
          )}

          <div className="mt-6">
            {!isLoaded ? (
              <LoadingSpinner />
            ) : isSignedIn ? (
              <SignedInActions book={book} position={position} />
            ) : (
              <SignedOutActions book={book} />
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div className="mx-auto flex min-h-[60vh] max-w-lg flex-col items-center justify-center px-4 text-center">
      {children}
    </div>
  )
}

/**
 * What a stranger sees. No library, no account - so the honest offer is "find
 * this book", plus a plain description of what HearthShelf is. HearthShelf hosts
 * no content, so there is nothing to offer but a way to look the book up.
 */
function SignedOutActions({ book }: { book: SharedBookResponse }) {
  // Prefer the ASIN when the sharer's metadata carried one: it goes straight to
  // the right edition rather than a search guess.
  const lookup = book.asin
    ? `https://www.audible.com/pd/${encodeURIComponent(book.asin)}`
    : `https://www.audible.com/search?keywords=${encodeURIComponent(
        [book.title, book.author].filter(Boolean).join(' '),
      )}`
  return (
    <div className="flex flex-col gap-3 sm:flex-row">
      <a href={lookup} target="_blank" rel="noreferrer noopener">
        <Button variant="primary">Find this audiobook</Button>
      </a>
      <Link to="/sign-in">
        <Button variant="ghost">I have HearthShelf</Button>
      </Link>
    </div>
  )
}

/**
 * What a HearthShelf listener sees. The real work - does THIS library have the
 * book? - lives in SharedBookActions, which needs the signed-in app's hooks.
 * Lazily imported so the signed-out page never pays for it and never evaluates
 * a module that assumes a server.
 */
function SignedInActions({
  book,
  position,
}: {
  book: SharedBookResponse
  position: number | null
}) {
  const [Mod, setMod] = useState<null | {
    SharedBookActions: React.ComponentType<{ book: SharedBookResponse; position: number | null }>
  }>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let alive = true
    import('@/components/share/SharedBookActions')
      .then((m) => alive && setMod(m))
      .catch(() => alive && setFailed(true))
    return () => {
      alive = false
    }
  }, [])

  if (failed) {
    return (
      <Link to="/search">
        <Button variant="primary">Look for it in my library</Button>
      </Link>
    )
  }
  if (!Mod) return <LoadingSpinner />
  return <Mod.SharedBookActions book={book} position={position} />
}
