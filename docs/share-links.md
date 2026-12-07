# Share links

Short, readable links to a book - and optionally to a moment in it - that work
for a recipient who is not on your server and may not use HearthShelf at all.

```
https://app.hearthshelf.com/share/7bQk2m          the book
https://app.hearthshelf.com/share/7bQk2m?t=4210   the book, at 1:10:10
```

## Why this is not just a book ID in a URL

An ABS library item id is a UUID minted by one self-hosted server. It means
nothing anywhere else: your friend's box has its own id for the same book, and
most recipients have no box at all. A link carrying `itemId` is readable by
exactly one server - the one that wrote it.

So a share link does **not** point at your copy. It points at a small record of
**which book this is** (title, author, narrator, ASIN, cover) that the control
plane stores and serves publicly. The recipient's client then answers "do I have
this?" locally, against their own library, using the same matcher the Request
button uses (`isOwnedExternalResult`, `@hearthshelf/core`).

Three outcomes, in order:

| Recipient | What they get |
|---|---|
| Has HearthShelf + owns the book | Deep-links into **their** copy, at `?t=` if given |
| Has HearthShelf, does not own it | The book page, with the existing Request affordance |
| No HearthShelf (or a plain browser) | A public landing page: cover, blurb, retail link, "what is HearthShelf" |

This is the whole reason the feature is safe to give every user rather than
admins only (below).

## What this is NOT: ABS's native share

AudiobookShelf already has `POST /api/share/mediaitem` + `GET /api/share/:slug`
(`server/controllers/ShareController.js`). We deliberately do not build on it:

- It is **admin-only** (`if (!req.user.isAdminOrUp) return 403`).
- It makes the **audio publicly streamable** to anyone with the slug, with an
  optional download flag. That is distributing the file, not recommending a book.
- The slug lives on **one box** and dies with it.

Ours carries no audio and no library contents - only bibliographic facts that are
already on the back cover. Different feature, different risk, different audience.
A user who genuinely wants to hand someone the audio still has ABS's feature.

## URL grammar

```
/share/<id>[?t=<seconds>]
```

- `<id>` - 8 chars, Crockford-ish base32 from the control plane's unambiguous
  alphabet (no `0/O/1/I/L`), case-insensitive on read. ~40 bits. Opaque: it
  encodes nothing and is not derived from the book, so it leaks nothing and two
  people sharing the same book get different links.
- `t` - **absolute seconds from the start of the book**, integer, clamped to
  `>= 0`. Named `t` to match ABS's own share (`?t=`) and the podcast/YouTube
  convention every recipient already knows; `Pos` was the original sketch, and
  `pos`/`T` are accepted as aliases on read so an early hand-written link does
  not break.

`t` is seconds, not a chapter index, because a chapter index is only meaningful
against one edition's chapter table and the recipient may hold a different
release. Seconds degrade gracefully: a slightly different edition lands a few
seconds off, rather than in the wrong chapter. The landing page still *renders*
the position as a chapter name when the sharer's chapter table is known, which
is what makes the link read nicely in a text message.

### Position is advisory

A shared `t` never overwrites the recipient's own progress. It is an offer: the
player opens **at** that point if they have not started the book, and otherwise
asks ("Jump to 1:10:10, or carry on from where you were?"). Silently moving
someone's bookmark because they tapped a friend's link would be a data loss bug.

## Storage (control plane, D1)

`migrations/0020_share_links.sql`. One row per created link.

```sql
CREATE TABLE share_links (
  id            TEXT PRIMARY KEY,     -- the 8-char public id
  created_by    TEXT NOT NULL,        -- account id; for "my links" + abuse response
  title         TEXT NOT NULL,
  author        TEXT,
  narrator      TEXT,
  asin          TEXT,                 -- the only portable identity, when known
  series        TEXT,
  cover_url     TEXT,                 -- absolute, or null
  duration      INTEGER,              -- seconds, for rendering "1:10:10 of 14:02:11"
  start_time    INTEGER,              -- baked-in default t, nullable
  chapter_title TEXT,                 -- display only, resolved at create time
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER               -- nullable = no expiry
);
```

Deliberate choices:

- **No `server_id`, no `item_id`.** The row is about a book, not about a copy.
  Nothing here identifies the sharer's machine or library, so resolving a link
  cannot be used to probe who hosts what.
