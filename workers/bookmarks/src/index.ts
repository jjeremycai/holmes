import { LOGIN_HTML, LOGIN_STYLE, PAGE_HTML, PAGE_SCRIPT, PAGE_STYLE } from "./page.ts"
import { type Filter, folderKey, folderNames, isId, MOST_FOLDERS, MOST_SENT, Notice, shared, type Shared, text } from "./post.ts"
import { type Filing, type Note, Store, Unprepared } from "./store.ts"
import type { Env, RateLimit, WorkerExecutionContext, WorkerExportedHandler } from "./types.ts"

const MAX_BODY_BYTES = 524_288
const MAX_BATCH = 200
const SESSION_TTL_SEC = 30 * 24 * 3600

const BASE_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
}

/** Only this page's own style and script run, and only X's pictures load. */
const htmlHeaders = (style: string, script?: string) => ({
  ...BASE_HEADERS,
  // With no-referrer, browsers send "Origin: null" with a form, and it couldn't be told from a forged one.
  "Referrer-Policy": "same-origin",
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy": `default-src 'none'; style-src ${style}; ${script
    ? `script-src ${script}; connect-src 'self'; img-src data: https://pbs.twimg.com` : "img-src data:"
  }; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
})

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...BASE_HEADERS, "Content-Type": "application/json; charset=utf-8" },
  })
}
const plainResponse = (body: string, status: number) => new Response(body, { status, headers: BASE_HEADERS })

/** Long enough, and not an example or a few characters repeated. Any generated key passes. */
const usableKey = (key: string) =>
  key.length >= 16 && new Set(key).size > 4 && !/^(replace|change|your|example|insert|placeholder)([-_ ]|me|this|key|secret)/i.test(key)

async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder()
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ])
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (left: ArrayBuffer, right: ArrayBuffer) => boolean
  }
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(ha, hb)
  }
  const ua = new Uint8Array(ha)
  const ub = new Uint8Array(hb)
  let diff = 0
  for (let i = 0; i < 32; i++) diff |= ua[i]! ^ ub[i]!
  return diff === 0
}

function toHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
}

async function signSession(secret: string, exp: number): Promise<string> {
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode("holmes-bookmarks-session-v1:" + secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const payload = String(exp)
  const sig = toHex(await crypto.subtle.sign("HMAC", key, encoder.encode(payload)))
  return `${payload}.${sig}`
}

async function verifySession(secret: string, token: string): Promise<boolean> {
  const dot = token.indexOf(".")
  if (dot <= 0) return false
  const exp = Number(token.slice(0, dot))
  if (!Number.isInteger(exp) || exp * 1000 <= Date.now()) return false
  const expected = await signSession(secret, exp)
  return constantTimeEqual(token, expected)
}

function cookieName(url: URL): string {
  return url.protocol === "https:" ? "__Host-holmes_lib" : "holmes_lib"
}

function readCookie(header: string | null, name: string): string {
  if (!header) return ""
  for (const part of header.split(";")) {
    const idx = part.indexOf("=")
    if (idx > 0 && part.slice(0, idx).trim() === name) {
      return part.slice(idx + 1).trim()
    }
  }
  return ""
}

function setSessionCookie(url: URL, value: string, maxAge: number): string {
  const secure = url.protocol === "https:" ? "; Secure" : ""
  return `${cookieName(url)}=${value}; Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=Strict${secure}`
}

async function authenticate(
  request: Request,
  url: URL,
  secret: string,
): Promise<"bearer" | "cookie" | null> {
  const auth = request.headers.get("Authorization") ?? ""
  if (auth.startsWith("Bearer ")) {
    const token = auth.slice(7).trim()
    if (token && (await constantTimeEqual(token, secret))) return "bearer"
    return null
  }
  const cookie = readCookie(request.headers.get("Cookie"), cookieName(url))
  if (cookie && (await verifySession(secret, cookie))) return "cookie"
  return null
}

async function readBoundedText(request: Request, limit = MAX_BODY_BYTES): Promise<string> {
  const declared = Number(request.headers.get("Content-Length") ?? "0")
  if (declared > limit) throw new RangeError("Payload too large")
  if (!request.body) return ""
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > limit) {
      await reader.cancel()
      throw new RangeError("Payload too large")
    }
    chunks.push(value)
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(merged)
}

