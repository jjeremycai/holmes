import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Archive } from "../channels/src/bookmarks.ts"
import { Control } from "../channels/src/control.ts"
import worker from "../workers/bookmarks/src/index.ts"
import { LOGIN_HTML, PAGE_HTML } from "../workers/bookmarks/src/page.ts"
import { createD1 } from "./d1.ts"

const KEY = "synthetic-library-key-0123456789", ORIGIN = "https://library.example.workers.dev"
const ctx = { waitUntil() {}, passThroughOnException() {} }
const closing: (() => unknown)[] = []
afterEach(async () => { for (const close of closing.splice(0).reverse()) await close() })

function hosted(d1 = createD1(), extra = {}) {
  closing.push(d1.close)
  const env = { DB: d1.db, HOLMES_LIBRARY_KEY: KEY, ...extra }
  const calls: { path: string; posts: number }[] = []
  const state = { down: false, old: false }
  const request = (async (url: string, init: any) => {
    const path = new URL(url).pathname
    calls.push({ path: init.method + " " + path, posts: init.body ? JSON.parse(init.body).posts?.length ?? 0 : 0 })
    if (state.down) throw Error("offline")
    if (state.old && path === "/api/sync") return new Response("{}", { status: 404 })
    return worker.fetch(new Request(url, init), env, ctx)
  }) as unknown as typeof fetch
  const send = (path: string, init: any = {}) =>
    worker.fetch(new Request(path.startsWith("http") ? path : ORIGIN + path, init), env, ctx) as Promise<Response>
  const api = async (path: string, body?: unknown, method = body ? "POST" : "GET") =>
    (await send(path, { method, headers: { Authorization: "Bearer " + KEY, "X-Holmes": "settings" }, ...body ? { body: JSON.stringify(body) } : {} })).json() as any
  return { ...d1, env, calls, state, request, send, api }
}
type Hosted = ReturnType<typeof hosted>

function device(library: Hosted, autoPush = false) {
  const home = mkdtempSync(join(tmpdir(), "holmes-library-"))
  writeFileSync(join(home, "library.json"), JSON.stringify({ url: ORIGIN, key: KEY, autoPush }))
  const control = new Control(home, { read: async () => ({}), write: async () => {} }, {}, library.request, async () => "{}", 5)
  const act = async (action: string, options = {}) => {
    const reply = await control.handle({ action, ...options })
    if (reply.error) throw new Error(reply.error)
    return reply
  }
  const settled = async () => {
    for (;;) {
      const state = await act("library", { count: true })
      if (!state.running) return state
      await Bun.sleep(2)
    }
  }
  const sync = async () => { await act("librarySync"); return settled() }
  const upload = async () => { const { token } = await sync(); await act("libraryUpload", { confirm: token }); return settled() }
  const list = (filter = {}) => act("bookmarks", { filter })
  const archive = <T>(use: (archive: Archive) => T) => { const a = new Archive(home); try { return use(a) } finally { a.close() } }
  closing.push(() => control.stop(), () => rmSync(home, { recursive: true, force: true }))
  return { home, act, settled, sync, upload, list, archive }
}
const post = (n: number, more = {}) => ({
  id: String(7_000_000 + n), url: `https://x.com/potter${n % 9}/status/${7_000_000 + n}`, text: `Kiln note ${n} at the café in Łódź`, original: "",
  handle: "potter" + n % 9, name: "Ana", avatar: "", posted: 1_700_000_000_000 + n, pictures: [], links: [], folders: [] as string[], ...more,
})
const posts = (from: number, to: number, more = {}) => Array.from({ length: to - from }, (_, i) => post(from + i, more))

test("generated pages match their source, and hold nothing the policy would block", async () => {
  const check = Bun.spawnSync(["python3", join(import.meta.dir, "../assets/embed.py"), "--check"])
  expect(check.stderr.toString()).toBe("")
  for (const html of [PAGE_HTML, LOGIN_HTML]) expect(html).not.toMatch(/ style=| on\w+=|javascript:/)
  for (const word of ["Check X", "Import", "email", "/routes"]) expect(PAGE_HTML.replace(/<style>.*<\/style>/s, "")).not.toContain(word)
})

