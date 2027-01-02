import { expect, test } from "bun:test"
import bookmarksWorker from "../workers/bookmarks/src/index.ts"
import emailWorker from "../workers/email/src/index.ts"
import { createD1 } from "./d1.ts"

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
    // Posts reach the page only as JSON, so nothing in them is ever part of it.
    expect(html).not.toContain("glazer")
    const listed: any = await (await bookmarksWorker.fetch(new Request(origin + "/control", {
      method: "POST",
      headers: { Cookie: cookie, Origin: origin, "X-Holmes": "settings" },
      body: JSON.stringify({ action: "bookmarks", filter: { query: "Ash" } }),
    }), env, ctx)).json()
    expect(listed.items[0]).toMatchObject({ handle: "glazer", text: expect.stringContaining("<script>alert(1)</script>") })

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

test("email Worker refuses weak keys, limits what a key can do and says when nothing was sent", async () => {
  const key = "fedcba9876543210fedcba9876543210", origin = "https://holmes-email.example.workers.dev"
  const sent: any[] = [], logs: string[] = []
  let failCode = ""
  const EMAIL = { async send(msg: any) {
    if (failCode) throw Object.assign(new Error("reader@example.org refused"), { code: failCode })
    sent.push(msg)
    return { messageId: "1" }
  } }
  const call = async (path: string, body?: object, env: object = {}, secret = key, base = origin) =>
    emailWorker.fetch(new Request(base + path, {
      method: body ? "POST" : "GET", headers: { Authorization: `Bearer ${secret}` }, body: body && JSON.stringify(body),
    }), { EMAIL, HOLMES_EMAIL_KEY: secret, ...env }, ctx)
  const mail = { from: "Billy <digest@example.org>", to: ["reader@example.org"], subject: "Holmes", text: "Hi" }

  for (const weak of ["", "short", "replace-with-openssl-rand-hex-32", "Change-me-to-something", "your-secret-key-here", "a".repeat(64)]) {
    expect((await call("/health", undefined, { HOLMES_EMAIL_KEY: weak }, weak || "x")).status).toBe(503)
    expect((await call("/emails", mail, { HOLMES_EMAIL_KEY: weak }, weak || "x")).status).toBe(503)
  }
  for (let i = 0; i < 200; i++) {
    const good = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString(i % 2 ? "hex" : "base64")
    expect((await call("/health", undefined, {}, good)).status).toBe(200)
  }
  expect((await call("/health", undefined, { HOLMES_EMAIL_KEY: key + "0" })).status).toBe(401)
  expect((await call("/health", undefined, {}, key, "http://holmes-email.example.workers.dev")).status).toBe(400)
  expect((await call("/health", undefined, {}, key, "http://localhost:8787")).status).toBe(200)

  const full = { limit: async () => ({ success: false }) }, broken = { limit: async () => { throw Error("down") } }
  expect((await call("/health", undefined, { KEY_LIMIT: full, HOLMES_EMAIL_KEY: key + "0" })).status).toBe(429)
  expect((await call("/emails", mail, { SEND_LIMIT: full })).status).toBe(429)

  for (const bad of [
    { to: ["reader@example.org", "other@example.org"] }, { to: [] }, { to: "reader@example.org\r\nBcc: x@example.org" },
    { from: "Billy\nBcc: x <digest@example.org>" }, { from: "Billy <digest@example.org\u0000>" },
    { reply_to: "a@example.org\r\nX: y" }, { subject: "Holmes\r\nBcc: x@example.org" }, { subject: "Holmes\u0000" },
  ]) expect((await call("/emails", { ...mail, ...bad })).status).toBe(400)
  const only = { ALLOWED_TO: "other@example.org, Reader@example.org" }
  expect((await call("/emails", { ...mail, to: ["stranger@example.org"] }, only)).status).toBe(403)
  expect(sent).toHaveLength(0)
  expect((await call("/emails", mail, { ...only, KEY_LIMIT: broken, SEND_LIMIT: broken })).status).toBe(200)
  expect(sent).toHaveLength(1)

  const realError = console.error
  console.error = (line: string) => { logs.push(line) }
  try {
    for (const [code, status] of [["E_SENDER_NOT_VERIFIED", 403], ["E_RECIPIENT_SUPPRESSED", 403], ["E_DAILY_LIMIT_EXCEEDED", 429],
      ["E_CONTENT_TOO_LARGE", 413], ["E_DELIVERY_FAILED", 502], ["E_INTERNAL_SERVER_ERROR", 502], ["constructor", 502]] as const) {
      failCode = code
      const answer = await call("/emails", mail)
      expect(answer.status).toBe(status)
      expect(await answer.text()).not.toContain("reader@")
    }
  } finally { console.error = realError }
  expect(logs).toHaveLength(7)
  expect(logs.join()).not.toContain("reader@")
})
