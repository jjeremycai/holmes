import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/client"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"
import { Refused, route, type EmailRoute } from "../src/adapters.ts"
import { Archive, fromFile, fromX } from "../src/bookmarks.ts"
import { Control } from "../src/control.ts"
import type { Env } from "../src/credentials.ts"
import { AGENT, Store } from "../src/digests.ts"
import { bookmarksEmail, digestEmail } from "../src/email.ts"
import { deliveryEnv } from "../src/preferences.ts"
import { probe } from "../src/probes.ts"
import { Service } from "../src/service.ts"

const to = "reader@example.org"
const base = { HOLMES_EMAIL_FROM: "digest@example.org", HOLMES_EMAIL_TO: to }
const cloudflare = { ...base, HOLMES_EMAIL_PROVIDER: "cloudflare-api", HOLMES_CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), HOLMES_CLOUDFLARE_API_TOKEN: "synthetic" }
const mail = { subject: "Subject", text: "Text", html: "<p>HTML</p>" }
const digest = { id: "2027-01-01-080000", body: "Kilns" }
const realFetch = globalThis.fetch, realTimeout = AbortSignal.timeout

let home: string, calls: { url: string; headers: Headers; body: any }[], answer: () => Response | Promise<Response>
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "holmes-email-"))
  calls = []
  // Nothing here reaches the network.
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url: String(url), headers: new Headers(init.headers), body: init.body && JSON.parse(String(init.body)) })
    init.signal?.throwIfAborted()
    return await Promise.race([answer(), new Promise<never>((_, no) => init.signal?.addEventListener("abort", () => no(init.signal!.reason)))])
  }) as unknown as typeof fetch
})
afterEach(async () => {
  globalThis.fetch = realFetch
  AbortSignal.timeout = realTimeout
  await rm(home, { recursive: true, force: true })
})

const accepted = (result = {}) => Response.json({ success: true, errors: [], result: {
  message_id: "<1@example.org>", delivered: [], queued: [to], permanent_bounces: [], suppressed_recipients: [], ...result } })
const refused = (code: number, status = 403) => Response.json({ success: false, errors: [{ code, message: "SECRET detail" }] }, { status })
const worker = { ...base, HOLMES_EMAIL_PROVIDER: "cloudflare", HOLMES_EMAIL_WORKER_URL: "https://mail.example.workers.dev", HOLMES_EMAIL_WORKER_KEY: "0123456789abcdef" }
const email = (env: Env) => route("email", env) as EmailRoute
const settings = (more = {}) => writeFile(join(home, "delivery.json"), JSON.stringify({
  email: true, address: to, telegram: false, slack: false, sms: false, agent: false, ...more }))
const saveDigest = async () => {
  await mkdir(join(home, "digests"), { recursive: true })
  await writeFile(join(home, `digests/${digest.id}.md`), digest.body + "\n")
}
const panel = (values: Env = { ...cloudflare, RESEND_API_KEY: "synthetic" }) =>
  new Control(home, { read: async () => values, write: async () => {} }, {})
const arrive = (ids: string[], now = Date.now()) => {
  const archive = new Archive(home)
  archive.add(fromX(JSON.stringify({ data: ids.map((id) => ({ id, text: "Post " + id })) })).items, "newest", now)
  archive.close()
}
const fresh = () => { const a = new Archive(home); try { return a.fresh(0).total } finally { a.close() } }
const history = async () => (await panel().handle({ action: "history" })).history.map((e: any) => e.status)

