import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  writeFile,
} from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import type { Digest } from "../../src/server.ts"

/** Everything Holmes keeps lives in one folder on this computer. */
export function defaultHome(): string {
  return process.env.HOLMES_HOME || join(homedir(), ".holmes")
}

export async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
}

/** Replaces the file in one step, readable only by its owner. */
export async function writePrivate(path: string, content: string) {
  const temporary = `${path}.${process.pid}.tmp`
  await writeFile(temporary, content, { mode: 0o600 })
  await rename(temporary, path)
}

export async function ensureHome(home: string) {
  await mkdir(join(home, "digests"), { recursive: true, mode: 0o700 })
  await chmod(home, 0o700)
}

/** Local time, so the files sort and read the way the reader's day went. */
function stamp(now: Date): string {
  const part = (value: number) => String(value).padStart(2, "0")
  return `${now.getFullYear()}-${part(now.getMonth() + 1)}-${part(now.getDate())}-${part(now.getHours())}${part(now.getMinutes())}${part(now.getSeconds())}`
}

export async function saveDigest(
  home: string,
  text: string,
  now = new Date()
): Promise<string> {
  await ensureHome(home)
  const path = join(home, "digests", `${stamp(now)}.md`)
  try {
    await writeFile(path, `${text.trim()}\n`, { mode: 0o600, flag: "wx" })
    return path
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    // Another digest took this second, so use the next one.
    return saveDigest(home, text, new Date(now.getTime() + 1000))
  }
}

/** Newest first. */
export async function latestDigests(
  home: string,
  count: number
): Promise<Digest[]> {
  await ensureHome(home)
  const folder = join(home, "digests")
  const names = (await readdir(folder))
    .filter((name) => name.endsWith(".md"))
    .sort()
    .reverse()
    .slice(0, count)
  return Promise.all(
    names.map(async (name) => ({
      name: name.slice(0, -3),
      text: await readFile(join(folder, name), "utf8"),
    }))
  )
}
