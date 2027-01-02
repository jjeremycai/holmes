import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { folderKey, MOST_SENT, Notice, shared, type Shared } from "../../workers/bookmarks/src/post.ts"
import type { Archive } from "./bookmarks.ts"
import { fingerprint } from "./digests.ts"
import type { Env } from "./credentials.ts"

// Small enough for the free plan, which gives a Worker 10 ms of processor time a request.
const BATCH_BYTES = 200_000

export type Connection = { url: string; key: string; auto: boolean; host: string }
export type Progress = { sent: number; total: number; received: number }

/** Where the library is, as saved in Settings. The native server writes this file. */
export function connection(home: string, env: Env): Connection | undefined {
  let url = env.HOLMES_LIBRARY_URL?.trim() ?? "", key = env.HOLMES_LIBRARY_KEY?.trim() ?? "", auto = true
  if (!url) {
    const path = join(home, "library.json")
    if (!existsSync(path)) return
    try {
      const saved = JSON.parse(readFileSync(path, "utf8"))
      url = String(saved.url ?? ""), key = String(saved.key ?? ""), auto = saved.autoPush !== false
    } catch { throw new Notice("Invalid library.json.") }
  }
  if (!url || key.length < 16) return
  const parsed = URL.canParse(url) ? new URL(url) : undefined
  if (parsed?.protocol !== "https:" || parsed.username || parsed.search || parsed.hash) throw new Notice("Check the library URL in Settings.")
  return { url: url.replace(/\/+$/, ""), key, auto, host: parsed.host }
}

type Local = Omit<Shared, "pictures" | "links" | "folders"> & {
  pictures: string; links: string; folders: string; mark: string | null; base: string | null; removed: number | null
}
type Waiting = { id: string; post?: Shared; mark: string; add: string[]; drop: string[]; folders: string[] }

const LOCAL = `SELECT p.id,p.url,p.text,p.original,p.handle,p.name,p.avatar,p.posted,p.saved,p.pictures,p.links,p.interest,
  p.rank AS "order",p.arrived<>0 AS listed,s.mark,s.folders AS base,s.removed,
  (SELECT json_group_array(folder) FROM (SELECT folder FROM filed WHERE post=p.id ORDER BY folder)) AS folders
  FROM posts p LEFT JOIN synced s ON s.post=p.id`

const local = (row: Local): Shared =>
  ({ ...row, listed: !!row.listed, pictures: JSON.parse(row.pictures), links: JSON.parse(row.links), folders: JSON.parse(row.folders) })
/** The same for two posts exactly when nothing in them but their folders differs. */
const markOf = (p: Shared) => fingerprint(JSON.stringify([p.url, p.text, p.original, p.handle, p.name, p.avatar, p.posted, p.saved,
  p.pictures.map((m) => [m.url, m.alt, m.video, m.width, m.height]), p.links.map((l) => [l.url, l.to, l.shown, l.title]), p.interest, p.order, p.listed]))
const less = (all: string[], without: string[]) => all.filter((one) => !without.includes(one))

/** One post from two copies. The preferred one wins, and the other fills its blanks. */
function combine(first: Shared, second: Shared): Shared {
  const pictures = first.pictures.length ? first.pictures : second.pictures
  return {
    ...first,
    url: first.url.includes("/i/web/") ? second.url : first.url,
    text: first.text || second.text, original: first.original || second.original, handle: first.handle || second.handle,
    name: first.name || second.name, avatar: first.avatar || second.avatar, interest: first.interest || second.interest,
    posted: first.posted ?? second.posted, saved: first.saved ?? second.saved,
    pictures, links: first.links.length ? first.links : second.links,
  }
}

/**
 * Keeps the archive and the online library the same. It always reads first. It sends
 * only after the user has agreed to upload, and what they agreed to is one library: at
 * another address, or with another database behind the same one, they are asked again.
 */
export class Library {
  constructor(private archive: Archive, private to: Connection, private request: typeof fetch = fetch) {
    if (archive.get("library.url") !== to.url) this.forget()
  }
  private get db() { return this.archive.db }

  private forget(id = "") {
    this.db.transaction(() => {
      this.db.run("DELETE FROM synced")
      this.archive.set("library.url", this.to.url)
      this.archive.set("library.id", id)
      for (const key of ["cursor", "folders", "sending"]) this.archive.set("library." + key, "")
    })()
  }

  get sending() { return this.archive.get("library.sending") === "yes" }
  set sending(on: boolean) { this.archive.set("library.sending", on ? "yes" : "") }