test("hostile posts can't add markup, pictures or unsafe links to either email", () => {
  const body = ["# <script>alert(1)</script>", "<img src=x onerror=alert(1)> and **bold**", "![track](https://evil.example/p.gif)",
    "[bad](javascript:alert(1)) [data](data:text/html,x) [ok](https://x.com/a/status/1?a=1&b=\"2)", "```", "</pre><b>out</b>", "```"].join("\n\n")
  const one = digestEmail({ id: digest.id, body })
  const item = fromFile({ id: "1", url: "https://x.com/a/status/1", text: '</div><script>alert(1)</script>"', authorHandle: "<b>a", authorName: '"><img src=x>',
    folders: ["<i>Kilns</i>"], images: [{ url: "https://pbs.twimg.com/a.jpg", description: '" onload="alert(1)' }] })!
  const two = bookmarksEmail([{ ...item, saved: null, interest: "" }], 1)
  for (const { html } of [one, two]) {
    // Reading it the way a browser would is the real check.
    const tags: string[] = [], links: string[] = [], events: string[] = []
    new HTMLRewriter().on("*", { element(e) {
      tags.push(e.tagName)
      for (const [name, value] of e.attributes) {
        if (name.startsWith("on")) events.push(name)
        if (name === "href" || name === "src") links.push(value)
      }
    } }).transform(html)
    expect(events).toEqual([])
    expect(tags).not.toContain("script")
    expect(tags).not.toContain("i")
    expect(links.every((link) => /^https:\/\/(x\.com|pbs\.twimg\.com)\//.test(link))).toBe(true)
  }
  expect(one.html).toContain("<strong>bold</strong>")
  expect(one.html).not.toContain("evil.example")
  expect(one.subject).toBe("Holmes · 2027-01-01")
  expect(two.subject).toBe("Holmes · 1 new bookmark")
  expect(two.text).toContain("https://x.com/a/status/1")
})

test("the saved choice picks the provider, and older settings still mean Resend", async () => {
  const values = { ...cloudflare, HOLMES_EMAIL_PROVIDER: undefined, RESEND_API_KEY: "synthetic" }
  answer = () => calls.at(-1)!.url.includes("resend") ? Response.json({ id: "1" }) : accepted()
  for (const [saved, host] of [[{}, "api.resend.com"], [{ emailProvider: "" }, "api.resend.com"], [{ emailProvider: "cloudflare-api" }, "api.cloudflare.com"]] as const) {
    await settings(saved)
    await email(await deliveryEnv(home, values)).send(mail, "key")
    expect(new URL(calls.at(-1)!.url).host).toBe(host)
    expect(calls.at(-1)!.body).toMatchObject(mail)
  }
  await settings({ emailProvider: "gmail" })
  const gmail = email(await deliveryEnv(home, { ...base }))
  expect(gmail.handoff).toEqual({ to })
  await expect(gmail.send(mail, "key")).rejects.toThrow("can't send from Gmail")
  expect(calls).toHaveLength(3)
  expect(() => email({ ...base, HOLMES_EMAIL_PROVIDER: "smtp", RESEND_API_KEY: "x" })).toThrow("HOLMES_EMAIL_PROVIDER")
  expect(() => email({ ...cloudflare, HOLMES_CLOUDFLARE_ACCOUNT_ID: "../x" })).toThrow("HOLMES_CLOUDFLARE_ACCOUNT_ID")
  // Switching doesn't make an old digest look new.
  expect(new Set([email(cloudflare), gmail, email({ ...base, RESEND_API_KEY: "x" })].map((r) => r.target)).size).toBe(1)
})

test("Cloudflare gets one request, and only a clear yes counts as accepted", async () => {
  answer = accepted
  await email({ ...cloudflare, HOLMES_REPLY_TO: "agent@example.org" }).send(mail, "key")
  expect(calls[0]!.url).toBe(`https://api.cloudflare.com/client/v4/accounts/${"a".repeat(32)}/email/sending/send`)
  expect(calls[0]!.headers.get("authorization")).toBe("Bearer synthetic")
  expect(calls[0]!.body).toEqual({ from: { address: base.HOLMES_EMAIL_FROM, name: "Billy" }, to, reply_to: "agent@example.org", ...mail })
  const outcome = async (reply: () => Response) => {
    answer = reply
    return email(cloudflare).send(mail, "key").then(() => "accepted", (e) => e instanceof Refused ? e.message : "unclear")
  }
  expect(await outcome(() => accepted({ queued: [], delivered: [to.toUpperCase()] }))).toBe("accepted")
  expect(await outcome(() => refused(10204))).toContain("isn't set up")
  const unknown = await outcome(() => refused(99999, 400))
  expect(unknown).toBe("Cloudflare refused the email (400).")
  expect(await outcome(() => accepted({ queued: [], permanent_bounces: [to] }))).toContain("rejected the address")
  expect(await outcome(() => accepted({ queued: [], suppressed_recipients: [to] }))).toContain("suppression list")
  for (const reply of [() => accepted({ queued: [] }), () => accepted({ queued: ["other@example.org"] }), () => accepted({ message_id: "" }),
    () => refused(10001, 500), () => new Response("<html>", { status: 403 }), () => Response.json({}), () => { throw Error("reset") }])
    expect(await outcome(reply as () => Response)).toBe("unclear")
  expect(calls).toHaveLength(13)
})

test("the Email Worker gets the designed email, and only its own early answers count as refused", async () => {
  answer = () => Response.json({ id: "1" })
  await email({ ...worker, HOLMES_SENDER_NAME: "Watson", HOLMES_REPLY_TO: "agent@example.org" }).send(mail, "key")
  expect(calls[0]!.url).toBe("https://mail.example.workers.dev/emails")
  expect(calls[0]!.headers.get("authorization")).toBe("Bearer 0123456789abcdef")
  expect(calls[0]!.body).toEqual({ from: "Watson <digest@example.org>", to: [to], reply_to: "agent@example.org", ...mail })
  // The Worker takes 512 KiB, so a huge email goes as text, which the Worker turns into HTML.
  await email(worker).send({ ...mail, html: "x".repeat(600_000) }, "key")
  expect(calls[1]!.body).toEqual({ from: "Billy <digest@example.org>", to: [to], subject: mail.subject, text: mail.text })
  const outcome = (reply: () => Response) => {
    answer = reply
    return email(worker).send(mail, "key").then(() => "accepted", (e) => e instanceof Refused ? "refused" : "unclear")
  }
  for (const status of [400, 401, 403, 413, 429, 503]) {
    expect(await outcome(() => Response.json({ error: "SECRET detail" }, { status }))).toBe("refused")
    expect(await outcome(() => new Response("<html>", { status }))).toBe("unclear")
  }
  answer = () => Response.json({ error: "SECRET detail", code: "E_DAILY_LIMIT_EXCEEDED" }, { status: 429 })
  await expect(email(worker).send(mail, "key")).rejects.toThrow("daily sending limit")
  expect(await outcome(() => Response.json({ error: "Email delivery failed." }, { status: 502 }))).toBe("unclear")
  expect(await outcome(() => Response.json({}))).toBe("unclear")
})

test("a refused Worker key says what to fix, and the digest isn't left unclear", async () => {
  await settings({ emailProvider: "cloudflare", emailWorkerUrl: worker.HOLMES_EMAIL_WORKER_URL })
  await saveDigest()
  for (const [status, words] of [[401, "secret"], [503, "not the example"]] as const) {
    answer = () => Response.json({ error: "SECRET detail" }, { status })
    const tested = await panel(worker).handle({ action: "test", channel: "email" })
    expect(tested.error).toContain(words)
    expect(JSON.stringify(tested)).not.toContain("SECRET")
  }
  // Something else answering at that address says nothing about the key.
  answer = () => new Response("<html>", { status: 503 })
  expect((await panel(worker).handle({ action: "test", channel: "email" })).error).toContain("Connection failed")

  answer = () => Response.json({ error: "SECRET detail" }, { status: 401 })
  const p = panel(worker), { token } = await p.handle({ action: "preview" })
  await p.handle({ action: "send", confirm: token })
  expect(await history()).toEqual(["refused"])
})

test("neither Cloudflare choice ever stands in for the other", async () => {
  const both = { ...cloudflare, HOLMES_EMAIL_PROVIDER: undefined, RESEND_API_KEY: "synthetic", HOLMES_EMAIL_WORKER_KEY: worker.HOLMES_EMAIL_WORKER_KEY }
  // A test version saved "cloudflare" for the direct API.
  await settings({ emailProvider: "cloudflare" })
  expect(() => email({ ...cloudflare, HOLMES_EMAIL_PROVIDER: "cloudflare" })).toThrow("choose Cloudflare API")
  await saveDigest()
  const p = panel(both), { token } = await p.handle({ action: "preview" })
  expect((await p.handle({ action: "send", confirm: token })).error).toContain("choose Cloudflare API in Settings")
  expect(calls).toHaveLength(0)
  // A Worker URL left in the settings doesn't change any other choice.
  const host = async (emailProvider: string) => {
    await settings({ emailProvider, emailWorkerUrl: worker.HOLMES_EMAIL_WORKER_URL })
    answer = () => emailProvider === "cloudflare-api" ? accepted() : Response.json({ id: "1" })
    await email(await deliveryEnv(home, both)).send(mail, "key")
    return new URL(calls.at(-1)!.url).host
  }
  expect(await host("")).toBe("api.resend.com")
  expect(await host("resend")).toBe("api.resend.com")
  expect(await host("cloudflare-api")).toBe("api.cloudflare.com")
  expect(await host("cloudflare")).toBe("mail.example.workers.dev")
  // Main's environment-only setup still infers the Worker from its URL.
  expect(() => email({ ...worker, HOLMES_EMAIL_PROVIDER: undefined })).not.toThrow()
})

test("an unclear send is never repeated, while a refused one can be tried again", async () => {
  await settings({ emailProvider: "cloudflare-api" })
  const service = new Service(home, [email(cloudflare)])
  try {
    AbortSignal.timeout = () => realTimeout.call(AbortSignal, 20)
    answer = () => new Promise(() => {})
    expect((await service.deliver(digest))[0]!.status).toBe("uncertain")
    answer = accepted
    expect((await service.deliver(digest))[0]!.status).toBe("already attempted")
    expect(calls).toHaveLength(1)
    AbortSignal.timeout = realTimeout
    const next = { ...digest, id: "2027-01-02-080000" }
    answer = () => refused(10208)
    expect((await service.deliver(next))[0]).toMatchObject({ status: "refused", reason: expect.stringContaining("verified") })
    expect((await service.deliver(next, false))[0]!.status).toBe("already attempted")
    answer = accepted
    expect((await service.deliver(next))[0]!.status).toBe("accepted")
    expect((await service.deliver(next))[0]!.status).toBe("already attempted")
    expect(calls).toHaveLength(3)
  } finally { await service.close() }
})

test("testing Cloudflare only reads the sending limits", async () => {
  answer = () => Response.json({ success: true, result: { recipient_mode: "verified_only", quota: { unit: "day", value: 100 }, usage: { over_quota: true } } })
  const message = await probe("email", cloudflare)
  expect(message).toContain("only sends to addresses verified")
  expect(message).toContain("used up")
  expect(message).toContain("unverified")
  expect(calls.map((c) => [c.url.split("/accounts/")[1], c.body])).toEqual([["a".repeat(32) + "/email/sending/limits", undefined]])
  await settings({ emailProvider: "cloudflare-api" })
  answer = () => refused(10101)
  const failed = JSON.stringify(await panel().handle({ action: "test", channel: "email" }))
  expect(failed).toContain("Connection failed")
  expect(failed).not.toContain("SECRET")
  await settings({ emailProvider: "gmail" })
  expect((await panel().handle({ action: "test", channel: "email" })).error).toContain("can't test Gmail")
  expect(calls).toHaveLength(2)
})

test("the bookmarks email needs a matching preview and goes out once", async () => {
  arrive(["101", "102"], 1000)
  const p = panel()
  expect((await p.handle({ action: "bookmarkPreview" })).error).toContain("Turn on email")
  await settings({ emailProvider: "cloudflare-api" })
  const preview = await p.handle({ action: "bookmarkPreview" })
  expect(preview).toMatchObject({ to, subject: "Holmes · 2 new bookmarks" })
  expect(preview.html).toContain("Post 101")
  arrive(["103"], 2000)
  expect((await p.handle({ action: "bookmarkEmail", confirm: preview.token })).error).toContain("Preview again")
  expect(calls).toHaveLength(0)
  // Refused: nothing went out, so it stays available.
  answer = () => refused(10204)
  let { token } = await p.handle({ action: "bookmarkPreview" })
  expect((await p.handle({ action: "bookmarkEmail", confirm: token })).error).toContain("Nothing was sent")
  // Unclear: it may have gone out, so it is never sent again.
  answer = () => new Response("", { status: 502 })
  expect((await p.handle({ action: "bookmarkEmail", confirm: token })).error).toContain("may or may not")
  answer = accepted
  expect((await p.handle({ action: "bookmarkEmail", confirm: token })).error).toContain("already tried")
  expect(calls).toHaveLength(2)
  arrive(["104"], 3000)
  ;({ token } = await p.handle({ action: "bookmarkPreview" }))
  expect((await p.handle({ action: "bookmarkEmail", confirm: token })).status).toBe("accepted")
  expect([fresh(), calls.length]).toEqual([0, 3])
  expect((await p.handle({ action: "bookmarkPreview" })).error).toContain("No bookmarks have arrived")
  expect(await history()).toEqual(["accepted", "uncertain"])
})

test("Gmail emails wait for the agent, go out once and keep the agent's word as its own", async () => {
  await saveDigest()
  await settings({ emailProvider: "gmail" })
  arrive(["201"], 1000)
  const client = new Client({ name: "tester", version: "1" })
  const call = async (name: string, args = {}) => {
    const result: any = await client.callTool({ name, arguments: args })
    return { ...JSON.parse(result.content[0].text.startsWith("{") ? result.content[0].text : "{}"), failed: !!result.isError }
  }
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: ["--no-env-file", "--no-install", join(import.meta.dir, "../src/outbox.ts")], env: { HOLMES_HOME: home } }))
    const { tools } = await client.listTools()
    // No tool takes a recipient, a subject or a body.
    expect(Object.fromEntries(tools.map((t) => [t.name, Object.keys(t.inputSchema.properties ?? {}).sort()])))
      .toEqual({ email_next: [], email_report: ["id", "sent"] })
    const first = await call("email_next")
    expect(first).toMatchObject({ to, subject: "Holmes · 2027-01-01", text: "Kilns" })
    expect(first.html).toBeUndefined()
    expect(await history()).toEqual([AGENT.given])
    expect((await call("email_next")).email).toBeNull()
    expect((await call("email_report", { id: "b".repeat(64), sent: true })).failed).toBe(true)
    // Definitely not sent: it comes back, three times at most.
    for (let i = 0; i < 2; i++) {
      await call("email_report", { id: first.id, sent: false })
      expect(await history()).toEqual([AGENT.unsent])
      expect((await call("email_next")).id).toBe(first.id)
    }
    await call("email_report", { id: first.id, sent: false })
    expect((await call("email_next")).email).toBeNull()

    // The bookmarks email only joins after the user confirms it in the panel.
    const p = panel({})
    const preview = await p.handle({ action: "bookmarkPreview" })
    expect([preview.agent, preview.html]).toEqual([true, undefined])
    expect((await p.handle({ action: "bookmarkEmail", confirm: preview.token })).status).toBe(AGENT.waiting)
    expect(fresh()).toBe(1)
    const second = await call("email_next")
    expect(second).toMatchObject({ to, subject: "Holmes · 1 new bookmark" })
    await call("email_report", { id: second.id, sent: true })
    expect([(await history())[0], fresh()]).toEqual([AGENT.sent, 0])
    expect((await call("email_report", { id: second.id, sent: false })).failed).toBe(true)

    await settings({ emailProvider: "" })
    expect((await call("email_next")).failed).toBe(true)
    expect(calls).toHaveLength(0)
  } finally { await client.close() }
})

test("a queued email sent another way isn't left behind for the agent", async () => {
  const gmail = new Service(home, [email({ ...base, HOLMES_EMAIL_PROVIDER: "gmail" })])
  const resend = new Service(home, [email({ ...base, RESEND_API_KEY: "synthetic" })])
  const store = new Store(home)
  try {
    expect((await gmail.deliver(digest))[0]!.status).toBe(AGENT.waiting)
    answer = () => Response.json({ id: "1" })
    expect((await resend.deliver(digest))[0]!.status).toBe("accepted")
    expect(store.handOut(to)).toBeUndefined()
    // Once the agent has it, no other route may send it.
    const next = { ...digest, id: "2027-01-02-080000" }
    await gmail.deliver(next)
    expect(store.handOut("someone@example.org")).toBeUndefined()
    expect(store.handOut(to)?.subject).toBe("Holmes · 2027-01-02")
    expect((await resend.deliver(next))[0]!.status).toBe("already attempted")
    expect(calls).toHaveLength(1)
  } finally { store.close(); await gmail.close(); await resend.close() }
})
