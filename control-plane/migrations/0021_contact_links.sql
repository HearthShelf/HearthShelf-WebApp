-- Contact links: "find me elsewhere" handles (Discord, Bluesky, ...) a user adds
-- to their HearthShelf account.
--
-- WHY THE ACCOUNT, NOT THE BOX. The handles describe the person, not their
-- membership of one server: someone on three servers should type their Discord
-- name once. So the list lives here, one row per account.
--
-- WHY A SWITCH PER LINK. Showing them is a choice made server by server - a
-- family server and a book club of strangers are different audiences. The
-- switch sits on `links` (one row per account-server pair) and starts OFF: no
-- server sees anyone's handles until that person turns it on there. Unlinking a
-- server drops the row and with it the choice, so re-joining starts private.
--
-- HOW A BOX READS THEM. When it builds a member's profile, the box asks for that
-- member's links with its server secret (POST /servers/contacts-for-server),
-- naming the member by the account id it already holds from sign-in. It only
-- ever gets links for members who switched it on, on that server.
CREATE TABLE IF NOT EXISTS contact_links (
  clerk_user_id TEXT PRIMARY KEY,
  -- JSON array of { kind, value, discordId? }, already cleaned
  -- (lib/contactsGrammar normalizeContactLinks). Never stored raw.
  links_json    TEXT NOT NULL,
  updated_at    INTEGER NOT NULL
);

ALTER TABLE links ADD COLUMN share_contacts INTEGER NOT NULL DEFAULT 0;
