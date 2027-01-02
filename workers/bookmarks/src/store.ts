// Everything that reads or writes D1. Each change is one batch, which D1 runs as a
// transaction. It moves the clock on and stamps the rows it really changed, so sync can
// ask for what is new and a repeated request costs almost nothing.
import {
  asCard, type Bookmark, type Filter, folderKey, folderName, type Listed, MOST_FILED, MOST_FOLDERS, Notice, PAGE, PLAIN, readQuery,
  type Shared, text,
} from "./post.ts"
import type { D1Database, D1PreparedStatement } from "./types.ts"

/** The database hasn't had its migrations. */
export class Unprepared extends Error {}

export type Note = {
  id: string
  url: string
  author: string
  handle: string
  name: string
  text: string
  interest: string
  kind: "user" | "match"
  route: "api" | "browser" | "agent"
  confirmed: boolean
  order: number
  saved: number | null
}
export type Filing = { post: string; key: string }
export type Changes = {
  posts?: Shared[]
  add?: Filing[]
  drop?: Filing[]
  folders?: string[]
  unfolders?: string[]
}
type Row = Omit<Bookmark, "pictures" | "links" | "folders"> & { pictures: string; links: string; folders: string; matches: number }
type Synced = Row & { at: number; gone: number; order: number; listed: number }
export type Counts = { total: number; all: number; unfiled: number; folders: { name: string; count: number }[] }

const CLOCK = "(SELECT value FROM meta WHERE key='clock')"
const FOLDERS = `(SELECT json_group_array(name) FROM (SELECT f.name FROM filed JOIN folders f ON f.key=filed.folder
  WHERE filed.post=b.id ORDER BY f.name COLLATE NOCASE))`
const COLUMNS = `b.id,b.url,b.text,b.original,b.handle,b.name,b.avatar,b.posted,b.saved,b.pictures,b.links,b.interest,${FOLDERS} AS folders`
const SORTS = {
  added: "b.saved_at DESC",
  "added-old": "b.saved_at ASC",
  posted: "b.posted IS NULL, b.posted DESC",
  "posted-old": "b.posted IS NULL, b.posted ASC",
} as const

// The index treats these letters as their own. People type the plain ones.
const plainly = (sql: string) => Object.entries(PLAIN).reduce(
  (inner, [letter, to]) => `replace(replace(${inner},'${letter}','${to}'),'${letter.toUpperCase()}','${to}')`, sql)

const TICK = "UPDATE meta SET value=value+1 WHERE key='clock'"
/** The index again, for the rows this batch stamped, and the counts worked out anew when next asked for. */
const FINISH = [
  `DELETE FROM search WHERE rowid IN (SELECT rowid FROM bookmarks WHERE seq=${CLOCK})`,
  `INSERT INTO search(rowid,text,handle,name,folders) SELECT b.rowid,${plainly("b.text||' '||b.original||' '||b.interest")},
    ${plainly("b.handle")},${plainly("b.name")},
    ${plainly("ifnull((SELECT group_concat(f.name,' ') FROM filed JOIN folders f ON f.key=filed.folder WHERE filed.post=b.id),'')")}
    FROM bookmarks b WHERE b.seq=${CLOCK}`,
  "DELETE FROM meta WHERE key='counts'",
]
const TICKED = `SELECT ${CLOCK} AS clock`

const known = (row: string, incoming: string, column: string) => `coalesce(nullif(${row}.${column},''),${incoming}.${column})`
const newer = (column: string) => `coalesce(nullif(excluded.${column},''),bookmarks.${column})`
/** An update that leaves a row alone, stamp included, when nothing in it would change. */
const merge = (fields: Record<string, string>) => `ON CONFLICT(id) DO UPDATE SET
  ${Object.entries(fields).map(([column, value]) => `${column}=${value}`).join(",")},seq=excluded.seq,updated_at=excluded.updated_at
  WHERE ${Object.entries(fields).map(([column, value]) => `bookmarks.${column} IS NOT ${value}`).join(" OR ")}`
const from = (...columns: string[]) => columns.map((column) => `j.value->>'$.${column}'`).join(",")