  private async call(path: string, body?: unknown): Promise<any> {
    let reply: Response
    try {
      reply = await this.request(this.to.url + path, {
        method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(20_000),
        headers: { Authorization: "Bearer " + this.to.key, ...body ? { "Content-Type": "application/json" } : {} },
        ...body ? { body: JSON.stringify(body) } : {},
      })
    } catch { throw new Notice(`Couldn’t reach your library at ${this.to.host}. The next sync goes on from here.`) }
    if (reply.ok) {
      try { return await reply.json() } catch { throw new Notice("Unexpected response from your library.") }
    }
    switch (reply.status) {
      case 401: case 403: throw new Notice("Your library rejected the key. Check HOLMES_LIBRARY_KEY.")
      case 404: throw new Notice("Your library runs an older version, which can’t take full posts or folders. Update its Worker, then sync again.")
      case 429: throw new Notice("Your library asked Holmes to slow down. Wait a minute, then sync again.")
      case 503: throw new Notice("Your library isn’t ready. Check its key, and that its database migrations have run.")
      default: throw new Notice("Your library stopped answering. The next sync goes on from here. During a large upload, Cloudflare’s free daily limit may be used up. It resets at 00:00 UTC.")
    }
  }

  private base(row: { base: string | null }): string[] { return row.base ? JSON.parse(row.base) : [] }
  private remember(id: string, mark: string, folders: string[], removed = 0) {
    this.db.run("INSERT OR REPLACE INTO synced VALUES(?,?,?,?)", [id, mark, JSON.stringify(folders), removed])
  }
  private keys() { return this.db.query<{ key: string }, []>("SELECT key FROM folders").all().map(({ key }) => key) }
  private agreed(): string[] { return JSON.parse(this.archive.get("library.folders") || "[]") }

  private take(remote: Shared) {
    const row = this.db.query<Local, [string]>(LOCAL + " WHERE p.id=?").get(remote.id)
    let post = remote
    if (row) {
      const mine = local(row), unsent = row.mark !== markOf(mine)
      post = unsent ? combine(mine, remote) : combine(remote, mine)
      // X's own order is better than a guess.
      if (!row.mark && remote.listed && !mine.listed) post.order = remote.order
      post.listed = mine.listed
      this.db.run(`UPDATE posts SET url=?,text=?,original=?,handle=?,name=?,avatar=?,posted=?,saved=?,pictures=?,links=?,interest=?,rank=? WHERE id=?`,
        [post.url, post.text, post.original, post.handle, post.name, post.avatar, post.posted, post.saved,
          JSON.stringify(post.pictures), JSON.stringify(post.links), post.interest, post.order, post.id])
    } else {
      // Not new from X, so a check doesn't stop at it and the next email leaves it out.
      post = { ...remote, listed: false }
      this.db.run(`INSERT INTO posts(id,url,text,original,handle,name,avatar,posted,saved,pictures,links,interest,rank,arrived)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0)`,
        [post.id, post.url, post.text, post.original, post.handle, post.name, post.avatar, post.posted, post.saved,
          JSON.stringify(post.pictures), JSON.stringify(post.links), post.interest, post.order])
    }

    // A folder in neither side's changes stays as it was agreed last time.
    const base = row ? this.base(row) : [], mine: string[] = row ? JSON.parse(row.folders) : []
    const theirs = new Map(remote.folders.map((name) => [folderKey(name), name]))
    for (const key of mine) if (base.includes(key) && !theirs.has(key)) this.db.run("DELETE FROM filed WHERE post=? AND folder=?", [post.id, key])
    for (const [key, name] of theirs) if (!base.includes(key) && !mine.includes(key)) {
      try { this.archive.put(post.id, this.archive.addFolder(name)) } catch (error) { if (!(error instanceof Notice)) throw error }
    }
    this.archive.index(post.id)
    const now = this.db.query<{ folder: string }, [string]>("SELECT folder FROM filed WHERE post=?").all(post.id).map(({ folder }) => folder)
    // One that is online but not here only counts as agreed if it was dropped here. This
    // archive may simply have had no room for it.
    const settled = [...theirs.keys()].filter((key) => now.includes(key) || base.includes(key))
    const same = markOf({ ...post, listed: post.listed || remote.listed }) === markOf(remote)
    this.remember(post.id, same ? markOf(post) : "", settled)
  }

