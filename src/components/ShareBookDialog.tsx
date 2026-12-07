import { useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/ui/Button'
import { createShareLink, type CreateShareInput } from '@/api/controlPlane'
import { clampPosition, formatTimestamp, parseSharePosition, shareMessage } from '@hearthshelf/core'

/** Only what the position readout needs. Deliberately NOT ABSChapter: callers
 *  hold several chapter shapes (the editor's carries no id) and this dialog has
 *  no use for anything but the window a position falls in. */
interface ChapterWindow {
  title: string
  start: number
  end: number
}

/**
 * "Send someone this book" - and, optionally, the moment you are at.
 *
 * WHY A DIALOG RATHER THAN THE SHARE SHEET. The interesting decision (from here,
 * or from the start?) has to be made BEFORE the link exists, because the position
 * is baked into it. Firing the OS share sheet immediately would mean either
 * always or never including a position, and "always" silently tells everyone you
 * send a book to exactly how far through it you are.
 *
 * The position controls follow the convention people already know from video
 * sites: a checkbox to include it, nudge buttons, a scrubber, and a timestamp
 * you can type into. Typed input goes through `parseSharePosition`, the same
 * parser that reads `?t=` out of a link, so "1:10:10" means the same thing in
 * both places.
 *
 * The chapter name under the timestamp is there so the sharer can tell they are
 * about to drop someone into the right scene. It is DISPLAY ONLY - the link
 * carries seconds, because the recipient may hold a different edition whose
 * chapter table does not line up (see docs/share-links.md).
 */
export function ShareBookDialog({
  book,
  progressSec,
  chapters,
  onClose,
}: {
  book: {
    title: string
    author?: string | null
    narrator?: string | null
    asin?: string | null
    series?: string | null
    coverUrl?: string | null
    duration?: number | null
  }
  /** Where this listener is in the book, in seconds. Undefined or 0 means they
   *  have not started, so there is no position worth offering. */
  progressSec?: number | null
  chapters?: readonly ChapterWindow[]
  onClose: () => void
}) {
  const duration = book.duration && book.duration > 0 ? Math.floor(book.duration) : null

  // Only offer a position when there is one worth offering. A book at 0:00 has
  // nothing to start from, and a finished book's "position" is its last second,
  // which is a spoiler rather than a recommendation.
  const started = (progressSec ?? 0) > 5
  const nearlyDone = duration !== null && (progressSec ?? 0) > duration - 30
  const canOfferPosition = started && !nearlyDone

  // Default ON when mid-book: wanting to share from here is usually what made
  // someone open this dialog on a book they are part-way through.
  const [includePosition, setIncludePosition] = useState(canOfferPosition)
  const [position, setPosition] = useState(() => clampPosition(progressSec ?? 0))
  const [typed, setTyped] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<{ url: string } | null>(null)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape' && !busy) onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose, busy])

  const chapterTitle = useMemo(() => {
    if (!chapters?.length) return null
    const hit = chapters.find((c) => position >= c.start && position < c.end)
    return hit?.title ?? null
  }, [chapters, position])

  /** Commit a typed timestamp. Accepts `1:10:10`, `70:10` and bare seconds,
   *  because all three are things people write. */
  function commitTyped() {
    if (typed === null) return
    const parsed = parseSharePosition({ t: typed.trim() })
    if (parsed !== null) {
      setPosition(duration === null ? parsed : Math.min(parsed, duration))
    }
    setTyped(null)
  }

  function nudge(by: number) {
    setPosition((p: number) => {
      const next = clampPosition(p + by)
      return duration === null ? next : Math.min(next, duration)
    })
  }

  async function onCreate() {
    setBusy(true)
    setError(null)
    try {
      const input: CreateShareInput = {
        title: book.title,
        author: book.author ?? null,
        narrator: book.narrator ?? null,
        asin: book.asin ?? null,
        series: book.series ?? null,
        coverUrl: book.coverUrl ?? null,
        duration,
        t: includePosition ? position : null,
        chapterTitle: includePosition ? chapterTitle : null,
      }
      const created = await createShareLink(input)
      setResult({ url: created.url })
      // Hand it straight to the OS sheet where there is one (mobile browsers,
      // Safari); elsewhere the URL is on screen with a Copy button.
      if (navigator.share) {
        try {
          await navigator.share({ title: book.title, text: shareMessage(book), url: created.url })
        } catch {
          // The person dismissed the sheet. The link still exists and is shown.
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create the link')
    } finally {
      setBusy(false)
    }
  }

  async function onCopy() {
    if (!result) return
    try {
      await navigator.clipboard.writeText(result.url)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      setError('Could not copy - select the link and copy it manually')
    }
  }

  const shownTime = typed ?? formatTimestamp(position)

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="share-title"
    >
      <div
        className="absolute inset-0 bg-background/70 backdrop-blur-sm"
        onClick={() => !busy && onClose()}
      />

      <div className="relative w-full max-w-md rounded-xl border border-border bg-card p-6 shadow-xl">
        <h2 id="share-title" className="t-h2">
          Share &ldquo;{book.title}&rdquo;
        </h2>

        {!result && (
          <>
            {canOfferPosition && (
              <div className="mt-4 rounded-lg border border-border p-3">
                <label className="flex cursor-pointer items-center gap-2 text-[14px]">
                  <input
                    type="checkbox"
                    checked={includePosition}
                    onChange={(e) => setIncludePosition(e.target.checked)}
                    className="h-4 w-4 accent-primary"
                  />
                  <span>Start at a specific moment</span>
                </label>

                {includePosition && (
                  <div className="mt-3">
                    <div className="flex items-center gap-2">
                      <input
                        aria-label="Start time"
                        value={shownTime}
                        onChange={(e) => setTyped(e.target.value)}
                        onBlur={commitTyped}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault()
                            commitTyped()
                          }
                        }}
                        className="w-24 rounded border border-border bg-background px-2 py-1 text-center font-mono text-[15px]"
                      />
                      <Button
                        variant="ghost"
                        onClick={() => nudge(-15)}
                        aria-label="Back 15 seconds"
                      >
                        -15s
                      </Button>
                      <Button
                        variant="ghost"
                        onClick={() => nudge(15)}
                        aria-label="Forward 15 seconds"
                      >
                        +15s
                      </Button>
                      {progressSec != null && (
                        <Button
                          variant="ghost"
                          onClick={() => setPosition(clampPosition(progressSec))}
                          aria-label="Reset to where I am"
                        >
                          Where I am
                        </Button>
                      )}
                    </div>

                    {duration !== null && (
                      <input
                        type="range"
                        min={0}
                        max={duration}
                        value={position}
                        onChange={(e) => setPosition(Number(e.target.value))}
                        aria-label="Position in the book"
                        className="mt-3 w-full accent-primary"
                      />
                    )}

                    <div className="t-muted mt-1 text-[13px]">
                      {chapterTitle ? `${chapterTitle} - ` : ''}
                      {formatTimestamp(position)}
                      {duration !== null ? ` of ${formatTimestamp(duration)}` : ''}
                    </div>
                  </div>
                )}
              </div>
            )}

            <p className="t-muted mt-4 text-[13px]">
              Anyone with the link sees what the book is. If they have HearthShelf, it opens their
              own copy. Your library stays private.
            </p>

            {error && <p className="mt-3 text-[13px] text-destructive">{error}</p>}

            <div className="mt-6 flex justify-end gap-2">
              <Button variant="ghost" onClick={onClose} disabled={busy}>
                Cancel
              </Button>
              <Button variant="primary" onClick={onCreate} disabled={busy}>
                {busy ? 'Creating...' : 'Create link'}
              </Button>
            </div>
          </>
        )}

        {result && (
          <>
            <p className="t-muted mt-3 text-[14px]">Your link is ready.</p>
            <div className="mt-2 break-all rounded border border-border bg-background px-3 py-2 font-mono text-[13px]">
              {result.url}
            </div>
            {error && <p className="mt-3 text-[13px] text-destructive">{error}</p>}
            <div className="mt-6 flex justify-end gap-2">
              <Button variant="ghost" onClick={onClose}>
                Done
              </Button>
              <Button variant="primary" onClick={onCopy}>
                {copied ? 'Copied' : 'Copy link'}
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