// A full copy of a post from a Holmes archive. Blanks in it never erase what is here.
const SHARED = `INSERT INTO bookmarks(id,url,author,text,interest,kind,route,confirmed,saved_at,handle,name,avatar,original,
    pictures,links,posted,saved,listed,whole,seq,updated_at)
  SELECT ${from("id", "url", "author", "text", "interest", "kind")},'agent',1,
    ${from("order", "handle", "name", "avatar", "original", "pictures", "links", "posted", "saved", "listed")},1,${CLOCK},?2
  FROM json_each(?1) j WHERE NOT EXISTS (SELECT 1 FROM removed WHERE removed.id=j.value->>'$.id')
  ${merge({
    url: "CASE WHEN instr(excluded.url,'/i/web/') THEN bookmarks.url ELSE excluded.url END",
    author: newer("author"), text: newer("text"), interest: newer("interest"),
    kind: "CASE WHEN 'match' IN (bookmarks.kind,excluded.kind) THEN 'match' ELSE 'user' END",
    confirmed: "1", saved_at: "excluded.saved_at", handle: newer("handle"), name: newer("name"), avatar: newer("avatar"),
    original: newer("original"), pictures: "CASE excluded.pictures WHEN '[]' THEN bookmarks.pictures ELSE excluded.pictures END",
    links: "CASE excluded.links WHEN '[]' THEN bookmarks.links ELSE excluded.links END",
    posted: "coalesce(excluded.posted,bookmarks.posted)", saved: "coalesce(excluded.saved,bookmarks.saved)",
    listed: "max(bookmarks.listed,excluded.listed)", whole: "1",
  })}`

// A short note from an agent or an older Holmes. It replaces another note, as it always
// has, but only fills the blanks of a full copy.
const note = (column: string) =>
  `CASE bookmarks.whole WHEN 1 THEN ${known("bookmarks", "excluded", column)} ELSE ${newer(column)} END`
const author = (column: string) => `CASE WHEN excluded.author='' OR (bookmarks.whole=1 AND bookmarks.author<>'')
  THEN bookmarks.${column} ELSE excluded.${column} END`
const NOTE = (skip: boolean) => `INSERT INTO bookmarks(id,url,author,text,interest,kind,route,confirmed,saved_at,handle,name,saved,seq,updated_at)
  SELECT ${from("id", "url", "author", "text", "interest", "kind", "route", "confirmed", "order", "handle", "name", "saved")},${CLOCK},?2
  FROM json_each(?1) j WHERE ${skip ? "NOT EXISTS (SELECT 1 FROM removed WHERE removed.id=j.value->>'$.id')" : "true"}
  ${merge({
    url: "CASE bookmarks.whole WHEN 1 THEN bookmarks.url ELSE excluded.url END",
    author: author("author"), handle: author("handle"), name: author("name"), text: note("text"), interest: note("interest"),
    kind: "CASE WHEN 'match' IN (bookmarks.kind,excluded.kind) THEN 'match' ELSE 'user' END",
    route: "excluded.route", confirmed: "max(bookmarks.confirmed,excluded.confirmed)",
    saved_at: "CASE WHEN bookmarks.whole=1 OR excluded.saved IS NULL THEN bookmarks.saved_at ELSE max(bookmarks.saved_at,excluded.saved_at) END",
    saved: `CASE WHEN bookmarks.whole=1 THEN coalesce(bookmarks.saved,excluded.saved)
      ELSE nullif(max(ifnull(bookmarks.saved,0),ifnull(excluded.saved,0)),0) END`,
  })}`

const read = ({ matches: _, ...row }: Row): Bookmark =>
  ({ ...row, pictures: JSON.parse(row.pictures), links: JSON.parse(row.links), folders: JSON.parse(row.folders) })

export class Store {
  constructor(private db: D1Database) {}

  /**
   * Checks the migrations and fills in rows that came from before them, or from an older
   * copy of this Worker. The migration doesn't, so that it stays quick on a large library.
   */
  async ready() {
    try {
      for (let round = 0; round < 20; round++) {
        const row = await this.db.prepare(
          `SELECT ${CLOCK} AS clock, EXISTS(SELECT 1 FROM bookmarks WHERE seq=0) AS waiting`).first<{ clock: number | null; waiting: number }>()
        if (row?.clock == null) throw new Unprepared()
        if (!row.waiting) return
        await this.db.batch([
          this.db.prepare(TICK),
          this.db.prepare(`UPDATE bookmarks SET seq=${CLOCK},saved=coalesce(saved,saved_at),
            handle=CASE WHEN length(author) BETWEEN 1 AND 15 AND author NOT GLOB '*[^A-Za-z0-9_]*' THEN author ELSE '' END,
            name=CASE WHEN length(author) BETWEEN 1 AND 15 AND author NOT GLOB '*[^A-Za-z0-9_]*' THEN '' ELSE author END
            WHERE id IN (SELECT id FROM bookmarks WHERE seq=0 LIMIT 1000)`),
          ...FINISH.map((sql) => this.db.prepare(sql)),
        ])
      }
    } catch (error) {
      if (error instanceof Error && /no such (table|column)/i.test(error.message)) throw new Unprepared()
      throw error
    }
  }

