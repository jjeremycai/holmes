import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import bookmarksWorker from "../workers/bookmarks/src/index.ts"
import emailWorker from "../workers/email/src/index.ts"

const migrationSql = readFileSync(
  join(import.meta.dir, "../workers/bookmarks/migrations/0001_bookmarks.sql"),
  "utf8",
)

function createD1() {
  const sqlite = new Database(":memory:")
  sqlite.exec(migrationSql)

  function makeStmt(sql: string, bound: unknown[] = []): any {
    return {
      bind(...values: unknown[]) {
        return makeStmt(sql, values)
      },
      async all() {
        const results = sqlite.query(sql).all(...(bound as any[]))
        return { results, success: true }
      },
      async first(colName?: string) {
        const row = sqlite.query(sql).get(...(bound as any[])) as Record<string, unknown> | null
        if (!row) return null
        return colName ? (row[colName] ?? null) : row
      },
      async run() {
        const info = sqlite.run(sql, bound as any[])
        return { results: [], success: true, meta: { changes: info.changes } }
      },
    }
  }

  return {
    db: {
      prepare(sql: string) {
        return makeStmt(sql)
      },
      async batch(statements: { run(): Promise<any> }[]) {
        const out = []
        for (const s of statements) out.push(await s.run())
        return out
      },
      async exec(sql: string) {
        sqlite.exec(sql)
        return { count: 1, duration: 0 }
      },
    },
    close: () => sqlite.close(),
  }
}

const ctx = {
  waitUntil() {},
  passThroughOnException() {},
}

test("bookmarks Worker is private by default, merges updates, searches and enforces CSRF on cookies", async () => {
  const { db, close } = createD1()
  try {
    const key = "0123456789abcdef0123456789abcdef"
    const origin = "https://holmes-bookmarks.example.workers.dev"

    // Fail closed when HOLMES_LIBRARY_KEY is missing or too short.
    const unconfigured = await bookmarksWorker.fetch(new Request(origin + "/"), { DB: db }, ctx)
    expect(unconfigured.status).toBe(503)

    const env = { DB: db, HOLMES_LIBRARY_KEY: key }

    // Unauthenticated API and HTML requests are never public.
    expect((await bookmarksWorker.fetch(new Request(origin + "/api/bookmarks"), env, ctx)).status).toBe(401)
    expect((await bookmarksWorker.fetch(new Request(origin + "/api/status"), env, ctx)).status).toBe(401)
    const loginPage = await bookmarksWorker.fetch(new Request(origin + "/"), env, ctx)
    expect(loginPage.status).toBe(401)
    expect(await loginPage.text()).toContain("Unlock library")

    // Bearer-authenticated push, monotonic merge, search and status.
    const auth = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }
    const firstPush = await bookmarksWorker.fetch(
      new Request(origin + "/api/bookmarks", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          bookmarks: [
            { id: "101", kind: "match", interest: "kilns", route: "agent", confirmed: false, at: 1000 },
            {
              post: "https://x.com/glazer/status/102?s=20",
              author: "@glazer",
              text: "Ash glaze <script>alert(1)</script>",
              kind: "user",
              route: "api",
              confirmed: true,
              at: 2000,
            },
          ],
        }),
      }),
      env,
      ctx,
    )
    expect(firstPush.status).toBe(200)
    expect(await firstPush.json()).toEqual({ ok: true, stored: 2, total: 2 })

    // Confirming bookmark 101 upgrades confirmed and fills author/text without losing kind=match or interest.
    await bookmarksWorker.fetch(
      new Request(origin + "/api/bookmarks", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ id: "101", author: "@potter", text: "Reduction kiln notes", confirmed: true, at: 3000 }),
      }),
      env,
      ctx,
    )

    const statusRes = await bookmarksWorker.fetch(new Request(origin + "/api/status", { headers: auth }), env, ctx)
    expect(await statusRes.json()).toEqual({ ok: true, count: 2 })

    const matchesOnly = await (
      await bookmarksWorker.fetch(new Request(origin + "/api/bookmarks?kind=match", { headers: auth }), env, ctx)
    ).json()
    expect(matchesOnly.bookmarks).toHaveLength(1)
    expect(matchesOnly.bookmarks[0]).toMatchObject({
      id: "101",
      author: "potter",
      text: "Reduction kiln notes",
      interest: "kilns",
      kind: "match",
      confirmed: true,
    })

    const searched = await (
      await bookmarksWorker.fetch(new Request(origin + "/api/bookmarks?q=glazer", { headers: auth }), env, ctx)
    ).json()
    expect(searched.bookmarks.map((b: any) => b.id)).toEqual(["102"])

    // Browser unlock flow, XSS escaping and CSRF check on cookie mutations.
    const badUnlock = await bookmarksWorker.fetch(
      new Request(origin + "/unlock", {
        method: "POST",
        headers: { Origin: origin, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ key: "wrong-secret-value-1234" }),
      }),
      env,
      ctx,
    )
    expect(badUnlock.status).toBe(401)

    const unlock = await bookmarksWorker.fetch(
      new Request(origin + "/unlock", {
        method: "POST",
        headers: { Origin: origin, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ key }),
      }),
      env,
      ctx,
    )
    expect(unlock.status).toBe(303)
    const setCookie = unlock.headers.get("Set-Cookie") ?? ""
    expect(setCookie).toContain("__Host-holmes_lib=")
    expect(setCookie).toContain("HttpOnly")
    const cookie = setCookie.split(";")[0]!

    const page = await bookmarksWorker.fetch(new Request(origin + "/?q=Ash", { headers: { Cookie: cookie } }), env, ctx)
    expect(page.status).toBe(200)
    const html = await page.text()
    expect(html).toContain("@glazer")
    expect(html).not.toContain("<script>alert(1)</script>")
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;")

    // Cross-origin DELETE with session cookie is blocked; same-origin DELETE succeeds.
    const csrfDelete = await bookmarksWorker.fetch(
      new Request(origin + "/api/bookmarks/102", {
        method: "DELETE",
        headers: { Cookie: cookie, Origin: "https://evil.example" },
      }),
      env,
      ctx,
    )
    expect(csrfDelete.status).toBe(403)

    const okDelete = await bookmarksWorker.fetch(
      new Request(origin + "/api/bookmarks/102", {
        method: "DELETE",
        headers: { Cookie: cookie, Origin: origin },
      }),
      env,
      ctx,
    )
    expect(await okDelete.json()).toEqual({ ok: true, deleted: true })
  } finally {
    close()
  }
})

