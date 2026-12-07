-- Share links: one row per "here, read this book" link a user has created.
--
-- WHY THE CONTROL PLANE HOLDS THESE. A share link has to resolve for a recipient
-- who is not on the sharer's server and usually has no HearthShelf at all. A
-- link that pointed at a self-hosted box would only work for people who already
-- had an account there, and would stop working whenever that box went offline -
-- which is most of the time, for a home server. So the one piece that must be
-- universally reachable (what book is this?) lives here, on the hosted plane,
-- and nothing else does.
--
-- WHAT A ROW IS NOT. There is no server_id and no library item id, deliberately.
-- An ABS item id is a UUID minted by one box; it is meaningless on any other, so
-- storing it would buy nothing and would turn a public endpoint into a way to
-- probe which server hosts which title. A row describes a BOOK - the facts on its
-- back cover - and the recipient's own client decides whether it holds a copy,
-- using the same matcher the Request button uses (@hearthshelf/core ownedMatch).
--
-- WHY NOT ABS'S NATIVE SHARE. AudiobookShelf already has /api/share/:slug
-- (server/controllers/ShareController.js), and we do not build on it: it is
-- admin-only, it makes the AUDIO publicly streamable (optionally downloadable),
-- and the slug lives on one box. That is distributing a file; this is
-- recommending a book. Different risk, so a different feature - and because ours
-- exposes no audio, every signed-in user may create one, which matters on a
-- family server where the non-admins do most of the recommending.
CREATE TABLE IF NOT EXISTS share_links (
  -- The public id that appears in the URL: 8 chars from the unambiguous
  -- alphabet (no O/I/L/0/1), same family as pairing and invite codes because
  -- these get read aloud and retyped. Opaque - nothing about the book is encoded
  -- in it, so two people sharing one book get different links and an
  -- unresolved link reveals nothing.
  id            TEXT PRIMARY KEY,
  -- Who made it. Kept for "links I've shared" and so an abusive account can be
  -- dealt with. NEVER returned by the public resolve endpoint: a recipient
  -- learns that somebody liked a book, not who, nor from which library.
  created_by    TEXT NOT NULL,

  -- The book's facts. Stored RAW, exactly as the sharer's client had them.
  title         TEXT NOT NULL,
  author        TEXT,
  narrator      TEXT,
  -- The only genuinely portable identity a book has, when the metadata carries
  -- one. Matching prefers it over title+author for that reason.
  asin          TEXT,
  series        TEXT,
  -- A URL, never image bytes: the Worker neither fetches nor stores covers. If
  -- it points at a private box it simply fails to load and the page falls back
  -- to a placeholder, so a share link can never become a hole into a private
  -- server.
  cover_url     TEXT,
  -- Whole-book length in seconds, for rendering "1:10:10 of 14:02:11".
  duration      INTEGER,

  -- NOTE: no normalized match key column, on purpose. ownedMatchKey is
  -- documented in @hearthshelf/core as non-durable ("changes whenever the
  -- normalizers improve, so never persist it"). Keys are derived at read time
  -- from title/author above, which means improving the normalizers
  -- retroactively fixes links that were created years earlier.

  -- The position the sharer chose, in whole seconds from the start of the book.
  -- Null means "the book", not "second 0".
  start_time    INTEGER,
  -- The chapter that position fell in, resolved once when the link was made.
  -- DISPLAY ONLY. Never used to seek: the recipient may hold a different
  -- edition whose chapter table does not line up, and seconds degrade more
  -- gracefully than a chapter index (a few seconds off, versus the wrong
  -- chapter entirely).
  chapter_title TEXT,

  created_at    INTEGER NOT NULL,
  -- Null means the link does not expire. A link someone texted a year ago
  -- should still open the book, so no expiry is the default.
  expires_at    INTEGER
);

-- "Links I've shared", and the per-account create limiter's counting query.
CREATE INDEX IF NOT EXISTS idx_share_links_creator ON share_links (created_by, created_at);
-- Lets the opportunistic expiry sweep find dead rows without a table scan.
CREATE INDEX IF NOT EXISTS idx_share_links_expiry ON share_links (expires_at);