  private async change(statements: D1PreparedStatement[]) {
    const done = await this.db.batch<any>([
      this.db.prepare(TICK), ...statements, ...FINISH.map((sql) => this.db.prepare(sql)), this.db.prepare(TICKED),
    ])
    return { clock: Number(done.at(-1)!.results[0].clock), results: done.slice(1, 1 + statements.length) }
  }

  /** Notes from agents and older versions. Unless this is a sync, one of these brings back a removed post. */
  async note(notes: Note[], sync: boolean) {
    if (!notes.length) return
    const ids = JSON.stringify(notes.map(({ id }) => id))
    await this.change([
      ...sync ? [] : [this.db.prepare("DELETE FROM removed WHERE id IN (SELECT value FROM json_each(?))").bind(ids)],
      this.db.prepare(NOTE(sync)).bind(JSON.stringify(notes.map((n) => ({ ...n, confirmed: n.confirmed ? 1 : 0 }))), Date.now()),
    ])
  }

  /** What an archive sends, and what the page changes. Answers with the posts it refused because they were removed here. */
  async receive({ posts = [], add = [], drop = [], folders = [], unfolders = [] }: Changes) {
    const json = JSON.stringify, run = (sql: string, ...values: unknown[]) => this.db.prepare(sql).bind(...values)
    const statements = [run("SELECT id FROM removed WHERE id IN (SELECT value FROM json_each(?))", json(posts.map(({ id }) => id)))]
    if (posts.length) statements.push(run(SHARED, json(posts.map((post) => ({
      ...post, author: post.handle || post.name, kind: post.interest ? "match" : "user", listed: post.listed ? 1 : 0,
      pictures: json(post.pictures), links: json(post.links), folders: undefined,
    }))), Date.now()))
    if (unfolders.length) {
      const keys = json(unfolders.map(folderKey))
      statements.push(
        run(`UPDATE bookmarks SET seq=${CLOCK} WHERE id IN (SELECT post FROM filed WHERE folder IN (SELECT value FROM json_each(?)))`, keys),
        run("DELETE FROM filed WHERE folder IN (SELECT value FROM json_each(?))", keys),
        run("DELETE FROM folders WHERE key IN (SELECT value FROM json_each(?))", keys))
    }
    if (folders.length) {
      const named = [...new Map(folders.map((name) => [folderKey(name), name]))].map(([key, name]) => ({ key, name }))
      statements.push(run(`INSERT OR IGNORE INTO folders SELECT ${from("key", "name")} FROM json_each(?) j
        WHERE j.value->>'$.key' NOT IN (SELECT key FROM folders) LIMIT max(0,${MOST_FOLDERS}-(SELECT count(*) FROM folders))`, json(named)))
    }
    if (drop.length) {
      statements.push(
        run(`UPDATE bookmarks SET seq=${CLOCK} WHERE id IN (SELECT j.value->>'$.post' FROM json_each(?) j
          JOIN filed ON filed.post=j.value->>'$.post' AND filed.folder=j.value->>'$.key')`, json(drop)),
        run(`DELETE FROM filed WHERE (post,folder) IN (SELECT ${from("post", "key")} FROM json_each(?) j)`, json(drop)))
    }
    if (add.length) {
      const fresh = `SELECT x.post,x.folder FROM (SELECT ${from("post")} AS post,j.value->>'$.key' AS folder,
          row_number() OVER (PARTITION BY j.value->>'$.post' ORDER BY j.key) AS n FROM json_each(?) j
          WHERE NOT EXISTS (SELECT 1 FROM filed WHERE filed.post=j.value->>'$.post' AND filed.folder=j.value->>'$.key')) x
        JOIN bookmarks ON bookmarks.id=x.post JOIN folders ON folders.key=x.folder
        WHERE (SELECT count(*) FROM filed WHERE filed.post=x.post)+x.n<=${MOST_FILED}`
      statements.push(
        run(`UPDATE bookmarks SET seq=${CLOCK} WHERE id IN (SELECT post FROM (${fresh}))`, json(add)),
        run(`INSERT OR IGNORE INTO filed(post,folder) ${fresh}`, json(add)))
    }
    const { clock, results } = await this.change(statements)
    return { clock, removed: results[0]!.results.map((row: any) => String(row.id)) }
  }

