"""End-to-end checks. No X credentials, X API calls or public network fixtures."""
import base64
import concurrent.futures
import hashlib
import http.client
import http.server
import json
import os
from pathlib import Path
import select
import shutil
import ssl
import subprocess
import tempfile
import threading
import time
import unittest
from urllib.parse import parse_qs, urlsplit

ROOT = Path(__file__).resolve().parents[1]
NATIVE = [str(ROOT / "holmes")]
BUN = ["bun", str(ROOT / "tests/reference/cli.ts")]
TWEET = {"id": "1234567890123456789", "text": "Clay ☀", "author_id": "7",
         "public_metrics": {"like_count": 135}}
PAGE = {"data": [TWEET], "includes": {"users": [{"id": "7", "username": "potter"}]}}


def env(home):
    return {"HOME": str(home), "HOLMES_HOME": str(home), "PATH": os.environ["PATH"],
            "NO_PROXY": "*", "no_proxy": "*"}


class FakeX(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0))).decode()
        self.server.calls.append((self.command, self.path, self.headers.get("Authorization"), body))
        if self.path == "/2/oauth2/token":
            time.sleep(.08)
            status, data = self.server.token
        elif self.path == "/2/users/me":
            status, data = 200, {"data": {"id": "42", "username": "someone"}}
        else:
            status, data = self.server.answer
        if not status:
            return
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(data).encode())

    do_POST = do_GET


def fixture(work):
    # Patch a disposable build only. The shipped executable has no endpoint or
    # trust override. Exercise the same TLS transport with a loopback certificate.
    cert, key = work / "local.pem", work / "local.key"
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                    "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
                    "-days", "1", "-keyout", key, "-out", cert],
                   check=True, stderr=subprocess.DEVNULL)
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FakeX)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(cert, key)
    server.socket = ctx.wrap_socket(server.socket, server_side=True)
    project = work / "test-build"
    project.mkdir()
    for name in ["package.blood", "package.lock"]:
        shutil.copy(ROOT / name, project)
    for name in ["src", "native"]:
        shutil.copytree(ROOT / name, project / name)
    system = project / "src/system.blood"
    source = system.read_text()
    assert source.count("https://api.x.com") == 1
    system.write_text(source.replace("https://api.x.com", f"https://127.0.0.1:{server.server_port}"))
    native = project / "native/system.c"
    native.write_text(native.read_text().replace("SET(URL, url);",
                      'SET(URL, url);\n    SET(CAINFO, ' + json.dumps(str(cert)) + ');'))
    binary = project / "holmes"
    subprocess.run(["blood", "--frozen", "build", "-o", binary], cwd=project, check=True)
    assert b"api.x.com" not in binary.read_bytes()
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, [str(binary)]


class Client:
    def __init__(self, cmd, home, mode, revision):
        self.p = subprocess.Popen([*cmd, mode], env=env(home), stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, text=True, encoding="utf8")
        self.seq = 0
        self.init = self.send("initialize", {"protocolVersion": revision, "capabilities": {},
                         "clientInfo": {"name": "test", "version": "1"}})["result"]
        self.send("notifications/initialized", {}, False)
        self.tools = self.send("tools/list", {})["result"]["tools"]

    def send(self, method, params, reply=True):
        message = dict(jsonrpc="2.0", method=method, params=params)
        if reply:
            self.seq += 1
            message["id"] = self.seq
        print(json.dumps(message, ensure_ascii=False), file=self.p.stdin, flush=True)
        if reply:
            if not select.select([self.p.stdout], [], [], 6)[0]:
                raise TimeoutError(method)
            response = json.loads(self.p.stdout.readline())
            assert response["id"] == self.seq
            return response

    def call(self, tool, error=False, **args):
        response = self.send("tools/call", {"name": tool, "arguments": args})
        result = response.get("result", {})
        failed = "error" in response or bool(result.get("isError"))
        assert failed == error, (tool, list(args), str(response)[:350])
        if "error" in response:
            return response["error"]["message"]
        return result["content"][0]["text"]

    def close(self):
        self.p.stdin.close()
        try:
            self.p.wait(timeout=3)
        except subprocess.TimeoutExpired:
            self.p.kill()
            self.p.wait()
            raise
        finally:
            self.p.stdout.close()
        assert self.p.returncode == 0, self.p.returncode


