import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises"
import { createHmac } from "node:crypto"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { Webhook } from "standardwebhooks"
import { signTwilioRequest } from "@chat-adapter/twilio/webhook"
import emailWorker from "../../workers/email/src/index.ts"
import { channels, parseEmailFrom, parseHttpsWorkerUrl, route } from "../src/adapters.ts"
import { latest, pages, senderName, Store, type Channel } from "../src/digests.ts"
import { digestEmail } from "../src/email.ts"
import { deliveryEnv } from "../src/preferences.ts"
import { probe } from "../src/probes.ts"
import { Service } from "../src/service.ts"

const config = {
  HOLMES_CHANNELS: "telegram,slack,sms",
  TELEGRAM_BOT_TOKEN: "999:fixture",
  TELEGRAM_WEBHOOK_SECRET_TOKEN: "fixture",
  HOLMES_TELEGRAM_CHAT_ID: "42",
  SLACK_BOT_TOKEN: "fixture",
  SLACK_SIGNING_SECRET: "fixture",
  HOLMES_SLACK_USER_ID: "U42",
  HOLMES_SLACK_CHANNEL_ID: "D42",
  TWILIO_ACCOUNT_SID: "AC" + "1".repeat(32),
  TWILIO_AUTH_TOKEN: "fixture",
  TWILIO_PHONE_NUMBER: "+12025550100",
  TWILIO_WEBHOOK_URL: "https://example.org/webhooks/sms",
  HOLMES_SMS_TO: "+12025550101",
}
const secret = "whsec_" + Buffer.alloc(32, 7).toString("base64")
const mobile = {
  PHOTON_PROJECT_ID: "pho_prj_test",
  PHOTON_AGENT_USER_ID: "pho_usr_agent",
  PHOTON_API_KEY: "fixture",
  PHOTON_WEBHOOK_SECRET: secret,
  HOLMES_PHOTON_USER_ID: "pho_usr_reader",
  LINQ_API_KEY: "fixture",
  LINQ_WEBHOOK_SECRET: secret,
  HOLMES_LINQ_TO: "+12025550102",
}
const sample = { id: "2026-12-31-080000", body: "News from the kiln ☀️" }
let home: string, mock: ReturnType<typeof Bun.serve>, service: Service, url: string
let sent: { path: string; fields: Record<string, string | string[]> }[]
let n = 10
const make = () =>
  new Service(
    home,
    channels(config).map((c) => route(c, config, url)),
  )

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "holmes-channels-"))
  await mkdir(join(home, "digests"))
  await writeFile(join(home, "digests", sample.id + ".md"), sample.body + "\n")
  sent = []
  mock = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      const data = await req.text()
      const fields = data.startsWith("{")
        ? JSON.parse(data)
        : Object.fromEntries(new URLSearchParams(data))
      if (path.endsWith("/sendChatAction")) return Response.json({ ok: true, result: true })
      if (path.endsWith("/getMe"))
        return Response.json({ ok: true, result: { id: 999, username: "holmes", is_bot: true } })
      if (path.endsWith("/auth.test"))
        return Response.json({ ok: true, user_id: "U999", bot_id: "B999", user: "holmes" })
      if (path.endsWith("/users.info"))
        return Response.json({ ok: true, user: { id: "U42", name: "person", is_bot: false } })
      if (path === "/v1/projects/pho_prj_test/users/pho_usr_reader")
        return Response.json({ id: mobile.HOLMES_PHOTON_USER_ID, platform: "imessage", kind: "contact" })
      if (path === "/v1/projects/pho_prj_test/spaces") {
        if (fields.participantIds?.join(",") !== "pho_usr_agent,pho_usr_reader")
          return new Response("Wrong participants", { status: 400 })
        return Response.json({ id: "pho_spc_42", kind: "direct" })
      }
      if (path === "/v1/projects/pho_prj_test/messages") {
        sent.push({ path, fields: { from: fields.senderId, to: fields.spaceId, text: fields.content.text } })
        return Response.json({ id: "pho_msg_" + ++n }, { status: 202 })
      }
      if (path === "/v3/messages" || path === "/v3/chats/chat42/messages") {
        sent.push({ path, fields: { to: fields.to, text: fields.message.parts[0].value } })
        return Response.json({ chat_id: "chat42", message: { id: "msg_" + ++n } })
      }
      sent.push({ path, fields })
      if (path === "/emails") {
        if (!req.headers.get("idempotency-key") || req.headers.get("authorization") !== "Bearer fixture")
          return new Response("Invalid", { status: 400 })
        return Response.json({ id: "test-id" })
      }
      if (path.endsWith("/sendMessage"))
        return Response.json({
          ok: true,
          result: {
            message_id: ++n,
            date: 1700000000,
            chat: { id: 42, type: "private" },
            text: fields.text,
          },
        })
      if (path.endsWith("/chat.postMessage"))
        return Response.json({ ok: true, ts: `1700000${++n}.000001`, channel: "D42" })
      if (path.endsWith("/Messages.json"))
        return Response.json({
          sid: "SM" + String(++n).padStart(32, "0"),
          status: "queued",
          to: fields.To,
          from: fields.From,
          body: fields.Body,
        })
      return new Response("Unexpected", { status: 404 })
    },
  })
  url = `http://127.0.0.1:${mock.port}`
  service = make()
})
afterEach(async () => {
  await service.close()
  await mock.stop(true)
  await rm(home, { recursive: true, force: true })
})