  /** Takes a post out of the library and remembers that, so a sync doesn't return it. */
  async remove(id: string) {
    const { results } = await this.change([
      this.db.prepare(`INSERT INTO removed SELECT id,${CLOCK} FROM bookmarks WHERE id=? ON CONFLICT(id) DO UPDATE SET seq=excluded.seq`).bind(id),
      this.db.prepare("DELETE FROM search WHERE rowid=(SELECT rowid FROM bookmarks WHERE id=?)").bind(id),
      this.db.prepare("DELETE FROM filed WHERE post=?").bind(id),
      this.db.prepare("DELETE FROM bookmarks WHERE id=?").bind(id),
    ])
    return Number(results[3]!.meta?.changes ?? 0) > 0
  }

  /** Kept between changes, because counting reads every row and D1 bills by the row. */
  async counts(): Promise<Counts> {
    const kept = await this.db.prepare("SELECT value FROM meta WHERE key='counts'").first<{ value: string }>()
      ?? await this.db.prepare(`INSERT OR REPLACE INTO meta SELECT 'counts',json_object(
        'total',(SELECT count(*) FROM bookmarks WHERE confirmed=1),'all',(SELECT count(*) FROM bookmarks),
        'unfiled',(SELECT count(*) FROM bookmarks b WHERE confirmed=1 AND NOT EXISTS (SELECT 1 FROM filed WHERE filed.post=b.id)),
        'folders',(SELECT json_group_array(json_object('name',name,'count',n)) FROM (SELECT f.name,
          (SELECT count(*) FROM filed WHERE filed.folder=f.key) AS n FROM folders f ORDER BY f.name COLLATE NOCASE)))
        RETURNING value`).first<{ value: string }>()
    return JSON.parse(kept!.value)
  }

  async one(id: string) {
    const row = await this.db.prepare(`SELECT ${COLUMNS} FROM bookmarks b WHERE b.id=? AND b.confirmed=1`).bind(id).first<Row>()
    if (!row) throw new Notice("That bookmark is no longer here. Reload the page.")
    return read(row)
  }

  /** The same search and order as the archive on the user's computer. */
  async list(filter: Filter): Promise<{ items: Listed[]; matches: number } & Omit<Counts, "all">> {
    const where = ["b.confirmed=1"], binds: unknown[] = []
    const sort: string = Object.hasOwn(SORTS, filter.sort ?? "") ? SORTS[filter.sort as keyof typeof SORTS] : SORTS.added
    const { id, words, parts } = readQuery(filter.query)
    let found = "", source = "bookmarks b", order = sort
    if (id && await this.db.prepare("SELECT 1 AS yes FROM bookmarks WHERE id=? AND confirmed=1").bind(id).first()) {
      where.push("b.id=?")
      binds.push(id)
    } else if (words) {
      found = "found AS MATERIALIZED (SELECT rowid AS n,bm25(search) AS score FROM search WHERE search MATCH ?),"
      source = "found JOIN bookmarks b ON b.rowid=found.n"
      binds.push(words)
      if (!filter.sort) order = `found.score, ${sort}`
    } else for (const part of parts) {
      where.push(`instr(lower(b.text||' '||b.original||' '||b.interest||' '||b.handle||' '||b.name||' '||${FOLDERS}),?)>0`)
      binds.push(part)
    }
    if (filter.pictures) where.push("b.pictures<>'[]'")
    if (filter.matches) where.push("b.kind='match'")
    if (filter.unfiled) where.push("NOT EXISTS (SELECT 1 FROM filed WHERE filed.post=b.id)")
    else if (filter.folder) {
      where.push("b.id IN (SELECT post FROM filed WHERE folder=?)")
      binds.push(folderKey(text(filter.folder, 200)))
    }
    const offset = Number.isSafeInteger(filter.offset) && filter.offset! > 0 ? filter.offset! : 0
    const counts = await this.counts(), narrowed = binds.length > 0 || where.length > 1
    const { results } = await this.db.prepare(
      `WITH ${found} hits AS MATERIALIZED (SELECT b.rowid AS n,${narrowed ? "count(*) OVER ()" : "0"} AS matches,
         row_number() OVER (ORDER BY ${order}, b.id DESC) AS place FROM ${source} WHERE ${where.join(" AND ")}
         ORDER BY ${order}, b.id DESC LIMIT ${PAGE} OFFSET ${offset})
       SELECT ${COLUMNS},hits.matches FROM hits JOIN bookmarks b ON b.rowid=hits.n ORDER BY hits.place`).bind(...binds).all<Row>()
    const matches = !narrowed ? counts.total : results.length ? Number(results[0]!.matches)
      : offset ? (await this.list({ ...filter, offset: 0 })).matches : 0
    return { items: results.map((row) => asCard(read(row))), matches, total: counts.total, unfiled: counts.unfiled, folders: counts.folders }
  }

