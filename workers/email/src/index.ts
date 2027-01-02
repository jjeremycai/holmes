import type { EmailAddress, EmailMessageBuilder, Env, RateLimit, WorkerExecutionContext, WorkerExportedHandler } from "./types.ts"

const MAX_BODY_BYTES = 524_288
const BARE_ADDRESS = /^[^\s@,;<>\x00-\x1f\x7f]+@[^\s@,;<>\x00-\x1f\x7f]+\.[^\s@,;<>\x00-\x1f\x7f]+$/
const NAMED_ADDRESS = /^([^<>]{1,64})<([^<>]+)>$/
// Nothing here may start a new header line.
const UNSAFE_NAME = /[\x00-\x1f\x7f<>",;\\]/
const CONTROL = /[\x00-\x1f\x7f]/

// Cloudflare turned these down, so nothing was sent. Holmes can then say so and offer to
// send again. Any other failure might have happened after sending.
const REFUSED: Record<string, { status: number; error: string }> = {
  E_VALIDATION_ERROR: { status: 400, error: "Cloudflare rejected the message." },
  E_SENDER_NOT_VERIFIED: { status: 403, error: "The sender isn't allowed by the Worker's email binding." },
  E_SENDER_DOMAIN_NOT_AVAILABLE: { status: 403, error: "The sender's domain isn't set up in Cloudflare Email Sending." },
  E_SENDER_DOMAIN_NOT_CONFIGURED: { status: 403, error: "The sender's domain isn't set up in Cloudflare Email Sending." },
  E_EMAIL_SENDING_NOT_READY: { status: 403, error: "Cloudflare is still setting up the sender's domain." },
  E_RECIPIENT_NOT_ALLOWED: { status: 403, error: "The recipient isn't allowed by the Worker's email binding, or isn't verified." },
  E_RECIPIENT_PLAN_RESTRICTED: {
    status: 403, error: "Recipient is not a verified destination address on your Cloudflare account (Workers Free restriction).",
  },
  E_RECIPIENT_SUPPRESSED: { status: 403, error: "The sender or recipient is on Cloudflare's suppression list." },
  E_ACCOUNT_SUSPENDED: { status: 403, error: "Cloudflare paused Email Sending for this account." },
  E_CONTENT_TOO_LARGE: { status: 413, error: "The email is too large for Cloudflare." },
  E_RATE_LIMIT_EXCEEDED: { status: 429, error: "Cloudflare's sending rate is reached." },
  E_DAILY_LIMIT_EXCEEDED: { status: 429, error: "Cloudflare's daily sending limit is reached." },
}

const HEADERS = {
  "Cache-Control": "private, no-store",
  "Content-Type": "application/json; charset=utf-8",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: HEADERS })
}

/** Long enough, and not an example or a few characters repeated. Any generated key passes. */
const usableKey = (key: string) =>
  key.length >= 16 && new Set(key).size > 4 && !/^(replace|change|your|example|insert|placeholder)([-_ ]|me|this|key|secret)/i.test(key)

/** Cloudflare's own counter. It is per location and approximate, so it slows an attacker but isn't the lock. */
async function allowed(limit: RateLimit | undefined, key: string): Promise<boolean> {
  try {
    return !limit || (await limit.limit({ key })).success
  } catch {
    return true
  }
}

/** One address or several separated by commas. Empty allows any. */
const listed = (list: string | undefined, address: string) => {
  const names = (list ?? "").toLowerCase().split(",").map((name) => name.trim()).filter(Boolean)
  return !names.length || names.includes(address.toLowerCase())
}

async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder()
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ])
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (left: ArrayBuffer, right: ArrayBuffer) => boolean
  }
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(ha, hb)
  }
  const ua = new Uint8Array(ha)
  const ub = new Uint8Array(hb)
  let diff = 0
  for (let i = 0; i < 32; i++) diff |= ua[i]! ^ ub[i]!
  return diff === 0
}

async function readBoundedText(request: Request, limit = MAX_BODY_BYTES): Promise<string> {
  const declared = Number(request.headers.get("Content-Length") ?? "0")
  if (declared > limit) throw new RangeError("Payload too large")
  if (!request.body) return ""
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > limit) {
      await reader.cancel()
      throw new RangeError("Payload too large")
    }
    chunks.push(value)
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(merged)
}

function parseSender(raw: unknown): { sender: string | EmailAddress; email: string } {
  if (typeof raw === "string") {
    const trimmed = raw.trim()
    if (BARE_ADDRESS.test(trimmed)) return { sender: trimmed, email: trimmed }
    const named = NAMED_ADDRESS.exec(trimmed)
    if (named) {
      const name = named[1]!.trim()
      const email = named[2]!
      if (BARE_ADDRESS.test(email) && !UNSAFE_NAME.test(name)) return { sender: name ? { email, name } : email, email }
    }
  } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as { email?: unknown; address?: unknown; name?: unknown }
    const emailRaw = typeof obj.email === "string" ? obj.email : typeof obj.address === "string" ? obj.address : ""
    const email = emailRaw.trim()
    const name = typeof obj.name === "string" ? obj.name.trim() : ""
    if (BARE_ADDRESS.test(email) && !UNSAFE_NAME.test(name) && name.length <= 64) {
      return { sender: name ? { email, name } : email, email }
    }
  }
  throw new Error("Invalid sender address.")
}