test("nothing in the archive is uploaded until the user agrees to the number", async () => {
  const library = hosted(), a = device(library, true)
  a.archive((x) => x.add(posts(0, 30, { folders: ["Kilns"] }), "newest"))
  await a.list()
  await a.act("bookmarkFolder", { name: "Empty" })
  await Bun.sleep(30)
  expect(library.calls).toEqual([])
  const state = await a.sync()
  expect(state).toMatchObject({ sending: false, waiting: 30, host: "library.example.workers.dev" })
  expect(library.calls.every((c) => c.path.startsWith("GET"))).toBe(true)
  expect((await library.api("/api/status")).count).toBe(0)

  a.archive((x) => x.add([post(30)], "newest"))
  expect(a.act("libraryUpload", { confirm: state.token })).rejects.toThrow("Review the upload again")
  expect((await a.act("library")).sending).toBe(false)
  expect(await a.upload()).toMatchObject({ sending: true, waiting: 0, problem: "" })
  const online = await library.api("/control", { action: "bookmarks", filter: {} })
  expect(online.total).toBe(31)
  expect(online.folders).toEqual([{ name: "Empty", count: 0 }, { name: "Kilns", count: 30 }])

  // From here changes follow on their own, and only what changed.
  library.calls.length = 0
  await a.act("bookmarkFile", { id: post(3).id, folder: "Empty", on: true })
  expect((await a.list()).library).toMatchObject({ host: "library.example.workers.dev", auto: true })
  await Bun.sleep(40)
  await a.settled()
  expect((await library.api("/control", { action: "bookmarkOpen", id: post(3).id })).folders).toEqual(["Empty", "Kilns"])
  expect(library.calls.filter((c) => c.path === "POST /api/sync")).toEqual([{ path: "POST /api/sync", posts: 0 }])

  await a.act("libraryStop")
  a.archive((x) => x.add([post(31)], "newest"))
  expect((await a.sync()).waiting).toBe(1)
  expect((await library.api("/api/status")).count).toBe(31)
})

test("two computers reach the same 1,300 posts through interruptions, without duplicates", async () => {
  const library = hosted(), a = device(library), b = device(library)
  a.archive((x) => x.add(posts(0, 1300), "newest"))
  a.archive((x) => { x.createFolder("Łódź 窯"); for (let i = 0; i < 1300; i += 5) x.file(post(i).id, "Łódź 窯", true) })
  const { token } = await a.sync()
  await a.act("libraryUpload", { confirm: token })
  while (library.calls.filter((c) => c.posts).length < 4) await Bun.sleep(1)
  library.state.down = true
  const halted = await a.settled()
  expect(halted.problem).toContain("Couldn’t reach your library")
  expect(halted.waiting).toBeGreaterThan(0)
  expect(halted.waiting).toBeLessThan(1300)
  library.state.down = false
  library.calls.length = 0
  expect((await a.sync()).waiting).toBe(0)
  const sent = library.calls.reduce((n, c) => n + c.posts, 0)
  expect(sent).toBe(halted.waiting)

  expect((await b.sync()).message).toContain("1300 new here")
  const inB = await b.list({ query: "lodz" }), inA = await a.list({ query: "lodz" })
  expect(inB).toMatchObject({ matches: 1300, total: 1300, unfiled: 1040, folders: [{ name: "Łódź 窯", count: 260 }] })
  expect(inB.items).toEqual(inA.items)
  // Pulled posts aren't new from X, so no email or check counts them.
  expect(inB.fresh).toBe(0)
  expect(b.archive((x) => x.listed(post(1).id))).toBe(false)
  library.calls.length = 0
  await a.sync(); await b.sync()
  expect(library.calls).toHaveLength(2)
})

test("folders and edits merge from both sides, and a removal online keeps the local copy", async () => {
  const library = hosted(), a = device(library), b = device(library)
  a.archive((x) => x.add(posts(0, 5, { folders: ["Old", "Both"] }), "newest"))
  await a.upload(); await b.sync(); await b.upload()

  a.archive((x) => { x.createFolder("From A"); x.file(post(1).id, "From A", true); x.file(post(1).id, "Old", false) })
  b.archive((x) => { x.createFolder("From B"); x.file(post(1).id, "From B", true) })
  await library.api("/control", { action: "bookmarkFile", id: post(1).id, folder: "Both", on: false })
  for (const one of [a, b, a]) await one.sync()
  for (const one of [a, b]) expect((await one.act("bookmarkOpen", { id: post(1).id })).folders).toEqual(["From A", "From B"])

  // A deleted folder goes everywhere.
  b.archive((x) => x.deleteFolder("Old"))
  await b.sync(); await a.sync()
  expect((await a.list()).folders.map((f: any) => f.name)).toEqual(["Both", "From A", "From B"])
  await library.api("/control", { action: "bookmarkFolderDelete", name: "Both" })
  await a.sync(); await b.sync()
  for (const one of [a, b]) expect((await one.list()).folders.map((f: any) => f.name)).toEqual(["From A", "From B"])
  expect((await library.api("/control", { action: "bookmarks" })).folders).toHaveLength(2)

  // Blanks are filled from either side.
  b.archive((x) => x.add([post(2, { text: "", name: "", avatar: "https://pbs.twimg.com/a.jpg" })], "newest"))
  await b.sync(); await a.sync()
  expect(await a.act("bookmarkOpen", { id: post(2).id })).toMatchObject({ text: post(2).text, name: "Ana", avatar: "https://pbs.twimg.com/a.jpg" })

  await library.api("/control", { action: "bookmarkRemove", id: post(4).id })
  for (const one of [a, b, a]) expect((await one.sync()).waiting).toBe(0)
  a.archive((x) => x.add([post(4, { text: "Changed" })], "newest"))
  await a.sync()
  expect((await a.list()).total).toBe(5)
  expect((await library.api("/api/status")).count).toBe(4)
  // A sync by an older route skips it too. Saving it again brings it back.
  await library.api("/api/bookmarks?sync=1", { id: post(4).id, text: "again" })
  expect((await library.api("/api/status")).count).toBe(4)
  await library.api("/api/bookmarks", { id: post(4).id, text: "again" })
  await a.sync()
  expect((await library.api("/control", { action: "bookmarkOpen", id: post(4).id })).text).toBe("Changed")
})

