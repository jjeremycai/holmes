import { createSlackAdapter } from "@chat-adapter/slack"
import { createTelegramAdapter } from "@chat-adapter/telegram"
import { createTwilioAdapter } from "@chat-adapter/twilio"
import { createLinqAdapter } from "@linqapp/chat-sdk-adapter"
import { createPhotonAdapter } from "@photon-ai/chat-adapter"
import { ConsoleLogger, type Adapter, type Message } from "chat"
import { DEFAULT_SENDER, fingerprint, senderName, type Channel } from "./digests.ts"

type Env = Record<string, string | undefined>
type Destination = {
  target: string
  send(text: string, thread?: string): Promise<void>
}
export type Route = Destination & {
  channel: Exclude<Channel, "email">
  adapter: Adapter
  accepts(thread: string, message: Message): boolean
}
export type Outbound = Route | (Destination & { channel: "email" })

const logger = new ConsoleLogger("silent")
const phone = /^\+[1-9]\d{7,14}$/
export function channels(env: Env): Channel[] {
  const names = [...new Set(env.HOLMES_CHANNELS?.split(",").map((s) => s.trim()) ?? [])]
  if (!names.length || !names.every((n) => ["telegram", "sms", "slack", "email", "photon", "linq"].includes(n))) {
    throw new Error("Set HOLMES_CHANNELS to email, telegram, sms, slack, photon or linq, separated by commas.")
  }
  return names as Channel[]
}

export function parseHttpsWorkerUrl(raw: string | undefined): string {
  const value = raw?.trim().replace(/\/+$/, "") ?? ""
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new Error("Missing or invalid HOLMES_EMAIL_WORKER_URL")
  }
  const host = parsed.hostname.toLowerCase()
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    value.length > 512 ||
    !host ||
    host === "localhost" ||
    host === "[::1]" ||
    host.startsWith("127.") ||
    host.startsWith("10.") ||
    host.startsWith("192.168.") ||
    host.startsWith("169.254.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  ) {
    throw new Error("Missing or invalid HOLMES_EMAIL_WORKER_URL")
  }
  return value
}

