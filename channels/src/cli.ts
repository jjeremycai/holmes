import { homedir } from "node:os"
import { join } from "node:path"
import { route, channels } from "./adapters.ts"
import { Notice } from "./bookmarks.ts"
import { latest, pages, senderName, Store } from "./digests.ts"
import { keychain } from "./credentials.ts"
import { deliveryEnv } from "./preferences.ts"
import { Service } from "./service.ts"

async function main() {
  const [command, ...args] = process.argv.slice(2)
  const dir = process.env.HOLMES_DIGEST_DIR || undefined
  const home = process.env.HOLMES_HOME || join(homedir(), ".holmes")
  if (command === "inbox" || command === "status") {
    const db = new Store(home)
    console.log(JSON.stringify(db.recent(command === "inbox"), null, 2))
    db.close()
    return
  }
  const credentials = (command === "serve" || (command === "send" && args[0] === "--confirm")) &&
    process.env.HOLMES_CHANNELS === undefined ? await keychain(home).read() : {}
  const env = await deliveryEnv(home, { ...process.env, ...credentials })
  if (command === "preview" || command === "send") {
    const digest = await latest(home, dir)
    if (!digest) {
      console.log("No saved digest.")
      return
    }
    const names = channels(env)
    const persona = senderName(env)
    if (command === "preview") {
      console.log(
        JSON.stringify(
          Object.fromEntries(names.map((name) => [name, pages(digest, name, persona)])),
          null,
          2,
        ),
      )
      return
    }
    if (args.length !== 1 || args[0] !== "--confirm")
      throw new Error("Use send --confirm to deliver the latest digest.")
    const service = new Service(
      home,
      names.map((name) => route(name, env)),
      dir,
      persona,
    )
    try {
      const results = await service.deliver(digest)
      console.log(JSON.stringify(results))
      if (results.some((r) => r.status === "uncertain" || r.status === "refused")) process.exitCode = 1
    } finally {
      await service.close()
    }
    return
  }
  if (command !== "serve" || args.length) {
    throw new Error("Use preview, send --confirm, serve, status or inbox.")
  }
  const port = Number(process.env.HOLMES_CHANNEL_PORT ?? 4816)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid port.")
  const replies = channels(env).filter((name) => name !== "email")
  if (!replies.length) throw new Error("Set HOLMES_CHANNELS to at least one chat for webhooks.")
  const service = new Service(home, replies.map((name) => route(name, env)), dir, senderName(env))
  await service.start()
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    maxRequestBodySize: 256 * 1024,
    fetch: (request) => service.webhook(request),
    error: () => new Response("Webhook error", { status: 500 }),
  })
  console.log(`Holmes webhooks listening on 127.0.0.1:${server.port}`)
  const stop = async () => {
    await server.stop()
    await service.close()
  }
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
}

try {
  await main()
} catch (err) {
  // SDK exceptions can contain request URLs, destination IDs or authorization.
  const safe =
    /^(Missing or invalid [A-Z_]+|Set HOLMES_CHANNELS .+|Use (send|preview).+|Invalid port\.)$/
  console.error(
    err instanceof Notice || (err instanceof Error && safe.test(err.message))
      ? err.message
      : "Holmes channels failed. Check local configuration and status.",
  )
  process.exitCode = 1
}