  async createFolder(value: unknown) {
    const name = folderName(value)
    if (await this.db.prepare("SELECT 1 AS yes FROM folders WHERE key=?").bind(folderKey(name)).first())
      throw new Notice("You already have a folder with that name.")
    if ((await this.counts()).folders.length >= MOST_FOLDERS) throw new Notice(`Holmes keeps up to ${MOST_FOLDERS} folders.`)
    await this.receive({ folders: [name] })
  }
  async file(id: string, folder: unknown, on: boolean) {
    const key = folderKey(text(folder, 200))
    const both = await this.db.prepare(
      "SELECT 1 AS yes FROM bookmarks,folders WHERE bookmarks.id=? AND bookmarks.confirmed=1 AND folders.key=?").bind(id, key).first()
    if (!both) throw new Notice("That bookmark or folder is no longer here. Reload the page.")
    await this.receive({ [on ? "add" : "drop"]: [{ post: id, key }] })
  }

  /** What changed after a place in the library's history, oldest change first. */
  async since(place: string, limit: number) {
    const [, seq = "0", id = ""] = /^(\d{1,15}):([\w:.~-]{0,80})$/.exec(place) ?? []
    const [rows, state] = await this.db.batch<any>([
      this.db.prepare(
        `WITH moved AS (SELECT seq,id,0 AS gone FROM bookmarks WHERE (seq,id)>(?1,?2) AND confirmed=1
           UNION ALL SELECT seq,id,1 FROM removed WHERE (seq,id)>(?1,?2) ORDER BY seq,id LIMIT ?3)
         SELECT moved.seq AS at,moved.gone,b.saved_at AS "order",b.listed,${COLUMNS.replace("b.id", "moved.id")}
         FROM moved LEFT JOIN bookmarks b ON b.id=moved.id AND moved.gone=0 ORDER BY moved.seq,moved.id`).bind(Number(seq), id, limit),
      this.db.prepare(`SELECT ${CLOCK} AS clock,(SELECT value FROM meta WHERE key='library') AS library,
        (SELECT json_group_array(name) FROM folders) AS folders`),
    ])
    const all = rows!.results as Synced[], { clock, library, folders } = state!.results[0]
    const done = all.length < limit, last = all.at(-1)
    return {
      library: String(library), clock: Number(clock), done,
      // "~" sorts after every ID, so a finished reader only sees later changes.
      next: done ? `${clock}:~` : `${last!.at}:${last!.id}`,
      folders: JSON.parse(folders) as string[],
      removed: all.filter((row) => row.gone).map((row) => row.id),
      posts: all.filter((row) => !row.gone).map(({ at: _at, gone: _gone, listed, order, ...row }): Shared =>
        ({ ...read(row), order: Number(order), listed: !!listed })),
    }
  }

  /** The list older versions of Holmes read. */
  async notes({ q = "", kind, limit }: { q?: string; kind?: string; limit: number }) {
    const where: string[] = [], binds: unknown[] = []
    if (kind === "match" || kind === "user") {
      where.push("kind=?")
      binds.push(kind)
    }
    const query = q.trim().slice(0, 500)
    if (query) {
      // Not LIKE: D1 takes at most 50 bytes of pattern.
      where.push("(instr(lower(text),lower(?)) OR instr(lower(author),lower(?)) OR instr(lower(interest),lower(?)) OR id=?)")
      binds.push(query, query, query, query.replace(/^@/, ""))
    }
    // Older versions only know posts by X's number.
    where.push("id NOT GLOB '*[^0-9]*'")
    const { results } = await this.db.prepare(
      `SELECT id,url,author,text,interest,kind,route,confirmed,saved FROM bookmarks WHERE ${where.join(" AND ")}
       ORDER BY saved_at DESC,id DESC LIMIT ?`).bind(...binds, limit).all<any>()
    return {
      bookmarks: results.map(({ saved, ...row }) => ({ ...row, url: `https://x.com/i/web/status/${row.id}`, confirmed: !!row.confirmed, at: Number(saved ?? 0) })),
      total: (await this.counts()).all,
    }
  }
}