function parseRecipients(raw: unknown): string[] {
  const list = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : []
  // Holmes writes to one person. More would only help someone who stole the key.
  if (list.length !== 1) throw new Error("Provide one recipient address.")
  return list.map((entry) => {
    if (typeof entry !== "string" || !BARE_ADDRESS.test(entry.trim())) {
      throw new Error("Invalid recipient address.")
    }
    return entry.trim()
  })
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
}

function plainTextToHtml(text: string): string {
  return `<!doctype html><meta charset="utf-8"><div style="white-space:pre-wrap;font:15px/1.55 -apple-system,BlinkMacSystemFont,'Helvetica Neue',Arial,sans-serif">${escapeHtml(text)}</div>`
}

export default {
  async fetch(request: Request, env: Env, _ctx: WorkerExecutionContext): Promise<Response> {
    const secret = env.HOLMES_EMAIL_KEY?.trim() ?? ""
    if (!usableKey(secret)) {
      return json(
        { error: "Set HOLMES_EMAIL_KEY to your own generated secret (openssl rand -hex 32) before using the Holmes Email Worker." },
        503,
      )
    }

    const url = new URL(request.url)
    if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
      return json({ error: "Use https." }, 400)
    }
    if (!(await allowed(env.KEY_LIMIT, request.headers.get("CF-Connecting-IP") ?? "unknown"))) {
      return json({ error: "Too many requests. Wait a minute, then try again." }, 429)
    }

    const auth = request.headers.get("Authorization") ?? ""
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : ""
    if (!token || !(await constantTimeEqual(token, secret))) {
      return json({ error: "Unauthorized." }, 401)
    }

    const method = request.method.toUpperCase()

    if (url.pathname === "/health" && method === "GET") {
      if (typeof env.EMAIL?.send !== "function") {
        return json({ error: "EMAIL send_email binding is not configured." }, 503)
      }
      return json({ ok: true, service: "cloudflare-email" })
    }

    if (url.pathname !== "/emails" || method !== "POST") {
      return json({ error: "Not found." }, 404)
    }

    if (typeof env.EMAIL?.send !== "function") {
      return json({ error: "EMAIL send_email binding is not configured." }, 503)
    }

    let payload: Record<string, unknown>
    try {
      const parsed = JSON.parse(await readBoundedText(request))
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return json({ error: "Invalid JSON payload." }, 400)
      }
      payload = parsed as Record<string, unknown>
    } catch (err) {
      if (err instanceof RangeError) return json({ error: "Payload too large." }, 413)
      return json({ error: "Invalid JSON payload." }, 400)
    }

    let senderInfo: { sender: string | EmailAddress; email: string }
    let recipients: string[]
    try {
      senderInfo = parseSender(payload.from)
      recipients = parseRecipients(payload.to)
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : "Invalid address." }, 400)
    }

    if (!listed(env.ALLOWED_FROM, senderInfo.email)) {
      return json({ error: "Sender address is not permitted by ALLOWED_FROM." }, 403)
    }
    if (recipients.some((recipient) => !listed(env.ALLOWED_TO, recipient))) {
      return json({ error: "Recipient address is not permitted by ALLOWED_TO." }, 403)
    }

    const subject = typeof payload.subject === "string" ? payload.subject.trim() : ""
    if (!subject || subject.length > 256 || CONTROL.test(subject)) {
      return json({ error: "Invalid subject." }, 400)
    }

    const text = typeof payload.text === "string" ? payload.text : ""
    if (!text.trim() || text.length > 400_000) {
      return json({ error: "Invalid email text." }, 400)
    }

    const rawReply = payload.reply_to ?? payload.replyTo
    let replyTo: string | undefined
    if (rawReply !== undefined && rawReply !== null && rawReply !== "") {
      if (typeof rawReply !== "string" || !BARE_ADDRESS.test(rawReply.trim())) {
        return json({ error: "Invalid reply_to address." }, 400)
      }
      replyTo = rawReply.trim()
    }

    // Whoever holds the key, this is all it can send.
    if (!(await allowed(env.SEND_LIMIT, "send"))) {
      return json({ error: "Too many emails. Wait a minute, then try again." }, 429)
    }

    try {
      const html = typeof payload.html === "string" && payload.html.trim() ? payload.html : plainTextToHtml(text)
      const message: EmailMessageBuilder = {
        from: senderInfo.sender,
        to: recipients[0]!,
        subject,
        text,
        html,
        ...(replyTo ? { replyTo } : {}),
      }
      const result = await env.EMAIL.send(message)
      if (!result?.messageId) {
        return json({ error: "Email Sending did not return a messageId." }, 502)
      }
      return json({ id: result.messageId })
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : ""
      // Cloudflare's own message can name the addresses, so only its code is logged.
      console.error(JSON.stringify({ message: "holmes-email send failed", code: /^E_[A-Z_]{1,60}$/.test(code) ? code : "unknown" }))
      const refused = Object.hasOwn(REFUSED, code) ? REFUSED[code] : undefined
      if (refused) return json({ error: refused.error, code }, refused.status)
      return json({ error: "Email delivery failed." }, 502)
    }
  },
} satisfies WorkerExportedHandler<Env>
