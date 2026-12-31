/**
 * Typed ABS library reads (libraries + items) over the direct ABS client.
 *
 * Field shapes verified against audiobookshelf 2.35.1 serializers. We use the
 * minified item form for lists (denormalized title/authorName, cover via the
 * item's /cover endpoint). Only the fields we render are typed.
 */
import {
  absGet,
  absPatch,
  absPost,
  absDelete,
  absMediaUrl,
  playDeviceInfo,
  AbsError,
} from './absClient'
import { getAbsToken } from '@/lib/absTokens'
import { dedupeForServer } from '@/lib/duplicates'
import {
  inoFromContentUrl,
  partsFitSession,
  trackIndexForPosition,
  type BookParts,
} from '@/lib/bookParts'
import { getBookParts, prepareBookPart } from './absParts'
import type {
  ABSBookMetadata,
  ABSBookMedia,
  ABSLibraryItem,
  ABSLibraryFolder,
  ABSNarrator,
  ABSSeries,
  ABSLibraryAuthor,
  ABSItemMetadataPatch,
  ABSDeviceInfo,
} from '@hearthshelf/core'

export interface AbsTarget {
  serverId: string
  serverUrl: string
}

export interface AbsLibrary {
  id: string
  name: string
  mediaType: 'book' | 'podcast'
  icon: string
  /** On-disk roots, for targeting an upload at a specific folder. */
  folders: ABSLibraryFolder[]
}

interface RawLibrary {
  id: string
  name?: string
  mediaType?: 'book' | 'podcast'
  icon?: string
  folders?: ABSLibraryFolder[]
}

interface LibrariesResponse {
  libraries: RawLibrary[]
}

export async function getLibraries(t: AbsTarget): Promise<AbsLibrary[]> {
  const data = await absGet<LibrariesResponse>(t, '/api/libraries')
  return (data.libraries ?? []).map((l) => ({
    id: l.id,
    name: l.name ?? '',
    mediaType: l.mediaType ?? 'book',
    icon: l.icon ?? '',
    folders: l.folders ?? [],
  }))
}

/** A library item as we render it in a grid (from the minified list form). */
export interface AbsListItem {
  id: string
  title: string
  author: string
  mediaType: 'book' | 'podcast'
  durationSec: number
}

interface RawListItem {
  id: string
  mediaType: 'book' | 'podcast'
  media?: {
    metadata?: { title?: string; authorName?: string; narratorName?: string }
    duration?: number
  }
}

interface LibraryItemsResponse {
  results: RawListItem[]
  total: number
  page: number
  limit: number
}

export interface LibraryItemsPage {
  items: AbsListItem[]
  total: number
  page: number
  limit: number
}

export async function getLibraryItems(
  t: AbsTarget,
  libraryId: string,
  opts: { page?: number; limit?: number } = {},
): Promise<LibraryItemsPage> {
  const page = opts.page ?? 0
  const limit = opts.limit ?? 30
  const data = await absGet<LibraryItemsResponse>(
    t,
    `/api/libraries/${encodeURIComponent(libraryId)}/items?minified=1&limit=${limit}&page=${page}`,
  )
  return {
    items: dedupeForServer(
      t.serverId,
      (data.results ?? []).map((r) => ({
        id: r.id,
        title: r.media?.metadata?.title || 'Untitled',
        author: r.media?.metadata?.authorName || '',
        mediaType: r.mediaType,
        durationSec: r.media?.duration ?? 0,
      })),
    ),
    total: data.total ?? 0,
    page: data.page ?? page,
    limit: data.limit ?? limit,
  }
}

/** Tokenized cover URL for an item (for <img src>), or null if not connected. */
export function itemCoverUrl(t: AbsTarget, itemId: string, width = 240): string | null {
  return absMediaUrl(t, `/api/items/${encodeURIComponent(itemId)}/cover?width=${width}`)
}

// --- personalized shelves (home) -------------------------------------------

interface RawShelf {
  id: string
  label: string
  entities?: RawListItem[]
}

export interface Shelf {
  id: string
  label: string
  items: AbsListItem[]
}

function mapRawItems(raw: RawListItem[]): AbsListItem[] {
  return raw.map((r) => ({
    id: r.id,
    title: r.media?.metadata?.title || 'Untitled',
    author: r.media?.metadata?.authorName || '',
    mediaType: r.mediaType,
    durationSec: r.media?.duration ?? 0,
  }))
}

/**
 * Personalized home shelves for one library (continue-listening, recently-added,
 * etc.). One call returns full item data per shelf. We surface the shelves we
 * render; callers pick by id.
 */
export async function getPersonalizedShelves(
  t: AbsTarget,
  libraryId: string,
  limit = 12,
): Promise<Shelf[]> {
  const raw = await absGet<RawShelf[]>(
    t,
    `/api/libraries/${encodeURIComponent(libraryId)}/personalized?limit=${limit}`,
  )
  return (raw ?? []).map((s) => ({
    id: s.id,
    label: s.label,
    items: dedupeForServer(t.serverId, mapRawItems(s.entities ?? [])),
  }))
}

// --- search ----------------------------------------------------------------

interface SearchEntry {
  libraryItem?: RawListItem
}

interface SearchResponse {
  book?: SearchEntry[]
  podcast?: SearchEntry[]
}

/**
 * Search a library by title/author. ABS returns results keyed by media type,
 * each wrapping the same minified item shape we use elsewhere. We flatten
 * book+podcast hits into AbsListItem. Empty query returns no results without
 * hitting the server (ABS 400s on an empty q).
 */
export async function searchLibrary(
  t: AbsTarget,
  libraryId: string,
  query: string,
  limit = 24,
): Promise<AbsListItem[]> {
  const q = query.trim()
  if (!q) return []
  const data = await absGet<SearchResponse>(
    t,
    `/api/libraries/${encodeURIComponent(libraryId)}/search?q=${encodeURIComponent(q)}&limit=${limit}`,
  )
  const entries = [...(data.book ?? []), ...(data.podcast ?? [])]
  const hits = entries
    .map((e) => e.libraryItem)
    .filter((i): i is RawListItem => Boolean(i))
    .map((r) => ({
      id: r.id,
      title: r.media?.metadata?.title || 'Untitled',
      author: r.media?.metadata?.authorName || '',
      mediaType: r.mediaType,
      durationSec: r.media?.duration ?? 0,
    }))
  return dedupeForServer(t.serverId, hits)
}