async function inbound(c: Channel, text: string, id = ++n, authorized = true, signed = true) {
  const headers: Record<string, string> = { "content-type": "application/json" }
  let body: string
  if (c === "telegram") {
    headers["x-telegram-bot-api-secret-token"] = signed ? "fixture" : "bad"
    body = JSON.stringify({
      update_id: id,
      message: {
        message_id: id,
        chat: { id: 42, type: "private" },
        date: Math.floor(Date.now() / 1000),
        from: { id: authorized ? 42 : 43, is_bot: false, first_name: "Test" },
        text,
        entities: text.startsWith("/")
          ? [{ type: "bot_command", offset: 0, length: text.length }]
          : [],
      },
    })
  } else if (c === "slack") {
    const time = String(Math.floor(Date.now() / 1000))
    body = JSON.stringify({
      type: "event_callback",
      team_id: "T1",
      event_id: "Ev" + id,
      event: {
        type: "message",
        channel_type: "im",
        channel: "D42",
        user: authorized ? "U42" : "U43",
        ts: `${time}.${String(id).padStart(6, "0")}`,
        text,
      },
    })
    headers["x-slack-request-timestamp"] = time
    headers["x-slack-signature"] = signed
      ? "v0=" + createHmac("sha256", "fixture").update(`v0:${time}:${body}`).digest("hex")
      : "bad"
  } else {
    const params = new URLSearchParams({
      MessageSid: "SM" + String(id).padStart(32, "0"),
      AccountSid: config.TWILIO_ACCOUNT_SID,
      From: authorized ? config.HOLMES_SMS_TO : "+12025550199",
      To: config.TWILIO_PHONE_NUMBER,
      Body: text,
      NumMedia: "0",
    })
    headers["x-twilio-signature"] = signed
      ? await signTwilioRequest({ authToken: "fixture", url: config.TWILIO_WEBHOOK_URL, params })
      : "bad"
    headers["content-type"] = "application/x-www-form-urlencoded"
    body = params.toString()
  }
  const response = await service.webhook(
    new Request("http://localhost/webhooks/" + c, { method: "POST", headers, body }),
  )
  await service.drain()
  return response.status
}

test("native and Aside inputs, trailing full post data, Slack escaping, emoji and SMS limits", async () => {
  expect(await latest(home)).toEqual(sample)
  await writeFile(
    join(home, "digests", "2026-12-31 08.00.28 Holmes morning.txt"),
    'Hello\n```json\n["private"]\n```\n',
  )
  expect(await latest(home)).toEqual({ id: "2026-12-31-080028", body: "Hello" })
  const post = { ...sample, body: "<!here> <@U42> " + "🍊".repeat(5000) }
  for (const c of channels(config)) {
    const out = pages(post, c)
    expect(out.length).toBeGreaterThan(1)
    expect(out.every((p) => p.length < (c === "sms" ? 640 : 4096) && p.isWellFormed())).toBe(true)
    if (c === "slack") expect(out[0]).not.toContain("<@U42>")
  }
})

