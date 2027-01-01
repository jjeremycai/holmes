import { join, resolve } from "node:path"
import { existsSync } from "node:fs"
import { channels, route } from "./adapters.ts"
import { keys, type Env, type Vault } from "./credentials.ts"
import { fingerprint, latest, senderName, Store, type Channel, type Digest } from "./digests.ts"
import { deliveryEnv, readSettings } from "./preferences.ts"
import { probe } from "./probes.ts"
import { Service } from "./service.ts"

class Notice extends Error {}
const root = resolve(import.meta.dir, "../..")

export class Control {
  private server?: ReturnType<typeof Bun.serve>
  private listener?: Service
  private timer?: ReturnType<typeof setInterval>
  private lastDigest = ""
  private sending?: Promise<void>
  private report = ""
  private snapshot = ""
  private revision = 0
  private login?: ReturnType<typeof Bun.spawn>
  private loginState = ""

  private async authorize(client: string, write: boolean, dms: boolean) {
    if (this.login) throw new Notice("A sign-in is already open. Finish or cancel it first.")
    if (typeof client !== "string" || !/^[A-Za-z0-9._~-]{1,256}$/.test(client))
      throw new Notice("Enter your X app’s public client ID.")
    const child = Bun.spawn([join(root, "holmes"), "login", client, ...write ? [] : ["--read-only"], ...dms ? ["--dms"] : []], {
      stdin: "ignore", stdout: "pipe", stderr: "ignore", env: { ...this.env, HOLMES_HOME: this.home },
    })
    this.login = child
    this.loginState = "waiting"
    void child.exited.then(code => {
      if (this.login === child) {
        this.login = undefined
        this.loginState = code === 0 ? "connected" : "failed"
      }
    })
    const reader = child.stdout.getReader()
    let output = ""
    while (output.length < 8192) {
      const part = await reader.read()
      if (part.done) break
      output += new TextDecoder().decode(part.value)
      const link = output.match(/https:\/\/x\.com\/i\/oauth2\/authorize\?[^\s]+(?=\n)/)?.[0]
      if (link) return { link }
    }
    throw new Notice("Could not start X sign-in. Check that port 4815 is free.")
  }

  closeLogin() {
    this.login?.kill()
    this.login = undefined
    this.loginState = ""
  }

  constructor(private home: string, private vault: Vault, private env: Env, private request = fetch) {}

  private async stored() {
    try { return await this.vault.read() }
    catch { throw new Notice("Unlock your device’s credential store and try again.") }
  }

  private async routes(only?: Channel, chatsOnly = false) {
    const env = await deliveryEnv(this.home, { ...this.env, ...await this.stored() })
    if (!env.HOLMES_CHANNELS) throw new Notice("Enable a destination and save delivery first.")
    const names = channels(env).filter(c => (!only || c === only) && (!chatsOnly || c !== "email"))
    if (!names.length) throw new Notice("Enable a chat service and save delivery first.")
    const routes = names.map(name => {
      try { return route(name, env) }
      catch { throw new Notice("Check the saved recipient, credentials and webhook settings for " + name + ".") }
    })
    return { env, routes }
  }