// --- browse: series / author / collections ---------------------------------

/** A bare ABS library item (as returned inside author/collection/series lists). */
interface RawBareItem {
  id: string
  mediaType?: 'book' | 'podcast'
  media?: { metadata?: { title?: string; authorName?: string }; duration?: number }
}

function mapBareItem(r: RawBareItem): AbsListItem {
  return {
    id: r.id,
    title: r.media?.metadata?.title || 'Untitled',
    author: r.media?.metadata?.authorName || '',
    mediaType: r.mediaType || 'book',
    durationSec: r.media?.duration ?? 0,
  }
}

export interface SeriesSummary {
  id: string
  name: string
}

/** List the series in a library (for a series index).
 *
 *  NOT limit=0: unlike the items endpoint, ABS's series endpoint treats that as
 *  "return nothing" - it still reports the true `total` but sends an empty
 *  `results`, so this quietly resolved to [] for every caller. Ask for a page
 *  big enough to cover a library instead. */
export async function getSeriesList(t: AbsTarget, libraryId: string): Promise<SeriesSummary[]> {
  const data = await absGet<{ results?: Array<{ id: string; name: string }> }>(
    t,
    `/api/libraries/${encodeURIComponent(libraryId)}/series?limit=1000&sort=name`,
  )
  return (data.results ?? []).map((s) => ({ id: s.id, name: s.name }))
}

export interface AuthorDetail {
  id: string
  name: string
  description: string
  items: AbsListItem[]
}

/** An author with their books (expanded). */
export async function getAuthor(t: AbsTarget, authorId: string): Promise<AuthorDetail> {
  const data = await absGet<{
    id: string
    name?: string
    description?: string
    libraryItems?: RawBareItem[]
  }>(t, `/api/authors/${encodeURIComponent(authorId)}?include=items`)
  return {
    id: data.id,
    name: data.name || 'Unknown author',
    description: data.description || '',
    items: dedupeForServer(t.serverId, (data.libraryItems ?? []).map(mapBareItem)),
  }
}

export interface CollectionSummary {
  id: string
  name: string
  itemCount: number
}

/** List collections in a library. */
export async function getCollections(
  t: AbsTarget,
  libraryId: string,
): Promise<CollectionSummary[]> {
  const data = await absGet<{
    results?: Array<{ id: string; name: string; books?: unknown[] }>
  }>(t, `/api/libraries/${encodeURIComponent(libraryId)}/collections?limit=0`)
  return (data.results ?? []).map((c) => ({
    id: c.id,
    name: c.name,
    itemCount: Array.isArray(c.books) ? c.books.length : 0,
  }))
}

export interface CollectionDetail {
  id: string
  name: string
  description: string
  items: AbsListItem[]
}

/** One collection with its items (expanded). */
export async function getCollection(t: AbsTarget, collectionId: string): Promise<CollectionDetail> {
  const data = await absGet<{
    id: string
    name?: string
    description?: string
    books?: RawBareItem[]
  }>(t, `/api/collections/${encodeURIComponent(collectionId)}`)
  return {
    id: data.id,
    name: data.name || 'Collection',
    description: data.description || '',
    items: (data.books ?? []).map(mapBareItem),
  }
}

/**
 * Rename a collection (or edit its description).
 *
 * ABS gates this on the caller's `canUpdate` permission
 * (CollectionController.js:450) - a collection is library-wide, so changing one
 * changes it for everyone on the server.
 */
export async function updateCollection(
  t: AbsTarget,
  collectionId: string,
  patch: { name?: string; description?: string },
): Promise<void> {
  await absPatch(t, `/api/collections/${encodeURIComponent(collectionId)}`, patch)
}

/** Delete a collection. Gated on `canDelete`. The books stay in the library. */
export async function deleteCollection(t: AbsTarget, collectionId: string): Promise<void> {
  await absDelete(t, `/api/collections/${encodeURIComponent(collectionId)}`)
}

/**
 * Take one book out of a collection. Gated on `canUpdate` - ABS treats removing
 * a book as an update, not a delete (CollectionController.js:447).
 *
 * The path segment is ABS's `:bookId`, but it wants the LIBRARY ITEM id: the
 * controller looks the library item up and resolves its mediaId itself.
 */
export async function removeBookFromCollection(
  t: AbsTarget,
  collectionId: string,
  libraryItemId: string,
): Promise<void> {
  await absDelete(
    t,
    `/api/collections/${encodeURIComponent(collectionId)}/book/${encodeURIComponent(libraryItemId)}`,
  )
}

// --- item detail + playback ------------------------------------------------

/** One audio track in a book, with its cumulative offset from book start. */
export interface AbsTrack {
  ino: string
  index: number
  startOffsetSec: number
  durationSec: number
  /** Tokenized URL the <audio> element streams. Null if not connected. */
  url: string | null
  /** Server-relative path behind `url`. When set, the player re-tokenizes it
   *  right before loading, so a track reached hours into a book never carries a
   *  token that expired meanwhile. */
  path?: string
}

export interface AbsChapter {
  id: number
  title: string
  startSec: number
  endSec: number
}

/** What a page shows about a book. Reading it has no side effects. */
export interface AbsItemInfo {
  id: string
  /** The book's library (picks its starting speed). */
  libraryId: string
  title: string
  subtitle: string
  author: string
  authorId: string | null
  narrator: string
  genre: string
  publishedYear: string
  series: { id: string; name: string; sequence?: string } | null
  description: string
  durationSec: number
  coverUrl: string | null
  chapters: AbsChapter[]
  /** Saved position for this user, if any. */
  progress: { currentTimeSec: number; isFinished: boolean } | null
  /** Lowercased ebook format ("epub", "pdf", ...) when the item has an ebook
   *  file, else null. The reader only opens epub, so callers gate on
   *  `ebookFormat === 'epub'` rather than mere presence. */
  ebookFormat: string | null
}

