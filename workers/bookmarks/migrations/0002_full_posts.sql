-- Adds what the Bookmarks page shows and what sync needs. Existing rows stay as they are,
-- and the Worker fills in their new columns the first time it runs.
ALTER TABLE bookmarks ADD COLUMN handle TEXT NOT NULL DEFAULT '';
ALTER TABLE bookmarks ADD COLUMN name TEXT NOT NULL DEFAULT '';
ALTER TABLE bookmarks ADD COLUMN avatar TEXT NOT NULL DEFAULT '';
ALTER TABLE bookmarks ADD COLUMN original TEXT NOT NULL DEFAULT '';
ALTER TABLE bookmarks ADD COLUMN pictures TEXT NOT NULL DEFAULT '[]';
ALTER TABLE bookmarks ADD COLUMN links TEXT NOT NULL DEFAULT '[]';
ALTER TABLE bookmarks ADD COLUMN posted INTEGER;
-- When it was saved, if anyone knows. saved_at keeps the order of the list.
ALTER TABLE bookmarks ADD COLUMN saved INTEGER;
-- 1 when X itself sent the post, so its place in the list is X's.
ALTER TABLE bookmarks ADD COLUMN listed INTEGER NOT NULL DEFAULT 0;
-- 1 when a Holmes archive sent the full post. Short notes from agents then only fill its blanks.
ALTER TABLE bookmarks ADD COLUMN whole INTEGER NOT NULL DEFAULT 0;
-- The change that last touched the row. 0 means the Worker hasn't filled it in yet.
ALTER TABLE bookmarks ADD COLUMN seq INTEGER NOT NULL DEFAULT 0;
CREATE INDEX bookmarks_seq ON bookmarks(seq, id);

CREATE TABLE folders (key TEXT PRIMARY KEY, name TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE filed (post TEXT NOT NULL, folder TEXT NOT NULL, PRIMARY KEY (post, folder)) WITHOUT ROWID;
CREATE INDEX filed_folder ON filed(folder, post);
-- Posts removed from the library, so a sync doesn't bring them back.
CREATE TABLE removed (id TEXT PRIMARY KEY, seq INTEGER NOT NULL) WITHOUT ROWID;
CREATE INDEX removed_seq ON removed(seq);

CREATE TABLE meta (key TEXT PRIMARY KEY, value) WITHOUT ROWID;
INSERT INTO meta VALUES ('library', lower(hex(randomblob(16))));
INSERT INTO meta VALUES ('clock', 0);

CREATE VIRTUAL TABLE search USING fts5 (text, handle, name, folders, tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3 4');
