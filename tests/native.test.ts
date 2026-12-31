import { expect, test } from "bun:test"
import { mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/client"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"

test("the native executable works with the original MCP SDK and default home", async () => {
  const base = await mkdtemp(join(tmpdir(), "holmes-sdk-"))
  const client = new Client({ name: "test", version: "1" })
  try {
    await client.connect(new StdioClientTransport({
      command: join(import.meta.dir, "..", "holmes"),
      args: ["read"],
      env: { HOME: base, HOLMES_HOME: "" },
    }))
    const start = await client.callTool({ name: "digest_start", arguments: {} })
    expect(JSON.stringify(start.content)).toContain("X is not connected")
    const saves = await Promise.all(["morning", "evening"].map(text =>
      client.callTool({ name: "digest_save", arguments: { text } })
    ))
    expect(saves[0]!.content).not.toEqual(saves[1]!.content)
    const folder = await stat(join(base, ".holmes", "digests"))
    expect(folder.mode & 0o777).toBe(0o700)
    const saved = await client.callTool({ name: "digest_read", arguments: { count: 2 } })
    expect(JSON.stringify(saved.content)).toContain("morning")
    expect(JSON.stringify(saved.content)).toContain("evening")
  } finally {
    await client.close()
    await rm(base, { recursive: true, force: true })
  }
})
