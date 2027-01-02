import type { Channel } from "./digests.ts"
import type { Env } from "./credentials.ts"
import { Notice } from "./bookmarks.ts"
import { emailProvider, parseEmailFrom, parseHttpsWorkerUrl, workerRefusals } from "./adapters.ts"

// Only fixed read-only provider endpoints. Never forward redirects, payloads,
// credential-bearing URLs or exception messages to the browser.
export async function probe(channel: Channel, e: Env, request: typeof fetch = fetch) {
  async function read(url: string, auth?: string, method = "GET") {
    const response = await request(url, {
      method, redirect: "error", signal: AbortSignal.timeout(9000),
      headers: auth ? { Authorization: auth } : {},
    })
    const json = await response.json() as Record<string, any>
    if (!response.ok) {
      if (channel === "email" && response.status === 401 && json.name === "restricted_api_key")
        return { restricted: true }
      // The user's own Worker. Its status says what to fix, and the words are ours.
      if (channel === "email" && emailProvider(e) === "cloudflare" && workerRefusals[response.status] && typeof json.error === "string")
        throw new Notice(workerRefusals[response.status]!)
      throw Error()
    }
    return json
  }
  switch (channel) {
    case "email": {
      const sender = parseEmailFrom(e.HOLMES_EMAIL_FROM)
      const provider = emailProvider(e)
      if (provider === "cloudflare-api") {
        const { success, result } = await read("https://api.cloudflare.com/client/v4/accounts/" +
          e.HOLMES_CLOUDFLARE_ACCOUNT_ID + "/email/sending/limits", "Bearer " + e.HOLMES_CLOUDFLARE_API_TOKEN)
        if (success !== true || !result) throw Error()
        const who = result.recipient_mode === "verified_only" ? " It only sends to addresses verified in your Cloudflare account."
          : result.recipient_mode === "arbitrary" ? " It can send to any address." : ""
        const full = result.usage?.over_quota === true ? " Today's sending limit is used up." : ""
        return "Cloudflare connected." + who + full + " The sender's domain and the token's permission to send are unverified."
      }
      if (provider === "cloudflare") {
        const workerUrl = parseHttpsWorkerUrl(e.HOLMES_EMAIL_WORKER_URL)
        if (!e.HOLMES_EMAIL_WORKER_KEY || !/^\S{16,4096}$/.test(e.HOLMES_EMAIL_WORKER_KEY)) throw Error()
        const health = await read(workerUrl + "/health", "Bearer " + e.HOLMES_EMAIL_WORKER_KEY)
        if (health.ok !== true) throw Error()
        return "Cloudflare Email Worker connected."
      }
      const domains = await read("https://api.resend.com/domains", "Bearer " + e.RESEND_API_KEY)
      if (domains.restricted) return "Resend recognized a send-only key. Domain access is restricted."
      if (!Array.isArray(domains.data)) throw Error()
      const domain = sender.address.split("@")[1]!.toLowerCase()
      return domains.data.some(d => d.name === domain && d.status === "verified")
        ? "Resend connected. Sending domain verified." : "Resend connected. Sending domain unverified."
    }
    case "telegram": {
      if (!/^\d+:[\w-]+$/.test(e.TELEGRAM_BOT_TOKEN!)) throw Error()
      const api = "https://api.telegram.org/bot" + e.TELEGRAM_BOT_TOKEN
      const chat = await read(api + "/getChat?chat_id=" + e.HOLMES_TELEGRAM_CHAT_ID)
      if (!chat.ok || chat.result?.type !== "private" || String(chat.result.id) !== e.HOLMES_TELEGRAM_CHAT_ID) throw Error()
      return "Telegram connected. Private chat found."
    }
    case "slack": {
      const result = await read("https://slack.com/api/auth.test", "Bearer " + e.SLACK_BOT_TOKEN, "POST")
      if (!result.ok || !result.user_id) throw Error()
      return "Slack bot authenticated. Channel permissions unverified."
    }
    case "sms": {
      const sid = e.TWILIO_ACCOUNT_SID!
      if (!/^AC[a-fA-F0-9]{32}$/.test(sid)) throw Error()
      const auth = Buffer.from(sid + ":" + e.TWILIO_AUTH_TOKEN).toString("base64")
      const numbers = await read("https://api.twilio.com/2010-04-01/Accounts/" + sid +
        "/IncomingPhoneNumbers.json?PhoneNumber=" + encodeURIComponent(e.TWILIO_PHONE_NUMBER!), "Basic " + auth)
      const sender = numbers.incoming_phone_numbers?.find((n: any) => n.phone_number === e.TWILIO_PHONE_NUMBER)
      if (!sender?.capabilities?.sms) throw Error()
      return sender.sms_url === e.TWILIO_WEBHOOK_URL ? "Twilio connected. SMS number and webhook match."
        : "Twilio connected. Check the incoming webhook URL."
    }
    case "photon": {
      const base = "https://api.photon.codes/v1/projects/" + e.PHOTON_PROJECT_ID + "/users/"
      const [agent, target] = await Promise.all([e.PHOTON_AGENT_USER_ID, e.HOLMES_PHOTON_USER_ID]
        .map(id => read(base + id, "Bearer " + e.PHOTON_API_KEY)))
      if (agent?.id !== e.PHOTON_AGENT_USER_ID || target?.id !== e.HOLMES_PHOTON_USER_ID ||
          agent?.kind !== "agent" || agent.platform !== target?.platform) throw Error()
      return "Photon connected. Agent and recipient found on the same platform."
    }
    case "linq": {
      const result = await read("https://api.linqapp.com/api/partner/v3/phone_numbers", "Bearer " + e.LINQ_API_KEY)
      if (!Array.isArray(result.phone_numbers)) throw Error()
      return result.phone_numbers.length ? "Linq connected. Sending line found." : "Linq connected. Add a sending line."
    }
  }
}
