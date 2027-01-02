import { Database } from "bun:sqlite"
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync } from "node:fs"
import { join } from "node:path"

/** An error whose words are safe to show in the panel. */
export class Notice extends Error {}

/** Width and height are 0 when the source didn't say. */
export type Picture = { url: string; alt: string; video: boolean; width: number; height: number }
/** Where one of X's t.co links in a post goes. */
export type Link = { url: string; to: string; shown: string; title: string }
export type Bookmark = {
  id: string
  url: string
  text: string
  /** The text before translation, when an imported file has one. */
  original: string
  handle: string
  name: string
  avatar: string
  posted: number | null
  saved: number | null
  pictures: Picture[]
  links: Link[]
  folders: string[]
  /** The words from the user's interests an agent matched it to. */
  interest: string
}
export type Listed = Bookmark & { cut: boolean; more: number }
type Row = Omit<Bookmark, "pictures" | "links" | "folders"> & { pictures: string; links: string; folders: string | null }
type Incoming = Omit<Bookmark, "saved" | "interest"> & { saved?: number | null }

export const PAGE = 48
const CARD_TEXT = 700
// The panel reads at most 1 MiB at a time. These keep a full page of cards under it.
const CARD_PICTURES = 4
const MOST_FOLDERS = 500
const MOST_FILED = 20
const SORTS = {
  added: "p.rank DESC",
  "added-old": "p.rank ASC",
  posted: "p.posted IS NULL, p.posted DESC",
  "posted-old": "p.posted IS NULL, p.posted ASC",
} as const
export type Sort = keyof typeof SORTS
export type Filter = {
  query?: string
  folder?: string
  unfiled?: boolean
  pictures?: boolean
  sort?: string
  offset?: number
}

const folderKey = (name: string) => name.trim().toLowerCase().replace(/\s+/g, " ")
// Names are joined with a character that folder names cannot contain.
const SPLIT = "\u001f"
const FOLDERS = `(SELECT group_concat(name, char(31)) FROM (SELECT f.name FROM filed JOIN folders f ON f.key = filed.folder
  WHERE filed.post = p.id ORDER BY f.name COLLATE NOCASE))`
const COLUMNS = `p.id,p.url,p.text,p.handle,p.name,p.avatar,p.posted,p.saved,p.pictures,p.original,p.links,p.interest,${FOLDERS} AS folders`

const text = (value: unknown, limit: number) =>
  typeof value === "string" ? value.replace(/[\u0000-\u0008\u000b-\u001f]/g, " ").trim().slice(0, limit) : ""
