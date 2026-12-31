import { createHash, randomBytes } from "node:crypto"
import { mkdir, rm, stat } from "node:fs/promises"
import { join } from "node:path"
import { ensureHome, readOptional, writePrivate } from "./home.ts"
import { callX, type Account, type Fetch } from "../../src/x.ts"

export const CALLBACK = "http://127.0.0.1:4815/callback"
const TOKEN_URL = "https://api.x.com/2/oauth2/token"
const SCOPES =
  "tweet.read users.read bookmark.read bookmark.write tweet.write offline.access"

interface Login {
  clientId: string
  userId: string
  username: string
  accessToken: string
  refreshToken: string
  expiresAt: number
}

const loginPath = (home: string) => join(home, "x-login.json")

async function readLogin(home: string): Promise<Login> {
  const saved = await readOptional(loginPath(home))
  if (!saved) throw new Error("X is not connected. Run: holmes login CLIENT_ID")
  return JSON.parse(saved) as Login
}

async function requestTokens(
  request: Fetch,
  params: Record<string, string>
): Promise<Pick<Login, "accessToken" | "refreshToken" | "expiresAt">> {
  const response = await request(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(20_000),
  })
  const payload = (await response.json().catch(() => ({}))) as {
    access_token?: string
    refresh_token?: string
    expires_in?: number
    error_description?: string
  }
  if (!response.ok || !payload.access_token || !payload.refresh_token)
    throw new Error(
      `X refused the sign-in (${response.status}${payload.error_description ? `: ${payload.error_description}` : ""}). Run holmes login again if this repeats.`
    )
  return {
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token,
    expiresAt: Date.now() + (payload.expires_in ?? 7200) * 1000,
  }
}

/**
 * X replaces the refresh token each time it is used. Several agents can run
 * Holmes at once, so only one process may refresh at a time.
 */
async function withLock<T>(home: string, work: () => Promise<T>): Promise<T> {
  const lock = join(home, "x-login.lock")
  for (const deadline = Date.now() + 60_000; ; await Bun.sleep(100)) {
    try {
      await mkdir(lock)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      const age = await stat(lock).then(
        (info) => Date.now() - info.mtimeMs,
        () => 0
      )
      // A refresh takes at most 20 seconds, so an older lock was left by a crash.
      if (age > 30_000) await rm(lock, { recursive: true, force: true })
      if (Date.now() > deadline)
        throw new Error("Another Holmes process is still signing in to X.")
    }
  }
  try {
    return await work()
  } finally {
    await rm(lock, { recursive: true, force: true })
  }
}

const isFresh = (login: Login) => login.expiresAt > Date.now() + 60_000

export async function xAccount(
  home: string,
  request: Fetch = fetch
): Promise<Account> {
  let login = await readLogin(home)
  if (!isFresh(login))
    login = await withLock(home, async () => {
      const current = await readLogin(home)
      if (isFresh(current)) return current
      const renewed = {
        ...current,
        ...(await requestTokens(request, {
          grant_type: "refresh_token",
          refresh_token: current.refreshToken,
          client_id: current.clientId,
        })),
      }
      await writePrivate(loginPath(home), JSON.stringify(renewed))
      return renewed
    })
  return {
    accessToken: login.accessToken,
    userId: login.userId,
    fetch: request,
  }
}

/** Opens X's own approval page and waits for it to come back to this computer. */
export async function login(
  home: string,
  clientId: string,
  show: (url: string) => void,
  request: Fetch = fetch
): Promise<string> {
  const state = randomBytes(24).toString("base64url")
  const verifier = randomBytes(48).toString("base64url")
  const { promise, resolve, reject } = Promise.withResolvers<string>()
  const callback = new URL(CALLBACK)
  const server = Bun.serve({
    hostname: callback.hostname,
    port: Number(callback.port),
    fetch(incoming) {
      const url = new URL(incoming.url)
      if (
        url.pathname !== callback.pathname ||
        url.searchParams.get("state") !== state
      )
        return new Response("Not found", { status: 404 })
      const code = url.searchParams.get("code")
      if (code) resolve(code)
      else reject(new Error("X did not approve the connection."))
      return new Response("You can close this tab and go back to Holmes.")
    },
  })
  const timer = setTimeout(
    () => reject(new Error("Nobody approved the connection within 5 minutes.")),
    300_000
  )
  try {
    show(
      `https://x.com/i/oauth2/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: CALLBACK,
        scope: SCOPES,
        state,
        code_challenge: createHash("sha256")
          .update(verifier)
          .digest("base64url"),
        code_challenge_method: "S256",
      })}`
    )
    const tokens = await requestTokens(request, {
      grant_type: "authorization_code",
      code: await promise,
      redirect_uri: CALLBACK,
      code_verifier: verifier,
      client_id: clientId,
    })
    const { data } = await callX<{ data: { id: string; username: string } }>(
      { accessToken: tokens.accessToken, fetch: request },
      "/users/me"
    )
    await ensureHome(home)
    await withLock(home, () =>
      writePrivate(
        loginPath(home),
        JSON.stringify({
          clientId,
          userId: data.id,
          username: data.username,
          ...tokens,
        } satisfies Login)
      )
    )
    return data.username
  } finally {
    clearTimeout(timer)
    await server.stop()
  }
}