/** A book opened for playing: its info plus a live play session and its audio. */
export interface AbsPlayableItem extends AbsItemInfo {
  tracks: AbsTrack[]
  /** The book's original file(s) when `tracks` are the server's quick-start
   *  parts. The player switches to these if a part fails to load, so a broken
   *  or slow parts cache never stops the book from playing. */
  fallbackTracks?: AbsTrack[]
  /** The open play session's id - sync/close it to accrue listening time + a
   *  session record. Null when no session opened (e.g. a book with no audio). */
  playSessionId: string | null
}

interface RawChapter {
  id: number
  title?: string
  start?: number
  end?: number
}

interface RawItemDetail {
  id: string
  libraryId?: string
  media?: {
    duration?: number
    metadata?: {
      title?: string
      subtitle?: string
      authorName?: string
      authors?: Array<{ id: string; name: string }>
      narratorName?: string
      genres?: string[]
      publishedYear?: string
      series?: Array<{ id: string; name: string; sequence?: string }>
      description?: string
    }
    chapters?: RawChapter[]
    // Present when the item has an ebook file. The expanded read returns the
    // full file object; `ebookFormat` is the flat fallback.
    ebookFormat?: string
    ebookFile?: { ebookFormat?: string } | null
  }
  userMediaProgress?: { currentTime?: number; isFinished?: boolean } | null
}

// The play session ABS returns from POST /api/items/:id/play. This is the ONLY
// endpoint that yields streamable audio tracks (contentUrl + startOffset) and the
// authoritative book duration / resume position - the item endpoint does NOT
// return media.tracks or a usable media.duration on an expanded read.
interface RawPlaySession {
  id?: string
  duration?: number
  currentTime?: number
  chapters?: RawChapter[]
  audioTracks?: Array<{
    index: number
    contentUrl: string
    startOffset?: number
    duration?: number
  }>
}

/** Outcome of a play-session sync, so the caller can drive the sync-status pill.
 *  'gone': the session is over, open a new one. 'replaced': this tab is opening
 *  another book, so there is nothing to do. 'failed': could not reach ABS. */
export type SyncResult = 'ok' | 'gone' | 'replaced' | 'failed'

// ABS keeps one open session per device: opening another ends the last one, and
// it answers 404 for a session that has ended. So we remember what has ended and
// never ask about it again.
const endedSessions = new Set<string>()
const syncsInFlight = new Map<string, Promise<SyncResult>>()
/** The session this tab has open, per server. */
const openSessions = new Map<string, string>()
/** Sessions ended by a newer one that is opening right now. */
const replacedSessions = new Set<string>()

/** ABS ended this session (its socket says so, or we saw a 404). */
export function markSessionEnded(sessionId: string): void {
  endedSessions.add(sessionId)
}

/**
 * Report listened time to an open play session. THIS is what makes ABS count
 * listening time and create a session record (the stateless progress PATCH only
 * moves the resume point - it never accrues stats/sessions). Sends nothing for a
 * session already known to be over.
 */
export function syncPlaySession(
  t: AbsTarget,
  sessionId: string,
  currentTimeSec: number,
  timeListenedSec: number,
  durationSec: number,
  opts?: { keepalive?: boolean },
): Promise<SyncResult> {
  if (replacedSessions.has(sessionId)) return Promise.resolve('replaced')
  if (endedSessions.has(sessionId)) return Promise.resolve('gone')
  const sync = absPost(
    t,
    `/api/session/${encodeURIComponent(sessionId)}/sync`,
    {
      currentTime: currentTimeSec,
      timeListened: timeListenedSec,
      duration: durationSec,
    },
    opts,
  )
    .then((): SyncResult => 'ok')
    .catch((e: unknown): SyncResult => {
      if (!(e instanceof AbsError && e.status === 404)) return 'failed'
      markSessionEnded(sessionId)
      return replacedSessions.has(sessionId) ? 'replaced' : 'gone'
    })
    .finally(() => {
      if (syncsInFlight.get(sessionId) === sync) syncsInFlight.delete(sessionId)
    })
  syncsInFlight.set(sessionId, sync)
  return sync
}

const PLAY_MIME = ['audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/flac', 'audio/ogg']

/**
 * Open a fresh play session for an already-loaded item, without re-fetching its
 * metadata/tracks/chapters. Used when the current session must be rotated: the 6h
 * idle watchdog fired, or a resume found the book was listened to on another
 * device (see PlayerProvider), so subsequent listened-time syncs have a live
 * session id instead of silently failing against one ABS has already forgotten.
 * Returns null if ABS refuses (e.g. offline) - the caller just keeps playing
 * without a session to sync.
 */
export async function openPlaySession(
  t: AbsTarget,
  itemId: string,
  episodeId?: string,
): Promise<string | null> {
  return (await startSession(t, itemId, episodeId))?.id ?? null
}

/** Ask ABS for a play session, retiring the one this tab had open first. */
async function startSession(
  t: AbsTarget,
  itemId: string,
  episodeId?: string,
): Promise<RawPlaySession | null> {
  const previous = openSessions.get(t.serverId)
  const retire = previous !== undefined && !endedSessions.has(previous)
  if (previous !== undefined && retire) {
    replacedSessions.add(previous)
    await syncsInFlight.get(previous)
  }
  const session = await absPost<RawPlaySession>(
    t,
    `/api/items/${encodeURIComponent(itemId)}/play` +
      (episodeId ? `/${encodeURIComponent(episodeId)}` : ''),
    { deviceInfo: playDeviceInfo(), supportedMimeTypes: PLAY_MIME },
  ).catch(() => null)
  if (session?.id) {
    openSessions.set(t.serverId, session.id)
    if (previous !== undefined) endedSessions.add(previous)
  }
  if (previous !== undefined && retire) {
    if (!session?.id) replacedSessions.delete(previous)
    // The old book can still tick until the new one takes over the player. After
    // that, a tick means it never did, and the old book needs a new session.
    else window.setTimeout(() => replacedSessions.delete(previous), 15_000)
  }
  return session
}

/**
 * Close an open play session (on stop / unmount / real tab teardown).
 * `takeListened` hands over the listened time ABS has not been told about yet;
 * it is read only once a sync already on its way has settled, so that time is
 * never counted twice. `leaving` is for a page that is going away and cannot
 * wait. Best-effort.
 */