function parsePostId(raw: unknown): string {
  if (typeof raw !== "string") throw new Notice("Bookmark post ID is required.")
  const s = raw.trim()
  if (/^\d{1,19}$/.test(s)) return s
  let parsed: URL
  try {
    parsed = new URL(s)
  } catch {
    throw new Notice("Give the post's x.com URL or numeric ID.")
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Notice("Give the post's x.com URL or numeric ID.")
  }
  const host = parsed.hostname.toLowerCase()
  if (
    host !== "x.com" &&
    host !== "twitter.com" &&
    host !== "www.x.com" &&
    host !== "www.twitter.com" &&
    host !== "mobile.x.com" &&
    host !== "mobile.twitter.com"
  ) {
    throw new Notice("Give the post's x.com URL or numeric ID.")
  }
  const parts = parsed.pathname.split("/")
  for (let i = 1; i < parts.length - 1; i++) {
    if (parts[i]?.toLowerCase() === "status" && /^\d{1,19}$/.test(parts[i + 1] ?? "")) {
      return parts[i + 1]!
    }
  }
  throw new Notice("Give the post's x.com URL or numeric ID.")
}

function normalizeBookmark(raw: unknown): Note {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Notice("Invalid bookmark entry.")
  }
  const item = raw as Record<string, unknown>
  const id = parsePostId(item.id ?? item.post)
  const rawAuthor = typeof item.author === "string" ? item.author.trim().replace(/^@/, "").trim() : ""
  if (rawAuthor.length > 80 || /[\x00-\x1f\x7f]/.test(rawAuthor)) {
    throw new Notice("Invalid author name.")
  }
  const text = typeof item.text === "string" ? item.text.trim() : ""
  if ([...text].length > 25_000) throw new Notice("Bookmark text exceeds 25,000 characters.")
  const interest = typeof item.interest === "string" ? item.interest.trim() : ""
  if (interest.length > 1024) throw new Notice("Bookmark interest exceeds limit.")
  const kind = item.kind === "match" || interest.length > 0 ? "match" : item.kind === undefined || item.kind === "user" ? "user" : null
  if (!kind) throw new Notice("Invalid bookmark kind.")
  const route =
    item.route === undefined
      ? "agent"
      : item.route === "api" || item.route === "browser" || item.route === "agent"
        ? item.route
        : null
  if (!route) throw new Notice("Invalid bookmark route.")
  const confirmed = item.confirmed === undefined ? true : Boolean(item.confirmed)
  // No time means it was saved just now. 0 means the sender doesn't know.
  const at = typeof item.at === "number" && Number.isFinite(item.at) && item.at > 0 ? Math.trunc(item.at) : null
  const handle = /^\w{1,15}$/.test(rawAuthor) ? rawAuthor : ""
  return {
    id,
    url: `https://x.com/i/web/status/${id}`,
    author: rawAuthor,
    handle,
    name: handle ? "" : rawAuthor,
    text,
    interest,
    kind,
    route,
    confirmed,
    order: at ?? Date.now(),
    saved: at ?? (item.at === 0 ? null : Date.now()),
  }
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
}

function loginPage(title: string, status: number, error = "") {
  const html = LOGIN_HTML.replace("@TITLE@", () => escapeHtml(title))
    .replace("@ERROR@", () => error && `<p class="error" role="alert">${escapeHtml(error)}</p>`)
  return new Response(html, { status, headers: htmlHeaders(LOGIN_STYLE) })
}

/** Cloudflare's own counter. It is per location and approximate, so it slows guessing but isn't the lock. */
async function allowed(limit: RateLimit | undefined, request: Request) {
  return !limit || (await limit.limit({ key: request.headers.get("CF-Connecting-IP") ?? "unknown" })).success
}

async function readJson(request: Request): Promise<any> {
  const body = await readBoundedText(request)
  try {
    return JSON.parse(body)
  } catch {
    throw new Notice("Invalid JSON body.")
  }
}