test("proactive delivery uses each adapter, deduplicates across restarts", async () => {
  const answers = await service.deliver(sample)
  expect(answers.map((r) => r.status)).toEqual(["accepted", "accepted", "accepted"])
  expect(sent.find((c) => c.path.endsWith("/Messages.json"))?.fields.To).toBe(config.HOLMES_SMS_TO)
  expect(sent.find((c) => c.path.endsWith("/chat.postMessage"))?.fields.channel).toBe("D42")
  expect(String(sent.find((c) => c.path.endsWith("/sendMessage"))?.fields.chat_id)).toBe("42")
  await service.close()
  service = make()
  await service.deliver(sample)
  expect(sent).toHaveLength(3)
  expect((await stat(join(home, "channels/state.sqlite"))).mode & 0o777).toBe(0o600)
})

for (const c of channels(config)) {
  test(c + " validates the webhook, checks sender and replies to LATEST once", async () => {
    await service.start()
    expect(await inbound(c, "latest", ++n, true, false)).toBe(401)
    await inbound(c, "latest", ++n, false)
    expect(sent).toHaveLength(0)
    const id = ++n
    expect(await inbound(c, "latest", id)).toBe(200)
    await inbound(c, "latest", id)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.fields.text ?? sent[0]!.fields.Body).toContain(sample.body)
    await inbound(c, "More ceramics please")
    const store = new Store(home)
    expect(store.recent(true)).toMatchObject([
      { channel: c, note: "More ceramics please", digest: sample.id },
    ])
    store.close()
    expect(sent).toHaveLength(1)
  })
}

test("SMS is paged on demand and pause persists", async () => {
  await service.start()
  const news = { ...sample, body: "first ".repeat(100) + "last" }
  await writeFile(join(home, "digests", sample.id + ".md"), news.body + "\n")
  await inbound("sms", "latest")
  expect(sent[0]?.fields.Body).toContain("MORE")
  await inbound("sms", "more")
  expect(sent[1]?.fields.Body).toContain("last")
  await inbound("sms", "pause")
  await service.close()
  service = make()
  expect((await service.deliver(news)).find((x) => x.channel === "sms")?.status).toBe("paused")
  await service.start()
  await inbound("sms", "resume")
  expect((await service.deliver(news)).find((x) => x.channel === "sms")?.status).toBe("accepted")
})

test("Telegram bot commands and restart replay protection", async () => {
  await service.start()
  const id = ++n
  await inbound("telegram", "/latest", id)
  expect(sent[0]?.fields.text).toContain(sample.body)
  await service.close()
  service = make()
  await service.start()
  await inbound("telegram", "/latest", id)
  expect(sent).toHaveLength(1)
})

test("long digests go out in full except SMS, which waits for MORE", async () => {
  const body = "Read [this](https://example.org) <!here>.\n" + "orange ".repeat(650) + "END"
  const results = await service.deliver({ ...sample, body })
  expect(results.every((r) => r.status === "accepted")).toBe(true)
  expect(sent.filter((x) => x.fields.Body)).toHaveLength(1)
  for (const path of ["/sendMessage", "/chat.postMessage"]) {
    const messages = sent.filter((c) => c.path.endsWith(path)).map((c) => c.fields.text)
    expect(messages).toHaveLength(2)
    expect(messages[1]).toEndWith("END")
    if (path.includes("chat.postMessage")) expect(messages[0]).not.toContain("<!here>")
  }
})

test("ambiguous delivery is not retried and one failure does not block others", async () => {
  await service.close()
  const slack = route("slack", config, url)
  let attempts = 0
  slack.send = async () => {
    attempts++
    throw new Error("ambiguous")
  }
  service = new Service(home, [slack, route("sms", config, url)])
  expect((await service.deliver(sample)).map((r) => r.status)).toEqual(["uncertain", "accepted"])
  await service.deliver(sample)
  expect(attempts).toBe(1)
  expect(sent).toHaveLength(1)
})

test("CLI preview needs no credentials and a delivery requires explicit confirmation", async () => {
  const cmd = [process.execPath, "--no-env-file", join(import.meta.dir, "../src/cli.ts")]
  const env = { HOME: home, HOLMES_HOME: home, HOLMES_CHANNELS: "sms" }
  const preview = Bun.spawnSync([...cmd, "preview"], { env })
  expect(preview.exitCode).toBe(0)
  expect(JSON.parse(preview.stdout.toString()).sms[0]).toContain(sample.body)
  const send = Bun.spawnSync([...cmd, "send"], { env })
  expect(send.exitCode).toBe(1)
  expect(send.stderr.toString()).toContain("--confirm")
})

