import { Marked } from "marked"
import type { Bookmark } from "./bookmarks.ts"
import type { Digest } from "./digests.ts"

export type Mail = { subject: string; text: string; html: string }

// Mail clients ignore most stylesheets, so every element carries its own style.
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif"
const INK = "#111111"
const MUTED = "#636363"
const RED = "#d90200"
const RULE = "#d4d4d4"
const BODY = `font-family:${FONT};font-size:16px;line-height:26px;color:${INK};`
const SMALL = `font-family:${FONT};font-size:13px;line-height:20px;color:${MUTED};`
const LINK = `color:${INK};text-decoration:underline;text-underline-offset:2px;`

export const escapeHtml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
const safeHref = (url: string) => (/^https?:\/\/[^\s]+$/i.test(url) ? escapeHtml(url) : "")
const plural = (n: number, noun: string) => `${n.toLocaleString("en-US")} ${noun}${n === 1 ? "" : "s"}`
const shorten = (value: string, limit: number) => {
  const flat = value.replace(/\s+/g, " ").trim()
  return flat.length > limit ? flat.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd() + "…" : flat
}

/** The frame both emails share: a light card with a title, a body and small print. */
function layout({ title, preheader, intro, body, footnote }: {
  title: string; preheader: string; intro?: string; body: string; footnote: string
}) {
  return `<!doctype html>
<html lang="en" dir="ltr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="format-detection" content="telephone=no, date=no, address=no, email=no, url=no">
<meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${escapeHtml(title)}</title>
<style>
:root{color-scheme:light;supported-color-schemes:light}
@media screen and (max-width:480px){.gutter{padding-left:24px!important;padding-right:24px!important}.title{font-size:28px!important}}
</style>
</head>
<body style="margin:0;padding:0;background-color:#ffffff;-webkit-text-size-adjust:100%;">
<span style="display:none;visibility:hidden;opacity:0;color:transparent;height:0;width:0;max-height:0;max-width:0;overflow:hidden;mso-hide:all;">${escapeHtml(preheader)}</span>
<table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%" style="border-collapse:collapse;"><tr><td style="padding:32px 0;">
<table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%" style="max-width:600px;margin:0 auto;border-collapse:collapse;background-color:#f6f6f6;border:1px solid #e0e0e0;">
<tr><td class="gutter" style="padding:40px 48px 48px 48px;">
<div style="font-family:${FONT};font-size:17px;font-weight:700;line-height:20px;letter-spacing:-0.3px;color:${RED};">Holmes</div>
<h1 class="title" style="font-family:${FONT};font-size:34px;font-weight:300;line-height:112%;letter-spacing:-0.68px;color:${INK};margin:40px 0 0 0;">${escapeHtml(title)}</h1>
${intro ? `<p style="${SMALL}margin:10px 0 0 0;">${escapeHtml(intro)}</p>` : ""}
${body}
</td></tr>
<tr><td class="gutter" style="padding:0 48px 32px 48px;"><div style="border-top:1px solid ${RULE};padding:20px 0 0 0;font-family:${FONT};font-size:12px;line-height:18px;color:${MUTED};">${escapeHtml(footnote)}</div></td></tr>
</table>
</td></tr></table>
</body>
</html>`
}

// A digest quotes strangers' posts. It can't add HTML, images or odd links.
const markdown = new Marked({
  gfm: true,
  renderer: {
    html: ({ text }) => escapeHtml(text),
    image: ({ text }) => escapeHtml(text),
    link({ href, tokens }) {
      const label = this.parser.parseInline(tokens)
      const url = safeHref(href)
      return url ? `<a href="${url}" style="${LINK}">${label}</a>` : label
    },
    heading({ tokens, depth }) {
      const size = depth === 1 ? "font-size:21px;line-height:28px;" : "font-size:17px;line-height:25px;"
      return `<h2 style="${BODY}${size}font-weight:600;margin:32px 0 0 0;">${this.parser.parseInline(tokens)}</h2>\n`
    },
    paragraph({ tokens }) {
      return `<p style="${BODY}margin:16px 0 0 0;overflow-wrap:anywhere;">${this.parser.parseInline(tokens)}</p>\n`
    },
    list(list) {
      const items = list.items.map((item) =>
        `<li style="${BODY}margin:10px 0 0 0;overflow-wrap:anywhere;">${this.parser.parse(item.tokens)}</li>`).join("\n")
      const tag = list.ordered ? "ol" : "ul"
      const start = list.ordered && Number(list.start) > 1 ? ` start="${Number(list.start)}"` : ""
      return `<${tag}${start} style="margin:16px 0 0 0;padding:0 0 0 22px;">${items}</${tag}>\n`
    },
    blockquote({ tokens }) {
      return `<div style="margin:16px 0 0 0;padding:0 0 0 16px;border-left:2px solid ${RED};">${this.parser.parse(tokens)}</div>\n`
    },
    hr: () => `<div style="border-top:1px solid ${RULE};margin:32px 0 0 0;font-size:0;line-height:0;">&nbsp;</div>\n`,
    code: ({ text }) =>
      `<pre style="margin:16px 0 0 0;padding:14px;background-color:#ebebeb;font:13px/20px Menlo,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere;color:${INK};">${escapeHtml(text)}</pre>\n`,
  },
})

