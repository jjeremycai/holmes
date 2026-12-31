import { join } from "node:path"
import { xAccount } from "./auth.ts"
import { latestDigests, readOptional, saveDigest } from "./home.ts"
import type { Host } from "../../src/server.ts"
import { recentBookmarks, type Fetch } from "../../src/x.ts"

/** Keeps everything in one folder on this computer. */
export function localHost(home: string, request?: Fetch): Host {
  const account = () => xAccount(home, request)
  return {
    account,
    interests: () => readOptional(join(home, "interests.md")),
    bookmarks: async (count) => recentBookmarks(await account(), count),
    digests: (count) => latestDigests(home, count),
    saveDigest: (text) => saveDigest(home, text),
  }
}
