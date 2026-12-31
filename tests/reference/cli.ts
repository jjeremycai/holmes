#!/usr/bin/env bun
import { serveStdio } from "@modelcontextprotocol/server/stdio"
import { login } from "./auth.ts"
import { defaultHome } from "./home.ts"
import { localHost } from "./local.ts"
import { createServer } from "../../src/server.ts"

const USAGE = `Usage:
  holmes login CLIENT_ID   Connect your X account through your own X app
  holmes read              MCP server: digests and bookmarks, no posting
  holmes post              MCP server: posting only`

const [command, argument] = process.argv.slice(2)
const home = defaultHome()

if (command === "read" || command === "post") {
  serveStdio(() => createServer(localHost(home), command))
} else if (command === "login" && argument) {
  try {
    const username = await login(home, argument, (url) =>
      console.log(`Open this page and approve the connection:\n\n${url}\n`)
    )
    console.log(`Connected @${username}.`)
  } catch (error) {
    console.error((error as Error).message)
    process.exit(1)
  }
} else {
  console.error(USAGE)
  process.exit(1)
}
