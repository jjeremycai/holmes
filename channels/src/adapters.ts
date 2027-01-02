import { createSlackAdapter } from "@chat-adapter/slack"
import { createTelegramAdapter } from "@chat-adapter/telegram"
import { createTwilioAdapter } from "@chat-adapter/twilio"
import { createLinqAdapter } from "@linqapp/chat-sdk-adapter"
import { createPhotonAdapter } from "@photon-ai/chat-adapter"
import { ConsoleLogger, type Adapter, type Message } from "chat"
import { Notice } from "./bookmarks.ts"
import { DEFAULT_SENDER, fingerprint, senderName, type Channel } from "./digests.ts"
import type { Mail } from "./email.ts"

type Env = Record<string, string | undefined>
type Destination = { target: string }
export type Route = Destination & {
  send(text: string, thread?: string): Promise<void>
  channel: Exclude<Channel, "email">
  adapter: Adapter
  accepts(thread: string, message: Message): boolean
}
/** The key identifies one email, so a repeated request is not delivered twice. */
export type EmailRoute = Destination & {
  channel: "email"
  send(mail: Mail, key: string): Promise<void>
  /** Set when Holmes can't send it: an agent with the user's own mailbox does. */
  handoff?: { to: string }
}
/** The provider said no, so nothing was sent. Any other failure leaves that unknown. */
export class Refused extends Notice {}
/** "cloudflare" is the Email Worker. "cloudflare-api" is Cloudflare's REST API. */
export const emailProviders = ["resend", "cloudflare", "cloudflare-api", "gmail"] as const
export type EmailProvider = (typeof emailProviders)[number]
export function emailProvider(env: Env): EmailProvider {
  const name = env.HOLMES_EMAIL_PROVIDER?.trim() || (env.HOLMES_EMAIL_WORKER_URL?.trim() ? "cloudflare" : "resend")
  const known = emailProviders.find((provider) => provider === name)
  if (!known) throw new Error("Missing or invalid HOLMES_EMAIL_PROVIDER")
  return known
}
export const workerRefusals: Record<number, string> = {
  400: "The Email Worker rejected the message. Check the sender and recipient.",
  401: "The Email Worker rejected the secret. Use the same one in Holmes and Cloudflare.",
  403: "The Email Worker doesn't allow that sender or recipient. On the Workers Free plan, verify the recipient in Cloudflare first.",
  413: "The email is too large for the Email Worker.",
  429: "The Email Worker or Cloudflare's sending limit is used up for now. Try again later.",
  503: "The Email Worker isn't set up. In Cloudflare, set HOLMES_EMAIL_KEY to a generated key, not the example, and check its email binding. Save the same key in Holmes.",
}
// What Cloudflare told the Worker, when that says more than the status does.
const workerCodes: Record<string, string> = {
  E_SENDER_DOMAIN_NOT_AVAILABLE: "The sender's domain isn't set up in Cloudflare Email Sending.",
  E_SENDER_DOMAIN_NOT_CONFIGURED: "The sender's domain isn't set up in Cloudflare Email Sending.",
  E_EMAIL_SENDING_NOT_READY: "Cloudflare is still setting up the sender's domain.",
  E_RECIPIENT_SUPPRESSED: "The sender or recipient is on Cloudflare's suppression list.",
  E_ACCOUNT_SUSPENDED: "Cloudflare paused Email Sending for this account.",
  E_DAILY_LIMIT_EXCEEDED: "Cloudflare's daily sending limit is reached.",
}
const refusals: Record<number, string> = {
  10000: "Cloudflare doesn't know that account ID.",
  10004: "Cloudflare's sending limit is reached.",
  10101: "Cloudflare rejected the API token.",
  10102: "The API token can't send email. Give it the Email Sending Edit permission.",
  10103: "Cloudflare rejected this kind of token. Use an API token.",
  10105: "This Cloudflare account can't use Email Sending.",
  10200: "The email is too large for Cloudflare.",
  10203: "Email Sending is turned off for this domain or account.",
  10204: "The sender's domain isn't set up in Cloudflare Email Sending.",
  10205: "The sender or recipient is on Cloudflare's suppression list.",
  10206: "Cloudflare is still setting up the sender's domain.",
  10207: "Cloudflare paused Email Sending for this account.",
  10208: "This Cloudflare plan only sends to addresses verified in the account.",
}
export type Outbound = Route | EmailRoute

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
    const to = required("HOLMES_EMAIL_TO", address)
    // The same for every provider, so changing it doesn't send an old digest again.
    const target = fingerprint(channel, to.toLowerCase())
    const provider = emailProvider(env)
    if (provider === "gmail") return {
      channel, target, handoff: { to },
      send: async () => { throw new Refused("Holmes can't send from Gmail itself.") },
    }
    const { from, address: sender } = parseEmailFrom(env.HOLMES_EMAIL_FROM, persona)
    if (provider === "cloudflare-api") {
      const account = required("HOLMES_CLOUDFLARE_ACCOUNT_ID", /^[a-f0-9]{32}$/i)
      const token = required("HOLMES_CLOUDFLARE_API_TOKEN")
      const reply_to = env.HOLMES_REPLY_TO ? required("HOLMES_REPLY_TO", address) : undefined
      const name = from.slice(0, from.lastIndexOf("<")).trim()
      return {
        channel, target,
        // Cloudflare has no idempotency key. The record claimed before sending is
        // what stops a second copy.
        async send({ subject, text, html }) {
          const response = await fetch(
            (loopback ?? "https://api.cloudflare.com/client/v4") + `/accounts/${account}/email/sending/send`, {
              method: "POST",
              redirect: "error",
              signal: AbortSignal.timeout(15000),
              headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
              body: JSON.stringify({ from: { address: sender, name }, to, reply_to, subject, text, html }),
            })
          const data = await response.json() as any
          if (response.status >= 400 && response.status < 500 && data?.success === false)
            throw new Refused(refusals[data.errors?.[0]?.code] ?? `Cloudflare refused the email (${response.status}).`)
          const has = (list: unknown) => Array.isArray(list) &&
            list.some((item) => typeof item === "string" && item.toLowerCase() === to.toLowerCase())
          const result = data?.result
          if (response.ok && data?.success === true) {
            if (has(result?.permanent_bounces)) throw new Refused("The recipient's mail server rejected the address.")
            if (has(result?.suppressed_recipients)) throw new Refused("The recipient is on Cloudflare's suppression list.")
            if (result?.message_id && (has(result.delivered) || has(result.queued))) return
          }
          throw new Error("Email unconfirmed")
        },
      }
    }
    const worker = provider === "cloudflare"
    // A test version saved this same value for the direct API. Never guess which was meant.
    if (worker && !env.HOLMES_EMAIL_WORKER_URL?.trim() && env.HOLMES_CLOUDFLARE_API_TOKEN)
      throw new Notice("Email is set to Cloudflare Email Worker, but no Worker URL is saved. To send with your Cloudflare API token, choose Cloudflare API in Settings and save delivery.")
    const baseUrl = worker
      ? (loopback ?? parseHttpsWorkerUrl(env.HOLMES_EMAIL_WORKER_URL))
      : (loopback ?? "https://api.resend.com")
    const key = worker
      ? required("HOLMES_EMAIL_WORKER_KEY", /^\S{16,4096}$/)
      : required("RESEND_API_KEY")
    const reply_to = env.HOLMES_REPLY_TO ? required("HOLMES_REPLY_TO", address) : undefined
    return {
      channel,
      target,
      async send({ subject, text, html }, messageKey) {
        if (!messageKey) throw new Error("Missing email key")
        const fields = { from, to: [to], reply_to, subject, text }
        const full = JSON.stringify({ ...fields, html })
        // The Worker takes 512 KiB. It makes simple HTML from the text when none is sent.
        const body = worker && Buffer.byteLength(full) > 500_000 ? JSON.stringify(fields) : full
        const response = await fetch(baseUrl + "/emails", {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(15000),
          headers: {
            Authorization: "Bearer " + key,
            "Content-Type": "application/json",
            "Idempotency-Key": fingerprint("email", messageKey, to.toLowerCase()),
          },
          body,
        })
        if (worker && workerRefusals[response.status]) {
          // The Worker answers these before it sends. Another server's page could mean anything.
          const problem = await response.json().catch(() => undefined) as { error?: unknown; code?: unknown } | undefined
          if (typeof problem?.error === "string") {
            const code = String(problem.code)
            throw new Refused(Object.hasOwn(workerCodes, code) ? workerCodes[code]! : workerRefusals[response.status]!)
          }
        }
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