const time = (value: unknown) => {
  const at = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Date.parse(value) : NaN
  return Number.isFinite(at) && at > 0 ? Math.trunc(at) : null
}
// X's own image host is the only one the Bookmarks page is allowed to load.
const xImage = (value: unknown) =>
  typeof value === "string" && value.length <= 500 && /^https:\/\/pbs\.twimg\.com\/[^\s"'<>]+$/.test(value) ? value : ""
const unescape = (value: string) =>
  value.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&")
const side = (value: unknown) => (Number.isInteger(value) && (value as number) > 1 && (value as number) <= 20000 ? value as number : 0)
/** Both sides, or neither, so the page never works out a shape from half of one. */
const size = (media: any) => {
  const width = side(media?.width), height = side(media?.height)
  return width && height ? { width, height } : { width: 0, height: 0 }
}
/** X lists a post's links here. The ones for its own pictures are left out. */
const linksIn = (...entities: any[]): Link[] => {
  const found = new Map<string, Link>()
  for (const entry of entities.flatMap((e) => (Array.isArray(e?.urls) ? e.urls : []))) {
    const url = text(entry?.url, 100), to = text(entry?.expanded_url, 1000)
    if (!/^https:\/\/t\.co\/\w+$/.test(url) || !/^https?:\/\/[^\s"'<>]+$/.test(to)) continue
    if (entry.media_key || /^https:\/\/(x|twitter)\.com\/[^?#]+\/(photo|video)\/\d+$/.test(to)) continue
    found.set(url, { url, to, shown: text(entry.display_url, 200), title: unescape(text(entry.title, 200)) })
  }
  return [...found.values()].slice(0, 20)
}

export function folderName(value: unknown) {
  const name = text(value, 200).replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim()
  if (!name || name.length > 60) throw new Notice("Use a folder name of 1 to 60 characters.")
  return name
}

/** One page of X's answer, in the shape the archive keeps. */
export function fromX(body: string): { items: Incoming[]; next: string } {
  let page: any
  try { page = JSON.parse(body) } catch { throw new Notice("X returned unreadable bookmarks.") }
  if (!page || typeof page !== "object" || (page.data !== undefined && !Array.isArray(page.data)))
    throw new Notice("X returned unreadable bookmarks.")
  if (!page.data && page.errors?.length) throw new Notice("X did not return bookmarks. Check API access.")
  const users = new Map<string, any>((page.includes?.users ?? []).map((u: any) => [u.id, u]))
  const media = new Map<string, any>((page.includes?.media ?? []).map((m: any) => [m.media_key, m]))
  const items = (page.data ?? []).filter((t: any) => /^\d{1,19}$/.test(t?.id)).map((t: any): Incoming => {
    const user = users.get(t.author_id)
    const handle = text(user?.username, 40)
    return {
      id: t.id,
      url: `https://x.com/${handle || "i/web"}/status/${t.id}`,
      text: unescape(text(t.note_post?.text ?? t.note_tweet?.text ?? t.text, 30000)),
      original: "",
      handle,
      name: text(user?.name, 200),
      avatar: xImage(user?.profile_image_url),
      posted: time(t.created_at),
      pictures: (t.attachments?.media_keys ?? []).flatMap((key: string) => {
        const item = media.get(key)
        const url = xImage(item?.url ?? item?.preview_image_url)
        return url ? [{ url, alt: text(item.alt_text, 1000), video: item.type !== "photo", ...size(item) }] : []
      }),
      links: linksIn(t.entities, t.note_post?.entities ?? t.note_tweet?.entities),
      folders: [],
    }
  })
  return { items, next: /^[\w-]{1,200}$/.test(page.meta?.next_token ?? "") ? page.meta.next_token : "" }
}

/** One entry from an exported file, or nothing when it isn't a usable bookmark. */
export function fromFile(value: any): Incoming | undefined {
  const id = text(String(value?.id ?? value?.tweetId ?? ""), 80)
  const url = text(value?.url, 1000) || (/^\d{1,19}$/.test(id) ? `https://x.com/i/web/status/${id}` : "")
  if (!/^[\w:.-]{1,80}$/.test(id) || !/^https:\/\/[^\s"'<>]+$/.test(url)) return
  return {
    id,
    url,
    text: unescape(text(value.text, 30000)),
    original: unescape(text(value.originalText, 30000)),
    handle: text(value.authorHandle, 40).replace(/^@/, ""),
    name: text(value.authorName, 200),
    avatar: xImage(value.authorAvatar),
    posted: time(value.postedAt),
    saved: time(value.archivedAt) ?? time(value.firstArchivedAt) ?? time(value.addedAt) ?? time(value.savedAt),
    pictures: (Array.isArray(value.images) ? value.images : []).slice(0, 20).flatMap((image: any) => {
      const source = xImage(image?.url)
      const video = image?.type === "video" || image?.type === "animated_gif"
      return source ? [{ url: source, alt: text(image.description, 1000), video, ...size(image) }] : []
    }),
    links: linksIn(value.entities),
    folders: (Array.isArray(value.folders) ? value.folders : []).slice(0, MOST_FILED).flatMap((name: unknown) => {
      try { return [folderName(name)] } catch { return [] }
    }),
  }
}

const missing = (error: unknown) => (error as { code?: string }).code === "ENOENT"
function stampOf(path: string) {
  try {
    const { ino, size, mtimeMs } = lstatSync(path)
    return `${ino}:${size}:${mtimeMs}`
  } catch (error) {
    if (missing(error)) return "none"
    throw error
  }
}
function readLedger(path: string): any[] {
  let file: number
  try { file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) }
  catch (error) {
    if (missing(error)) return []
    throw error
  }
  try {
    const info = fstatSync(file)
    if (!info.isFile() || info.size > 128 * 1024 * 1024) throw new Error("Invalid bookmarks file")
    const entries: unknown = JSON.parse(readFileSync(file, "utf8"))
    if (!Array.isArray(entries)) throw new Error("Invalid bookmarks file")
    return entries
  } finally { closeSync(file) }
}
/** An agent's record of a bookmark. Its time is when it was recorded, and 0 means unknown. */
function fromLedger(entry: any, now: number): Incoming {
  const author = text(entry.author, 80).replace(/^@/, ""), at = time(entry.at)
  const handle = /^\w{1,15}$/.test(author) ? author : ""
  return {
    id: entry.id, url: `https://x.com/i/web/status/${entry.id}`, text: text(entry.text, 30000), original: "",
    handle, name: handle ? "" : author, avatar: "", posted: null,
    saved: at && at < now + 86400000 ? at : null, pictures: [], links: [], folders: [],
  }
}

// Letters the index keeps apart from the plain ones people type.
const PLAIN: Record<string, string> = { ł: "l", ø: "o", đ: "d", ħ: "h", ı: "i", ß: "ss", æ: "ae", œ: "oe" }
const plain = (value: string) => value.toLowerCase().replace(/[łøđħıßæœ]/g, (letter) => PLAIN[letter]!)

/** Every word must match the start of a word in the post, its author or its folders. */
function matchWords(query: string) {
  const words = [...new Set(plain(query).match(/[\p{L}\p{N}_]+/gu) ?? [])]
  return words.map((word) => `"${word}"*`).join(" AND ")
}
// The index splits on spaces, which these languages don't use between words.
const UNSPACED = /[\u0e00-\u0e7f\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/

/** The user's bookmarks, kept and searched on this device. */
export class Archive {
  private db: Database
  constructor(home: string) {
    const dir = join(home, "bookmarks")
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (!lstatSync(dir).isDirectory()) throw new Error("Invalid bookmarks directory")
    chmodSync(dir, 0o700)
    const path = join(dir, "archive.sqlite")
    closeSync(openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600))
    chmodSync(path, 0o600)
    this.db = new Database(path, { strict: true })
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS posts (
        id TEXT PRIMARY KEY, url TEXT, text TEXT, handle TEXT, name TEXT, avatar TEXT,
        posted INTEGER, saved INTEGER, pictures TEXT, rank INTEGER, arrived INTEGER
      );
      CREATE INDEX IF NOT EXISTS posts_rank ON posts(rank);
      CREATE TABLE IF NOT EXISTS folders (key TEXT PRIMARY KEY, name TEXT);
      CREATE TABLE IF NOT EXISTS filed (post TEXT, folder TEXT, PRIMARY KEY (post, folder));
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5 (
        text, handle, name, folders,
        tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3 4'
      );`)
    // Archives made before these were kept.
    const has = this.db.query<{ name: string }, []>("PRAGMA table_info(posts)").all().map((column) => column.name)
    if (!has.includes("original")) this.db.exec("ALTER TABLE posts ADD COLUMN original TEXT NOT NULL DEFAULT ''")
    if (!has.includes("interest")) this.db.exec("ALTER TABLE posts ADD COLUMN interest TEXT NOT NULL DEFAULT ''")
    if (!has.includes("links")) this.db.exec("ALTER TABLE posts ADD COLUMN links TEXT NOT NULL DEFAULT '[]'")
  }

  get(key: string) {
    return this.db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key=?").get(key)?.value ?? ""
  }
  set(key: string, value: string) {
    this.db.run("INSERT INTO meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, value])
  }
  has(id: string) {
    return !!this.db.query("SELECT 1 FROM posts WHERE id=?").get(id)
  }
  /** Whether X itself has sent this post. One from a file says nothing about what came before it. */
  listed(id: string) {
    return !!this.db.query("SELECT 1 FROM posts WHERE id=? AND arrived<>0").get(id)
  }
  private total() {
    return this.db.query<{ n: number }, []>("SELECT count(*) AS n FROM posts").get()!.n
  }

  /** The index shares row numbers with posts, so replacing one entry doesn't scan the rest. */
  private index(id: string) {
    const row = this.db.query<{ n: number; text: string; handle: string; name: string; folders: string | null }, [string]>(
      `SELECT p.rowid AS n,p.text||' '||p.original||' '||p.interest AS text,p.handle,p.name,${FOLDERS} AS folders FROM posts p WHERE p.id=?`).get(id)!
    this.db.run("DELETE FROM search WHERE rowid=?", [row.n])
    this.db.run("INSERT INTO search(rowid,text,handle,name,folders) VALUES(?,?,?,?,?)",
      [row.n, plain(row.text), plain(row.handle), plain(row.name), plain((row.folders ?? "").replaceAll(SPLIT, " "))])
  }
  private addFolder(name: string) {
    const key = folderKey(name)
    if (!this.db.query("SELECT 1 FROM folders WHERE key=?").get(key) &&
        this.db.query<{ n: number }, []>("SELECT count(*) AS n FROM folders").get()!.n >= MOST_FOLDERS)
      throw new Notice(`Holmes keeps up to ${MOST_FOLDERS} folders.`)
    this.db.run("INSERT OR IGNORE INTO folders VALUES(?,?)", [key, name])
    return key
  }

  /**
   * Places for the new posts in a file that is newest first and has no saved dates.
   * Ones that follow a post already here go right below it. The rest go on top.
   */
  private places(items: Incoming[], after: string, now: number) {
    const rank = (id: string) => this.db.query<{ rank: number }, [string]>("SELECT rank FROM posts WHERE id=?").get(id)?.rank
    const places = new Map<string, number>()
    let above = after ? rank(after) : undefined
    let run: string[] = []
    const place = () => {
      let first = above, step = 1
      if (first === undefined) {
        const highest = this.db.query<{ rank: number | null }, []>("SELECT max(rank) AS rank FROM posts").get()!.rank ?? 0
        first = Math.max(now, highest + run.length) + 1
      } else {
        const below = this.db.query<{ rank: number | null }, [number]>("SELECT max(rank) AS rank FROM posts WHERE rank<?").get(first)!.rank
        if (below !== null) step = Math.min(1, (first - below) / (run.length + 1))
      }
      run.forEach((id, i) => places.set(id, first - step * (i + 1)))
      run = []
    }
    for (const { id } of items) {
      const known = rank(id)
      if (known === undefined) {
        if (!places.has(id) && !run.includes(id)) run.push(id)
        continue
      }
      if (run.length) place()
      above = known
    }
    if (run.length) place()
    return places
  }

  /**
   * Keep these posts. X lists bookmarks newest first and never says when each was
   * saved, so their order is kept instead of inventing a date. A post's "arrived" is
   * the check that found it, -1 when X sent it but it isn't new, or 0 from a file.
   */
  add(items: Incoming[], from: "newest" | "older" | "file", now = Date.now(), order?: { after: string }) {
    return this.db.transaction(() => {
      const places = order && this.places(items, order.after, now)
      const oldest = this.db.query<{ rank: number | null }, []>("SELECT min(rank) AS rank FROM posts").get()!.rank
      const top = from === "older" && oldest !== null ? oldest - 1 : now
      let added = 0
      items.forEach((item, i) => {
        const isNew = !this.has(item.id)
        if (isNew) added++
        const rank = from === "file" ? places?.get(item.id) ?? item.saved ?? item.posted ?? top - i : top - i
        // A second copy fills in what X knows now. It never loses the saved date or the order.
        this.db.run(
          `INSERT INTO posts(id,url,text,handle,name,avatar,posted,saved,pictures,rank,arrived,original,links)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
           url=excluded.url, text=coalesce(nullif(excluded.text,''),text), handle=coalesce(nullif(excluded.handle,''),handle),
           name=coalesce(nullif(excluded.name,''),name), avatar=coalesce(nullif(excluded.avatar,''),avatar),
           posted=coalesce(excluded.posted,posted), saved=coalesce(saved,excluded.saved),
           pictures=CASE WHEN excluded.pictures='[]' OR (instr(excluded.pictures,'"width":0') AND instr(pictures,'"width":')
             AND NOT instr(pictures,'"width":0')) THEN pictures ELSE excluded.pictures END,
           rank=CASE WHEN arrived=0 AND saved IS NULL AND excluded.arrived<>0 THEN excluded.rank ELSE rank END,
           arrived=CASE WHEN arrived=0 AND excluded.arrived<>0 THEN -1 ELSE arrived END,
           original=coalesce(nullif(excluded.original,''),original),
           links=CASE WHEN excluded.links='[]' THEN links ELSE excluded.links END`,
          [item.id, item.url, item.text, item.handle, item.name, item.avatar, item.posted, item.saved ?? null,
            JSON.stringify(item.pictures), rank, from === "newest" ? now : from === "older" ? -1 : 0,
            item.original, JSON.stringify(item.links)],
        )
        for (const name of item.folders) this.put(item.id, this.addFolder(name))
        this.index(item.id)
      })
      return added
    })()
  }

  /**
   * Agents, folder sync and the hosted library write bookmarks.json. This archive is
   * what the page shows, so their confirmed bookmarks are copied in. A post already
   * here only has its blanks filled. Returns what went wrong, if anything did.
   */
  absorb(home: string, now = Date.now()) {
    const path = join(home, "bookmarks.json")
    try {
      const stamp = stampOf(path)
      if (stamp === this.get("ledger")) return ""
      const confirmed = readLedger(path).filter((entry) =>
        entry?.confirmed !== false && typeof entry?.id === "string" && /^\d{1,19}$/.test(entry.id))
      this.db.transaction(() => {
        this.add(confirmed.filter(({ id }) => !this.has(id)).map((entry) => fromLedger(entry, now)), "file", now)
        for (const entry of confirmed) {
          const item = fromLedger(entry, now), before = this.one(item.id), blank = !before.handle && !before.name
          const next = {
            text: before.text || item.text, interest: before.interest || text(entry.interest, 1024),
            handle: blank ? item.handle : before.handle, name: blank ? item.name : before.name,
          }
          if (next.text === before.text && next.interest === before.interest && next.handle === before.handle && next.name === before.name) continue
          this.db.run("UPDATE posts SET text=?,interest=?,handle=?,name=? WHERE id=?",
            [next.text, next.interest, next.handle, next.name, item.id])
          this.index(item.id)
        }
        this.set("ledger", stamp)
      })()
      return ""
    } catch {
      return "Holmes couldn’t read the bookmarks your agents recorded, so some may be missing here. Check bookmarks.json in your Holmes folder."
    }
  }

  private put(id: string, key: string) {
    const filed = this.db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM filed WHERE post=?").get(id)!.n
    if (filed >= MOST_FILED) return
    this.db.run("INSERT OR IGNORE INTO filed VALUES(?,?)", [id, key])
  }
  private read(row: Row): Bookmark {
    return { ...row, pictures: JSON.parse(row.pictures), links: JSON.parse(row.links), folders: row.folders?.split(SPLIT) ?? [] }
  }
  one(id: string) {
    const row = this.db.query<Row, [string]>(`SELECT ${COLUMNS} FROM posts p WHERE p.id=?`).get(id)
    if (!row) throw new Notice("That bookmark is no longer here. Reload the page.")
    return this.read(row)
  }

  list(filter: Filter) {
    const where: string[] = []
    const binds: (string | number)[] = []
    const query = text(filter.query, 500)
    const sort: string = Object.hasOwn(SORTS, filter.sort ?? "") ? SORTS[filter.sort as Sort] : SORTS.added
    let from = "FROM posts p"
    let order = sort
    const link = /^(?:https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/\S*\/status\/)?(\d{5,19})(?:[/?#]\S*)?$/i.exec(query)
    const words = matchWords(query)
    if (link && this.has(link[1]!)) {
      where.push("p.id=?")
      binds.push(link[1]!)
    } else if (query && (UNSPACED.test(query) || !words)) {
      for (const word of query.toLowerCase().split(/\s+/)) {
        where.push(`instr(lower(p.text||' '||p.original||' '||p.interest||' '||p.handle||' '||p.name||' '||ifnull(${FOLDERS},'')),?)>0`)
        binds.push(word)
      }
    } else if (words) {
      from += " JOIN search ON search.rowid=p.rowid"
      where.push("search MATCH ?")
      binds.push(words)
      // Best match first, unless an order was picked.
      if (!filter.sort) order = `bm25(search), ${sort}`
    }
    if (filter.pictures) where.push("p.pictures<>'[]'")
    if (filter.unfiled) where.push("NOT EXISTS (SELECT 1 FROM filed WHERE filed.post=p.id)")
    else if (filter.folder) {
      where.push("EXISTS (SELECT 1 FROM filed WHERE filed.post=p.id AND filed.folder=?)")
      binds.push(folderKey(text(filter.folder, 200)))
    }
    const sql = from + (where.length ? " WHERE " + where.join(" AND ") : "")
    const offset = Number.isSafeInteger(filter.offset) && filter.offset! > 0 ? filter.offset! : 0
    const items = this.db
      .query<Row, any[]>(`SELECT ${COLUMNS} ${sql} ORDER BY ${order}, p.id DESC LIMIT ${PAGE} OFFSET ${offset}`)
      .all(...binds)
      .map((row): Listed => {
        const item = this.read(row)
        const pictures = item.pictures.slice(0, CARD_PICTURES).map((p) => ({ ...p, alt: p.alt.slice(0, 200) }))
        // A card names a link only when the post is nothing else.
        const links = /^(https:\/\/t\.co\/\w+\s*)+$/.test(item.text) ? item.links.slice(0, 1) : []
        return { ...item, original: "", links, text: item.text.slice(0, CARD_TEXT), cut: item.text.length > CARD_TEXT,
          pictures, more: item.pictures.length - pictures.length }
      })
    return {
      items,
      matches: this.db.query<{ n: number }, any[]>(`SELECT count(*) AS n ${sql}`).get(...binds)!.n,
      total: this.total(),
      unfiled: this.db.query<{ n: number }, []>(
        "SELECT count(*) AS n FROM posts p WHERE NOT EXISTS (SELECT 1 FROM filed WHERE filed.post=p.id)").get()!.n,
      folders: this.db.query<{ name: string; count: number }, []>(
        `SELECT f.name, count(filed.post) AS count FROM folders f LEFT JOIN filed ON filed.folder=f.key
         GROUP BY f.key ORDER BY f.name COLLATE NOCASE`).all(),
      checked: Number(this.get("checked")) || null,
      older: !!this.get("older"),
      fresh: this.fresh(0).total,
    }
  }

  /** Folders from an exported file. Ones already here are left alone. */
  addFolders(names: unknown) {
    if (Array.isArray(names)) this.db.transaction(() => { for (const name of names) this.addFolder(folderName(name)) })()
  }
  createFolder(value: unknown) {
    const name = folderName(value)
    if (this.db.query("SELECT 1 FROM folders WHERE key=?").get(folderKey(name)))
      throw new Notice("You already have a folder with that name.")
    this.addFolder(name)
  }
  deleteFolder(value: unknown) {
    const key = folderKey(text(value, 200))
    this.db.transaction(() => {
      const posts = this.db.query<{ post: string }, [string]>("SELECT post FROM filed WHERE folder=?").all(key)
      this.db.run("DELETE FROM filed WHERE folder=?", [key])
      this.db.run("DELETE FROM folders WHERE key=?", [key])
      for (const { post } of posts) this.index(post)
    })()
  }
  file(id: string, folder: unknown, on: boolean) {
    const key = folderKey(text(folder, 200))
    if (!this.has(id) || !this.db.query("SELECT 1 FROM folders WHERE key=?").get(key))
      throw new Notice("That bookmark or folder is no longer here. Reload the page.")
    this.db.transaction(() => {
      if (on) this.put(id, key)
      else this.db.run("DELETE FROM filed WHERE post=? AND folder=?", [id, key])
      this.index(id)
    })()
  }

  /** Posts a check found at the top of X's list since the last bookmarks email. Older pages and files don't count. */
  fresh(limit: number) {
    const since = Number(this.get("emailed")) || 0
    const count = this.db.query<{ n: number; last: number | null }, [number]>(
      "SELECT count(*) AS n, max(arrived) AS last FROM posts WHERE arrived>?").get(since)!
    const rows = limit ? this.db.query<Row, [number, number]>(
      `SELECT ${COLUMNS} FROM posts p WHERE p.arrived>? ORDER BY p.rank DESC LIMIT ?`).all(since, limit) : []
    return { items: rows.map((row) => this.read(row)), total: count.n, last: count.last ?? since, since }
  }
  close() {
    this.db.close()
  }
}

/** Runs the native server's reader, which holds the X sign-in. It prints one page. */
export type ReadPage = (count: number, cursor: string) => Promise<string>

export function nativePage(binary: string, home: string, env: Record<string, string | undefined>): ReadPage {
  return async (count, cursor) => {
    const child = Bun.spawn([binary, "bookmarks", String(count), ...cursor ? [cursor] : []], {
      stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...env, HOLMES_HOME: home },
    })
    const [body, problem, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ])
    if (code !== 0) throw new Notice(problem.trim().slice(0, 500) || "Could not read bookmarks from X.")
    return body
  }
}

// The panel drops a request after 60 seconds, and one X read can take 20.
const LAST_START = 30000
const DEADLINE = 50000
const SLOW = "X is answering slowly. Nothing was saved. Try again later."

/** A late reader is left to finish, because stopping it mid-refresh would lose the X sign-in. */
function within(page: Promise<string>, ms: number) {
  let timer: Timer
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Notice(SLOW)), ms) })
  page.catch(() => {})
  return Promise.race([page, late]).finally(() => clearTimeout(timer))
}

/**
 * The first check reads one page of 100. Later ones start small and stop at a post
 * X has sent before. One from a file doesn't stop it, because a file can have gaps.
 * Nothing is kept unless the whole gap was read, so a failed
 * check can't hide the posts it missed.
 */
export async function check(archive: Archive, read: ReadPage, older: boolean, now = Date.now(), deadline = DEADLINE) {
  const started = Date.now()
  const next = (size: number, at: string) => within(read(size, at), started + deadline - Date.now())
  if (older) {
    const cursor = archive.get("older")
    if (!cursor) throw new Notice("X has no older bookmarks to fetch.")
    const page = fromX(await next(100, cursor))
    const added = archive.add(page.items, "older", now)
    archive.set("older", page.items.length ? page.next : "")
    return added
  }
  const first = !archive.get("checked")
  const found: Incoming[] = []
  let cursor = ""
  for (let size = first ? 100 : 20; ; size = 100) {
    const page = fromX(await next(size, cursor))
    found.push(...page.items)
    cursor = page.next
    if (first || !cursor || page.items.some((item) => archive.listed(item.id))) break
    if (Date.now() - started > LAST_START) throw new Notice(SLOW)
  }
  const added = archive.add(found, "newest", now)
  if (first) archive.set("older", cursor)
  archive.set("checked", String(now))
  return added
}
