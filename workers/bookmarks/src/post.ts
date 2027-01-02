// What a bookmark is and how search reads it. The local archive in channels/ uses this
// file too. It lives here because the deploy button copies this folder alone.

/** An error whose words are safe to show. */
export class Notice extends Error {}

/** Width and height are 0 when the source didn't say. */
export type Picture = { url: string; alt: string; video: boolean; width: number; height: number }
/** Where one of X's t.co links in a post goes. */
export type Link = { url: string; to: string; shown: string; title: string }
export type Bookmark = {
  id: string
  url: string
  text: string
  /** The text before translation, when an imported file has one. */
  original: string
  handle: string
  name: string
  avatar: string
  posted: number | null
  saved: number | null
  pictures: Picture[]
  links: Link[]
  folders: string[]
  /** The words from the user's interests an agent matched it to. */
  interest: string
}
export type Listed = Bookmark & { cut: boolean; more: number }
/** A whole post as it travels between an archive and the library. */
export type Shared = Bookmark & {
  /** Its place in the list, highest first. Not a date. */
  order: number
  /** Whether X itself sent it, so its place is X's. */
  listed: boolean
}
export type Filter = {
  query?: string
  folder?: string
  unfiled?: boolean
  pictures?: boolean
  /** Only posts an agent matched to an interest. */
  matches?: boolean
  sort?: string
  offset?: number
}

export const PAGE = 48
const CARD_TEXT = 700
// The panel reads at most 1 MiB at a time. These keep a full page of cards under it.
const CARD_PICTURES = 4
export const MOST_FOLDERS = 500
export const MOST_FILED = 20
/** The most the library takes in one request. */
export const MOST_SENT = 100

export const folderKey = (name: string) => name.trim().toLowerCase().replace(/\s+/g, " ")

export const text = (value: unknown, limit: number) =>
  typeof value === "string" ? value.replace(/[\u0000-\u0008\u000b-\u001f]/g, " ").trim().slice(0, limit) : ""
export const time = (value: unknown) => {
  const at = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Date.parse(value) : NaN
  return Number.isFinite(at) && at > 0 ? Math.trunc(at) : null
}
// X's own image host is the only one the Bookmarks page is allowed to load.
export const xImage = (value: unknown) =>
  typeof value === "string" && value.length <= 500 && /^https:\/\/pbs\.twimg\.com\/[^\s"'<>]+$/.test(value) ? value : ""
const side = (value: unknown) => (Number.isInteger(value) && (value as number) > 1 && (value as number) <= 20000 ? value as number : 0)
/** Both sides, or neither, so the page never works out a shape from half of one. */
export const size = (media: any) => {
  const width = side(media?.width), height = side(media?.height)
  return width && height ? { width, height } : { width: 0, height: 0 }
}
export const isId = (value: unknown): value is string => typeof value === "string" && /^[\w:.-]{1,80}$/.test(value)
export const isWeb = (value: string) => /^https:\/\/[^\s"'<>]+$/.test(value)
/** A t.co link and where it goes, or nothing when either isn't a plain address. */
export function link(url: unknown, to: unknown, shown: unknown, title: unknown): Link | undefined {
  const from = text(url, 100), target = text(to, 1000)
  if (!/^https:\/\/t\.co\/\w+$/.test(from) || !/^https?:\/\/[^\s"'<>]+$/.test(target)) return
  return { url: from, to: target, shown: text(shown, 200), title: text(title, 200) }
}

export function folderName(value: unknown) {
  const name = text(value, 200).replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim()
  if (!name || name.length > 60) throw new Notice("Use a folder name of 1 to 60 characters.")
  return name
}
export const folderNames = (value: unknown, limit: number) =>
  (Array.isArray(value) ? value : []).slice(0, limit).flatMap((name: unknown) => {
    try { return [folderName(name)] } catch { return [] }
  })

/** A post from the other side of a sync, checked again here. Neither side trusts the other. */
export function shared(value: any): Shared | undefined {
  const url = text(value?.url, 1000), order = value?.order
  if (!isId(value?.id) || !isWeb(url) || typeof order !== "number" || !Number.isFinite(order)) return
  return {
    id: value.id, url, order,
    text: text(value.text, 30000), original: text(value.original, 30000),
    handle: text(value.handle, 40).replace(/^@/, ""), name: text(value.name, 200), avatar: xImage(value.avatar),
    posted: time(value.posted), saved: time(value.saved), interest: text(value.interest, 1024), listed: value.listed === true,
    pictures: (Array.isArray(value.pictures) ? value.pictures : []).slice(0, 20).flatMap((picture: any) => {
      const source = xImage(picture?.url)
      return source ? [{ url: source, alt: text(picture.alt, 1000), video: picture.video === true, ...size(picture) }] : []
    }),
    links: (Array.isArray(value.links) ? value.links : []).slice(0, 20).flatMap((l: any) => link(l?.url, l?.to, l?.shown, l?.title) ?? []),
    folders: folderNames(value.folders, 100),
  }
}

// Letters the index keeps apart from the plain ones people type.
export const PLAIN: Record<string, string> = { ł: "l", ø: "o", đ: "d", ħ: "h", ı: "i", ß: "ss", æ: "ae", œ: "oe" }
export const plain = (value: string) => value.toLowerCase().replace(/[łøđħıßæœ]/g, (letter) => PLAIN[letter]!)

// The index splits on spaces, which these languages don't use between words.
const UNSPACED = /[\u0e00-\u0e7f\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/
/**
 * How to look for a query. Every word must match the start of a word in the post, its
 * author, its folders or its interest. Text without spaces is looked for anywhere.
 */
export function readQuery(value: unknown): { id?: string; words: string; parts: string[] } {
  const query = text(value, 500)
  const id = /^(?:https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/\S*\/status\/)?(\d{5,19})(?:[/?#]\S*)?$/i.exec(query)?.[1]
  const words = [...new Set(plain(query).match(/[\p{L}\p{N}_]+/gu) ?? [])].map((word) => `"${word}"*`).join(" AND ")
  const scan = query && (UNSPACED.test(query) || !words)
  return { id, words: scan ? "" : words, parts: scan ? query.toLowerCase().split(/\s+/) : [] }
}

/** What a card needs, so a page of long posts stays small. */
export function asCard(item: Bookmark): Listed {
  const pictures = item.pictures.slice(0, CARD_PICTURES).map((p) => ({ ...p, alt: p.alt.slice(0, 200) }))
  // A card names a link only when the post is nothing else.
  const links = /^(https:\/\/t\.co\/\w+\s*)+$/.test(item.text) ? item.links.slice(0, 1) : []
  return { ...item, original: "", links, text: item.text.slice(0, CARD_TEXT), cut: item.text.length > CARD_TEXT,
    pictures, more: item.pictures.length - pictures.length }
}
