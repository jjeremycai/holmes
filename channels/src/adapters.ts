import { createSlackAdapter } from "@chat-adapter/slack"
import { createTelegramAdapter } from "@chat-adapter/telegram"
import { createTwilioAdapter } from "@chat-adapter/twilio"
import { ConsoleLogger, type Adapter, type Message } from "chat"
import { fingerprint, type Channel } from "./digests.ts"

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
  if (!names.length || !names.every((n) => n === "telegram" || n === "sms" || n === "slack" || n === "email")) {
    throw new Error("Set HOLMES_CHANNELS to email, telegram, sms or slack, separated by commas.")
  }
  return names as Channel[]
}

// Test servers are injected in process. The CLI never takes API URLs from
// message content, environment overrides, forwarded headers or command flags.
export function route(channel: Channel, env: Env, loopback?: string): Outbound {
  if (loopback && !/^http:\/\/127\.0\.0\.1:\d+$/.test(loopback))
    throw new Error("Invalid test endpoint")
  function required(key: string, pattern = /^\S+$/) {
    const value = env[key]?.trim()
    if (!value || !pattern.test(value)) throw new Error(`Missing or invalid ${key}`)
    return value
  }

  if (channel === "email") {
    const address = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/
    const from = required("HOLMES_EMAIL_FROM", address)
    const to = required("HOLMES_EMAIL_TO", address)
    const key = required("RESEND_API_KEY")
    return {
      channel,
      target: fingerprint(channel, to.toLowerCase()),
      async send(text, digestId) {
        if (!digestId || !/^\d{4}-\d{2}-\d{2}-\d{6}$/.test(digestId))
          throw new Error("Missing digest date")
        const response = await fetch((loopback ?? "https://api.resend.com") + "/emails", {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(15000),
          headers: {
            Authorization: "Bearer " + key,
            "Content-Type": "application/json",
            "Idempotency-Key": fingerprint("email", digestId, to.toLowerCase()),
          },
          body: JSON.stringify({ from, to: [to], subject: "Holmes · " + digestId.slice(0, 10), text }),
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
    thread: string,
    owner: string,
    matches: (id: string) => boolean,
  ): Route {
    return {
      channel: chatChannel,
      adapter,
      target: fingerprint(channel, thread, owner),
      accepts(id, message) {
        return (
          !message.author.isMe &&
          message.author.isBot !== true &&
          message.author.userId === owner &&
          matches(id)
        )
      },
      async send(text, replyThread) {
        const result = await adapter.postMessage(replyThread ?? thread, { raw: text })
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
  const sender = required("TWILIO_PHONE_NUMBER", phone)
  const recipient = required("HOLMES_SMS_TO", phone)
  const webhookUrl = required("TWILIO_WEBHOOK_URL", /^https:\/\/[^?#\s]+\/webhooks\/sms$/)
  const adapter = createTwilioAdapter({
    apiUrl: loopback ?? "https://api.twilio.com",
    logger,
    phoneNumber: sender,
    accountSid: required("TWILIO_ACCOUNT_SID"),
    authToken: required("TWILIO_AUTH_TOKEN"),
    webhookUrl,
  })
  const thread = adapter.encodeThreadId({ sender, recipient })
  return bind(adapter, thread, recipient, (id) => id === thread)
}
