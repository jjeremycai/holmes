import type { D1Database, Env, WorkerExecutionContext, WorkerExportedHandler } from "./types.ts"

export interface BookmarkRecord {
  id: string
  url: string
  author: string
  text: string
  interest: string
  kind: "user" | "match"
  route: "api" | "browser" | "agent"
  confirmed: boolean
  at: number
}

interface BookmarkRow {
  id: string
  url: string
  author: string
  text: string
  interest: string
  kind: string
  route: string
  confirmed: number
  saved_at: number
}

const MAX_BODY_BYTES = 524_288
const MAX_BATCH = 200
const SESSION_TTL_SEC = 30 * 24 * 3600

const BASE_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
}

const HTML_HEADERS = {
  ...BASE_HEADERS,
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
}

function jsonResponse(body: unknown, status = 200, extra: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...BASE_HEADERS, "Content-Type": "application/json; charset=utf-8", ...extra },
  })
}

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
  if (typeof raw !== "string") throw new Error("Bookmark post ID is required.")
  const s = raw.trim()
  if (/^\d{1,19}$/.test(s)) return s
  let parsed: URL
  try {
    parsed = new URL(s)
  } catch {
    throw new Error("Give the post's x.com URL or numeric ID.")
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Give the post's x.com URL or numeric ID.")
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
    throw new Error("Give the post's x.com URL or numeric ID.")
  }
  const parts = parsed.pathname.split("/")
  for (let i = 1; i < parts.length - 1; i++) {
    if (parts[i]?.toLowerCase() === "status" && /^\d{1,19}$/.test(parts[i + 1] ?? "")) {
      return parts[i + 1]!
    }
  }
  throw new Error("Give the post's x.com URL or numeric ID.")
}

function normalizeBookmark(raw: unknown): BookmarkRecord {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid bookmark entry.")
  }
  const item = raw as Record<string, unknown>
  const id = parsePostId(item.id ?? item.post)
  const rawAuthor = typeof item.author === "string" ? item.author.trim().replace(/^@/, "").trim() : ""
  if (rawAuthor.length > 80 || /[\x00-\x1f\x7f]/.test(rawAuthor)) {
    throw new Error("Invalid author name.")
  }
  const text = typeof item.text === "string" ? item.text.trim() : ""
  if ([...text].length > 25_000) throw new Error("Bookmark text exceeds 25,000 characters.")
  const interest = typeof item.interest === "string" ? item.interest.trim() : ""
  if (interest.length > 1024) throw new Error("Bookmark interest exceeds limit.")
  const kind = item.kind === "match" || interest.length > 0 ? "match" : item.kind === undefined || item.kind === "user" ? "user" : null
  if (!kind) throw new Error("Invalid bookmark kind.")
  const route =
    item.route === undefined
      ? "agent"
      : item.route === "api" || item.route === "browser" || item.route === "agent"
        ? item.route
        : null
  if (!route) throw new Error("Invalid bookmark route.")
  const confirmed = item.confirmed === undefined ? true : Boolean(item.confirmed)
  const at =
    typeof item.at === "number" && Number.isFinite(item.at) && item.at > 0
      ? Math.trunc(item.at)
      : Date.now()
  return {
    id,
    url: `https://x.com/i/web/status/${id}`,
    author: rawAuthor,
    text,
    interest,
    kind,
    route,
    confirmed,
    at,
  }
}