test("email Worker authenticates bearer key, formats Billy sender and maps plan errors", async () => {
  const sent: any[] = []
  let failCode = ""
  const binding = {
    async send(msg: any) {
      if (failCode) throw Object.assign(new Error("Restricted"), { code: failCode })
      sent.push(msg)
      return { messageId: "<msg-42@cloudflare.example>" }
    },
  }
  const key = "fedcba9876543210fedcba9876543210"
  const origin = "https://holmes-email.example.workers.dev"

  expect((await emailWorker.fetch(new Request(origin + "/health"), { EMAIL: binding }, ctx)).status).toBe(503)
  const env = { EMAIL: binding, HOLMES_EMAIL_KEY: key, ALLOWED_FROM: "digest@example.org" }

  expect((await emailWorker.fetch(new Request(origin + "/health"), env, ctx)).status).toBe(401)
  const health = await emailWorker.fetch(
    new Request(origin + "/health", { headers: { Authorization: `Bearer ${key}` } }),
    env,
    ctx,
  )
  expect(await health.json()).toEqual({ ok: true, service: "cloudflare-email" })

  const res = await emailWorker.fetch(
    new Request(origin + "/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: "Billy <digest@example.org>",
        to: ["holmes@example.org"],
        reply_to: "replies@example.org",
        subject: "Holmes · 2027-01-01",
        text: "1. Kiln notes",
      }),
    }),
    env,
    ctx,
  )
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ id: "<msg-42@cloudflare.example>" })
  expect(sent).toHaveLength(1)
  expect(sent[0]).toMatchObject({
    from: { email: "digest@example.org", name: "Billy" },
    to: "holmes@example.org",
    replyTo: "replies@example.org",
    subject: "Holmes · 2027-01-01",
    text: "1. Kiln notes",
  })

  // Disallowed sender blocked by ALLOWED_FROM.
  const wrongSender = await emailWorker.fetch(
    new Request(origin + "/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: "Billy <other@example.org>",
        to: ["holmes@example.org"],
        subject: "Holmes · 2027-01-01",
        text: "Hi",
      }),
    }),
    env,
    ctx,
  )
  expect(wrongSender.status).toBe(403)

  // Workers Free unverified recipient restriction surfaces 403.
  failCode = "E_RECIPIENT_PLAN_RESTRICTED"
  const restricted = await emailWorker.fetch(
    new Request(origin + "/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: "Billy <digest@example.org>",
        to: ["unverified@example.org"],
        subject: "Holmes · 2027-01-01",
        text: "Hi",
      }),
    }),
    env,
    ctx,
  )
  expect(restricted.status).toBe(403)
})