export function digestEmail(digest: Digest): Mail {
  // The file's name is already in local time. Reading it as UTC keeps it that way.
  const [, day, h, m] = /^(\d{4}-\d\d-\d\d)-(\d\d)(\d\d)/.exec(digest.id)!
  const at = new Date(`${day}T${h}:${m}:00Z`)
  const title = at.toLocaleDateString("en-US", { timeZone: "UTC", weekday: "long", month: "long", day: "numeric" })
  const clock = at.toLocaleTimeString("en-US", { timeZone: "UTC", hour: "numeric", minute: "2-digit" })
  const text = digest.body.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, "$1 ($2)")
  const preheader = shorten(digest.body.replace(/\[([^\]\n]+)\]\([^)]*\)/g, "$1").replace(/[#*_>`]/g, ""), 140)
  return {
    subject: "Holmes · " + day,
    text,
    html: layout({
      title,
      preheader,
      intro: "Saved at " + clock,
      body: markdown.parse(digest.body, { async: false }),
      footnote: "You get this because email is on under Digest delivery in Holmes, on your own computer.",
    }),
  }
}

const sourceOf = (item: Bookmark) => (item.handle ? "@" + item.handle : item.name || new URL(item.url).hostname)
const dateOf = (at: number) =>
  new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })

function card(item: Bookmark) {
  const url = safeHref(item.url)
  const picture = item.pictures[0]
  const more = item.pictures.length - 1
  const meta = [
    item.posted ? "Posted " + dateOf(item.posted) : "",
    more > 0 ? plural(more, "more picture") : "",
    ...item.folders,
  ].filter(Boolean).join(" · ")
  const image = picture
    ? `<a href="${url}" style="display:block;margin:14px 0 0 0;"><img src="${escapeHtml(picture.url)}" alt="${escapeHtml(picture.alt || "Picture from the post")}" width="462" style="display:block;width:100%;height:auto;border:0;border-radius:8px;background-color:#ebebeb;"></a>`
    : ""
  const words = escapeHtml(shorten(item.text, 280)) || "Shared a link"
  return `<table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%" style="border-collapse:separate;margin:16px 0 0 0;"><tr><td style="background-color:#ffffff;border:1px solid #e0e0e0;border-radius:12px;padding:20px;">
<div style="${SMALL}font-weight:600;color:${INK};">${escapeHtml(item.name || sourceOf(item))}${item.name && item.handle ? ` <span style="font-weight:400;color:${MUTED};">@${escapeHtml(item.handle)}</span>` : ""}</div>
<div style="${BODY}margin:8px 0 0 0;overflow-wrap:anywhere;">${words}</div>
${image}
${meta ? `<div style="${SMALL}margin:12px 0 0 0;">${escapeHtml(meta)}</div>` : ""}
<div style="margin:14px 0 0 0;"><a href="${url}" style="display:inline-block;border-radius:6px;background-color:${INK};color:#ffffff;font-family:${FONT};font-size:14px;font-weight:600;line-height:20px;text-decoration:none;padding:9px 14px;">${/^https:\/\/(x|twitter)\.com\//.test(item.url) ? "Open on X" : "Open link"}</a></div>
</td></tr></table>`
}

export function bookmarksEmail(items: Bookmark[], total: number): Mail {
  const subject = "Holmes · " + plural(total, "new bookmark")
  const withPictures = items.filter((item) => item.pictures.length).length
  const rest = total > items.length ? `Showing ${items.length} of ${total.toLocaleString("en-US")}. The rest are in Holmes.` : ""
  return {
    subject,
    text: [
      plural(total, "new bookmark"),
      ...items.map((item, i) => [
        `${i + 1}. ${shorten(item.text, 220) || "Shared a link"}`,
        `   ${[sourceOf(item), item.posted ? "posted " + dateOf(item.posted) : ""].filter(Boolean).join(", ")}`,
        `   ${item.url}`,
      ].join("\n")),
      ...rest ? [rest] : [],
    ].join("\n\n"),
    html: layout({
      title: plural(total, "new bookmark"),
      preheader: shorten(items.map((item) => `${sourceOf(item)}: ${item.text}`).join(" · "), 140),
      intro: rest || (withPictures ? `${withPictures} with pictures` : undefined),
      body: items.map(card).join("\n"),
      footnote: "You sent this from Bookmarks in Holmes, on your own computer. Pictures load from X.",
    }),
  }
}