export async function closePlaySession(
  t: AbsTarget,
  sessionId: string,
  currentTimeSec: number,
  takeListened: () => number,
  durationSec: number,
  opts?: { leaving?: boolean },
): Promise<void> {
  if (endedSessions.has(sessionId)) return
  const inFlight = syncsInFlight.get(sessionId)
  endedSessions.add(sessionId)
  let timeListened = 0
  if (!inFlight) timeListened = takeListened()
  else if (!opts?.leaving) {
    // The sync itself may find the session already over.
    if ((await inFlight) === 'gone') return
    timeListened = takeListened()
  }
  await absPost(
    t,
    `/api/session/${encodeURIComponent(sessionId)}/close`,
    {
      currentTime: currentTimeSec,
      timeListened,
      duration: durationSec,
    },
    { keepalive: true },
  ).catch(() => {})
}

/**
 * A listening session recorded while the server was unreachable, banked locally
 * and waiting to reach ABS. Matches the PlaybackSession fields ABS's
 * /api/session/local-all ingests. `timeListening` must be > 0 or ABS drops it.
 */
export interface LocalSession {
  id: string
  libraryItemId: string
  episodeId?: string
  mediaType: 'book' | 'podcast'
  displayTitle: string
  duration: number
  currentTime: number
  timeListening: number
  /** ms epoch. */
  startedAt: number
  /** ms epoch. Compared against server progress for the LWW guard. */
  updatedAt: number
}

/**
 * Replay locally-banked offline sessions to ABS in one batch. The server ingests
 * each as a real playback session (so an hour listened offline shows up in recent
 * listens + stats with the right listened-time and date), applying its
 * last-write-wins guard per session. Throws on a failed request so the caller can
 * keep the batch pending and retry on the next reconnect.
 */
export async function syncLocalSessions(t: AbsTarget, sessions: LocalSession[]): Promise<void> {
  await absPost(t, '/api/session/local-all', {
    deviceInfo: playDeviceInfo(),
    sessions,
  })
}

function getRawItem(t: AbsTarget, itemId: string): Promise<RawItemDetail> {
  return absGet<RawItemDetail>(
    t,
    `/api/items/${encodeURIComponent(itemId)}?expanded=1&include=progress`,
  )
}

/** The quick-start part holding this position. */
function partAt(parts: BookParts, positionSec: number) {
  const starts = parts.parts.map((p) => p.start)
  return parts.parts[trackIndexForPosition(starts, positionSec)]
}

/**
 * A book's info, for showing it. Never opens a play session: ABS allows one per
 * device, so that would end the session of whatever is playing.
 */
export async function getItemDetail(t: AbsTarget, itemId: string): Promise<AbsItemInfo> {
  const r = await getRawItem(t, itemId)
  // Get the part we'd resume in ready now, so pressing play doesn't wait for it.
  if ((r.media?.duration ?? 0) > 0) {
    const progress = r.userMediaProgress
    const resumeAt = progress?.isFinished ? 0 : (progress?.currentTime ?? 0)
    void getBookParts(t, itemId)
      .then((parts) => {
        const part = parts && partAt(parts, resumeAt)
        if (part) prepareBookPart(t, itemId, part.index)
      })
      .catch(() => {})
  }
  return mapItemInfo(t, r)
}

/** Open a book to play it now: this starts a play session on the server. */
export async function openItemForPlay(t: AbsTarget, itemId: string): Promise<AbsPlayableItem> {
  // Metadata comes from the item endpoint; playable tracks + true duration come
  // from a play session (ABS only exposes streamable tracks there). The quick-
  // start parts list (HearthShelf servers only) is asked for alongside, so it
  // adds no wait of its own.
  const [r, session, parts] = await Promise.all([
    getRawItem(t, itemId),
    startSession(t, itemId),
    getBookParts(t, itemId),
  ])
  const sessionTracks = session?.audioTracks ?? []
  let tracks: AbsTrack[] = sessionTracks.map((tr) => ({
    ino: String(tr.index),
    index: tr.index,
    startOffsetSec: tr.startOffset ?? 0,
    durationSec: tr.duration ?? 0,
    // contentUrl is "/api/items/{id}/file/{ino}"; add the auth token for <audio>.
    url: absMediaUrl(t, tr.contentUrl),
    path: tr.contentUrl,
  }))
  const durationSec = session?.duration ?? tracks.reduce((s, tr) => s + tr.durationSec, 0)
  let fallbackTracks: AbsTrack[] | undefined
  // A very long single-file book: play the server's small parts instead of the
  // one huge file (phones and car browsers stall on its index). Same book
  // timeline, same play session - only the audio source changes.
  if (
    parts &&
    partsFitSession(parts, {
      durationSec,
      trackCount: sessionTracks.length,
      trackIno: inoFromContentUrl(sessionTracks[0]?.contentUrl),
    })
  ) {
    fallbackTracks = tracks
    tracks = parts.parts.map((p, i) => ({
      ino: `part-${p.index}`,
      index: i + 1,
      startOffsetSec: p.start,
      durationSec: p.duration,
      url: absMediaUrl(t, p.url),
      path: p.url,
    }))
    // Get the part we'd resume in ready now, so pressing play doesn't wait for it.
    const resumeAt = r.userMediaProgress?.isFinished
      ? 0
      : (r.userMediaProgress?.currentTime ?? session?.currentTime ?? 0)
    prepareBookPart(t, itemId, partAt(parts, resumeAt).index)
  }
  const info = mapItemInfo(t, r)
  return {
    ...info,
    durationSec,
    tracks,
    fallbackTracks,
    // The session's chapters are the authoritative ones.
    chapters: session?.chapters ? mapChapters(session.chapters) : info.chapters,
    progress:
      info.progress ??
      (session?.currentTime != null
        ? { currentTimeSec: session.currentTime, isFinished: false }
        : null),
    playSessionId: session?.id ?? null,
  }
}

function mapChapters(raw: RawChapter[]): AbsChapter[] {
  return raw.map((c) => ({
    id: c.id,
    title: c.title || `Chapter ${c.id + 1}`,
    startSec: c.start ?? 0,
    endSec: c.end ?? 0,
  }))
}