  async stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    if (this.server) await this.server.stop(true)
    this.server = undefined
    if (this.listener) await this.listener.close()
    this.listener = undefined
    await this.sending
    this.snapshot = ""
  }

  private async start(port: number, settings: string) {
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Notice("Check the listener port.")
    const { env, routes } = await this.routes(undefined, true)
    const service = new Service(this.home, routes, this.env.HOLMES_DIGEST_DIR, senderName(env))
    try {
      await service.start()
      this.server = Bun.serve({
        hostname: "127.0.0.1", port, maxRequestBodySize: 256 * 1024,
        fetch: async request => {
          if (JSON.stringify(await readSettings(this.home)) !== settings)
            return new Response(null, { status: 503 })
          return service.webhook(request)
        },
        error: () => new Response(null, { status: 500 }),
      })
      this.listener = service
      this.snapshot = settings
    } catch {
      await service.close()
      throw new Notice("Could not start. Check bot access and whether the port is already in use.")
    }
  }

  private async send(digest: Digest) {
    const { env, routes } = await this.routes()
    const service = new Service(this.home, routes, this.env.HOLMES_DIGEST_DIR, senderName(env))
    try {
      const results = await service.deliver(digest)
      this.report = digest.id + " · " + results.map(r => r.channel + " " + r.status).join(", ")
    } finally { await service.close() }
  }

  async tick() {
    if (this.sending || !this.timer) return
    this.sending = (async () => {
      if (JSON.stringify(await readSettings(this.home)) !== this.snapshot) throw Error()
      const next = await latest(this.home, this.env.HOLMES_DIGEST_DIR)
      if (!next || next.id <= this.lastDigest) return
      this.lastDigest = next.id
      await this.send(next)
    })()
    try { await this.sending }
    catch {
      clearInterval(this.timer)
      this.timer = undefined
      this.report = "Automatic delivery stopped. Check your settings and delivery history."
    } finally { this.sending = undefined }
  }

  async handle(input: any): Promise<any> {
    try {
      const settings = await readSettings(this.home)
      const snapshot = JSON.stringify(settings) || ""
      if (this.snapshot && this.snapshot !== snapshot) await this.stop()
      const action = input.action
      if (action === "login") return this.authorize(input.client, input.write === true, input.dms === true).catch(error => ({
        error: error instanceof Notice ? error.message : "Could not open sign-in.",
      }))
      if (action === "cancelLogin") this.closeLogin()
      if (action === "loginStatus" || action === "cancelLogin") return { state: this.loginState }
      const channel = input.channel as Channel
      if (this.env.HOLMES_CHANNELS !== undefined && !["status", "stop", "history"].includes(action))
        throw new Notice("An external channel configuration is active. Open Holmes from Applications to use the panel.")
      if (["save", "forget", "test"].includes(action) && !Object.hasOwn(keys, channel))
        throw new Notice("Choose a provider.")
      // A second panel may have changed the destinations since preview.
      if (["send", "watch", "test", "start", "restart", "preview"].includes(action) && input.choices &&
          Object.entries(settings ?? {}).some(([key, value]) => input.choices[key] !== value))
        throw new Notice("Settings changed in another tab. Reload before continuing.")
      if (action === "test") {
        const { env } = await this.routes(channel)
        try { return { message: await probe(channel, env, this.request) } }
        catch { throw new Notice("Connection failed. Check the account, recipient, permissions and network.") }
      }
      if (action === "save" || action === "forget") {
        const saved = await this.stored()
        if (action === "save") {
          const entries = Object.entries(input.values || {})
          if (!entries.length) throw new Notice("Enter credentials first.")
          for (const [key, value] of entries) {
            if (!keys[channel].includes(key) || typeof value !== "string" || !/^\S{1,4096}$/.test(value))
              throw new Notice("Check the credential fields. Spaces are not allowed.")
            saved[key] = value
          }
        } else {
          if (input.confirm !== true) throw new Notice("Confirm removal first.")
          for (const key of keys[channel]) delete saved[key]
        }
        await this.stop()
        try { await this.vault.write(saved) }
        catch { throw new Notice("Credential store unavailable. Nothing was confirmed.") }
        this.revision++
      } else if (action === "start" || action === "restart") {
        if (action === "restart" && this.listener) {
          await this.server?.stop(true)
          this.server = undefined
          await this.listener.close()
          this.listener = undefined
        }
        if (!this.listener) await this.start(Number(settings?.listenPort ?? 4816), snapshot)
      } else if (action === "stop") {
        await this.server?.stop(true)
        this.server = undefined
        await this.listener?.close()
        this.listener = undefined
      } else if (action === "history") {
        if (!existsSync(join(this.home, "channels/state.sqlite"))) return { inbox: [], history: [] }
        const store = new Store(this.home)
        try { return { inbox: store.replies(), history: store.recent(false).slice(0, 8) } }
        finally { store.close() }
      } else if (action === "preview" || action === "send") {
        const digest = await latest(this.home, this.env.HOLMES_DIGEST_DIR)
        if (!digest) throw new Notice("No saved digest yet.")
        const token = fingerprint(snapshot, digest.id, digest.body, String(this.revision))
        if (action === "preview") {
          if (digest.body.length > 140000) throw new Notice("Digest too large for the preview.")
          return { digest, token }
        }
        if (input.confirm !== token) throw new Notice("The digest or settings changed. Preview again.")
        if (this.sending) throw new Notice("A delivery is in progress.")
        await this.send(digest)
      } else if (action === "watch") {
        if (input.confirm !== true || !snapshot) throw new Notice("Save and confirm destinations first.")
        await this.routes()
        this.lastDigest = (await latest(this.home, this.env.HOLMES_DIGEST_DIR))?.id ?? ""
        this.snapshot = snapshot
        this.timer ??= setInterval(() => void this.tick(), 15000)
      } else if (action === "unwatch") {
        if (this.timer) clearInterval(this.timer)
        this.timer = undefined
      } else if (action !== "status") throw new Notice("Unknown action.")
      const saved = await this.stored()
      const fields = Object.values(keys).flat()
      return {
        stored: fields.filter(k => Boolean(saved[k])),
        external: fields.filter(k => Boolean(this.env[k])),
        port: this.server?.port ?? null, watching: !!this.timer, report: this.report,
        binary: join(root, "holmes"), bun: process.execPath, agent: join(import.meta.dir, "agent.ts"),
        home: this.home,
      }
    } catch (error) {
      return { error: error instanceof Notice ? error.message : "Could not complete the action. Check local settings." }
    }
  }
}