export function parseEmailFrom(raw: string | undefined, sender = DEFAULT_SENDER) {
  const value = raw?.trim()
  if (!value) throw new Error("Missing or invalid HOLMES_EMAIL_FROM")
  const bare = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/
  if (bare.test(value)) return { from: `${sender} <${value}>`, address: value }
  const named = /^([^\r\n<>",;\\]{1,64})\s*<([^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+)>$/.exec(value)
  if (named) return { from: `${named[1]!.trim()} <${named[2]!}>`, address: named[2]! }
  throw new Error("Missing or invalid HOLMES_EMAIL_FROM")
}

// Test servers are injected in process. The CLI never takes API URLs from
// message content, environment overrides, forwarded headers or command flags.
export function route(channel: Channel, env: Env, loopback?: string): Outbound {
  if (loopback && !/^http:\/\/127\.0\.0\.1:\d+$/.test(loopback))
    throw new Error("Invalid test endpoint")
  const persona = senderName(env)
  function required(key: string, pattern = /^\S+$/) {
    const value = env[key]?.trim()
    if (!value || !pattern.test(value)) throw new Error(`Missing or invalid ${key}`)
    return value
  }

  if (channel === "email") {
    const address = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/
    const { from } = parseEmailFrom(env.HOLMES_EMAIL_FROM, persona)
    const to = required("HOLMES_EMAIL_TO", address)
    const provider =
      env.HOLMES_EMAIL_PROVIDER?.trim() ||
      (env.HOLMES_EMAIL_WORKER_URL?.trim() ? "cloudflare" : "resend")
    if (provider !== "resend" && provider !== "cloudflare") {
      throw new Error("Missing or invalid HOLMES_EMAIL_PROVIDER")
    }
    const useCloudflare = provider === "cloudflare"
    const baseUrl = useCloudflare
      ? (loopback ?? parseHttpsWorkerUrl(env.HOLMES_EMAIL_WORKER_URL))
      : (loopback ?? "https://api.resend.com")
    const key = useCloudflare
      ? required("HOLMES_EMAIL_WORKER_KEY", /^\S{16,4096}$/)
      : required("RESEND_API_KEY")
    const reply_to = env.HOLMES_REPLY_TO ? required("HOLMES_REPLY_TO", address) : undefined
    return {
      channel,
      target: fingerprint(channel, to.toLowerCase()),
      async send(text, digestId) {
        if (!digestId || !/^\d{4}-\d{2}-\d{2}-\d{6}$/.test(digestId))
          throw new Error("Missing digest date")
        const response = await fetch(baseUrl + "/emails", {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(15000),
          headers: {
            Authorization: "Bearer " + key,
            "Content-Type": "application/json",
            "Idempotency-Key": fingerprint("email", digestId, to.toLowerCase()),
          },
          body: JSON.stringify({ from, to: [to], reply_to, subject: "Holmes · " + digestId.slice(0, 10), text }),
        })
        if (!response.ok) throw new Error("Email unconfirmed")
        const data = await response.json() as { id?: string }
        if (typeof data.id !== "string" || !data.id) throw new Error("Email unconfirmed")
      },
    }
  }

  const chatChannel = channel
  function bind(
    adapter: Adapter,
    account: string,
    owner: string,
    matches: (id: string, message: Message) => boolean,
    open = async () => account,
    sender = (message: Message) => message.author.userId,
  ): Route {
    return {
      channel: chatChannel,
      adapter,
      target: fingerprint(channel, account, owner),
      accepts(id, message) {
        return (
          !message.author.isMe &&
          message.author.isBot !== true &&
          sender(message) === owner && matches(id, message)
        )
      },
      async send(text, replyThread) {
        const result = await adapter.postMessage(replyThread ?? (await open()), { raw: text })
        if (!result.id) throw new Error("Provider did not confirm acceptance")
      },
    }
  }
  if (channel === "telegram") {
    const chatId = required("HOLMES_TELEGRAM_CHAT_ID", /^[1-9]\d*$/)
    const adapter = createTelegramAdapter({
      apiUrl: loopback ?? "https://api.telegram.org",
      logger,
      mode: "webhook",
      botToken: required("TELEGRAM_BOT_TOKEN"),
      secretToken: required("TELEGRAM_WEBHOOK_SECRET_TOKEN", /^[a-zA-Z0-9_-]{1,256}$/),
      allowedUserIds: [chatId],
      allowUnverifiedWebhooks: false,
      persistThreadHistory: false,
    })
    const thread = adapter.encodeThreadId({ chatId })
    return bind(adapter, thread, chatId, (id) => id === thread)
  }
  if (channel === "slack") {
    const dest = required("HOLMES_SLACK_CHANNEL_ID", /^[DCG][A-Z0-9]+$/)
    const user = required("HOLMES_SLACK_USER_ID", /^[UW][A-Z0-9]+$/)
    const adapter = createSlackAdapter({
      apiUrl: loopback ? loopback + "/api/" : "https://slack.com/api/",
      logger,
      userName: persona,
      botToken: required("SLACK_BOT_TOKEN"),
      signingSecret: required("SLACK_SIGNING_SECRET"),
      mode: "webhook",
      webClientOptions: {
        retryConfig: { retries: 0 },
        timeout: 15000,
        rejectRateLimitedCalls: true,
      },
    })
    return bind(
      adapter,
      adapter.encodeThreadId({ channel: dest, threadTs: "" }),
      user,
      (id) => adapter.decodeThreadId(id).channel === dest,
    )
  }
  if (channel === "photon") {
    const userId = /^pho_usr_[A-Za-z0-9_-]{1,120}$/
    const projectId = required("PHOTON_PROJECT_ID", /^pho_prj_[A-Za-z0-9_-]+$/)
    const agentUserId = required("PHOTON_AGENT_USER_ID", userId)
    const owner = required("HOLMES_PHOTON_USER_ID", userId)
    if (owner === agentUserId) throw new Error("Missing or invalid HOLMES_PHOTON_USER_ID")
    const adapter = createPhotonAdapter({
      projectId,
      agentUserId,
      userName: persona,
      apiKey: required("PHOTON_API_KEY"),
      webhookSecret: required("PHOTON_WEBHOOK_SECRET", /^whsec_[A-Za-z0-9+/]+={0,2}$/),
      baseUrl: loopback ?? "https://api.photon.codes",
      logger,
    })
    const direct = (id: string) =>
      adapter.isDM(id) && adapter.decodeThreadId(id).agentUserId === agentUserId
    return bind(
      adapter,
      projectId + ":" + agentUserId,
      owner,
      direct,
      async () => {
        const thread = await adapter.openDM(owner)
        if (!direct(thread)) throw new Error("Expected a direct Photon space")
        return thread
      },
    )
  }
  if (channel === "linq") {
    const owner = required("HOLMES_LINQ_TO", phone)
    const adapter = createLinqAdapter({
      apiKey: required("LINQ_API_KEY"),
      signingSecret: required("LINQ_WEBHOOK_SECRET"),
      baseURL: loopback ?? "https://api.linqapp.com/api/partner",
    })
    // Linq's author ID is opaque. Authorize the signed sending handle instead.
    type Inbound = {
      direction?: string
      chat?: { is_group?: boolean, id?: string }
      sender_handle?: { handle?: string }
    }
    return bind(
      adapter,
      "direct",
      owner,
      (id, msg) => {
        const raw = msg.raw as Inbound
        return raw.direction === "inbound" && raw.chat?.is_group === false &&
          raw.chat.id === adapter.decodeThreadId(id).chatId && adapter.isDM(id)
      },
      () => adapter.openDM(owner),
      (msg) => (msg.raw as Inbound).sender_handle?.handle ?? "",
    )
  }
  const sender = required("TWILIO_PHONE_NUMBER", phone)
  const recipient = required("HOLMES_SMS_TO", phone)
  const webhookUrl = required("TWILIO_WEBHOOK_URL", /^https:\/\/[^?#\s]+\/webhooks\/sms$/)
  const adapter = createTwilioAdapter({
    apiUrl: loopback ?? "https://api.twilio.com",
    logger,
    userName: persona,
    phoneNumber: sender,
    accountSid: required("TWILIO_ACCOUNT_SID"),
    authToken: required("TWILIO_AUTH_TOKEN"),
    webhookUrl,
  })
  const thread = adapter.encodeThreadId({ sender, recipient })
  return bind(adapter, thread, recipient, (id) => id === thread)
}