/** The Bookmarks page's requests. They are the ones Holmes answers on the user's computer. */
async function control(store: Store, input: any) {
  const id = text(input?.id, 80)
  switch (input?.action) {
    case "bookmarks":
      break
    case "bookmarkOpen":
      return store.one(id)
    case "bookmarkFolder":
      await store.createFolder(input.name)
      break
    case "bookmarkFolderDelete":
      await store.receive({ unfolders: [text(input.name, 200)] })
      break
    case "bookmarkFile":
      await store.file(id, input.folder, input.on === true)
      break
    case "bookmarkRemove":
      if (!(await store.remove(id))) throw new Notice("That bookmark is no longer here. Reload the page.")
      return { ok: true }
    default:
      throw new Notice("Unknown action.")
  }
  const filter: Filter = input.filter && typeof input.filter === "object" ? input.filter : {}
  return store.list(filter)
}

/** One batch from an archive. Posts come whole. Folders come as what was added and dropped. */
async function receive(store: Store, input: any) {
  const list: unknown[] = Array.isArray(input?.posts) ? input.posts : []
  if (list.length > MOST_SENT) throw new Notice(`Send at most ${MOST_SENT} posts per request.`)
  const posts: Shared[] = []
  for (const item of list) {
    const post = shared(item)
    if (!post) throw new Notice("Invalid post.")
    posts.push(post)
  }
  const filings = (value: unknown): Filing[] =>
    (Array.isArray(value) ? value : []).slice(0, 5000).flatMap((filing: any) =>
      isId(filing?.post) ? folderNames([filing.folder], 1).map((name) => ({ post: filing.post as string, key: folderKey(name) })) : [])
  return store.receive({
    posts, add: filings(input?.add), drop: filings(input?.drop),
    folders: folderNames(input?.folders, MOST_FOLDERS), unfolders: folderNames(input?.unfolders, MOST_FOLDERS),
  })
}