test("another library behind the same address, or an old one, gets nothing unasked", async () => {
  const library = hosted(), a = device(library)
  a.archive((x) => x.add(posts(0, 3), "newest"))
  await a.upload()
  library.sqlite.exec("UPDATE meta SET value='another' WHERE key='library'; DELETE FROM bookmarks; DELETE FROM search")
  expect(await a.sync()).toMatchObject({ sending: false, waiting: 3 })
  expect((await library.api("/api/status")).count).toBe(0)
  library.state.old = true
  expect((await a.sync()).problem).toContain("older version")
  writeFileSync(join(a.home, "library.json"), JSON.stringify({ url: "http://library.example", key: KEY }))
  expect(a.act("librarySync")).rejects.toThrow("Check the library URL")
  expect((await a.list()).total).toBe(3)
})

test("rows from before the new design keep working, and a missing migration says so", async () => {
  const library = hosted(createD1(1))
  const insert = library.sqlite.prepare("INSERT INTO bookmarks VALUES(?,?,?,?,?,?,?,1,?,?)")
  for (let i = 0; i < 2500; i++)
    insert.run(String(9_000_000 + i), "https://x.com/i/web/status/" + (9_000_000 + i), i % 2 ? "potter" : "Two Words", "Łódź " + i, i % 10 ? "" : "kilns", i % 10 ? "user" : "match", "agent", 1_700_000_000_000 + i, 1)
  const early = await library.send("/api/status", { headers: { Authorization: "Bearer " + KEY } })
  expect(early.status).toBe(503)
  expect(await early.text()).toContain("db:migrations:apply")
  library.migrate()
  expect(await library.api("/api/status")).toEqual({ ok: true, count: 2500 })
  const old = await library.api("/api/bookmarks?limit=500&q=" + encodeURIComponent("Łódź 2499"))
  expect(old.bookmarks).toEqual([{ id: "9002499", url: "https://x.com/i/web/status/9002499", author: "potter", text: "Łódź 2499", interest: "", kind: "user", route: "agent", confirmed: true, at: 1_700_000_002_499 }])
  const page = await library.api("/control", { action: "bookmarks", filter: { query: "lodz", matches: true } })
  expect(page).toMatchObject({ matches: 250, total: 2500 })
  expect(page.items[0]).toMatchObject({ saved: 1_700_000_002_490, name: "Two Words", handle: "" })

  // An older Holmes adds a note. On a full copy it only fills blanks, and the order holds.
  const a = device(library)
  await a.sync()
  a.archive((x) => x.add([post(1)], "newest", 5))
  await a.upload()
  await library.api("/api/bookmarks", { bookmarks: [{ id: post(1).id, author: "someone", text: "short", interest: "kilns", at: Date.now() }] })
  expect(await library.api("/control", { action: "bookmarkOpen", id: post(1).id })).toMatchObject({ text: post(1).text, handle: "potter1", interest: "kilns" })
  expect((await library.api("/control", { action: "bookmarks", filter: { sort: "added-old" } })).items[0].id).toBe(post(1).id)
  await library.api("/api/bookmarks", { id: "9100000", at: 0 })
  expect((await library.api("/api/bookmarks?q=9100000")).bookmarks[0].at).toBe(0)
})