  /** Brings in what changed online, a page at a time. Each page is kept before the next is asked for. */
  private async pull(progress: Progress) {
    for (;;) {
      const cursor = this.archive.get("library.cursor")
      const page = await this.call("/api/sync?limit=200&after=" + encodeURIComponent(cursor))
      if (typeof page?.library !== "string" || !page.library || !Array.isArray(page.posts) || !Array.isArray(page.removed) ||
          !Array.isArray(page.folders) || typeof page.next !== "string" || !Number.isSafeInteger(page.clock))
        throw new Notice("Unexpected response from your library.")
      const id = this.archive.get("library.id")
      // Another database, or this one put back to an earlier day. Nothing agreed before still holds.
      if (id && (id !== page.library || page.clock < Number(cursor.split(":")[0]))) {
        this.forget(page.library)
        continue
      }
      if (!page.done && page.next === cursor) throw new Notice("Unexpected response from your library.")
      this.db.transaction(() => {
        this.archive.set("library.id", page.library)
        for (const item of page.posts) {
          const post = shared(item)
          if (!post) continue
          if (!this.archive.has(post.id)) progress.received++
          this.take(post)
        }
        // Removed online only. The copy here stays, and isn't sent again.
        for (const id of page.removed) if (typeof id === "string" && this.archive.has(id)) this.remember(id, "", [], 1)
        if (page.done) this.takeFolders(page.folders)
        this.archive.set("library.cursor", page.next)
      })()
      if (page.done) return
    }
  }

  private takeFolders(names: unknown[]) {
    const theirs = new Map(names.filter((name) => typeof name === "string").map((name) => [folderKey(name as string), name as string]))
    const base = this.agreed(), before = this.keys()
    for (const [key, name] of theirs) if (!base.includes(key) && !before.includes(key)) {
      try { this.archive.addFolder(name) } catch (error) { if (!(error instanceof Notice)) throw error }
    }
    // Deleted online. One that still has posts was added to here since, so it stays.
    for (const key of base) if (!theirs.has(key) && before.includes(key) && !this.db.query(
      "SELECT 1 FROM filed LEFT JOIN synced USING (post) WHERE folder=? AND ifnull(removed,0)=0").get(key))
      this.archive.deleteFolder(key)
    const now = this.keys()
    this.archive.set("library.folders", JSON.stringify([...theirs.keys()].filter((key) => now.includes(key) || base.includes(key))))
  }

  /** What is here and not online yet, in the order of the list. */
  private *waiting(): Generator<Waiting> {
    const ids = this.db.query<{ id: string }, []>("SELECT id FROM posts ORDER BY rank DESC,id DESC").all()
    const find = this.db.query<Local, [string]>(LOCAL + " WHERE p.id=?")
    for (const { id } of ids) {
      const row = find.get(id)!
      if (row.removed) continue
      const post = local(row), mark = markOf(post), base = this.base(row)
      const add = less(post.folders, base), drop = less(base, post.folders), changed = mark !== row.mark
      if (changed || add.length || drop.length) yield { id, mark, add, drop, folders: post.folders, ...changed ? { post } : {} }
    }
  }
  count() {
    let posts = 0
    for (const _ of this.waiting()) posts++
    return posts
  }

  private async push(progress: Progress) {
    progress.total = this.count()
    const names = new Map(this.db.query<{ key: string; name: string }, []>("SELECT key,name FROM folders").all().map(({ key, name }) => [key, name]))
    const base = this.agreed(), here = [...names.keys()]
    const folders = less(here, base).map((key) => names.get(key)!), unfolders = less(base, here)
    if (folders.length || unfolders.length) {
      const reply = await this.call("/api/sync", { folders, unfolders })
      this.follow(reply)
      this.archive.set("library.folders", JSON.stringify(here))
    }
    let batch: Waiting[] = [], bytes = 0
    const send = async () => {
      if (!batch.length) return
      const sent = batch
      batch = [], bytes = 0
      const filings = (side: "add" | "drop") => sent.flatMap((item) => item[side].map((folder) => ({ post: item.id, folder })))
      const reply = await this.call("/api/sync", {
        posts: sent.flatMap(({ post }) => post ? [{ ...post, folders: undefined, mark: undefined, base: undefined, removed: undefined }] : []),
        add: filings("add"), drop: filings("drop"),
      })
      if (!Array.isArray(reply?.removed)) throw new Notice("Unexpected response from your library.")
      this.db.transaction(() => {
        for (const item of sent) {
          if (reply.removed.includes(item.id)) this.remember(item.id, "", [], 1)
          else this.remember(item.id, item.mark, item.folders)
        }
        this.follow(reply)
      })()
      progress.sent += sent.length
    }
    for (const item of [...this.waiting()]) {
      const size = item.post ? Buffer.byteLength(JSON.stringify(item.post)) : 200
      if (batch.length === MOST_SENT || bytes + size > BATCH_BYTES) await send()
      // The user can stop an upload, and it ends here.
      if (!this.sending) return
      batch.push(item)
      bytes += size
    }
    await send()
  }
  /** Skips reading back what was just sent, unless someone else changed the library in between. */
  private follow(reply: any) {
    const at = Number(this.archive.get("library.cursor").split(":")[0])
    if (reply?.clock === at + 1) this.archive.set("library.cursor", `${reply.clock}:~`)
  }

  async sync(progress: Progress = { sent: 0, total: 0, received: 0 }) {
    await this.pull(progress)
    if (this.sending) await this.push(progress)
    return progress
  }
}
