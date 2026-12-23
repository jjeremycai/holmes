const API = "https://api.x.com/2"

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>

export interface Account {
  accessToken: string
  userId: string
  fetch?: Fetch
}

export interface Bookmark {
  url: string
  author: string
  text: string
}

export class XError extends Error {
  constructor(
    message: string,
    readonly status?: number
  ) {
    super(message)
  }
}

/** Accepts a post's numeric ID or its x.com / twitter.com URL. */
export function postId(post: string): string {
  const value = post.trim()
  const id = /^\d{1,19}$/.test(value)
    ? value
    : /^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/[^?#]*\/status\/(\d{1,19})(?:[/?#]|$)/i.exec(
        value
      )?.[1]
  if (!id) throw new XError("Give the post's x.com URL or numeric ID.")
  return id
}

export async function callX<T>(
  { accessToken, fetch: request = fetch }: Omit<Account, "userId">,
  path: string,
  body?: unknown
): Promise<T> {
  const response = await request(`${API}${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(20_000),
  })
  const payload = (await response.json().catch(() => ({}))) as {
    detail?: string
    title?: string
  }
  if (!response.ok)
    throw new XError(
      `X answered ${response.status}: ${payload.detail ?? payload.title ?? "no reason given"}`,
      response.status
    )
  return payload as T
}

/** Returns only the link. No reach or engagement figures, on purpose. */
export async function post(
  account: Account,
  text: string,
  replyTo?: string
): Promise<{ url: string }> {
  const body = {
    text,
    ...(replyTo ? { reply: { in_reply_to_tweet_id: postId(replyTo) } } : {}),
  }
  const unconfirmed =
    "X did not confirm the post, so it may or may not be up. Check the account before trying again."
  let result: { data?: { id?: string } }
  try {
    result = await callX(account, "/tweets", body)
  } catch (error) {
    // Anything but a clear refusal could have gone through, and a retry would post twice.
    if (error instanceof XError && error.status! < 500) throw error
    throw new XError(unconfirmed)
  }
  if (!result.data?.id) throw new XError(unconfirmed)
  return { url: `https://x.com/i/web/status/${result.data.id}` }
}

export async function bookmark(
  account: Account,
  target: string
): Promise<{ url: string }> {
  const id = postId(target)
  const result = await callX<{ data?: { bookmarked?: boolean } }>(
    account,
    `/users/${account.userId}/bookmarks`,
    { tweet_id: id }
  )
  if (!result.data?.bookmarked)
    throw new XError("X did not confirm the bookmark.")
  return { url: `https://x.com/i/web/status/${id}` }
}

export async function recentBookmarks(
  account: Account,
  count: number
): Promise<Bookmark[]> {
  const result = await callX<{
    data?: { id: string; text: string; author_id?: string }[]
    includes?: { users?: { id: string; username: string }[] }
  }>(
    account,
    `/users/${account.userId}/bookmarks?max_results=${count}&expansions=author_id`
  )
  const names = new Map(
    result.includes?.users?.map((user) => [user.id, user.username])
  )
  return (result.data ?? []).map((item) => ({
    url: `https://x.com/i/web/status/${item.id}`,
    author: names.get(item.author_id ?? "") ?? "unknown",
    text: item.text,
  }))
}
