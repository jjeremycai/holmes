import { Chat, type Adapter, type Message, type Thread } from "chat"
import { createMemoryState } from "@chat-adapter/state-memory"
import { Refused, type Route, type Outbound } from "./adapters.ts"
import { digestEmail } from "./email.ts"
import { AGENT, DEFAULT_SENDER, fingerprint, isPhone, latest, pages, Store, type Channel, type Digest } from "./digests.ts"

const smsStop = /^(stop|stopall|unsubscribe|cancel|end|quit|revoke|optout|start|unstop|yes)$/i

export class Service {
  private readonly chat: Chat<Record<string, Adapter>>
  private readonly routes: Map<string, Route>
  private readonly tasks = new Set<Promise<unknown>>()
  private readonly store: Store

  constructor(
    private home: string,
    private destinations: Outbound[],
    private dir?: string,
    private sender = DEFAULT_SENDER,
  ) {
    this.store = new Store(home)
    const chats = destinations.filter((r): r is Route => r.channel !== "email")
    this.routes = new Map(chats.map((r) => [r.adapter.name, r]))
    const adapters = Object.fromEntries(chats.map((r) => [r.adapter.name, r.adapter]))
    this.chat = new Chat({
      userName: this.sender,
      logger: "silent",
      adapters,
      state: createMemoryState(),
    })
    const handle = async (thread: Thread, message: Message) => {
      const route = this.routes.get(thread.adapter.name)
      if (!route || !route.accepts(thread.id, message)) return
      await this.receive(route, thread.id, message)
    }
    // Telegram delivers recognized bot commands separately from plain DMs.
    this.chat.onSlashCommand(async (event) => {
      const route = this.routes.get(event.adapter.name)
      if (route?.channel !== "telegram") return
      const message = route.adapter.parseMessage(event.raw)
      if (!route.accepts(message.threadId, message)) return
      await this.receive(route, message.threadId, message)
    })
    this.chat.onDirectMessage(handle)
    this.chat.onNewMention(handle)
    this.chat.onNewMessage(handle)
    this.chat.onSubscribedMessage(handle)
  }

  get userName() {
    return this.chat.getUserName()
  }

  async start() {
    await this.chat.initialize()
  }
  async drain() {
    while (this.tasks.size) await Promise.allSettled([...this.tasks])
  }
  async close() {
    await this.drain()
    await this.chat.shutdown()
    this.store.close()
  }

  async webhook(request: Request) {
    const path = new URL(request.url).pathname
    const route = [...this.routes.values()].find((r) => path === "/webhooks/" + r.channel)
    if (!route || request.method !== "POST") return new Response(null, { status: 404 })
    const handler = this.chat.webhooks[route.adapter.name]!
    try {
      return await handler(request, {
        propagateHandlerErrors: true,
        waitUntil: (task) => {
          this.tasks.add(task)
          void task
            .catch(() => console.error("Channel handler failed. Check local status."))
            .finally(() => this.tasks.delete(task))
        },
      })
    } catch {
      return new Response("Webhook rejected", { status: 400 })
    }
  }

  private async sendParts(route: Route, digest: Digest, thread?: string, start = 0) {
    const parts = pages(digest, route.channel, this.sender)
    if (!parts[start]) return route.send("No more parts.", thread)
    for (let i = start; i < parts.length; i++) {
      if (i !== start) await Bun.sleep(1100)
      await route.send(parts[i]!, thread)
      this.store.progress(route.target, digest.id, i + 1)
      if (isPhone(route.channel)) break
    }
  }

  // Reserve before sending. A network failure can occur after the provider
  // took the message. A second run must never blindly replay it.
  // One the provider refused was not sent, so an explicit send may try it again.
  async deliver(digest: Digest, again = true): Promise<{ channel: Channel; status: string; reason?: string }[]> {
    return Promise.all(
      this.destinations.map(async (route) => {
        const { channel, target } = route
        if (this.store.state(target)?.paused) return { channel, status: "paused" }
        const id = fingerprint("digest", digest.id, target)
        if (!this.store.claim(id, channel, digest.id, "digest", "", again))
          return { channel, status: "already attempted" }
        try {
          if (route.channel === "email" && route.handoff) {
            this.store.queue(id, "digest", route.handoff.to, digestEmail(digest))
            return { channel, status: AGENT.waiting }
          }
          if (route.channel === "email") await route.send(digestEmail(digest), digest.id)
          else await this.sendParts(route, digest)
          this.store.finish(id, "accepted")
          return { channel, status: "accepted" }
        } catch (error) {
          if (error instanceof Refused) {
            this.store.finish(id, "refused")
            return { channel, status: "refused", reason: error.message }
          }
          this.store.finish(id, "uncertain")
          return { channel, status: "uncertain" }
        }
      }),
    )
  }

  private async receive(route: Route, thread: string, message: Message) {
    const { channel, target } = route
    const text = message.text.trim()
    if (!text || !message.id) return
    // Twilio owns carrier opt-out keywords and their automatic responses.
    if (channel === "sms" && smsStop.test(text)) return
    let command = text.toLowerCase().replace(/^\//, "")
    if (channel === "slack" && route.adapter.botUserId) {
      const mention = "<@" + route.adapter.botUserId.toLowerCase() + ">"
      if (command.startsWith(mention)) command = command.slice(mention.length).trim()
    }
    const known = ["latest", "help", "pause", "resume", "more"].includes(command)
    const state = this.store.state(target)
    const id = fingerprint("inbound", target, message.id)
    if (
      !this.store.claim(
        id,
        channel,
        state?.digest ?? "",
        known ? "command" : "reply",
        known ? "" : text,
      )
    )
      return
    if (!known) {
      this.store.finish(id, "saved")
      return
    }
    try {
      if (command === "pause" || command === "resume") {
        this.store.pause(target, command === "pause")
        await route.send(
          command === "pause" ? "Digest delivery paused." : "Digest delivery resumed.",
          thread,
        )
      } else if (command === "help" || (command === "more" && !isPhone(channel))) {
        const help = `${this.sender} (for Holmes) — commands: LATEST, PAUSE, RESUME, HELP. Reply with feedback to save a private note.`
        await route.send(help + (isPhone(channel) ? " Use MORE for the next part." : ""), thread)
      } else {
        const digest = await latest(this.home, this.dir)
        if (!digest) await route.send("No digests yet.", thread)
        else if (command === "more" && state?.digest !== digest.id) {
          await route.send("Reply LATEST to start the newest digest.", thread)
        } else {
          await this.sendParts(route, digest, thread, command === "more" ? (state?.page ?? 0) : 0)
        }
      }
      this.store.finish(id, "accepted")
    } catch {
      this.store.finish(id, "uncertain")
      console.error(`${channel} reply unconfirmed. No automatic retry.`)
    }
  }
}