function mapItemInfo(t: AbsTarget, r: RawItemDetail): AbsItemInfo {
  const md = r.media?.metadata
  const firstSeries = md?.series?.[0]
  return {
    id: r.id,
    libraryId: r.libraryId ?? '',
    title: md?.title || 'Untitled',
    subtitle: md?.subtitle || '',
    author: md?.authorName || '',
    authorId: md?.authors?.[0]?.id ?? null,
    narrator: md?.narratorName || '',
    genre: md?.genres?.[0] || '',
    publishedYear: md?.publishedYear || '',
    series: firstSeries
      ? { id: firstSeries.id, name: firstSeries.name, sequence: firstSeries.sequence }
      : null,
    description: md?.description || '',
    durationSec: r.media?.duration ?? 0,
    coverUrl: itemCoverUrl(t, r.id, 480),
    chapters: mapChapters(r.media?.chapters ?? []),
    progress: r.userMediaProgress
      ? {
          currentTimeSec: r.userMediaProgress.currentTime ?? 0,
          isFinished: Boolean(r.userMediaProgress.isFinished),
        }
      : null,
    ebookFormat: (r.media?.ebookFile?.ebookFormat ?? r.media?.ebookFormat)?.toLowerCase() || null,
  }
}

/**
 * The server's current resume point for a single item. Cheap enough to call
 * before resuming from a long pause, so the web player can pick up where the
 * user left off on another device (phone, car, PC) instead of replaying from a
 * position that went stale while the tab sat paused. Returns null if the item
 * has no progress record yet.
 */
const progressPath = (itemId: string, episodeId?: string) =>
  `/api/me/progress/${encodeURIComponent(itemId)}` +
  (episodeId ? `/${encodeURIComponent(episodeId)}` : '')

export async function getItemProgress(
  t: AbsTarget,
  itemId: string,
  episodeId?: string,
): Promise<{ currentTimeSec: number; isFinished: boolean } | null> {
  const data = await absGet<{ currentTime?: number; isFinished?: boolean } | null>(
    t,
    progressPath(itemId, episodeId),
  )
  if (!data) return null
  return {
    currentTimeSec: data.currentTime ?? 0,
    isFinished: Boolean(data.isFinished),
  }
}

/** Save listening progress (stateless; no play session needed). */
export async function saveProgress(
  t: AbsTarget,
  itemId: string,
  currentTimeSec: number,
  durationSec: number,
  episodeId?: string,
): Promise<void> {
  // ABS keeps `progress` apart from `currentTime` and leaves it untouched unless
  // it is sent, so send both or every reader of the fraction sees a stale value.
  await absPatch(t, progressPath(itemId, episodeId), {
    currentTime: currentTimeSec,
    duration: durationSec,
    ...(durationSec > 0 && { progress: Math.min(1, Math.max(0, currentTimeSec / durationSec)) }),
  })
}

/**
 * Mark an item finished or not finished.
 *
 * When finishing, an optional `finishedAt` (epoch ms) backdates the completion
 * so it lands in the right bucket for year/listening stats. ABS honors a
 * supplied `finishedAt` on the progress PATCH; omit it and the server stamps
 * the current time.
 */
export async function setItemFinished(
  t: AbsTarget,
  itemId: string,
  finished: boolean,
  finishedAt?: number,
): Promise<void> {
  const body: { isFinished: boolean; finishedAt?: number } = { isFinished: finished }
  if (finished && typeof finishedAt === 'number') body.finishedAt = finishedAt
  await absPatch(t, `/api/me/progress/${encodeURIComponent(itemId)}`, body)
}

/** Reset an item to never-started by deleting its media-progress row. Writing
 * zeroes would retain a real row and make detail surfaces show a bogus 0%.
 * DELETE expects the progress row ID, not the library item ID. This current-user
 * route does not require the library-delete permission. */
export async function resetItemProgress(t: AbsTarget, itemId: string): Promise<void> {
  let progress: { id?: string }
  try {
    progress = await absGet<{ id?: string }>(t, `/api/me/progress/${encodeURIComponent(itemId)}`)
  } catch (e) {
    if (e instanceof AbsError && e.status === 404) return
    throw e
  }
  if (!progress.id) throw new Error('media_progress_id_missing')
  await absDelete(t, `/api/me/progress/${encodeURIComponent(progress.id)}`)
}

// --- bulk media progress (/api/me -> mediaProgress[]) -----------------------

/** One item's listening progress, as ABS returns it in /api/me. */
export interface MediaProgress {
  libraryItemId: string
  /** Set for podcast episodes. */
  episodeId?: string | null
  duration: number
  /** 0..1 fraction complete. */
  progress: number
  currentTime: number
  isFinished: boolean
}

interface RawMeResponse {
  mediaProgress?: Array<{
    libraryItemId: string
    episodeId?: string | null
    duration?: number
    progress?: number
    currentTime?: number
    isFinished?: boolean
  }>
}

/**
 * The user's full per-item progress list, for building a libraryItemId -> progress
 * lookup (tiles, shelves, detail pages). One /api/me call covers the whole library.
 */
export async function getMediaProgress(t: AbsTarget): Promise<MediaProgress[]> {
  const data = await absGet<RawMeResponse>(t, '/api/me')
  return (data.mediaProgress ?? []).map((p) => ({
    libraryItemId: p.libraryItemId,
    episodeId: p.episodeId,
    duration: p.duration ?? 0,
    progress: progressFraction(p),
    currentTime: p.currentTime ?? 0,
    isFinished: Boolean(p.isFinished),
  }))
}

/**
 * How far through an item a progress row is, 0..1, from its live position.
 *
 * ABS stores `progress` separately from `currentTime` and only rewrites it when a
 * writer sends a `progress` value. A position-only update (another client's
 * PATCH) moves `currentTime` and leaves `progress` where it was, so a book 18h in
 * could still report the fraction from where its session started. The position
 * is what every writer keeps current, so derive from it whenever it is usable.
 */
export function progressFraction(p: {
  duration?: number
  progress?: number
  currentTime?: number
  isFinished?: boolean
}): number {
  if (p.isFinished) return 1
  const duration = p.duration ?? 0
  const position = p.currentTime ?? 0
  if (duration > 0 && position > 0) return Math.min(1, position / duration)
  return Math.min(1, Math.max(0, p.progress ?? 0))
}

// --- listening stats (/api/me/listening-stats) ------------------------------

export interface ListeningStats {
  /** All-time seconds listened. */
  totalTimeSec: number
  /** Seconds listened today. */
  todaySec: number
  /** Seconds per ISO date (YYYY-MM-DD), for the activity heatmap/streak. */
  byDay: Record<string, number>
}

