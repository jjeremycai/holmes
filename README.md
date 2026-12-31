# ![Holmes](assets/holmes.webp)

Use X through your agents. You get a digest instead of a feed, and you post without seeing how it did.

- **Digest.** An agent reads your home timeline and mentions through the X API or your browser, picks up to 10 posts worth your time, and leaves out likes, views and follower counts.
- **Post.** You tell an agent what to post. The API publishes your approved words and returns the link. In a browser, you review the draft and send it yourself.
- **Bookmark.** Ask any agent to save a post, and it lands in your X bookmarks.

The standalone server is written in [Blood](https://blood-lang.org/). One native executable runs all three modes. The agent still chooses the posts and writes the digest.

It's a small [MCP](https://modelcontextprotocol.io) server, so any agent that speaks MCP can use it. By default everything stays in one folder on your computer.

> [!WARNING]
> **Automating the X website can get your account suspended.** [X's automation rules](https://help.x.com/en/rules-and-policies/x-automation) forbid scripting its website, and an agent reading your feed in a browser may count. Choose API for every task to avoid browser automation. X still applies its developer rules and rate limits.

## What it costs

You bring your own developer app and pay X directly. Browser reads have no X API fee. Both digest modes can fetch your bookmarks. The API feed also requests authors and optionally media. [X lists these rates](https://docs.x.com/x-api/getting-started/pricing) and can change them.

| Action | Price |
| --- | --- |
| Home timeline | $0.005 per post |
| Read your own mentions through your own app | $0.001 each |
| Author returned by an expansion | $0.010 each |
| Media returned by an expansion | $0.005 each |
| Post | $0.015, or $0.20 with a link in it |
| Bookmark a post | $0.005 |
| Read one of your own bookmarks, through an app you own | $0.001 |

The [API digest prompt](prompts/feed.md) requests 10 timeline posts, 10 mentions and 20 bookmarks. For an app owner, that comes to $0.08 before authors and media if every result is new. Author expansions can add $0.01 per distinct user, including the authors of bookmarks. Check your developer account for current pricing and set a spending limit before scheduling runs.

## Set it up

Install [Blood 0.0.25](https://github.com/anomalyco/blood/releases/tag/v0.0.25). On Apple Silicon, install the Xcode command line tools. On Linux you need Clang, libcurl and OpenSSL development headers. The native server uses libcurl for HTTPS and the system SHA-256 implementation for sign-in.

```sh
# From the root of this checkout
blood build -o holmes
# For the control panel and agent replies, install Bun and both dependency sets
bun install --frozen-lockfile
(cd channels && bun install --frozen-lockfile)
# Optional local launcher on macOS
mac/install.sh
```

### Choose how Holmes uses X

Open **Holmes** from Applications, or run `./holmes settings` and open [the control panel](http://127.0.0.1:4817/). The Mac launcher uses the executable and dependencies in this checkout. Keep the folder in place. Closing the tab leaves the service running. Reopen Holmes after restarting your Mac. Start the listener and automatic delivery again if needed. An alternate port is available via `./holmes settings 0`.

| Task | Browser | API |
| --- | --- | --- |
| Feed and mentions | Your agent opens Following and Mentions. | Holmes requests the timeline and mentions directly. |
| Bookmarks | Your agent reads or saves bookmarks. This also skips the API call when starting a digest. | Holmes fetches up to 20 bookmarks at the start of a digest. It can also read or save them on request. |
| Posting | Your agent opens a draft for you to review and submit. | Holmes publishes the exact post or reply you approved. |

Choose **Save connections** to apply the three settings to the native servers sharing this Holmes folder. They check `~/.holmes/routes.json` on each X tool call. Use the same `HOLMES_HOME` for settings and your agents if you changed it. The settings page checks for a saved login locally. Sign-in starts only when you choose **Connect X**.

For scheduled digests, use `feed` with [the connection-aware prompt](prompts/routed.md). Your agent needs a browser signed in to X for any browser tasks. Holmes returns instructions and links for those tasks. It never switches to the other connection if one fails. Existing routines with hardcoded browser instructions and hosted web adapters run independently.

Until you first save, `feed` uses the API and `read` relies on your agent for the timeline and mentions. Both use the API for bookmarks. The posting server uses the API. **Use defaults** selects Browser for the feed and API for bookmarks and posting. You still need to save.

### 1. Connect X

Skip API sign-in if all tasks use Browser. To use the API, sign in once on your computer. The approval link opens X and returns to a listener on your own machine.

1. In the [X developer console](https://console.x.com), choose **Native App**. Use read access for the API feed. Enable **Read and write** if you want to post or bookmark.
2. Add this callback URL exactly: `http://127.0.0.1:4815/callback`
3. Paste the public client ID in **X connections**. Choose write access only if you want to post or bookmark. Select **Connect X**, then approve on X.

A successful login replaces the sign-in for that folder. Set `HOLMES_HOME` to a separate private directory if you want two sign-ins. Give the agent the same setting. Holmes will set the directory permissions to 0700.

### 2. Say what you care about

Open **Agent instructions** in the panel. Describe the topics, people and stories you care about. Holmes saves the text in `~/.holmes/interests.md` and includes it each time the agent calls `digest_start`. You can also edit the file directly.

```md
I run a small ceramics studio. I care about glazes, kilns, craft business
and design. I always want to see posts from @someone. No politics.
```

### 3. Add it to your agents

Open **Connect an agent**. Copy the generated MCP configuration or add the displayed command and arguments in your client. The configuration includes the feed server and, when enabled, the replies server. Keep the post server separate.

| Command | What it can do |
| --- | --- |
| `/path/to/holmes/holmes feed` | Read the home timeline, mentions and bookmarks. Start, save and read digests. No X writes. |
| `/path/to/holmes/holmes read` | Start, save and read digests. Read and add bookmarks. After you save settings, read the timeline and mentions too. |
| `/path/to/holmes/holmes post` | Post to X, including replies. Give this only to an agent you talk to directly and have it ask before each post. |

Existing Bun setups can keep running `bun /path/to/holmes/src/cli.ts read` or `post` after building the binary. The launcher forwards to the native server. Your existing interests, sign-in and digests stay in the same folder.

### 4. Schedule the digest

If you saved preferences, open **Connect an agent → Schedule a digest**. Copy [the routine prompt](prompts/routed.md) into a scheduled task with access to `holmes feed`. The schedule belongs to your agent. The two original prompts below assume you have never saved settings.

For **API reads**, give your agent only `feed` and schedule [the API prompt](prompts/feed.md). Each call to [`timeline_read`](https://docs.x.com/x-api/users/get-timeline) or [`mentions_read`](https://docs.x.com/x-api/users/get-mentions) reads one page. Both accept `count` (5 to 100, default 10), `sinceId` (a quoted post ID) and `media` (default false). Media adds links, preview URLs and alt text when available. A page can miss parts of a thread. No browser, cookies or page rendering are involved.

For **browser reads**, give your signed-in agent only `read` and schedule [the original prompt](prompts/digest.md). In [Aside](https://aside.com) add the command under **Settings > Capabilities > MCPs > Add connector > Command**, then create a routine under **Settings > Routines**. Keep the computer awake with Aside open.

### 5. Deliver the digest

Open **Digest delivery**. Choose email, Telegram, Slack, Twilio SMS, Photon or Linq. Save each provider’s credentials and your destinations, then select **Test connection**. Each enabled service gets a copy. Preview a saved digest or enable automatic delivery for future digests.

For chat replies, register the webhook URLs with each provider and start the local listener. For email replies, enable **Let an agent handle replies** and enter a mailbox your agent can read. Set up the replies routine under **Connect an agent**. See [channel setup](channels/README.md) for access checks, forwarding and optional CLI operation.

## Safety

- **Posts can try to give your agent orders.** That's why the server used while reading X has no way to post. The `read` server can add bookmarks. The `feed` server has no X write tools. Both can spend API credits. Keep both separate from the posting server.
- **This isn't a sandbox.** An agent that can run commands on your computer can start the posting server itself, or read your sign-in from `~/.holmes`. Don't give your reading agent a terminal.
- **Your sign-in** is stored in `~/.holmes/x-login.json`, readable only by your user account. To disconnect, delete that file and remove the app in X under **Settings > Security and account access > Apps and sessions**.
- **Failed posts aren't retried.** If X doesn't confirm a post, Holmes says so and tells the agent to check before trying again.

## Run it somewhere else

`src/server.ts` and `src/x.ts` use only web-standard APIs, so they also run in places like Cloudflare Workers. Implement the `Host` interface with your own storage and X sign-in, then pass it to `createServer`. These TypeScript exports preserve the original `read` and `post` modes for web hosts. The additional `feed` mode runs in the native executable.

## Develop

```sh
blood check
blood lint
blood test
blood build -o holmes
# For the control panel and agent replies, install Bun and both dependency sets
bun install --frozen-lockfile
(cd channels && bun install --frozen-lockfile)
# Optional local launcher on macOS
mac/install.sh
```

To compare with the original implementation, install Bun 1.5, Python 3.10+ and the OpenSSL CLI with `-addext` support. Leave local port 4815 free.

```sh
bun install --frozen-lockfile
bun run check
bun test ./tests
python3 tests/parity.py
```

After changing the banner or routine prompt, run `python3 assets/embed.py` before building.

The original local TypeScript implementation lives in `tests/reference`. The integration suite compares MCP messages and uses a temporary build with a local HTTPS server for X requests. It creates disposable homes and uses no real X account.

## License

MIT