test("every route is closed without the key, and the page's own requests can't be forged", async () => {
  const library = hosted()
  for (const secret of [undefined, "short", "replace-with-openssl-rand-hex-32"])
    for (const path of ["/", "/api/status", "/api/sync"])
      expect((await worker.fetch(new Request(ORIGIN + path), { ...library.env, HOLMES_LIBRARY_KEY: secret }, ctx)).status).toBe(503)
  const routes = ["GET /", "GET /api/status", "GET /api/bookmarks", "POST /api/bookmarks", "GET /api/sync", "POST /api/sync", "POST /control", "DELETE /api/bookmarks/1", "GET /nothing"]
  for (const route of routes) {
    const [method, path] = route.split(" ")
    for (const headers of [{}, { Authorization: "Bearer wrong-key-0123456789" }, { Cookie: "__Host-holmes_lib=9999999999.00" }])
      expect((await library.send(path!, { method, headers })).status).toBe(401)
  }
  const unlock = await library.send("/unlock", { method: "POST", headers: { Origin: ORIGIN }, body: new URLSearchParams({ key: KEY }) })
  const cookie = unlock.headers.get("Set-Cookie")!
  expect(cookie).toMatch(/^__Host-holmes_lib=.*Path=\/; HttpOnly; SameSite=Strict; Secure$/)
  const own = { Cookie: cookie.split(";")[0]!, Origin: ORIGIN, "X-Holmes": "settings" }, body = JSON.stringify({ action: "bookmarks" })
  expect((await library.send("/control", { method: "POST", headers: own, body })).status).toBe(200)
  for (const headers of [{ ...own, Origin: "https://evil.example" }, { ...own, Origin: "null" }, { ...own, "X-Holmes": "" }])
    expect((await library.send("/control", { method: "POST", headers, body })).status).toBe(403)
  expect((await library.send("/unlock", { method: "POST", headers: { Origin: "https://evil.example" }, body: "key=" + KEY })).status).toBe(403)
  expect((await library.send("/api/bookmarks/%E0%A4%A", { method: "DELETE", headers: own })).status).toBe(400)

  const page = await library.send("/", { headers: own }), policy = page.headers.get("Content-Security-Policy")!
  expect(policy).not.toContain("unsafe")
  expect(policy).toMatch(/^default-src 'none'; style-src 'sha256-\S+'; script-src 'sha256-\S+'; connect-src 'self'; img-src data: https:\/\/pbs\.twimg\.com; form-action 'self'; frame-ancestors 'none'; base-uri 'none'$/)
  expect(page.headers.get("X-Robots-Tag")).toContain("noindex")
  // Anything stricter makes browsers send "Origin: null" with the sign-in and Lock forms.
  for (const one of [page, await library.send("/")]) expect(one.headers.get("Referrer-Policy")).toBe("same-origin")
  const plain = await library.send("http://library.example.workers.dev/?q=a")
  expect([plain.status, plain.headers.get("Location")]).toEqual([308, ORIGIN + "/?q=a"])
  expect((await library.send("http://library.example.workers.dev/unlock", { method: "POST", body: "key=" + KEY })).status).toBe(400)
  const title = await worker.fetch(new Request(ORIGIN), { ...library.env, HOLMES_LIBRARY_TITLE: "<b>$& mine" }, ctx)
  expect(await title.text()).toContain("<title>&lt;b&gt;$&amp; mine</title>")
})

test("guesses are limited, and hostile posts are refused or kept as plain data", async () => {
  let left = 2
  const library = hosted(createD1(), { LOGIN_LIMIT: { limit: async () => ({ success: left-- > 0 }) } })
  const guess = (key: string) => library.send("/unlock", { method: "POST", headers: { Origin: ORIGIN }, body: new URLSearchParams({ key }) })
  expect([(await guess("a")).status, (await guess("b")).status, (await guess(KEY)).status]).toEqual([401, 401, 429])
  const order = 1, good = { ...post(1), order }
  for (const bad of [{ ...good, url: "javascript:alert(1)" }, { ...good, id: "../1" }, { ...good, order: "1" }, null])
    expect(await library.api("/api/sync", { posts: [bad] })).toEqual({ error: "Invalid post." })
  await library.api("/api/sync", { posts: [{ ...good, avatar: "https://evil.example/a.png", pictures: [{ url: "https://evil.example/b.png" }], links: [{ url: "https://t.co/a", to: "javascript:1" }] }] })
  expect(await library.api("/control", { action: "bookmarkOpen", id: good.id })).toMatchObject({ avatar: "", pictures: [], links: [] })
  expect((await library.send("/api/sync", { method: "POST", headers: { Authorization: "Bearer " + KEY }, body: "x".repeat(600_000) })).status).toBe(413)
  expect(await library.api("/api/sync", { posts: posts(0, 101) })).toEqual({ error: "Send at most 100 posts per request." })
  // A folder limit per post holds, as it does on the computer.
  const names = Array.from({ length: 30 }, (_, i) => "F" + i)
  await library.api("/api/sync", { folders: names, add: names.map((folder) => ({ post: good.id, folder })) })
  expect((await library.api("/control", { action: "bookmarkOpen", id: good.id })).folders).toHaveLength(20)
})
