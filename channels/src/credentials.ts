import { resolve } from "node:path"
import { fingerprint, type Channel } from "./digests.ts"

export const keys = {
  email: ["HOLMES_EMAIL_FROM", "RESEND_API_KEY", "HOLMES_EMAIL_WORKER_KEY",
    "HOLMES_CLOUDFLARE_ACCOUNT_ID", "HOLMES_CLOUDFLARE_API_TOKEN"],
  telegram: ["TELEGRAM_BOT_TOKEN", "TELEGRAM_WEBHOOK_SECRET_TOKEN"],
  slack: ["SLACK_BOT_TOKEN", "SLACK_SIGNING_SECRET"],
  sms: ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_PHONE_NUMBER"],
  photon: ["PHOTON_PROJECT_ID", "PHOTON_AGENT_USER_ID", "PHOTON_API_KEY", "PHOTON_WEBHOOK_SECRET"],
  linq: ["LINQ_API_KEY", "LINQ_WEBHOOK_SECRET"],
} satisfies Record<Channel, string[]>

export type Env = Record<string, string | undefined>
export interface Vault {
  read(): Promise<Env>
  write(values: Env): Promise<void>
}

export function keychain(home: string): Vault {
  const item = { service: "org.holmes.channels", name: fingerprint(resolve(home)) }
  return {
    async read() {
      const json = await Bun.secrets.get(item)
      if (!json) return {}
      const values = JSON.parse(json)
      if (!values || typeof values !== "object" || Array.isArray(values)) throw Error()
      const safe: Env = {}
      for (const key of Object.values(keys).flat()) {
        if (typeof values[key] === "string") safe[key] = values[key]
      }
      return safe
    },
    async write(values) {
      if (Object.keys(values).length) await Bun.secrets.set({ ...item, value: JSON.stringify(values) })
      else await Bun.secrets.delete(item)
    },
  }
}