- **Raw `title`/`author`, never a match key.** `ownedMatchKey` is documented in
  `ownedMatch.ts` as non-durable ("changes whenever the normalizers improve, so
  never persist it"). Keys are computed at read time on the client, so a matcher
  improvement retroactively fixes old links.
- **`cover_url` is a URL, not an image.** We never proxy or store cover bytes.
  If it points at a private box it simply fails to load and the page falls back
  to a placeholder - so a share link cannot become a hole into a private server.

## Endpoints

### `POST /share` - create (authenticated)

Any signed-in user. Body is the book's facts as the client already has them:
`{ title, author?, narrator?, asin?, series?, coverUrl?, duration?, t?, chapterTitle?, expiresInDays? }`.
Returns `{ id, url }`.

Rate-limited per account (`SHARE_CREATE_PER_DAY`, default 100) so a compromised
token cannot turn the table into free hosting.

`coverUrl` is accepted only as `https:` and is stored as given; it is never
fetched by the Worker.

### `GET /share/:id` - resolve (public, no auth)

Returns the stored facts plus `{ t }`. Registered **before** the pinned-origin
CORS gate in `index.ts`, alongside `/releases/*` and `/stats/*`, with
`origin: '*'` - a share link is meant to be read from anywhere, including the
marketing site and a recipient's own self-hosted web app.

404 on unknown or expired. Expired rows are swept opportunistically on read
(same pattern as `sweepDeviceCodes`).

### `DELETE /share/:id` - revoke (authenticated, creator only)

A link you sent is a link you can take back.

## Who can create one

**Any signed-in user.** Sharing bibliographic facts is not privileged: it
exposes no audio, no library listing, and no server address. This is the payoff
of not building on ABS's admin-only share - on a family server, the people most
likely to recommend a book are exactly the non-admin accounts.

## Client surfaces

### Mobile (`HearthShelf-Mobile`)

Today both share entry points emit a bare string and nothing else:

- `app/item/[id].tsx` -> `shareBook()`: `` `${title} by ${authorName}${narr}` ``
- `src/ui/BookActionsSheet.tsx` -> `shareBook()`: title + author

Both now create a link and share `message + url`. The sheet additionally offers
"Share from here" while the book is playing, which bakes in the current position.
Offline, or if create fails, they fall back to exactly today's text-only share -
sharing a book should never fail outright because the network did.

Universal links are already configured for `app.hearthshelf.com`
(`app.config.js`: `associatedDomains`, `intentFilters` for `/invite` and
`/link`), so `/share` is added to the same list and opens the app directly.

### Web app (`HearthShelf-WebApp`)

- A `/share/:id` route that renders for **signed-out** visitors too - this is
  the only page in the SPA that does, and it is the whole point: the recipient is
  usually a stranger.
- Signed in: resolve against the library and offer "Open in my library" when the
  book matches, Request when it does not.
- A Share action on the book page and in the player overflow, with a
  "from the current position" toggle.

### Core (`@hearthshelf/core`)

`src/lib/share.ts` owns the grammar so no surface re-implements it:
`SHARE_ID_LENGTH`, `isShareId`, `buildShareUrl`, `parseShareUrl`,
`parseSharePosition` (with the `pos`/`T` aliases), `formatSharePosition`, and
`matchSharedBook` (the shared-book -> owned-item lookup, built on
`buildOwnedIndex`).

## The share dialog

Both mobile and desktop open a dialog rather than firing the OS share sheet
straight away, because the interesting choice - *from here, or from the start?* -
has to be made before the link exists.

```
  Share "Dune"
  ┌──────────────────────────────────────┐
  │ [x] Start at my current position     │
  │                                      │
  │     1:10:10        [ - ]  [ + ]      │
  │     Chapter 4                        │
  │     ────────●─────────────────       │
  │                                      │
  │ app.hearthshelf.com/share/7bQk2m?t=…│
  │                                      │
  │ [ Copy ]            [ Share… ]       │
  └──────────────────────────────────────┘
```

Rules:

- **The checkbox only appears when there is progress to offer.** A book at 0:00,
  or finished, has nothing interesting to start from, so the dialog collapses to
  a plain "share this book".
- **Default is on** when the listener is mid-book - "share from here" is the
  intent that made them open the dialog on a book they are part-way through.
- **The position is tweakable**, the way a YouTube share is: nudge buttons
  (-/+ 15s), a scrubber across the book, and a tap-to-edit timestamp that
  accepts `1:10:10`. `parseSharePosition` already reads the clock form, so typed
  input and link input go through one parser.
- **The chapter name is shown under the timestamp** as the sharer moves, so they
  can tell they are about to send someone into the right scene. Display only -
  see the `chapter_title` note in the migration.
- **The URL is shown before sending.** It is short enough to read, and reading it
  is what tells the sharer the link is not a wall of UUID.
- Copy and the native sheet are both offered; the sheet gets
  `shareMessage(book)` plus the URL so a recipient sees what the book is even in
  a preview-less client.

## Stretch: public links that play the audio

A separate, heavier thing from the book-identity link above, and the one case
where building on **ABS's native share is right** - it already streams audio to
an account-less visitor, which is the whole point, and re-implementing that would
mean re-implementing its playback session handling too.

Shape:

- A **forced expiry**. No never-expiring option: the picker offers 24 hours / 7
  days / 30 days and the creation call refuses anything longer. ABS's own
  `expiresAt` is nullable; ours never sends null.
- **How much of the book**: whole book, a single chapter, or a custom range. ABS
  shares a media item, not a slice, so a range is enforced on our side at the
  player boundary and the limitation must be stated plainly in the UI rather
  than implied.
- **Downloads off.** ABS takes `isDownloadable`; we always send false.
- **Admin-enabled, per-user, off by default.** This is a real permission, not a
  default grant:
  - a server admin turns on "may create public audio links" for specific
    accounts in HearthShelf's own settings (so it lives in `user_settings`
    alongside the other per-account switches, not in ABS);
  - the switch defaults to **off** for everyone, including admins' own
    non-admin users;
  - ABS still enforces its own `isAdminOrUp` check on
    `POST /api/share/mediaitem`, so granting our permission to a non-admin ABS
    account is not sufficient on its own. That ABS-side gap is the reason this
    is a stretch goal and not shipped with the rest: making it work for
    non-admins needs the create call to be brokered by the HearthShelf server
    using an admin credential, which is a trust decision to take deliberately.
- The UI must say, in plain words, what the link does: *anyone with this link can
  listen to this book until <date>, without signing in.* No euphemism - the
  person clicking it is publishing a copyrighted file.

This stretch feature is **not** part of the `/share/<id>` grammar: a public audio
link is an ABS slug on the sharer's own box, so it is a different URL shape
(`https://<their-server>/share/<slug>`) with different semantics and a different
failure mode when the box is offline.

## Privacy

A resolved share link tells the reader: a book exists, and somebody liked it
enough to send it. It does not say who, from which server, or what else is in
that library. `created_by` is stored for "my links" and abuse response and is
never returned by the public endpoint.
