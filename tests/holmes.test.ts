import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"
import { CALLBACK, login, xAccount } from "./reference/auth.ts"
import { latestDigests, saveDigest } from "./reference/home.ts"
import { localHost } from "./reference/local.ts"
import { createServer, type Mode } from "../src/server.ts"
import { postId, type Fetch } from "../src/x.ts"

let home: string
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "holmes-"))
})
afterEach(() => rm(home, { recursive: true, force: true }))

const signIn = (expiresAt = Date.now() + 3_600_000) =>
  writeFile(
    join(home, "x-login.json"),
    JSON.stringify({
      clientId: "client",
      userId: "42",
      username: "someone",
      accessToken: "old",
      refreshToken: "refresh-1",
      expiresAt,
    })
  )

/** A stand-in for X that records what it was asked. Nothing here reaches X. */
function fakeX(answer: (url: string) => Response) {
  const calls: { url: string; body?: string; token?: string }[] = []
  const request: Fetch = async (url, init) => {
    calls.push({
      url,
      body: init?.body as string | undefined,
      token: new Headers(init?.headers).get("Authorization") ?? undefined,
    })
    return answer(url)
  }
  return { calls, request }
}

async function connect(mode: Mode, request?: Fetch) {
  const [near, far] = InMemoryTransport.createLinkedPair()
  await createServer(localHost(home, request), mode).connect(far)
  const client = new Client({ name: "test", version: "1" })
  await client.connect(near)
  return async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args })
    return {
      error: Boolean(result.isError),
      text: (result.content as { text: string }[])[0]!.text,
    }
  }
}

async function toolNames(mode: string) {
  const client = new Client({ name: "test", version: "1" })
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [join(import.meta.dir, "./reference/cli.ts"), mode],
      env: { ...(process.env as Record<string, string>), HOLMES_HOME: home },
    })
  )
  const { tools } = await client.listTools()
  await client.close()
  return tools.map((tool) => tool.name).sort()
}

test("the reading server cannot post, and the posting server only posts", async () => {
  expect(await toolNames("read")).toEqual([
    "bookmarks_read",
    "digest_read",
    "digest_save",
    "digest_start",
    "x_bookmark",
  ])
  expect(await toolNames("post")).toEqual(["x_post"])
})

test("post links and IDs are accepted, lookalikes are not", () => {
  expect(postId(" 123 ")).toBe("123")
  expect(postId("https://x.com/a/status/123?s=20")).toBe("123")
  expect(postId("https://twitter.com/a/status/123/photo/1")).toBe("123")
  for (const bad of [
    "https://x.com.evil.test/a/status/123",
    "https://x.com/a",
    "12a",
  ])
    expect(() => postId(bad)).toThrow()
})

test("posting sends the exact words and returns only a link", async () => {
  await signIn()
  const x = fakeX(() =>
    Response.json({ data: { id: "9", public_metrics: { like_count: 5 } } })
  )
  const call = await connect("post", x.request)
  const result = await call("x_post", { text: "Hello", replyTo: "7" })
  expect(result).toEqual({
    error: false,
    text: "Posted: https://x.com/i/web/status/9",
  })
  expect(x.calls).toEqual([
    {
      url: "https://api.x.com/2/tweets",
      body: '{"text":"Hello","reply":{"in_reply_to_tweet_id":"7"}}',
      token: "Bearer old",
    },
  ])
})

test("a refused post gives X's reason, and an unclear one warns against retrying", async () => {
  await signIn()
  let answer = () =>
    Response.json({ detail: "Duplicate content." }, { status: 403 })
  const x = fakeX(() => answer())
  const call = await connect("post", x.request)
  expect((await call("x_post", { text: "Hi" })).text).toContain(
    "403: Duplicate content."
  )
  answer = () => new Response("", { status: 503 })
  const unclear = await call("x_post", { text: "Hi" })
  expect(unclear.error).toBe(true)
  expect(unclear.text).toContain("may or may not be up")
  answer = () => {
    throw new Error("socket closed")
  }
  expect((await call("x_post", { text: "Hi" })).text).toContain(
    "may or may not be up"
  )
})

