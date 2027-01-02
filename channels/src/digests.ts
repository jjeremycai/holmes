import { Database } from "bun:sqlite"
import { constants, chmodSync, lstatSync, mkdirSync, openSync, closeSync } from "node:fs"
import { open, readdir } from "node:fs/promises"
import { join } from "node:path"
import { createHash } from "node:crypto"
import { digestEmail } from "./email.ts"

export type Channel = "telegram" | "slack" | "sms" | "photon" | "linq" | "email"
export type Digest = { id: string; body: string }
export const DEFAULT_SENDER = "Billy"

export function senderName(env: Record<string, string | undefined>) {
  const raw = env.HOLMES_SENDER_NAME?.trim()
  if (!raw) return DEFAULT_SENDER
  if (!/^[^\r\n<>",;\\]{1,64}$/.test(raw)) throw new Error("Missing or invalid HOLMES_SENDER_NAME")
  return raw
}

export function fingerprint(...parts: string[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex")
}

function stamp(name: string) {
  const native = /^(\d{4}-\d\d-\d\d-\d{6})\.md$/.exec(name)
  if (native) return native[1]!
  const aside = /^(\d{4}-\d\d-\d\d) (\d\d)\.(\d\d)\.(\d\d) Holmes (morning|evening)\.txt$/.exec(
    name,
  )
  return aside ? aside[1] + "-" + aside.slice(2, 5).join("") : ""
}

export async function latest(
  home: string,
  dir = join(home, "digests"),
): Promise<Digest | undefined> {
  try {
    if (!lstatSync(dir).isDirectory()) {
      throw new Error("Invalid digest directory")
    }
  } catch (err: any) {
    if (err.code === "ENOENT") return
    throw err
  }
  const name = (await readdir(dir, { withFileTypes: true }))
    .filter((e) => e.isFile() && stamp(e.name))
    .map((e) => e.name)
    .sort((a, b) => stamp(a).localeCompare(stamp(b)))
    .at(-1)
  if (!name) return
  const file = await open(
    join(dir, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > 1_000_000) throw new Error("Invalid digest")
    const text = await file.readFile("utf8")
    // Holmes finishes a save with a newline. Never send an unfinished file or
    // the full-post JSON that some readers append for private archival.
    if (!text.endsWith("\n")) return
    const body = text.split(/^\s*```json[ \t]*\r?$/im, 1)[0]!.trim()
    if (body) return { id: stamp(name), body }
  } finally {
    await file.close()
  }
}

export function isPhone(channel: Channel) {
  return channel === "sms" || channel === "photon" || channel === "linq"
}

// Keep the original Markdown links readable in plain-text clients. Prevent
// untrusted quoted posts from turning into Slack user or broadcast mentions.
export function pages(digest: Digest, channel: Channel, sender = DEFAULT_SENDER) {
  let text = digest.body.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, "$1 ($2)")
  if (channel === "email") return [digestEmail(digest).text]
  if (channel === "slack") {
    text = text
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replace(/@(channel|everyone|here)\b/gi, "@\u200b$1")
  }
  const limit = isPhone(channel) ? 520 : channel === "telegram" ? 3800 : 3650
  const pieces: string[] = []
  while (text.length > limit) {
    let end = text.lastIndexOf("\n", limit)
    if (end < limit / 2) end = text.lastIndexOf(" ", limit)
    if (end < limit / 2) end = limit
    if (/[\uD800-\uDBFF]/.test(text[end - 1]!)) end--
    pieces.push(text.slice(0, end).trimEnd())
    text = text.slice(end).trimStart()
  }
  if (text) pieces.push(text)
  return pieces.map((body, i) => {
    const number = pieces.length > 1 ? ` (${i + 1}/${pieces.length})` : ""
    const hint = isPhone(channel) && i < pieces.length - 1 ? "\nReply MORE for the next part." : ""
    return `${sender} for Holmes · ${digest.id.slice(0, 10)} ${digest.id.slice(11, 13)}:${digest.id.slice(13, 15)}${number}\n\n${body}${hint}`
  })
}

/** What is known about an email an agent sends. Holmes can't see the mailbox. */
export const AGENT = {
  waiting: "waiting for your agent",
  given: "given to your agent, not confirmed",
  sent: "sent, as reported by your agent",
  unsent: "not sent, as reported by your agent",
} as const

export class Store {
  private db: Database
  constructor(home: string) {
    const dir = join(home, "channels")
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (!lstatSync(dir).isDirectory()) throw new Error("Invalid state directory")
    chmodSync(dir, 0o700)
    const path = join(dir, "state.sqlite")
    closeSync(openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600))
    chmodSync(path, 0o600)
    this.db = new Database(path)
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY, channel TEXT, digest TEXT, kind TEXT,
        status TEXT, note TEXT, created TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS resolutions (
        event TEXT PRIMARY KEY, result TEXT, created TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS preferences (
        target TEXT PRIMARY KEY, paused INTEGER DEFAULT 0, digest TEXT, page INTEGER
      );
      CREATE TABLE IF NOT EXISTS outbox (
        id TEXT PRIMARY KEY, kind TEXT, recipient TEXT, subject TEXT, body TEXT,
        mark TEXT, waiting INTEGER DEFAULT 1, given INTEGER DEFAULT 0
      );`)
  }
  /**
   * Reserve one message. Only `again` reopens it, and only when it is known that
   * nothing was sent: it was refused, or it is still waiting here for the agent.
   */
  claim(id: string, channel: Channel, digest: string, kind: string, note = "", again = false) {
    return this.db.transaction(() => {
      if (again) {
        const queued = this.db.run("DELETE FROM outbox WHERE id=? AND waiting=1", [id]).changes
        this.db.run("DELETE FROM events WHERE id=? AND (status='refused' OR ?)", [id, queued])
      }
      return this.db.run(
        "INSERT OR IGNORE INTO events (id,channel,digest,kind,status,note) VALUES (?,?,?,?,?,?)",
        [id, channel, digest, kind, "pending", note],
      ).changes === 1
    }).immediate()
  }
  finish(id: string, status: "accepted" | "uncertain" | "refused" | "saved" | (typeof AGENT)[keyof typeof AGENT]) {
    this.db.run("UPDATE events SET status=? WHERE id=?", [status, id])
  }
  /** Leave an email for the agent. A newer one of the same kind takes the place of one still waiting. */
  queue(id: string, kind: "digest" | "bookmarks", to: string, mail: { subject: string; text: string }, mark = "") {
    this.db.transaction(() => {
      this.db.run("UPDATE events SET status='replaced by a newer email' WHERE id IN (SELECT id FROM outbox WHERE kind=? AND waiting=1 AND id<>?)", [kind, id])
      this.db.run("DELETE FROM outbox WHERE kind=? AND waiting=1", [kind])
      this.db.run("INSERT OR REPLACE INTO outbox(id,kind,recipient,subject,body,mark) VALUES(?,?,?,?,?,?)",
        [id, kind, to, mail.subject, mail.text, mark])
      this.finish(id, AGENT.waiting)
    })()
  }
  /** Marked as given before it leaves, so a crash can't hand it out twice. */
  handOut(to: string) {
    return this.db.transaction(() => {
      const mail = this.db.query<{ id: string; subject: string; body: string }, [string]>(
        "SELECT id,subject,body FROM outbox WHERE waiting=1 AND given<3 AND recipient=? ORDER BY rowid LIMIT 1").get(to)
      if (!mail) return
      this.db.run("UPDATE outbox SET waiting=0, given=given+1 WHERE id=?", [mail.id])
      this.finish(mail.id, AGENT.given)
      return mail
    }).immediate()
  }
  /** An email that definitely wasn't sent can be handed out again, three times at most. */
  reportMail(id: string, sent: boolean) {
    return this.db.transaction(() => {
      const mail = this.db.query<{ kind: string; mark: string }, [string]>(
        "SELECT kind,mark FROM outbox WHERE id=? AND waiting=0").get(id)
      if (!mail) return
      if (sent) this.db.run("DELETE FROM outbox WHERE id=?", [id])
      else this.db.run("UPDATE outbox SET waiting=1 WHERE id=?", [id])
      this.finish(id, sent ? AGENT.sent : AGENT.unsent)
      return mail
    }).immediate()
  }
  state(target: string) {
    return this.db
      .query<{ paused: number; digest: string | null; page: number | null }, [string]>(
        "SELECT paused,digest,page FROM preferences WHERE target=?",
      )
      .get(target)
  }
  pause(target: string, paused: boolean) {
    this.db.run(
      "INSERT INTO preferences(target,paused) VALUES(?,?) ON CONFLICT(target) DO UPDATE SET paused=excluded.paused",
      [target, Number(paused)],
    )
  }
  progress(target: string, digest: string, page: number) {
    this.db.run(
      "INSERT INTO preferences(target,digest,page) VALUES(?,?,?) ON CONFLICT(target) DO UPDATE SET digest=excluded.digest,page=excluded.page",
      [target, digest, page],
    )
  }
  replies(pending = false) {
    const base = "SELECT e.id,e.created,e.channel,e.digest,substr(e.note,1,4000) AS note,r.result " +
      "FROM events e LEFT JOIN resolutions r ON r.event=e.id WHERE e.kind='reply' AND e.status='saved' "
    return this.db.query(base + (pending ? "AND r.event IS NULL ORDER BY e.rowid LIMIT 12" :
      "ORDER BY e.rowid DESC LIMIT 12")).all()
  }
  resolve(id: string, result: string) {
    return this.db.run("INSERT OR IGNORE INTO resolutions(event,result) SELECT id,? FROM events " +
      "WHERE id=? AND kind='reply' AND status='saved'", [result,id]).changes === 1
  }
  recent(inbox: boolean) {
    return this.db
      .query(
        inbox
          ? "SELECT created,channel,digest,note FROM events WHERE kind='reply' ORDER BY rowid DESC LIMIT 50"
          : "SELECT created,channel,digest,status FROM events WHERE kind IN ('digest','bookmarks') ORDER BY rowid DESC LIMIT 50",
      )
      .all()
  }
  close() {
    this.db.close()
  }
}
