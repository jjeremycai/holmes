import { constants } from "node:fs"
import { open } from "node:fs/promises"
import { join } from "node:path"
import type { Channel } from "./digests.ts"

type Env = Record<string, string | undefined>
export const targets = {
  email: { address: "HOLMES_EMAIL_TO" },
  telegram: { chat: "HOLMES_TELEGRAM_CHAT_ID" },
  slack: { room: "HOLMES_SLACK_CHANNEL_ID", user: "HOLMES_SLACK_USER_ID" },
  sms: { phone: "HOLMES_SMS_TO" },
  photon: { photonUser: "HOLMES_PHOTON_USER_ID" },
  linq: { linqPhone: "HOLMES_LINQ_TO" },
} as const

export async function readSettings(home: string) {
  const file = await open(join(home, "delivery.json"),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error) => {
      if (error.code === "ENOENT") return undefined
      throw error
    })
  if (!file) return undefined
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > 65536) throw new Error("Invalid delivery settings")
    return JSON.parse(await file.readFile("utf8"))
  } finally {
    await file.close()
  }
}

// An explicit environment is a complete deployment. Never mix its private
// destinations with the personal addresses in the settings UI.
export async function deliveryEnv(home: string, env: Env): Promise<Env> {
  if (env.HOLMES_CHANNELS !== undefined) return env
  const config = await readSettings(home)
  if (!config) return env
  if (config.agent && config.email && config.replyTo) env = { ...env, HOLMES_REPLY_TO: config.replyTo }
  if (config.publicUrl && config.sms)
    env = { ...env, TWILIO_WEBHOOK_URL: config.publicUrl.replace(/\/+$/, "") + "/webhooks/sms" }
  const names: Channel[] = []
  if (Object.hasOwn(config, "sender") && typeof config.sender !== "string")
    throw new Error("Invalid delivery settings")
  if (Object.hasOwn(config, "emailProvider") && typeof config.emailProvider !== "string")
    throw new Error("Invalid delivery settings")
  if (Object.hasOwn(config, "emailWorkerUrl") && typeof config.emailWorkerUrl !== "string")
    throw new Error("Invalid delivery settings")
  const result = { ...env }
  if (config.sender?.trim()) result.HOLMES_SENDER_NAME = config.sender.trim()
  // An empty choice in the panel is Resend, even if a Worker URL is still saved.
  if (config.email && config.emailProvider !== undefined) {
    result.HOLMES_EMAIL_PROVIDER = config.emailProvider || "resend"
    if (config.emailProvider === "cloudflare") result.HOLMES_EMAIL_WORKER_URL = config.emailWorkerUrl?.trim() ?? ""
  }
  for (const name of Object.keys(targets) as Channel[]) {
    // Pre-existing settings have neither of the new providers enabled.
    if ((name === "photon" || name === "linq") && !Object.hasOwn(config, name)) continue
    if (typeof config[name] !== "boolean") throw new Error("Invalid delivery settings")
    if (!config[name]) continue
    names.push(name)
    for (const [field, key] of Object.entries(targets[name])) {
      if (typeof config[field] !== "string") throw new Error("Invalid destination")
      result[key] = config[field]
    }
  }
  result.HOLMES_CHANNELS = names.join(",")
  return result
}