test("email sends one digest as text and escaped HTML and never exposes a webhook", async () => {
  await service.close()
  const settings = { email: true, address: "reader@example.org", slack: false, sms: false, telegram: false }
  await writeFile(join(home, "delivery.json"), JSON.stringify(settings))
  const env = await deliveryEnv(home, { RESEND_API_KEY: "fixture", HOLMES_EMAIL_FROM: "from@example.org" })
  expect(channels(env)).toEqual(["email"])
  expect(await deliveryEnv(home, config)).toBe(config)
  const dest = route("email", env, url)
  service = new Service(home, [dest])
  const digest = { ...sample, body: "<b>Hi</b> " + "text ".repeat(1100) }
  expect((await service.deliver(digest))[0]?.status).toBe("accepted")
  const { html, ...fields } = sent[0]!.fields
  expect(fields).toEqual({
    from: "Billy <from@example.org>", to: ["reader@example.org"], subject: "Holmes · 2026-12-31", text: digest.body,
  })
  expect(html).toContain("&lt;b&gt;Hi&lt;/b&gt;")
  expect(html).not.toContain("<b>Hi")
  const denied = await service.webhook(new Request(url + "/webhooks/email", { method: "POST" }))
  expect(denied.status).toBe(404)
  await service.close()
  service = new Service(home, [dest])
  expect((await service.deliver(digest))[0]?.status).toBe("already attempted")
  expect(sent).toHaveLength(1)
})

test("invalid recipients and incomplete email responses fail closed", async () => {
  const env = { HOLMES_EMAIL_FROM: "from@example.org", HOLMES_EMAIL_TO: "me@example.org", RESEND_API_KEY: "invalid" }
  expect(() => route("email", { ...env, HOLMES_EMAIL_TO: "a@example.org,b@example.org" }, url)).toThrow()
  expect(() => route("email", { ...env, RESEND_API_KEY: "" }, url)).toThrow()
  await service.close()
  service = new Service(home, [route("email", env, url), route("telegram", config, url)])
  expect((await service.deliver(sample)).map((result) => result.status)).toEqual(["uncertain", "accepted"])
  expect((await service.deliver(sample))[0]?.status).toBe("already attempted")
})

async function mobileReply(
  channel: "photon" | "linq", text: string,
  { id = ++n, signed = true, group = false, owner = true, agent = true } = {},
) {
  const now = new Date()
  const eventId = "evt_" + id
  const body = JSON.stringify(channel === "photon" ? {
    id: eventId, type: "message.received",
    data: { object: {
      id: "pho_msg_" + id, status: "received",
      space: { id: "pho_spc_42", kind: group ? "group" : "direct" },
      sentBy: { kind: "contact", id: owner ? mobile.HOLMES_PHOTON_USER_ID : "pho_usr_other" },
      receivedBy: { kind: "agent", id: agent ? mobile.PHOTON_AGENT_USER_ID : "pho_usr_other" },
      content: { type: "text", text }, timestamps: { receivedAt: now }, createdAt: now,
    } },
  } : {
    event_type: "message.received",
    data: {
      id: "msg_" + id, direction: "inbound", chat: { id: "chat42", is_group: group },
      sender_handle: { id: "handle", handle: owner ? mobile.HOLMES_LINQ_TO : "+12025550199", is_me: false },
      parts: [{ type: "text", value: text }], sent_at: now,
    },
  })
  const headers = {
    "content-type": "application/json",
    "webhook-id": eventId,
    "webhook-timestamp": String(Math.floor(now.getTime() / 1000)),
    "webhook-signature": signed ? new Webhook(secret).sign(eventId, now, body) : "bad",
  }
  const response = await service.webhook(
    new Request(url + "/webhooks/" + channel, { method: "POST", headers, body }),
  )
  await service.drain()
  return response.status
}