class Parity(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        work = tempfile.TemporaryDirectory(prefix="holmes-tests-")
        cls.addClassCleanup(work.cleanup)
        cls.server, cls.fake = fixture(Path(work.name))
        cls.addClassCleanup(cls.server.server_close)
        cls.addClassCleanup(cls.server.shutdown)

    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="holmes-home-")
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.file = self.home / "x-login.json"
        self.server.calls = []
        self.server.answer = 200, PAGE
        self.server.token = 200, {"access_token": "new", "refresh_token": "next"}

    def client(self, mode="read", command=None, revision="2025-11-25"):
        c = Client(command or self.fake, self.home, mode, revision)
        self.addCleanup(c.close)
        return c

    def signed_in(self, expires=None):
        self.file.write_text(json.dumps(dict(userId="42", username="someone", accessToken="old",
            refreshToken="before", clientId="client", expiresAt=expires if expires is not None
            else int(time.time()*1000)+3600000)))

    def test_catalogs(self):
        for mode in ("read", "post"):
            old = self.client(mode, BUN)
            for cmd in (NATIVE, ["bun", str(ROOT / "src/cli.ts")]):
                c = self.client(mode, cmd)
                self.assertEqual(c.init, old.init)
                self.assertEqual(c.tools, old.tools)
                self.assertEqual(c.send("ping", {})["result"], {})

    def test_legacy_clients(self):
        for revision in ("2024-11-05", "2025-03-26", "2025-06-18"):
            old, new = [self.client("read", cmd, revision) for cmd in (BUN, NATIVE)]
            self.assertEqual(new.init, old.init)
            self.assertEqual(new.tools, old.tools)
            self.assertEqual(new.call("digest_read", count=1.0), old.call("digest_read", count=1.0))

    def test_storage_and_prompt(self):
        old, new = self.client(command=BUN), self.client(command=NATIVE)
        for name in ("digest_read", "digest_start"):
            self.assertEqual(new.call(name), old.call(name))
        (self.home / "interests.md").write_text("Ceramics")
        for text in ["first", "second", "　你好 🌍\n"]:
            path = Path(new.call("digest_save", text=text).removeprefix("Saved: "))
            self.assertRegex(path.name, r"^\d{4}-\d\d-\d\d-\d{6}\.md$")
            self.assertEqual(path.read_text(), text.strip()+"\n")
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.home.stat().st_mode & 0o777, 0o700)
        self.assertEqual(new.call("digest_start"), old.call("digest_start"))
        self.assertNotIn("first", new.call("digest_start"))
        self.assertEqual(new.call("digest_read", count=20), old.call("digest_read", count=20))

    def test_input_limits(self):
        for cmd in (NATIVE, BUN):
            c = self.client(command=cmd)
            for n in (0, 21, -1, 1.5, True, "2", None):
                c.call("digest_read", count=n, error=True)
            for value in ("", "  ", "🙂"*100001, None, 5):
                c.call("digest_save", text=value, error=True)
            c.call("digest_save", text="🙂"*100000)
            self.assertIn("🙂"*100000, c.call("digest_read"))

    def test_separation(self):
        self.signed_in()
        self.client().call("x_post", text="no", error=True)
        self.client().call("timeline_read", error=True)
        self.client("post").call("digest_save", text="no", error=True)
        c = self.client("feed")
        c.call("x_post", text="no", error=True)
        c.call("x_bookmark", post="4", error=True)
        self.assertEqual(self.server.calls, [])

    def test_post(self):
        self.signed_in()
        c = self.client("post")
        self.server.answer = 200, {"data": TWEET}
        link = "Posted: https://x.com/i/web/status/" + TWEET["id"]
        self.assertEqual(c.call("x_post", text="Hello", replyTo="7"), link)
        self.assertEqual(self.server.calls, [("POST", "/2/tweets", "Bearer old",
            '{"text":"Hello","reply":{"in_reply_to_tweet_id":"7"}}')])
        self.assertEqual(c.call("x_post", text='  A "小" post\n '), link)
        self.assertEqual(json.loads(self.server.calls[-1][-1]), {"text": 'A "小" post'})
        for args in [dict(text=" "), dict(text="a"*25001), dict(text="Hi", replyTo="https://x.com.evil/a/status/1")]:
            c.call("x_post", error=True, **args)
        self.assertEqual(len(self.server.calls), 2)

    def test_ambiguous_post(self):
        self.signed_in()
        c = self.client("post")
        for i, (status, answer) in enumerate([(403, {"detail": "Duplicate content."}), (503, {}), (200, {}), (0, {})]):
            self.server.answer = status, answer
            msg = c.call("x_post", text="Hi", error=True)
            self.assertIn("403: Duplicate content." if status == 403 else "may or may not be up", msg)
            self.assertEqual(len(self.server.calls), i+1)

    def test_bookmarks(self):
        self.signed_in()
        c = self.client()
        text = c.call("digest_start")
        self.assertIn("potter", text)
        self.assertNotIn("like_count", text)
        self.assertIn("max_results=20&", self.server.calls[-1][1])
        self.assertEqual(json.loads(c.call("bookmarks_read", count=5)), [
            {"url": "https://x.com/i/web/status/"+TWEET["id"], "author": "potter", "text": TWEET["text"]}])
        self.assertIn("max_results=5&", self.server.calls[-1][1])
        for n in [0, 101]:
            c.call("bookmarks_read", count=n, error=True)
        self.server.answer = 200, {"data": {"bookmarked": True}}
        self.assertEqual(c.call("x_bookmark", post="https://x.com/a/status/5?s=20"),
                         "Bookmarked: https://x.com/i/web/status/5")
        self.assertEqual(self.server.calls[-1], ("POST", "/2/users/42/bookmarks", "Bearer old", '{"tweet_id":"5"}'))
        self.server.answer = 200, {"data": {"bookmarked": False}}
        c.call("x_bookmark", post="5", error=True)
        self.server.answer = 429, {"title": "Rate limit"}
        self.assertIn("Not available: X answered 429: Rate limit", c.call("digest_start"))

    def test_refresh(self):
        self.signed_in(0)
        lock = self.home / "x-login.lock"
        lock.mkdir()
        os.utime(lock, (0, 0))
        clients = [self.client() for _ in range(3)]
        with concurrent.futures.ThreadPoolExecutor() as pool:
            list(pool.map(lambda c: c.call("bookmarks_read"), clients))
        calls = self.server.calls
        self.assertEqual(len(calls), 4)
        self.assertEqual(calls[0], ("POST", "/2/oauth2/token", None,
            "grant_type=refresh_token&refresh_token=before&client_id=client"))
        self.assertTrue(all(c[2] == "Bearer new" for c in calls[1:]))
        self.assertEqual(json.loads(self.file.read_text())["refreshToken"], "next")
        self.assertEqual(self.file.stat().st_mode & 0o777, 0o600)
        self.assertFalse(lock.exists())

    def test_refresh_rejected(self):
        self.signed_in(0)
        before = self.file.read_bytes()
        self.server.token = 400, {"error_description": "denied"}
        self.assertIn("400: denied", self.client().call("bookmarks_read", error=True))
        self.assertEqual(self.file.read_bytes(), before)
        self.assertFalse((self.home / "x-login.lock").exists())

    def test_login(self):
        self.check_login(False)

    def test_read_only_login(self):
        self.check_login(True)

    def check_login(self, read_only):
        command = [*self.fake, "login", "client+id"]
        if read_only:
            command.append("--read-only")
        with subprocess.Popen(command, env=env(self.home),
                              text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as p:
            try:
                self.assertTrue(select.select([p.stdout], [], [], 5)[0])
                self.assertIn("approve", p.stdout.readline())
                p.stdout.readline()
                params = parse_qs(urlsplit(p.stdout.readline().strip()).query)
                scopes = {"tweet.read", "users.read", "offline.access", "bookmark.read"}
                if not read_only:
                    scopes.update(["tweet.write", "bookmark.write"])
                self.assertEqual(set(params["scope"][0].split()), scopes)
                self.assertEqual(params["client_id"], ["client+id"])
                self.assertEqual(params["code_challenge_method"], ["S256"])
                self.assertEqual(params["redirect_uri"], ["http://127.0.0.1:4815/callback"])
                for state, status in (("wrong", 404), (params["state"][0], 200)):
                    conn = http.client.HTTPConnection("127.0.0.1", 4815, timeout=4)
                    conn.request("GET", "/callback?code=good%2Bcode&state="+state)
                    self.assertEqual(conn.getresponse().status, status)
                    conn.close()
                out, err = p.communicate(timeout=6)
                self.assertEqual(p.returncode, 0, err)
                self.assertIn("Connected @someone.", out)
            finally:
                if p.poll() is None:
                    p.kill()
        posted = parse_qs(self.server.calls[0][-1])
        self.assertEqual(posted["code"], ["good+code"])
        challenge = hashlib.sha256(posted["code_verifier"][0].encode()).digest()
        self.assertEqual(base64.urlsafe_b64encode(challenge).decode().rstrip("="), params["code_challenge"][0])
        self.assertEqual(self.file.stat().st_mode & 0o777, 0o600)
        self.assertEqual(json.loads(self.file.read_text())["userId"], "42")

    def test_feed(self):
        self.signed_in()
        c = self.client("feed")
        self.assertEqual({t["name"] for t in c.tools}, {"digest_read", "digest_save", "digest_start",
                         "bookmarks_read", "timeline_read", "mentions_read"})
        self.server.answer = 200, {"data": [dict(TWEET, note_post={"text": "Full post"},
            attachments={"media_keys": ["a"]})], "includes": dict(PAGE["includes"],
            media=[{"media_key": "a", "url": "https://example.org/a", "alt_text": "Kiln"}])}
        result = c.call("timeline_read", count=25, media=True, sinceId="12")
        self.assertNotIn("like_count", result)
        self.assertIn("Full post", result)
        self.assertIn("Kiln", result)
        self.assertIn("/2/users/42/timelines/reverse_chronological?max_results=25&since_id=12&", self.server.calls[0][1])
        self.assertIn("attachments.media_keys", self.server.calls[0][1])
        self.server.answer = 200, {"meta": {"result_count": 0}}
        self.assertEqual(c.call("mentions_read"), "[]")
        self.assertIn("/2/users/42/mentions?max_results=10&", self.server.calls[1][1])
        self.assertNotIn("media.fields", self.server.calls[1][1])
        c.call("mentions_read", sinceId="bad", error=True)
        c.call("timeline_read", count=101, error=True)
        self.assertEqual(len(self.server.calls), 2)


if __name__ == "__main__":
    unittest.main(verbosity=2)