async function respond(request: Request, env: Env, url: URL, secret: string): Promise<Response> {
  const title = env.HOLMES_LIBRARY_TITLE?.trim() || "Bookmarks · Holmes"
  const method = request.method.toUpperCase()
  const sameOrigin = request.headers.get("Origin") === url.origin

  if (url.pathname === "/unlock" && method === "POST") {
    if (!sameOrigin) return plainResponse("Forbidden", 403)
    if (!(await allowed(env.LOGIN_LIMIT, request))) return loginPage(title, 429, "Too many tries. Wait a minute, then try again.")
    const provided = (new URLSearchParams(await readBoundedText(request, 8192)).get("key") ?? "").trim()
    if (!provided || !(await constantTimeEqual(provided, secret))) return loginPage(title, 401, "Invalid library key.")
    const session = await signSession(secret, Math.floor(Date.now() / 1000) + SESSION_TTL_SEC)
    return new Response(null, {
      status: 303,
      headers: { ...BASE_HEADERS, Location: "/", "Set-Cookie": setSessionCookie(url, session, SESSION_TTL_SEC) },
    })
  }
  if (url.pathname === "/logout" && method === "POST") {
    if (!sameOrigin) return plainResponse("Forbidden", 403)
    return new Response(null, {
      status: 303,
      headers: { ...BASE_HEADERS, Location: "/", "Set-Cookie": setSessionCookie(url, "", 0) },
    })
  }

  if (request.headers.has("Authorization") && !(await allowed(env.API_LIMIT, request)))
    return jsonResponse({ error: "Too many requests. Wait a minute, then try again." }, 429)
  const authKind = await authenticate(request, url, secret)

  if (url.pathname === "/" && method === "GET") {
    if (!authKind) return loginPage(title, 401)
    return new Response(PAGE_HTML.replace("@TITLE@", () => escapeHtml(title)), { headers: htmlHeaders(PAGE_STYLE, PAGE_SCRIPT) })
  }
  if (!authKind) return jsonResponse({ error: "Unauthorized." }, 401)
  if (authKind === "cookie" && method !== "GET" && !sameOrigin) return jsonResponse({ error: "Forbidden." }, 403)

  const store = new Store(env.DB)
  const route = `${method} ${url.pathname}`
  if (route === "POST /control") {
    // A form on another site can't send this header.
    if (request.headers.get("X-Holmes") !== "settings") return jsonResponse({ error: "Forbidden." }, 403)
    const input = await readJson(request)
    await store.ready()
    try {
      return jsonResponse(await control(store, input))
    } catch (error) {
      // The page shows these as they are.
      if (error instanceof Notice) return jsonResponse({ error: error.message })
      throw error
    }
  }
  if (route === "GET /api/status") {
    await store.ready()
    return jsonResponse({ ok: true, count: (await store.counts()).all })
  }
  if (route === "GET /api/bookmarks") {
    await store.ready()
    const asked = Math.trunc(Number(url.searchParams.get("limit") ?? "100"))
    return jsonResponse(await store.notes({
      q: url.searchParams.get("q") ?? "", kind: url.searchParams.get("kind") ?? "all",
      limit: Number.isFinite(asked) ? Math.min(Math.max(asked, 1), 500) : 100,
    }))
  }
  if (route === "POST /api/bookmarks") {
    const parsed = await readJson(request)
    const list: unknown[] = Array.isArray(parsed?.bookmarks) ? parsed.bookmarks : [parsed]
    if (list.length > MAX_BATCH) throw new Notice(`Send at most ${MAX_BATCH} bookmarks per request.`)
    const notes = list.map(normalizeBookmark)
    await store.ready()
    await store.note(notes, url.searchParams.get("sync") === "1")
    return jsonResponse({ ok: true, stored: notes.length, total: (await store.counts()).all })
  }
  if (route === "GET /api/sync") {
    await store.ready()
    const asked = Math.trunc(Number(url.searchParams.get("limit") ?? "200"))
    return jsonResponse(await store.since(url.searchParams.get("after") ?? "", Number.isFinite(asked) ? Math.min(Math.max(asked, 1), 200) : 200))
  }
  if (route === "POST /api/sync") {
    const input = await readJson(request)
    await store.ready()
    return jsonResponse(await receive(store, input))
  }
  if (method === "DELETE" && url.pathname.startsWith("/api/bookmarks/")) {
    const id = url.pathname.slice("/api/bookmarks/".length)
    if (!isId(id)) throw new Notice("Invalid bookmark ID.")
    await store.ready()
    return jsonResponse({ ok: true, deleted: await store.remove(id) })
  }
  return jsonResponse({ error: "Not found." }, 404)
}

export default {
  async fetch(request: Request, env: Env, _ctx: WorkerExecutionContext): Promise<Response> {
    const secret = env.HOLMES_LIBRARY_KEY?.trim() ?? ""
    // The example in .dev.vars.example is public, so it is no key at all.
    if (!usableKey(secret)) {
      return jsonResponse(
        { error: "Set HOLMES_LIBRARY_KEY to your own generated secret (openssl rand -hex 32) before using the Holmes Bookmarks Worker." },
        503,
      )
    }
    const url = new URL(request.url)
    if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
      if (request.method !== "GET") return jsonResponse({ error: "Use https." }, 400)
      url.protocol = "https:"
      return new Response(null, { status: 308, headers: { ...BASE_HEADERS, Location: url.href } })
    }
    try {
      return await respond(request, env, url, secret)
    } catch (error) {
      if (error instanceof RangeError) return jsonResponse({ error: "Payload too large." }, 413)
      if (error instanceof Notice) return jsonResponse({ error: error.message }, 400)
      if (error instanceof Unprepared)
        return jsonResponse({ error: "The database is not up to date. Run npm run db:migrations:apply in the Worker’s folder." }, 503)
      console.error(JSON.stringify({
        message: "holmes-bookmarks error", path: url.pathname, error: error instanceof Error ? error.message : "Unknown error",
      }))
      return jsonResponse({ error: "Internal server error." }, 500)
    }
  },
} satisfies WorkerExportedHandler<Env>