test("bookmarking uses the signed-in account and needs X to confirm", async () => {
  await signIn()
  let bookmarked = true
  const x = fakeX(() => Response.json({ data: { bookmarked } }))
  const call = await connect("read", x.request)
  const args = { post: "https://x.com/a/status/5" }
  expect((await call("x_bookmark", args)).error).toBe(false)
  expect(x.calls[0]).toMatchObject({
    url: "https://api.x.com/2/users/42/bookmarks",
    body: '{"tweet_id":"5"}',
  })
  bookmarked = false
  expect((await call("x_bookmark", args)).error).toBe(true)
})

test("digests are saved privately and read back newest first", async () => {
  await saveDigest(home, "Morning", new Date(2027, 0, 1, 8))
  const path = await saveDigest(home, "Evening", new Date(2027, 0, 1, 17))
  expect((await stat(path)).mode & 0o777).toBe(0o600)
  expect(await latestDigests(home, 5)).toEqual([
    { name: "2027-01-01-170000", text: "Evening\n" },
    { name: "2027-01-01-080000", text: "Morning\n" },
  ])
})

test("digests saved in the same second are both kept", async () => {
  const now = new Date(2027, 0, 1, 8)
  await Promise.all(["A", "B"].map((text) => saveDigest(home, text, now)))
  const saved = await latestDigests(home, 5)
  expect(saved.map((digest) => digest.text).sort()).toEqual(["A\n", "B\n"])
})

test("starting a digest gathers interests, past digests and bookmarks", async () => {
  await signIn()
  await writeFile(join(home, "interests.md"), "Ceramics")
  await saveDigest(home, "Yesterday's news")
  const x = fakeX(() =>
    Response.json({
      data: [{ id: "5", text: "A kiln", author_id: "1" }],
      includes: { users: [{ id: "1", username: "potter" }] },
    })
  )
  const call = await connect("read", x.request)
  const { text } = await call("digest_start")
  for (const part of ["Ceramics", "Yesterday's news", "A kiln", "potter"])
    expect(text).toContain(part)
  expect(JSON.parse((await call("bookmarks_read", { count: 5 })).text)).toEqual([
    { url: "https://x.com/i/web/status/5", author: "potter", text: "A kiln" },
  ])
  expect(x.calls.at(-1)!.url).toContain("max_results=5&")
})

test("a digest works without an X app", async () => {
  const call = await connect("read")
  const { error, text } = await call("digest_start")
  expect(error).toBe(false)
  expect(text).toContain("X is not connected")
  expect((await call("digest_save", { text: "Quiet day" })).error).toBe(false)
  expect((await call("digest_read")).text).toContain("Quiet day")
})

test("agents running at once refresh an expired sign-in only once", async () => {
  await signIn(0)
  const x = fakeX(() =>
    Response.json({
      access_token: "new",
      refresh_token: "refresh-2",
      expires_in: 7200,
    })
  )
  const accounts = await Promise.all(
    [1, 2, 3].map(() => xAccount(home, x.request))
  )
  expect(accounts.map((account) => account.accessToken)).toEqual([
    "new",
    "new",
    "new",
  ])
  expect(x.calls).toHaveLength(1)
  const saved = await readFile(join(home, "x-login.json"), "utf8")
  expect(JSON.parse(saved)).toMatchObject({ refreshToken: "refresh-2" })
})

test("signing in ignores a callback with the wrong state", async () => {
  const x = fakeX((url) =>
    url.endsWith("/users/me")
      ? Response.json({ data: { id: "42", username: "someone" } })
      : Response.json({ access_token: "a", refresh_token: "r" })
  )
  const username = await login(
    home,
    "client",
    async (url) => {
      const page = new URL(url)
      expect(page.searchParams.get("code_challenge_method")).toBe("S256")
      const forged = await fetch(`${CALLBACK}?code=bad&state=wrong`)
      expect(forged.status).toBe(404)
      await fetch(
        `${CALLBACK}?code=good&state=${page.searchParams.get("state")}`
      )
    },
    x.request
  )
  expect(username).toBe("someone")
  expect(x.calls[0]!.body).toContain("code=good")
  expect((await stat(join(home, "x-login.json"))).mode & 0o777).toBe(0o600)
})