interface RawListeningStats {
  totalTime?: number
  today?: number
  days?: Record<string, number>
}

export async function getListeningStats(t: AbsTarget): Promise<ListeningStats> {
  const data = await absGet<RawListeningStats>(t, '/api/me/listening-stats')
  return {
    totalTimeSec: data.totalTime ?? 0,
    todaySec: data.today ?? 0,
    byDay: data.days ?? {},
  }
}

// --- listening sessions (/api/me/listening-sessions) ------------------------

export interface ListeningSession {
  id: string
  itemId: string
  title: string
  author: string
  /** Seconds actually listened in this session. */
  timeListeningSec: number
  /** Epoch ms the session started. */
  startedAt: number
  device?: string
  /** Raw ABS device fields, for classifying the session's origin. */
  deviceInfo?: ABSDeviceInfo
}

export interface ListeningSessionsPage {
  sessions: ListeningSession[]
  total: number
  page: number
  numPages: number
}

interface RawSession {
  id: string
  libraryItemId: string
  displayTitle: string
  displayAuthor: string
  timeListening: number
  startedAt: number
  deviceInfo?: ABSDeviceInfo
}

interface RawSessionsResponse {
  total: number
  numPages: number
  page: number
  sessions: RawSession[]
}

export async function getListeningSessions(
  t: AbsTarget,
  opts: { page?: number; itemsPerPage?: number } = {},
): Promise<ListeningSessionsPage> {
  const page = opts.page ?? 0
  const itemsPerPage = opts.itemsPerPage ?? 25
  const data = await absGet<RawSessionsResponse>(
    t,
    `/api/me/listening-sessions?page=${page}&itemsPerPage=${itemsPerPage}`,
  )
  return {
    sessions: (data.sessions ?? []).map((s) => ({
      id: s.id,
      itemId: s.libraryItemId,
      title: s.displayTitle || 'Untitled',
      author: s.displayAuthor || '',
      timeListeningSec: s.timeListening ?? 0,
      startedAt: s.startedAt ?? 0,
      device:
        s.deviceInfo?.deviceName ||
        [s.deviceInfo?.osName, s.deviceInfo?.browserName].filter(Boolean).join(' ') ||
        undefined,
      deviceInfo: s.deviceInfo,
    })),
    total: data.total ?? 0,
    page: data.page ?? page,
    numPages: data.numPages ?? 1,
  }
}

// --- narrators (people view) ------------------------------------------------

/** A narrator summary as returned by ABS's library narrators endpoint. */
export type AbsNarrator = ABSNarrator

interface NarratorsResponse {
  narrators?: AbsNarrator[]
}

/**
 * List the narrators in a library. ABS derives these from item metadata (they
 * are not first-class records), giving each a synthetic id, the display name,
 * and how many books credit them.
 */
export async function getNarrators(t: AbsTarget, libraryId: string): Promise<AbsNarrator[]> {
  const data = await absGet<NarratorsResponse>(
    t,
    `/api/libraries/${encodeURIComponent(libraryId)}/narrators`,
  )
  return (data.narrators ?? []).map((n) => ({
    id: n.id,
    name: n.name,
    numBooks: n.numBooks ?? 0,
  }))
}

/**
 * A library item carrying the fields the narrators view needs to build a
 * narrator -> books map. Extends the list shape with the raw narrator credit
 * string (comma-joined names) ABS stores on each item's metadata.
 */
export interface AbsNarratorItem extends AbsListItem {
  /** Raw narrator credit string ("Name A, Name B"), empty when uncredited. */
  narrator: string
}

/**
 * Fetch every item in a library (limit=0) with its narrator credit, for
 * building the narrator -> books map the people view renders. Mirrors the
 * minified list shape but keeps narratorName so callers can group by narrator.
 */
export async function getAllLibraryItems(
  t: AbsTarget,
  libraryId: string,
): Promise<AbsNarratorItem[]> {
  const data = await absGet<{ results?: RawListItem[] }>(
    t,
    `/api/libraries/${encodeURIComponent(libraryId)}/items?minified=1&limit=0`,
  )
  return dedupeForServer(
    t.serverId,
    (data.results ?? []).map((r) => ({
      id: r.id,
      title: r.media?.metadata?.title || 'Untitled',
      author: r.media?.metadata?.authorName || '',
      mediaType: r.mediaType,
      durationSec: r.media?.duration ?? 0,
      narrator: r.media?.metadata?.narratorName || '',
    })),
  )
}

/**
 * Rename a narrator across a whole library. Narrators are item string fields,
 * not first-class records, so ABS exposes a bulk-rename route that rewrites the
 * credit on every item. Renaming one narrator to another's name merges them;
 * renaming to "Unknown" effectively strips the credit. Admin only.
 */
export async function renameNarrator(
  t: AbsTarget,
  libraryId: string,
  oldName: string,
  newName: string,
): Promise<void> {
  await absPatch(t, `/api/libraries/${encodeURIComponent(libraryId)}/narrators`, {
    oldName,
    newName,
  })
}

// =============================================================================
// Rich library item shape + browse APIs for the full Library page.
//
// The Library page filters/sorts/derives client-side over the whole library, so
// it needs more than the minified list shape above. These mirror the self-hosted
// ABS reads (libraries.ts / admin.ts) over the WebApp's direct ABS client.
// Verified against audiobookshelf 2.35.1 serializers.
// =============================================================================

export type ItemMetadataPatch = ABSItemMetadataPatch

// These shapes are now owned by @hearthshelf/core (canonical ABS types). The
// local Abs* aliases stay so existing importers keep resolving; they will be
// renamed to the ABS* names in a follow-up pass.
export type AbsItemMetadata = ABSBookMetadata
export type AbsItemMedia = ABSBookMedia
export type AbsLibraryItem = ABSLibraryItem

interface RawFullMetadata {
  title?: string | null
  titleIgnorePrefix?: string
  subtitle?: string | null
  authorName?: string
  narratorName?: string
  seriesName?: string
  publishedYear?: string | null
  description?: string | null
  genres?: string[]
  language?: string | null
  explicit?: boolean
  asin?: string | null
}

