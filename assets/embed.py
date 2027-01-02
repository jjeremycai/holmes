"""Run after changing holmes.webp, prompts/routed.md, bookmarks.html or src/frame.blood.

The standalone binary and the library Worker each carry their own copy of what they
show. The Worker's folder is deployed by itself, so its copy is committed too.
With --check nothing is written, and the exit status says whether a copy is out of date.
"""
from base64 import b64encode
from hashlib import sha256
from json import dumps
from pathlib import Path
import re
import sys

assets = Path(__file__).resolve().parent
root = assets.parent
made = {}

encoded = b64encode((assets / "holmes.webp").read_bytes()).decode("ascii")
hero = f"data:image/webp;base64,{encoded}"
made["src/hero.blood"] = (
    'namespace holmes\n\n// Generated from assets/holmes.webp by python3 assets/embed.py\n'
    f'priv const HERO: str = "{hero}"\n'
)

prompt = (root / "prompts" / "routed.md").read_text()
made["src/routine.blood"] = (
    'namespace holmes\n\n// Generated from prompts/routed.md by python3 assets/embed.py\n'
    f'priv const ROUTINE: str = r##"{prompt}"##\n'
)

MARKER = re.compile(r"\s*(?:<!--|//|/\*)(local|hosted|end)(?:-->|\*/)?\s*")


def page(kind):
    """The lines both pages share, and the ones marked for this kind."""
    lines, only = [], None
    for line in (assets / "bookmarks.html").read_text().splitlines():
        found = MARKER.fullmatch(line)
        if found:
            only = None if found[1] == "end" else found[1]
        elif only in (None, kind):
            lines.append(line)
    assert only is None, "bookmarks.html has a part without an end"
    return "\n".join(lines)


made["src/bookmarks_view.blood"] = (
    'namespace holmes\n\n// Generated from assets/bookmarks.html by python3 assets/embed.py\n'
    "// Posts are strangers' text: the script only ever sets textContent, and the policy in\n"
    '// settings.blood allows pictures from X alone.\n'
    f'priv const BOOKMARKS_PAGE: str = r##"{page("local")}"##\n'
)

frame = (root / "src" / "frame.blood").read_text()
parts = dict(re.findall(r'priv const (\w+): str = r##"(.*?)"##', frame, re.S))
LOCK = ('<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="9" rx="2"/>'
        '<path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>')
mark = parts["WORDMARK"].replace("@HERO@", hero)
LOGIN = """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>@TITLE@</title>
<style>
:root{color-scheme:dark;--ink:#fafafa;--muted:#a8a8a8;--red:#fc0200}
*{box-sizing:border-box}
body{display:grid;place-content:center;min-height:100svh;margin:0;background:#000;color:var(--ink);font:15px/1.5 -apple-system,BlinkMacSystemFont,"Helvetica Neue",Arial,sans-serif;-webkit-font-smoothing:antialiased}
main{width:min(360px,88vw);padding-bottom:10vh}
svg{display:block;overflow:hidden;width:148px;height:auto;margin-bottom:28px}
h1{margin:0 0 4px;font-size:18px;font-weight:600}
p{margin:0 0 20px;color:var(--muted);font-size:14px}
label{display:block;margin-bottom:6px;font-size:13px;font-weight:500}
input{width:100%;height:42px;padding:0 12px;border:1px solid #ffffff2b;border-radius:10px;background:#141414;color:inherit;font:inherit;font-size:16px}
button{width:100%;height:42px;margin-top:12px;border:0;border-radius:999px;background:var(--ink);color:#000;font:inherit;font-weight:500;cursor:pointer}
button:hover{opacity:.86}
:focus-visible{outline:2px solid #fff;outline-offset:2px}
input:focus-visible{outline-color:var(--red);outline-offset:0}
.error{margin:14px 0 0;color:#ff6f66}
</style>
</head>
<body>
<main>
@MARK@
<h1>Bookmarks</h1>
<p>A private library. Enter its key to open it.</p>
<form method="post" action="/unlock">
<label for="key">Library secret key</label>
<input id="key" name="key" type="password" required autofocus autocomplete="current-password">
<button>Unlock library</button>
@ERROR@
</form>
</main>
</body>
</html>""".replace("@MARK@", mark)
hosted = (page("hosted").replace("@FRAME@", parts["FRAME_STYLE"]).replace("@MARK@", mark).replace("@LOCK@", LOCK))
assert not re.findall(r"@[A-Z]+@", hosted.replace("@TITLE@", "")), "The hosted page has an unfilled part"
assert not re.search(r"<[^>]+\sstyle=", hosted), "The hosted page's policy blocks style attributes"


def digest(html, tag):
    (found,) = re.findall(rf"<{tag}>(.*?)</{tag}>", html, re.S)
    return "'sha256-" + b64encode(sha256(found.encode()).digest()).decode() + "'"


def script(html):
    """The page as a TypeScript string, with the picture kept once for both pages."""
    return dumps(html, ensure_ascii=False).replace(hero, '" + HERO + "')


made["workers/bookmarks/src/page.ts"] = (
    "// Generated from assets/bookmarks.html and src/frame.blood by python3 assets/embed.py in the\n"
    "// Holmes repository. Change those instead. The hashes are for the Content-Security-Policy.\n"
    f'const HERO = "{hero}"\n'
    f"export const PAGE_HTML = {script(hosted)}\n"
    f'export const PAGE_SCRIPT = "{digest(hosted, "script")}"\n'
    f'export const PAGE_STYLE = "{digest(hosted, "style")}"\n'
    f"export const LOGIN_HTML = {script(LOGIN)}\n"
    f'export const LOGIN_STYLE = "{digest(LOGIN, "style")}"\n'
)

stale = [path for path, body in made.items() if not (root / path).exists() or (root / path).read_text() != body]
if "--check" in sys.argv:
    sys.exit("Run python3 assets/embed.py. Out of date: " + ", ".join(stale) if stale else 0)
for path in stale:
    (root / path).write_text(made[path])
