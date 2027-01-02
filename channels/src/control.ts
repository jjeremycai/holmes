import { join, resolve } from "node:path"
import { existsSync } from "node:fs"
import { channels, Refused, route } from "./adapters.ts"
import { Archive, check, fromFile, nativePage, Notice, type ReadPage } from "./bookmarks.ts"
import { keys, type Env, type Vault } from "./credentials.ts"
import { AGENT, fingerprint, latest, senderName, Store, type Channel, type Digest } from "./digests.ts"
import { bookmarksEmail, digestEmail } from "./email.ts"
import { deliveryEnv, readSettings } from "./preferences.ts"
import { probe } from "./probes.ts"
import { Service } from "./service.ts"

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

  constructor(private home: string, private vault: Vault, private env: Env, private request = fetch,
    private readPage: ReadPage = nativePage(join(root, "holmes"), home, env)) {}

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
      catch (error) {
        if (error instanceof Notice) throw error
        throw new Notice("Check the saved recipient, credentials and webhook settings for " + name + ".")
      }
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
      this.report = digest.id + " · " + results.map(r => r.channel + " " + r.status + (r.reason ? ". " + r.reason : "")).join(", ")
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

  private async bookmarks(input: any, settings: any) {
    const archive = new Archive(this.home)
    try {
      const { action } = input
      if (action === "bookmarkOpen") return archive.one(String(input.id))
      if (action === "bookmarkPreview" || action === "bookmarkEmail") {
        if (this.env.HOLMES_CHANNELS !== undefined)
          throw new Notice("An external channel configuration is active. Open Holmes from Applications to send from here.")
        if (!settings?.email) throw new Notice("Turn on email under Digest delivery in Settings first.")
        const { routes: [email] } = await this.routes("email")
        if (email?.channel !== "email") throw new Notice("Turn on email under Digest delivery in Settings first.")
        const { items, total, last, since } = archive.fresh(10)
        if (!total) throw new Notice("No bookmarks have arrived since the last email.")
        const mail = bookmarksEmail(items, total)
        const token = fingerprint(email.target, mail.html, String(last), String(this.revision))
        if (action === "bookmarkPreview") return { token, to: settings.address, subject: mail.subject,
          ...email.handoff ? { text: mail.text, agent: true } : { html: mail.html } }
        if (input.confirm !== token) throw new Notice("Your bookmarks or settings changed. Preview again.")
        // Claimed before sending, like a digest, so the same bookmarks can't go out twice.
        const id = fingerprint("bookmarks", email.target, String(since), String(last))
        const store = new Store(this.home)
        try {
          const day = new Date(last).toISOString().slice(0, 10)
          if (!store.claim(id, "email", `${day} · ${total} new bookmark${total === 1 ? "" : "s"}`, "bookmarks", "", true))
            throw new Notice("Holmes already tried to send these bookmarks. Check your inbox and the delivery history in Settings.")
          if (email.handoff) {
            store.queue(id, "bookmarks", email.handoff.to, mail, String(last))
            return { total, status: AGENT.waiting }
          }
          try { await email.send(mail, "bookmarks-" + id) }
          catch (error) {
            store.finish(id, error instanceof Refused ? "refused" : "uncertain")
            throw error instanceof Refused ? new Notice("Nothing was sent. " + error.message)
              : new Notice("The email may or may not have been sent. Check your inbox. Holmes won't send it again.")
          }
          store.finish(id, "accepted")
          archive.set("emailed", String(last))
          return { total, status: "accepted" }
        } finally { store.close() }
      }
      // What agents, sync and import recorded goes in first, so a check or a file adds to it.
      const problem = archive.absorb(this.home)
      if (action === "bookmarkKeep") return { problem }
      let added = 0
      if (action === "bookmarkCheck") added = await check(archive, this.readPage, input.older === true)
      else if (action === "bookmarkImport") {
        if (!Array.isArray(input.items)) throw new Notice("Choose a bookmarks file in JSON.")
        archive.addFolders(input.folders)
        const items = input.items.map(fromFile).filter((item: unknown) => item !== undefined)
        const after = typeof input.after === "string" ? input.after : ""
        const added = archive.add(items, "file", undefined, input.ordered === true ? { after } : undefined)
        return { added, skipped: input.items.length - items.length, last: items.at(-1)?.id ?? after }
      } else if (action === "bookmarkFolder") archive.createFolder(input.name)
      else if (action === "bookmarkFolderDelete") archive.deleteFolder(input.name)
      else if (action === "bookmarkFile") archive.file(String(input.id), input.folder, input.on === true)
      else if (action !== "bookmarks") throw new Notice("Unknown action.")
      return { ...archive.list(input.filter ?? {}), added, problem }
    } finally { archive.close() }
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
      if (typeof action === "string" && action.startsWith("bookmark")) return await this.bookmarks(input, settings)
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
        const { env, routes: [destination] } = await this.routes(channel)
        if (destination?.channel === "email" && destination.handoff)
          throw new Notice("Holmes can't test Gmail. Ask your agent to check its Gmail connection.")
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
          // The panel reads at most 1 MiB, so a very long digest shows as text only.
          const html = settings?.email && settings.emailProvider !== "gmail" ? digestEmail(digest).html : ""
          return { digest, token, html: Buffer.byteLength(JSON.stringify([digest, html])) < 900_000 ? html : "" }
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
        mail: join(import.meta.dir, "outbox.ts"),
        home: this.home,
      }
    } catch (error) {
      return { error: error instanceof Notice ? error.message : "Could not complete the action. Check local settings." }
    }
  }
}