interface RawFullItem {
  id: string
  libraryId?: string
  folderId?: string
  path?: string
  relPath?: string
  ino?: string | null
  mediaType?: 'book' | 'podcast'
  addedAt?: number
  updatedAt?: number
  isMissing?: boolean
  isInvalid?: boolean
  media?: {
    id?: string
    metadata?: RawFullMetadata
    coverPath?: string | null
    tags?: string[]
    numTracks?: number
    numAudioFiles?: number
    numChapters?: number
    duration?: number
    size?: number
    ebookFormat?: string
  }
}

function mapFullItem(r: RawFullItem): AbsLibraryItem {
  const md = r.media?.metadata ?? {}
  return {
    id: r.id,
    libraryId: r.libraryId ?? '',
    folderId: r.folderId ?? '',
    path: r.path ?? '',
    relPath: r.relPath,
    ino: r.ino ?? null,
    mediaType: r.mediaType ?? 'book',
    addedAt: r.addedAt ?? 0,
    updatedAt: r.updatedAt ?? 0,
    isMissing: Boolean(r.isMissing),
    isInvalid: Boolean(r.isInvalid),
    media: {
      id: r.media?.id ?? '',
      metadata: {
        title: md.title ?? null,
        titleIgnorePrefix: md.titleIgnorePrefix ?? md.title ?? '',
        subtitle: md.subtitle ?? null,
        authorName: md.authorName ?? '',
        narratorName: md.narratorName ?? '',
        seriesName: md.seriesName ?? '',
        publishedYear: md.publishedYear ?? null,
        description: md.description ?? null,
        genres: md.genres ?? [],
        language: md.language ?? null,
        explicit: Boolean(md.explicit),
        asin: md.asin ?? null,
      },
      coverPath: r.media?.coverPath ?? null,
      tags: r.media?.tags ?? [],
      numTracks: r.media?.numTracks ?? 0,
      numAudioFiles: r.media?.numAudioFiles ?? 0,
      numChapters: r.media?.numChapters ?? 0,
      duration: r.media?.duration ?? 0,
      size: r.media?.size ?? 0,
      ebookFormat: r.media?.ebookFormat,
    },
  }
}

export interface LibraryItemsFull {
  results: AbsLibraryItem[]
  total: number
}

/**
 * Fetch the entire library in one request (ABS treats limit=0 as "no limit").
 * The Library page filters/sorts/derives client-side over the full set.
 */
export async function getAllLibraryItemsFull(
  t: AbsTarget,
  libraryId: string,
): Promise<LibraryItemsFull> {
  const data = await absGet<{ results?: RawFullItem[]; total?: number }>(
    t,
    `/api/libraries/${encodeURIComponent(libraryId)}/items?minified=1&limit=0`,
  )
  // Learns duplicate pairs from the whole library (both copies are always in
  // this list) and hides them, so counts show one book per folder.
  const all = (data.results ?? []).map(mapFullItem)
  const results = dedupeForServer(t.serverId, all)
  return { results, total: (data.total ?? all.length) - (all.length - results.length) }
}

// --- Series (with book counts + cover items) --------------------------------

export type AbsSeries = ABSSeries

export interface SeriesListResponse {
  results: AbsSeries[]
  total: number
}

/** List the series in a library with their books (for the Series tab cards). */
export async function getSeries(
  t: AbsTarget,
  libraryId: string,
  page = 0,
  limit = 1000,
): Promise<SeriesListResponse> {
  const params = new URLSearchParams({
    page: String(page),
    limit: String(limit),
    sort: 'name',
  })
  const data = await absGet<{
    results?: Array<{
      id: string
      name?: string
      nameIgnorePrefix?: string
      description?: string | null
      books?: RawFullItem[]
    }>
    total?: number
  }>(t, `/api/libraries/${encodeURIComponent(libraryId)}/series?${params.toString()}`)
  const results: AbsSeries[] = (data.results ?? []).map((s) => ({
    id: s.id,
    name: s.name ?? '',
    nameIgnorePrefix: s.nameIgnorePrefix ?? s.name ?? '',
    description: s.description ?? null,
    books: dedupeForServer(t.serverId, (s.books ?? []).map(mapFullItem)),
  }))
  return { results, total: data.total ?? results.length }
}

// --- Authors (library author list: id, name, image, book count) -------------

export type AbsLibraryAuthor = ABSLibraryAuthor

export interface AuthorsResponse {
  authors: AbsLibraryAuthor[]
}

/** List the authors in a library (id -> name map + photos for cards). */
export async function getAuthors(t: AbsTarget, libraryId: string): Promise<AuthorsResponse> {
  const data = await absGet<{
    authors?: Array<{
      id: string
      name?: string
      description?: string | null
      imagePath?: string | null
      numBooks?: number
      addedAt?: number
    }>
  }>(t, `/api/libraries/${encodeURIComponent(libraryId)}/authors`)
  return {
    authors: (data.authors ?? []).map((a) => ({
      id: a.id,
      name: a.name ?? '',
      description: a.description ?? null,
      imagePath: a.imagePath ?? null,
      numBooks: a.numBooks ?? 0,
      addedAt: a.addedAt ?? 0,
    })),
  }
}

/**
 * Update an author's editable fields. ABS auto-merges when the new name matches
 * another author in the same library. `imageUrl` makes ABS download and store a
 * photo from the web; `asin` links the Audible identity.
 */
export async function updateAuthor(
  t: AbsTarget,
  authorId: string,
  patch: { name?: string; description?: string; asin?: string; imageUrl?: string },
): Promise<void> {
  await absPatch(t, `/api/authors/${encodeURIComponent(authorId)}`, patch)
}

/**
 * Quick-match an author against the metadata provider (Audible) by name - the
 * "+1" match in ABS. ABS fetches the author's photo, bio, and ASIN and stores
 * them server-side. Returns whether anything was updated + the new imagePath.
 */
export async function matchAuthor(
  t: AbsTarget,
  authorId: string,
  name: string,
  region = 'us',
): Promise<{ updated: boolean; imagePath: string | null }> {
  const res = await absPost<{ updated?: boolean; author?: { imagePath?: string | null } }>(
    t,
    `/api/authors/${encodeURIComponent(authorId)}/match`,
    { q: name, region },
  )
  return { updated: Boolean(res?.updated), imagePath: res?.author?.imagePath ?? null }
}