for (const channel of ["photon", "linq"] as const) {
  test(channel + " sends to the saved recipient and pages only on request", async () => {
    const news = { ...sample, body: "first ".repeat(100) + "last" }
    await writeFile(join(home, "digests", sample.id + ".md"), news.body + "\n")
    await service.close()
    service = new Service(home, [route(channel, mobile, url)])
    expect((await service.deliver(news))[0]?.status).toBe("accepted")
    expect(sent).toHaveLength(1)
    expect(sent[0]?.fields.text).toContain("MORE")
    if (channel === "photon")
      expect(sent[0]?.fields).toMatchObject({ from: mobile.PHOTON_AGENT_USER_ID, to: "pho_spc_42" })
    else expect(sent[0]?.fields.to).toEqual([mobile.HOLMES_LINQ_TO])
    await service.start()
    await mobileReply(channel, "more")
    expect(sent[1]?.fields.text).toContain("last")
    if (channel === "linq") expect(sent[1]?.path).toBe("/v3/chats/chat42/messages")
  })

  test(channel + " permits signed owner DMs only, deduplicates and stores notes", async () => {
    await service.close()
    service = new Service(home, [route(channel, mobile, url)])
    await service.start()
    expect(await mobileReply(channel, "latest", { signed: false })).toBe(401)
    await mobileReply(channel, "latest", { owner: false })
    await mobileReply(channel, "latest", { group: true })
    if (channel === "photon") await mobileReply(channel, "latest", { agent: false })
    expect(sent).toHaveLength(0)
    const id = ++n
    expect(await mobileReply(channel, "latest", { id })).toBe(200)
    await mobileReply(channel, "latest", { id })
    expect(sent).toHaveLength(1)
    expect(sent[0]?.fields.text).toContain(sample.body)
    await mobileReply(channel, "Private feedback")
    const store = new Store(home)
    expect(store.recent(true)).toMatchObject([{ channel, note: "Private feedback", digest: sample.id }])
    store.close()
    await mobileReply(channel, "pause")
    expect((await service.deliver(sample))[0]?.status).toBe("paused")
    await mobileReply(channel, "resume")
    expect((await service.deliver(sample))[0]?.status).toBe("accepted")
  })
}

test("mobile destinations come from settings and fail closed on invalid recipients", async () => {
  const settings = {
    email: false, slack: false, sms: false, telegram: false,
    photon: true, photonUser: mobile.HOLMES_PHOTON_USER_ID, linq: true, linqPhone: mobile.HOLMES_LINQ_TO,
  }
  await writeFile(join(home, "delivery.json"), JSON.stringify(settings))
  const env = await deliveryEnv(home, {})
  expect(channels(env)).toEqual(["photon", "linq"])
  expect(env.HOLMES_PHOTON_USER_ID).toBe(settings.photonUser)
  expect(env.HOLMES_LINQ_TO).toBe(settings.linqPhone)
  expect(() => route("linq", { ...mobile, HOLMES_LINQ_TO: "123" }, url)).toThrow()
  expect(() => route("photon", { ...mobile, HOLMES_PHOTON_USER_ID: mobile.PHOTON_AGENT_USER_ID }, url)).toThrow()
  expect(() => route("photon", { ...mobile, PHOTON_WEBHOOK_SECRET: "" }, url)).toThrow()
  expect(() => route("linq", { ...mobile, LINQ_WEBHOOK_SECRET: "" }, url)).toThrow()
})

test("deliveries come from Billy by default and allow a sender name override", async () => {
  expect(service.userName).toBe("Billy")
  expect(senderName({})).toBe("Billy")
  expect(pages(sample, "sms")[0]).toStartWith("Billy for Holmes · 2026-12-31 08:00\n\n")
  expect(parseEmailFrom("from@example.org")).toEqual({
    from: "Billy <from@example.org>",
    address: "from@example.org",
  })
  expect(parseEmailFrom("Custom Sender <from@example.org>")).toEqual({
    from: "Custom Sender <from@example.org>",
    address: "from@example.org",
  })
  const namedProbe = await probe(
    "email",
    { HOLMES_EMAIL_FROM: "Custom Sender <from@example.org>", RESEND_API_KEY: "fixture" },
    (async () => Response.json({ data: [{ name: "example.org", status: "verified" }] })) as unknown as typeof fetch,
  )
  expect(namedProbe).toContain("verified")

  await service.start()
  await inbound("telegram", "/help", ++n)
  expect(sent[0]?.fields.text).toContain("Billy (for Holmes)")

  await service.close()
  sent = []
  await writeFile(
    join(home, "delivery.json"),
    JSON.stringify({
      email: true, address: "reader@example.org", slack: false, sms: false, telegram: false, sender: "Watson",
    }),
  )
  const customEnv = await deliveryEnv(home, { RESEND_API_KEY: "fixture", HOLMES_EMAIL_FROM: "from@example.org" })
  expect(customEnv.HOLMES_SENDER_NAME).toBe("Watson")
  expect(pages(sample, "telegram", senderName(customEnv))[0]).toStartWith("Watson for Holmes · 2026-12-31 08:00\n\n")
  service = new Service(home, [route("email", customEnv, url)], undefined, senderName(customEnv))
  expect(service.userName).toBe("Watson")
  expect((await service.deliver(sample))[0]?.status).toBe("accepted")
  expect(sent[0]?.fields).toMatchObject({
    from: "Watson <from@example.org>",
    subject: "Holmes · 2026-12-31",
  })
  expect(() => senderName({ HOLMES_SENDER_NAME: "Bad <Name>" })).toThrow()
})

