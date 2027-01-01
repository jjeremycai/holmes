CREATE TABLE IF NOT EXISTS bookmarks (
  id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  author TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL DEFAULT '',
  interest TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'user',
  route TEXT NOT NULL DEFAULT 'agent',
  confirmed INTEGER NOT NULL DEFAULT 1,
  saved_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bookmarks_saved_at ON bookmarks(saved_at DESC);
CREATE INDEX IF NOT EXISTS idx_bookmarks_kind ON bookmarks(kind, saved_at DESC);