async function ensureSchema(db: D1Database): Promise<void> {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS bookmarks (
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
      )`,
    )
    .run()
}

function rowToRecord(row: BookmarkRow): BookmarkRecord {
  return {
    id: row.id,
    url: row.url,
    author: row.author,
    text: row.text,
    interest: row.interest,
    kind: row.kind === "match" ? "match" : "user",
    route: row.route === "api" || row.route === "browser" ? row.route : "agent",
    confirmed: Boolean(row.confirmed),
    at: Number(row.saved_at),
  }
}

async function queryBookmarks(
  db: D1Database,
  opts: { q?: string; kind?: string; limit?: number },
): Promise<{ bookmarks: BookmarkRecord[]; total: number }> {
  await ensureSchema(db)
  const clauses: string[] = []
  const params: unknown[] = []
  if (opts.kind === "match" || opts.kind === "user") {
    clauses.push("kind = ?")
    params.push(opts.kind)
  }
  const q = opts.q?.trim() ?? ""
  if (q) {
    const escaped = "%" + q.replace(/[\\%_]/g, "\\$&") + "%"
    clauses.push("(text LIKE ? ESCAPE '\\' OR author LIKE ? ESCAPE '\\' OR interest LIKE ? ESCAPE '\\' OR id = ?)")
    params.push(escaped, escaped, escaped, q.replace(/^@/, ""))
  }
  const where = clauses.length ? "WHERE " + clauses.join(" AND ") : ""
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500)
  const [rows, countRow] = await Promise.all([
    db
      .prepare(
        `SELECT id, url, author, text, interest, kind, route, confirmed, saved_at
         FROM bookmarks ${where}
         ORDER BY saved_at DESC, id DESC
         LIMIT ?`,
      )
      .bind(...params, limit)
      .all<BookmarkRow>(),
    db.prepare(`SELECT COUNT(*) AS total FROM bookmarks`).first<{ total: number }>(),
  ])
  return {
    bookmarks: rows.results.map(rowToRecord),
    total: Number(countRow?.total ?? 0),
  }
}

async function upsertBookmarks(db: D1Database, items: BookmarkRecord[]): Promise<number> {
  await ensureSchema(db)
  if (!items.length) return 0
  const now = Date.now()
  const stmt = db.prepare(
    `INSERT INTO bookmarks (id, url, author, text, interest, kind, route, confirmed, saved_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       url = excluded.url,
       author = CASE WHEN excluded.author != '' THEN excluded.author ELSE bookmarks.author END,
       text = CASE WHEN excluded.text != '' THEN excluded.text ELSE bookmarks.text END,
       interest = CASE WHEN excluded.interest != '' THEN excluded.interest ELSE bookmarks.interest END,
       kind = CASE WHEN bookmarks.kind = 'match' OR excluded.kind = 'match' THEN 'match' ELSE 'user' END,
       route = excluded.route,
       confirmed = CASE WHEN bookmarks.confirmed = 1 OR excluded.confirmed = 1 THEN 1 ELSE 0 END,
       saved_at = CASE WHEN excluded.saved_at > bookmarks.saved_at THEN excluded.saved_at ELSE bookmarks.saved_at END,
       updated_at = excluded.updated_at`,
  )
  await db.batch(
    items.map((b) =>
      stmt.bind(b.id, b.url, b.author, b.text, b.interest, b.kind, b.route, b.confirmed ? 1 : 0, b.at, now),
    ),
  )
  return items.length
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
}

function renderLoginPage(title: string, error = ""): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
:root{color-scheme:dark;--bg:#000;--ink:#fafafa;--muted:#b1b1b1;--red:#fc0200;--line:#303030}
*{box-sizing:border-box}
body{margin:auto;min-height:100vh;display:grid;place-items:center;width:min(420px,90%);background:var(--bg);color:var(--ink);font:15px/1.5 -apple-system,BlinkMacSystemFont,"Helvetica Neue",Arial,sans-serif}
main{width:100%;border:1px solid var(--line);border-radius:6px;padding:24px;background:#0a0a0a}
h1{margin:0 0 6px;font-size:22px;letter-spacing:-.02em}
h1 span{color:var(--red)}
p{margin:0 0 16px;color:var(--muted);font-size:14px}
label{display:block;font-size:13px;font-weight:600;margin-bottom:6px}
input{width:100%;border:1px solid #454545;border-radius:4px;background:#101010;color:var(--ink);font:inherit;padding:10px 12px}
input:focus{outline:1px solid var(--red);border-color:var(--red)}
button{margin-top:14px;width:100%;border:0;border-radius:4px;background:var(--red);color:#000;font:inherit;font-weight:600;padding:10px 14px;cursor:pointer}
button:hover{background:var(--ink)}
.err{margin-top:12px;color:#ff6359;font-size:13px}
</style>
</head>
<body>
<main>
<h1><span>HOLMES</span> · Bookmarks</h1>
<p>Private library of posts saved for Holmes by Billy. Enter your library key to open it.</p>
<form method="post" action="/unlock">
<label for="key">Library secret key</label>
<input id="key" name="key" type="password" required autocomplete="current-password" placeholder="HOLMES_LIBRARY_KEY">
<button type="submit">Unlock library</button>
${error ? `<div class="err" role="alert">${escapeHtml(error)}</div>` : ""}
</form>
</main>
</body>
</html>`
}

function renderLibraryPage(
  title: string,
  bookmarks: BookmarkRecord[],
  total: number,
  q: string,
  kind: string,
): string {
  const pills = [
    ["all", "All"],
    ["match", "Interest matches"],
    ["user", "Saved on request"],
  ]
    .map(([val, label]) => {
      const active = (kind || "all") === val
      const params = new URLSearchParams()
      if (q) params.set("q", q)
      if (val !== "all") params.set("kind", val!)
      const href = params.toString() ? `/?${params.toString()}` : "/"
      return `<a class="pill${active ? " active" : ""}" href="${escapeHtml(href)}">${escapeHtml(label!)}</a>`
    })
    .join("")

  const cards = bookmarks.length
    ? bookmarks
        .map((b) => {
          const stamp = new Date(b.at).toISOString().slice(0, 16).replace("T", " ") + " UTC"
          const tag =
            b.kind === "match"
              ? `<span class="tag">Match${b.interest ? ": " + escapeHtml(b.interest) : ""}</span>`
              : `<span class="subtle">Saved</span>`
          const status = b.confirmed ? "" : ` · <span class="subtle">handed off</span>`
          return `<article class="card" data-id="${escapeHtml(b.id)}">
<div class="meta">
  <div>${b.author ? `<b>@${escapeHtml(b.author)}</b> · ` : ""}${tag} · <span class="subtle">${escapeHtml(b.route)} · ${escapeHtml(stamp)}</span>${status}</div>
  <button type="button" class="remove" data-remove="${escapeHtml(b.id)}">Remove</button>
</div>
${b.text ? `<p class="text">${escapeHtml(b.text)}</p>` : ""}
<a class="link" href="${escapeHtml(b.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(b.url)}</a>
</article>`
        })
        .join("\n")
    : `<p class="empty">${q || (kind && kind !== "all") ? "No bookmarks match that filter." : "No bookmarks in your library yet. Connect Holmes to push saved bookmarks here."}</p>`

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
:root{color-scheme:dark;--bg:#000;--ink:#fafafa;--muted:#b1b1b1;--red:#fc0200;--line:#282828}
*{box-sizing:border-box}
body{margin:0 auto;padding:0 0 48px;width:min(760px,92%);background:var(--bg);color:var(--ink);font:15px/1.5 -apple-system,BlinkMacSystemFont,"Helvetica Neue",Arial,sans-serif;-webkit-font-smoothing:antialiased}
header{display:flex;align-items:center;justify-content:space-between;gap:14px;padding:22px 0;border-bottom:1px solid var(--line)}
h1{margin:0;font-size:20px;letter-spacing:-.02em}
h1 span{color:var(--red)}
.lead{padding:12px 0;color:var(--muted);font-size:14px;border-bottom:1px solid #1d1d1d}
.controls{display:flex;flex-wrap:wrap;gap:10px;align-items:center;padding:16px 0;border-bottom:1px solid var(--line)}
.search{flex:1;min-width:210px;display:flex;gap:8px}
input[type=search]{flex:1;border:1px solid #424242;border-radius:4px;background:#101010;color:var(--ink);font:inherit;font-size:14px;padding:8px 12px}
input[type=search]:focus{outline:1px solid var(--red);border-color:var(--red)}
button,.pill{font:inherit;font-size:13px;font-weight:600;border-radius:4px;cursor:pointer;text-decoration:none}
.btn{border:1px solid #484848;background:#111;color:var(--ink);padding:8px 13px}
.btn:hover{border-color:var(--ink)}
.pills{display:flex;gap:6px;flex-wrap:wrap}
.pill{padding:7px 11px;border:1px solid #383838;color:var(--muted)}
.pill:hover{color:var(--ink)}
.pill.active{background:var(--red);border-color:var(--red);color:#000}
.card{padding:16px 0;border-bottom:1px solid #202020}
.meta{display:flex;justify-content:space-between;align-items:baseline;gap:12px;font-size:13px}
.tag{color:var(--red);font-weight:600}
.subtle{color:var(--muted)}
.text{margin:8px 0;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--ink)}
.link{font:13px ui-monospace,Menlo,monospace;color:var(--muted);overflow-wrap:anywhere}
.link:hover{color:var(--ink)}
.remove{border:0;background:none;color:var(--muted);padding:2px 6px;font-weight:500}
.remove:hover{color:#ff6359}
.empty{padding:28px 0;color:var(--muted)}
</style>
</head>
<body>
<header>
  <h1><span>HOLMES</span> · Bookmarks</h1>
  <div style="display:flex;align-items:center;gap:12px">
    <span class="subtle" id="countBadge">${total} saved</span>
    <form method="post" action="/logout" style="margin:0"><button class="btn" type="submit">Lock</button></form>
  </div>
</header>
<div class="lead">You are Holmes. Posts Billy saved or matched for you live here.</div>
<div class="controls">
  <form class="search" method="get" action="/">
    ${kind && kind !== "all" ? `<input type="hidden" name="kind" value="${escapeHtml(kind)}">` : ""}
    <input type="search" name="q" value="${escapeHtml(q)}" placeholder="Search text, @author, interest or ID">
    <button class="btn" type="submit">Search</button>
  </form>
  <div class="pills">${pills}</div>
</div>
<main id="list">${cards}</main>
<script>
document.getElementById('list').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-remove]');
  if (!button) return;
  const id = button.getAttribute('data-remove');
  button.disabled = true;
  const res = await fetch('/api/bookmarks/' + encodeURIComponent(id), { method: 'DELETE' });
  if (res.ok) button.closest('.card').remove();
  else button.disabled = false;
});
</script>
</body>
</html>`
}

export default {
  async fetch(request: Request, env: Env, _ctx: WorkerExecutionContext): Promise<Response> {
    const secret = env.HOLMES_LIBRARY_KEY?.trim() ?? ""
    if (secret.length < 16) {
      return jsonResponse(
        { error: "Set HOLMES_LIBRARY_KEY (at least 16 characters) before using the Holmes Bookmarks Worker." },
        503,
      )
    }

    const url = new URL(request.url)
    const title = env.HOLMES_LIBRARY_TITLE?.trim() || "Bookmarks · Holmes"
    const method = request.method.toUpperCase()

    try {
      if (url.pathname === "/unlock" && method === "POST") {
        if (request.headers.get("Origin") !== url.origin) {
          return new Response("Forbidden", { status: 403, headers: BASE_HEADERS })
        }
        const form = new URLSearchParams(await readBoundedText(request, 8192))
        const provided = (form.get("key") ?? "").trim()
        if (!provided || !(await constantTimeEqual(provided, secret))) {
          return new Response(renderLoginPage(title, "Invalid library key."), {
            status: 401,
            headers: HTML_HEADERS,
          })
        }
        const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SEC
        const session = await signSession(secret, exp)
        return new Response(null, {
          status: 303,
          headers: {
            ...BASE_HEADERS,
            Location: "/",
            "Set-Cookie": setSessionCookie(url, session, SESSION_TTL_SEC),
          },
        })
      }

      if (url.pathname === "/logout" && method === "POST") {
        if (request.headers.get("Origin") !== url.origin) {
          return new Response("Forbidden", { status: 403, headers: BASE_HEADERS })
        }
        return new Response(null, {
          status: 303,
          headers: {
            ...BASE_HEADERS,
            Location: "/",
            "Set-Cookie": setSessionCookie(url, "", 0),
          },
        })
      }

      const authKind = await authenticate(request, url, secret)

      if (url.pathname === "/" && method === "GET") {
        if (!authKind) {
          return new Response(renderLoginPage(title), { status: 401, headers: HTML_HEADERS })
        }
        const q = url.searchParams.get("q") ?? ""
        const kind = url.searchParams.get("kind") ?? "all"
        const { bookmarks, total } = await queryBookmarks(env.DB, { q, kind, limit: 200 })
        return new Response(renderLibraryPage(title, bookmarks, total, q, kind), {
          status: 200,
          headers: HTML_HEADERS,
        })
      }

      if (!authKind) {
        return jsonResponse({ error: "Unauthorized." }, 401)
      }
      if (authKind === "cookie" && method !== "GET" && request.headers.get("Origin") !== url.origin) {
        return jsonResponse({ error: "Forbidden." }, 403)
      }

      if (url.pathname === "/api/status" && method === "GET") {
        await ensureSchema(env.DB)
        const row = await env.DB.prepare("SELECT COUNT(*) AS total FROM bookmarks").first<{ total: number }>()
        return jsonResponse({ ok: true, count: Number(row?.total ?? 0) })
      }

      if (url.pathname === "/api/bookmarks" && method === "GET") {
        const q = url.searchParams.get("q") ?? ""
        const kind = url.searchParams.get("kind") ?? "all"
        const rawLimit = Number(url.searchParams.get("limit") ?? "100")
        const limit = Number.isFinite(rawLimit) ? rawLimit : 100
        return jsonResponse(await queryBookmarks(env.DB, { q, kind, limit }))
      }

      if (url.pathname === "/api/bookmarks" && method === "POST") {
        let parsed: unknown
        try {
          parsed = JSON.parse(await readBoundedText(request))
        } catch (err) {
          if (err instanceof RangeError) return jsonResponse({ error: "Payload too large." }, 413)
          return jsonResponse({ error: "Invalid JSON body." }, 400)
        }
        const list =
          parsed && typeof parsed === "object" && !Array.isArray(parsed) && Array.isArray((parsed as { bookmarks?: unknown }).bookmarks)
            ? (parsed as { bookmarks: unknown[] }).bookmarks
            : [parsed]
        if (list.length > MAX_BATCH) {
          return jsonResponse({ error: `Send at most ${MAX_BATCH} bookmarks per request.` }, 400)
        }
        let items: BookmarkRecord[]
        try {
          items = list.map(normalizeBookmark)
        } catch (err) {
          return jsonResponse({ error: err instanceof Error ? err.message : "Invalid bookmark." }, 400)
        }
        const stored = await upsertBookmarks(env.DB, items)
        const countRow = await env.DB.prepare("SELECT COUNT(*) AS total FROM bookmarks").first<{ total: number }>()
        return jsonResponse({ ok: true, stored, total: Number(countRow?.total ?? 0) })
      }

      if (url.pathname.startsWith("/api/bookmarks/") && method === "DELETE") {
        const rawId = decodeURIComponent(url.pathname.slice("/api/bookmarks/".length))
        if (!/^\d{1,19}$/.test(rawId)) {
          return jsonResponse({ error: "Invalid bookmark ID." }, 400)
        }
        await ensureSchema(env.DB)
        const res = await env.DB.prepare("DELETE FROM bookmarks WHERE id = ?").bind(rawId).run()
        return jsonResponse({ ok: true, deleted: Number(res.meta?.changes ?? 0) > 0 })
      }

      return jsonResponse({ error: "Not found." }, 404)
    } catch (error) {
      if (error instanceof RangeError) {
        return jsonResponse({ error: "Payload too large." }, 413)
      }
      console.error(
        JSON.stringify({
          message: "holmes-bookmarks error",
          path: url.pathname,
          error: error instanceof Error ? error.message : "Unknown error",
        }),
      )
      return jsonResponse({ error: "Internal server error." }, 500)
    }
  },
} satisfies WorkerExportedHandler<Env>