test("Cloudflare Email Worker adapter keeps Billy sender, subject, Reply-To and no-auto-resend rules", async () => {
  const delivered: any[] = []
  let shouldFail = false
  const workerKey = "cf_secret_0123456789abcdef"
  const cfServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) =>
      emailWorker.fetch(
        req,
        {
          HOLMES_EMAIL_KEY: workerKey,
          EMAIL: {
            async send(msg: any) {
              if (shouldFail) throw new Error("network glitch")
              delivered.push(msg)
              return { messageId: "cf-msg-" + delivered.length }
            },
          },
        },
        { waitUntil() {}, passThroughOnException() {} },
      ),
  })

  try {
    await service.close()
    await writeFile(
      join(home, "delivery.json"),
      JSON.stringify({
        email: true,
        address: "holmes@example.org",
        emailProvider: "cloudflare",
        emailWorkerUrl: "https://holmes-email.example.workers.dev",
        agent: true,
        replyTo: "billy-inbox@example.org",
        slack: false,
        sms: false,
        telegram: false,
      }),
    )
    const env = await deliveryEnv(home, {
      HOLMES_EMAIL_FROM: "digest@example.org",
      HOLMES_EMAIL_WORKER_KEY: workerKey,
    })
    expect(env.HOLMES_EMAIL_PROVIDER).toBe("cloudflare")
    expect(env.HOLMES_EMAIL_WORKER_URL).toBe("https://holmes-email.example.workers.dev")
    expect(env.HOLMES_REPLY_TO).toBe("billy-inbox@example.org")
    expect(() => parseHttpsWorkerUrl("http://holmes-email.example.workers.dev")).toThrow()
    expect(() => parseHttpsWorkerUrl("https://127.0.0.1:8787")).toThrow()

    // Probe calls GET /health with Bearer token and sends no email.
    const probeMsg = await probe("email", env, ((input: RequestInfo | URL, init?: RequestInit) =>
      fetch(String(input).replace("https://holmes-email.example.workers.dev", `http://127.0.0.1:${cfServer.port}`), init)
    ) as unknown as typeof fetch)
    expect(probeMsg).toBe("Cloudflare Email Worker connected.")
    expect(delivered).toHaveLength(0)

    const dest = route("email", env, `http://127.0.0.1:${cfServer.port}`)
    service = new Service(home, [dest])
    expect((await service.deliver(sample))[0]?.status).toBe("accepted")
    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toMatchObject({
      from: { email: "digest@example.org", name: "Billy" },
      to: "holmes@example.org",
      replyTo: "billy-inbox@example.org",
      subject: "Holmes · 2026-12-31",
      text: sample.body,
      html: digestEmail(sample).html,
    })

    // Second run skips already-attempted digest.
    await service.close()
    service = new Service(home, [dest])
    expect((await service.deliver(sample))[0]?.status).toBe("already attempted")
    expect(delivered).toHaveLength(1)

    // Unconfirmed Worker failure marks uncertain and never retries automatically.
    shouldFail = true
    const secondDigest = { id: "2027-01-01-090000", body: "Morning update" }
    expect((await service.deliver(secondDigest))[0]?.status).toBe("uncertain")
    shouldFail = false
    expect((await service.deliver(secondDigest))[0]?.status).toBe("already attempted")
    expect(delivered).toHaveLength(1)
  } finally {
    await cfServer.stop(true)
  }
})