/**
 * Remove an author record. ABS strips the author credit from each item's
 * metadata but keeps the books and their audio files.
 */
export async function deleteAuthor(t: AbsTarget, authorId: string): Promise<void> {
  await absDelete(t, `/api/authors/${encodeURIComponent(authorId)}`)
}

/**
 * Upload a local image file as an author's photo (multipart). absPost only does
 * JSON, so this posts FormData directly to the server origin with the per-server
 * bearer token - the same pattern the Upload page uses.
 */
export async function uploadAuthorImage(t: AbsTarget, authorId: string, file: File): Promise<void> {
  const form = new FormData()
  form.append('file', file)
  const token = getAbsToken(t.serverId)
  const res = await fetch(
    `${t.serverUrl.replace(/\/$/, '')}/api/authors/${encodeURIComponent(authorId)}/image`,
    {
      method: 'POST',
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      body: form,
    },
  )
  if (!res.ok) throw new Error(`author image upload failed (${res.status})`)
}

// --- Batch item actions (admin / write) -------------------------------------

export interface BatchMediaPayload {
  metadata?: ItemMetadataPatch
  tags?: string[]
}

/** Write the same media payload across many items at once. */
export async function batchUpdateItems(
  t: AbsTarget,
  ids: string[],
  mediaPayload: BatchMediaPayload,
): Promise<void> {
  await absPost(
    t,
    '/api/items/batch/update',
    ids.map((id) => ({ id, mediaPayload })),
  )
}

export async function batchDeleteItems(t: AbsTarget, libraryItemIds: string[]): Promise<void> {
  await absPost(t, '/api/items/batch/delete', { libraryItemIds })
}

export async function batchScanItems(t: AbsTarget, libraryItemIds: string[]): Promise<void> {
  await absPost(t, '/api/items/batch/scan', { libraryItemIds })
}

export async function batchQuickMatchItems(
  t: AbsTarget,
  libraryItemIds: string[],
  options: { provider?: string; overrideDetails?: boolean } = {},
): Promise<void> {
  await absPost(t, '/api/items/batch/quickmatch', { libraryItemIds, options })
}

/**
 * Tokenized URL to zip-download several items at once (ABS takes a comma-joined
 * ?ids= list). Null when there's no token yet.
 */
export function libraryDownloadUrl(
  t: AbsTarget,
  libraryId: string,
  itemIds: string[],
): string | null {
  return absMediaUrl(
    t,
    `/api/libraries/${encodeURIComponent(libraryId)}/download?ids=${encodeURIComponent(
      itemIds.join(','),
    )}`,
  )
}

// --- Collections / playlists (Add to list…) ---------------------------------

export interface AbsListSummary {
  id: string
  name: string
}

export async function getCollectionsList(
  t: AbsTarget,
  libraryId: string,
): Promise<AbsListSummary[]> {
  const data = await absGet<{ results?: Array<{ id: string; name?: string }> }>(
    t,
    `/api/libraries/${encodeURIComponent(libraryId)}/collections`,
  )
  return (data.results ?? []).map((c) => ({ id: c.id, name: c.name ?? 'Collection' }))
}

export async function getPlaylistsList(t: AbsTarget, libraryId: string): Promise<AbsListSummary[]> {
  const data = await absGet<{ results?: Array<{ id: string; name?: string }> }>(
    t,
    `/api/libraries/${encodeURIComponent(libraryId)}/playlists`,
  )
  return (data.results ?? []).map((p) => ({ id: p.id, name: p.name ?? 'Playlist' }))
}

// Returns the created collection so callers can route straight to it. ABS
// requires at least one book id (validated server-side).
export async function createCollection(
  t: AbsTarget,
  libraryId: string,
  name: string,
  books: string[],
): Promise<{ id: string }> {
  const made = await absPost<{ id: string }>(t, '/api/collections', { libraryId, name, books })
  return { id: made?.id ?? '' }
}

export async function addBookToCollection(
  t: AbsTarget,
  collectionId: string,
  libraryItemId: string,
): Promise<void> {
  await absPost(t, `/api/collections/${encodeURIComponent(collectionId)}/book`, {
    id: libraryItemId,
  })
}

export async function addBooksToCollection(
  t: AbsTarget,
  collectionId: string,
  libraryItemIds: string[],
): Promise<void> {
  await absPost(t, `/api/collections/${encodeURIComponent(collectionId)}/batch/add`, {
    books: libraryItemIds,
  })
}

// Returns the created playlist so callers can route straight to it.
export async function createPlaylist(
  t: AbsTarget,
  libraryId: string,
  name: string,
  items: { libraryItemId: string; episodeId?: string }[],
): Promise<{ id: string }> {
  const made = await absPost<{ id: string }>(t, '/api/playlists', { libraryId, name, items })
  return { id: made?.id ?? '' }
}

export async function addItemToPlaylist(
  t: AbsTarget,
  playlistId: string,
  libraryItemId: string,
): Promise<void> {
  await absPost(t, `/api/playlists/${encodeURIComponent(playlistId)}/item`, {
    libraryItemId,
  })
}

export async function addBooksToPlaylist(
  t: AbsTarget,
  playlistId: string,
  libraryItemIds: string[],
): Promise<void> {
  await absPost(t, `/api/playlists/${encodeURIComponent(playlistId)}/batch/add`, {
    items: libraryItemIds.map((libraryItemId) => ({ libraryItemId })),
  })
}

// --- Current user (admin gating) --------------------------------------------

export interface AbsMe {
  id: string
  username: string
  type: string
  permissions: { update: boolean; delete: boolean; download: boolean; upload: boolean } | null
}

/** The signed-in user on the active server, for gating admin batch actions. */
export async function getMe(t: AbsTarget): Promise<AbsMe> {
  const data = await absGet<{
    id?: string
    username?: string
    type?: string
    permissions?: { update?: boolean; delete?: boolean; download?: boolean; upload?: boolean }
  }>(t, '/api/me')
  return {
    id: data.id ?? '',
    username: data.username ?? '',
    type: data.type ?? 'user',
    permissions: data.permissions
      ? {
          update: Boolean(data.permissions.update),
          delete: Boolean(data.permissions.delete),
          download: Boolean(data.permissions.download),
          upload: Boolean(data.permissions.upload),
        }
      : null,
  }
}
