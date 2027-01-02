# ![Holmes, in pixel art: a feed is scrolled, a post is bookmarked, a post is written and an email is sent](assets/demo.gif)

<sub>An illustration, not a screen recording of the app.</sub>

Use X through your agents. You get a digest instead of a feed, and you post without seeing how it did.

- **Digest.** An agent reads your home timeline and mentions through the X API or your browser, picks up to 10 posts worth your time, and leaves out likes, views and follower counts.
- **Post.** You tell an agent what to post. The API publishes your approved words and returns the link. In a browser, you review the draft and send it yourself.
- **Bookmark.** Ask any agent to save a post, and it lands in your X bookmarks. You can also let each digest bookmark a few posts that match your interests. That's off until you turn it on.
- **Search what you saved.** The Bookmarks page keeps a copy of your bookmarks on your computer. Search as you type, [sort them into folders](#6-search-your-bookmarks) and email yourself the new ones.
- **Message.** Ask an agent to read your DMs, or send one with the exact words and recipient you approve. X is moving DMs to encrypted X Chat, which Holmes can only reach through your browser.
- **Notifications.** The browser covers the whole tab. The API only has mentions, and Holmes says so.

![The Holmes Bookmarks page in a dark theme. Search and folders with counts are on the left. A three-column grid of saved posts shows pictures of pottery, a harbour, mountains and a poster.](assets/bookmarks.webp)

<sub>The Bookmarks page, with invented people, posts and pictures.</sub>

![The Holmes settings page, with Grok Bot, browser or API for the feed and bookmarks, and browser or API for posting and direct messages](assets/settings.webp)

The settings page runs on your computer. Pick browser or API for each task. The feed and bookmarks can also go through Grok Bot.

The standalone server is written in [Blood](https://blood-lang.org/). One native executable runs every mode. The Bookmarks page and the optional [channel adapters](channels/README.md) for email, SMS, iMessage, Slack and Telegram are TypeScript and run on Bun. The agent still chooses the posts and writes the digest.

It's a small [MCP](https://modelcontextprotocol.io) server, so any agent that speaks MCP can use it. [Grok Bot](#use-it-with-grok-bot) is one of them, and you don't need it. By default everything stays in one folder on your computer.

> [!WARNING]
> **Browser mode can get your X account permanently suspended.** [X's developer guidelines](https://github.com/xdevplatform/docs/blob/main/developer-guidelines.mdx) say non-API automation, including browser automation, results in permanent suspension. The API is the route X permits. A browser signed in to X can also post and send messages, even when your agent only has the Holmes read server.

## What it costs

You bring your own developer app and pay X directly. Browser and [Grok Bot](#read-x-through-grok-bot) reads have no X API fee. Grok Bot uses your Grok plan. Both digest modes can fetch your bookmarks. The API feed also requests authors and optionally media. [X lists these rates](https://docs.x.com/x-api/getting-started/pricing) and can change them.

| Action | Price |
| --- | --- |
| Home timeline | $0.005 per post |
| Read your own mentions through your own app | $0.001 each |
| Author returned by an expansion | $0.010 each |
| Media returned by an expansion | $0.005 each |
| Post | $0.015, or $0.20 with a link in it |
| Bookmark a post | $0.005 |
| Read a direct message | $0.010 each |
| Send a direct message | $0.015, plus $0.010 to look up the recipient |
| Read one of your own bookmarks, through an app you own | $0.001 |

The Bookmarks page calls X only when you choose **Check for new bookmarks** (**Check X** the first time) or **Get older bookmarks**. It asks for authors and pictures, so those rates apply too. The first check reads up to 100 bookmarks: $0.10, plus up to $1.00 for authors and $0.005 per picture or video. Later checks start at 20, then read 100 at a time only until one you've already saved turns up. Searching, filing and importing cost nothing. X says it charges once a day for the same item, but doesn't guarantee it.

The [API digest prompt](prompts/feed.md) requests 10 timeline posts, 10 mentions and 20 bookmarks. For an app owner, that comes to $0.08 before authors and media if every result is new. Author expansions can add $0.01 per distinct user, including the authors of bookmarks. Check your developer account for current pricing and set a spending limit before scheduling runs.

## Set it up

Install [Blood 0.0.25](https://github.com/anomalyco/blood/releases/tag/v0.0.25). On Apple Silicon, install the Xcode command line tools. On Linux you need Clang, libcurl and OpenSSL development headers. The native server uses libcurl for HTTPS and the system SHA-256 implementation for sign-in.

```sh
git clone https://github.com/jjeremycai/holmes
cd holmes
blood pkg fetch
blood build -o holmes
# For the control panel, Bookmarks, delivery and agent replies, install Bun and both dependency sets
bun install --frozen-lockfile
(cd channels && bun install --frozen-lockfile)
# Optional local launcher on macOS
mac/install.sh
```

### Choose how Holmes uses X

Open **Holmes** from Applications, or run `./holmes settings` and open [the control panel](http://127.0.0.1:4817/). The Mac launcher uses the executable and dependencies in this checkout. Keep the folder in place. Closing the tab leaves the service running. Reopen Holmes after restarting your Mac. Start the listener and automatic delivery again if needed. To use another port, add it, as in `./holmes settings 4818`. `0` picks a free one.

On a wide window, **Bookmarks** and **Settings** are in the sidebar. On a narrow window or phone they're at the top right.

The feed and bookmarks have a third choice, [Grok Bot](#read-x-through-grok-bot). Posting and direct messages don't.

| Task | Browser | API |
| --- | --- | --- |
| Feed and notifications | Your agent opens Following and the notifications tab. | Holmes requests the timeline and mentions directly. X has no API for follows, likes, reposts or its own notices, so those are missing. |
| Bookmarks | Your agent reads or saves bookmarks. This also skips the API call when starting a digest, as Grok Bot does. | Holmes fetches up to 20 bookmarks at the start of a digest. It can also read or save them on request. |
| Posting | Your agent opens a draft for you to review and submit. | Holmes publishes the exact post or reply you approved. |
| Direct messages | Your agent reads them in X. To send, it fills in the message and you press Send. | Holmes reads and sends unencrypted messages only. |

**Browser.** If any task uses Browser, choose which one your agent uses. Holmes shows its setup steps and names it in the instructions it gives your agent. It doesn't install, start or control any of them.

| Browser | How it reaches X |
| --- | --- |
| [Aside](https://aside.com) (default) | Aside's own browser, signed in to X. |
| [Playwright MCP](https://github.com/microsoft/playwright/tree/main/packages/extension#readme) | Your signed-in Chrome, through Microsoft's Playwright Extension. You choose the tabs and approve each connection. It can still read cookies from the whole profile, and Microsoft says it is not a security boundary. |
| [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp/blob/main/docs/advanced-usage.md#user-data-directory) | A separate Chrome profile signed in only to X. Attaching it to your normal profile would expose every open window. |
| [agent-browser](https://agent-browser.dev/sessions) | A separate profile signed in only to X, in its own copy of Chrome. |
| [Blood Browser](https://github.com/context-dot-dev/blood-browser) (experimental) | It doesn't yet. In our test of version 0.1.14, X never got past its loading screen. Other sites load, so an agent can use it for linked articles while Holmes uses the API. It hasn't had a security audit. |
| Another browser | Any agent that runs local MCP servers and controls a browser signed in to X, such as Browser Use, Claude in Chrome, ChatGPT in Chrome or Grok's built-in browser. |

The separate profiles live in `~/.holmes/browsers`. Delete a profile's folder to remove its X sign-in from this computer.

**Direct messages.** From January 1, 2027, [X upgrades eligible one-to-one chats to encrypted X Chat](https://docs.x.com/xchat/migrate-from-legacy-dms). The older API that Holmes uses still covers past unencrypted messages from the last 30 days and people without X Chat keys. It can't read or send in encrypted chats. Browser is the default for that reason.

**The Bookmarks page** follows the Bookmarks choice. On API, **Check for new bookmarks** reads your newest ones. On Browser or Grok Bot, Holmes never calls the X API from that page, and you can still import a file and search what's there.

**Bookmark matches.** When on, an agent using `read` can bookmark posts during a digest with `bookmark_match`. Holmes allows three in any six hours, across all your agents, and the agent has to quote words from your saved interests. Holmes can't check that the post really fits. The `feed` server never gets this tool.

Choose **Save choices** to apply the settings to the native servers sharing this Holmes folder. They check `~/.holmes/routes.json` on each X tool call. Use the same `HOLMES_HOME` for settings and your agents if you changed it. The settings page checks for a saved login locally. Sign-in starts only when you choose **Connect X**.

For scheduled digests, use `feed` with [the connection-aware prompt](prompts/routed.md). Your agent needs a browser signed in to X for any browser tasks. Holmes returns instructions and links for those tasks. It never switches to the other connection if one fails. Existing routines with hardcoded browser instructions and hosted web adapters run independently.

Until you first save, `feed` uses the API and `read` relies on your agent for the timeline and mentions. Both use the API for bookmarks. The posting server uses the API and offers posts only. Holmes calls the X API for a task only when its choice is exactly API. **Use defaults** selects Browser for the feed and direct messages, API for bookmarks and posting, Aside as the browser, and leaves Bookmark matches off. You still need to save. Settings saved by an older version keep working with those defaults for the new choices.

### 1. Connect X

Skip API sign-in if all tasks use Browser. To use the API, sign in once on your computer. The approval link opens X and returns to a listener on your own machine.

1. In the [X developer console](https://console.x.com), choose **Native App**. Use read access for the API feed. Enable **Read and write** if you want to post or bookmark.
2. Add this callback URL exactly: `http://127.0.0.1:4815/callback`
3. Paste the public client ID under **Connect your X app**. Choose write access only if you want to post or bookmark. Select **Connect X**, then approve on X.

For direct messages through the API, give the app **Read and write and Direct message** permission and choose direct message access too. Without write access, Holmes can read messages but not send them. A sign-in from before this option doesn't cover messages, so sign in again. In a terminal, use `./holmes login YOUR_CLIENT_ID`, with `--read-only` to leave out write access and `--dms` to add messages.

A successful login replaces the sign-in for that folder. Set `HOLMES_HOME` to a separate private directory if you want two sign-ins. Give the agent the same setting. Holmes will set the directory permissions to 0700.

### 2. Say what you care about

Open **Agent instructions** in the panel. Describe the topics, people and stories you care about. Holmes saves the text in `~/.holmes/interests.md` and includes it each time the agent calls `digest_start`. You can also edit the file directly.

```md
I run a small ceramics studio. I care about glazes, kilns, craft business
and design. I always want to see posts from @someone. No politics.
```

### 3. Add it to your agents

**Let your agent do it.** Once Holmes is built, tell a local agent that can run commands:

> Set up Holmes for me. Run `/path/to/holmes/holmes setup` and follow the steps it prints.

`setup` prints the MCP configuration with this install's paths, commands for Claude Code and Codex, and the steps for choosing how Holmes uses X, signing in, saving interests and scheduling. It changes nothing by itself. The agent then uses:

| Command | What it does |
| --- | --- |
| `holmes mcp [MODE]` | Prints the MCP configuration. Defaults to `feed`, or `read` when Bookmark matches is on. |
| `holmes set feed=browser posting=api` | Saves how Holmes uses X. `feed` and `bookmarks` also accept `grok-bot`. Also takes `bookmarks`, `messages`, `saves` and `browser`. |
| `holmes routine` | Prints the digest prompt to schedule. |
| `holmes bookmarks COUNT [CURSOR]` | Prints one page of 1 to 100 bookmarks, as X sends it. Pass the `next_token` from one page as `CURSOR` to get the next. Needs Bookmarks set to API and a sign-in. Each run can cost credits. The Bookmarks page uses it. |

These are commands, not MCP tools, so an agent reading X through Holmes can't use them to change its own access. You still create the X app and approve the sign-in. Use a different agent for setup than the one that reads your feed on a schedule.

**Or do it yourself.** Open **Connect an agent**. Copy the generated MCP configuration or add the displayed command and arguments in your client. The configuration includes the feed server and, when enabled, the replies server. Keep the post server separate.

| Command | What it can do |
| --- | --- |
| `/path/to/holmes/holmes feed` | Read the home timeline, mentions, notifications and bookmarks. Start, save and read digests. No X writes. |
| `/path/to/holmes/holmes read` | Start, save and read digests. Read and add bookmarks. After you save settings, read the timeline, mentions and notifications too, and save matches if you turned that on. |
| `/path/to/holmes/holmes dms` | Read direct messages and nothing else. Give this only to an agent you ask to read them, not to a scheduled routine. |
| `/path/to/holmes/holmes post` | Post to X, including replies. After you save settings, send direct messages too. It cannot read anything. Give this only to an agent you talk to directly and have it ask before each post. |

Existing Bun setups can keep running `bun /path/to/holmes/src/cli.ts read` or `post` after building the binary. The launcher forwards to the native server. Your existing interests, sign-in and digests stay in the same folder.

### Use it with Grok Bot

Skip this if you use another agent. Holmes works the same without Grok Bot.

[Grok Bot already searches and reads public X posts](https://docs.grok.com/grok-bot/computer-and-apps#search-and-read-x), read-only and without your X account. Its optional X plugin signs in as you for your home timeline, bookmarks and DMs, and needs X API credits. So Grok Bot can reach most of X without Holmes. Holmes adds the digest itself: your written interests, a memory of past digests, no like or follower counts, and the same setup in any other agent. Use Grok Bot's own search for public posts, and don't read the same timeline through both.

Grok Bot [starts local MCP servers on its own cloud computer](https://docs.grok.com/grok-bot/mcp#transports), not on yours. It needs its own copy of Holmes there, with separate settings, digests and X sign-in. Paste this to a Bot:

> Install Holmes on your own cloud computer, not on mine. Follow the Grok Bot steps at https://github.com/jjeremycai/holmes#use-it-with-grok-bot, then run /workspace/holmes/holmes setup and follow what it prints. Add only the digest server. Let me sign in to X myself.

The Bot runs these commands on its computer, which is Debian Linux:

```sh
set -e
sudo apt-get update
sudo apt-get install -y ca-certificates clang curl git libcurl4-openssl-dev libssl-dev
case "$(uname -m)" in x86_64) arch=x86_64 ;; *) arch=arm64 ;; esac
mkdir -p /workspace/blood && cd /workspace/blood
base=https://github.com/anomalyco/blood/releases/download/v0.0.25
curl -fsSLO "$base/blood-0.0.25-linux-$arch.tar.gz"
curl -fsSLO "$base/SHA256SUMS.txt"
sha256sum --ignore-missing -c SHA256SUMS.txt
tar xzf "blood-0.0.25-linux-$arch.tar.gz"
git clone https://github.com/jjeremycai/holmes /workspace/holmes
cd /workspace/holmes
/workspace/blood/blood pkg fetch
/workspace/blood/blood build -o holmes
./holmes setup
```

`setup` prints the exact entry for this copy. Add it under **Connect apps > Add a custom connector** with the type **Command**, or let the Bot add it:

| Field | Value |
| --- | --- |
| Name | `holmes-feed` |
| Command | `/usr/bin/env` |
| Arguments | `HOLMES_HOME=/home/YOU/.holmes /workspace/holmes/holmes feed` |

To sign in to X, open the Bot's computer and take control. For the API, open the approval link in that computer's browser, because the callback goes to that computer. To use its browser instead, see below. Then ask the Bot to make a routine from `holmes routine`. Routines run while your own computer is off.

- **Every Bot on your account shares that computer**, including its files, its browser and any command server you add. Separate Bots don't keep reading and posting apart. Sign in with `--read-only`, so X itself refuses posts made with that sign-in, and leave `post` and `dms` out. A browser signed in to X can still post.
- **Bots have a command line**, so the sandbox warning under [Safety](#safety) applies. Your X sign-in is a file they can read.
- **Updates remove installed packages.** Files in `/workspace` and the home folder stay. If Holmes stops starting, run the `apt-get` lines again.
- If you [host Holmes yourself](#run-it-somewhere-else), choose **Remote HTTPS** instead. Enter its URL and an `Authorization` header with your key. Never put Holmes on a public address without a key.

#### Read X through Grok Bot

Choose **Grok Bot** for the feed and bookmarks, in the copy of Holmes on Grok Bot's computer:

```sh
/workspace/holmes/holmes set feed=grok-bot bookmarks=grok-bot
```

Then open that computer, take control and sign in to X yourself. Holmes gives the Bot instructions for each task:

- **Mentions** come from Grok Bot's built-in X search. It sees public posts only and can miss some.
- **Your timeline, bookmarks and the notifications tab** come from the X tab you signed in to. If it's signed out, the Bot is told to stop and say so.
- **The X plugin and the X API** are off limits for these tasks, because both spend your X credits.

It costs no X API credits. It uses your Grok plan. The suspension risk above still applies: X's guidelines list no exception for Grok Bot, and Grok Bot may decline to use X in its browser. Holmes can only instruct a Bot, not control it. We haven't tested this with a real Bot.

Each copy of Holmes has its own settings. Choosing Grok Bot on your computer doesn't set it up there, and your other agents will skip those tasks. If you picked Grok Bot from the list of browsers in an earlier version, that still works, now with the same ban on the plugin and the API.

To search those bookmarks on your own computer, choose Grok Bot for bookmarks there too and [bring them over in a file](#get-bookmarks-from-grok-bot).

### 4. Schedule the digest

If you saved preferences, open **Connect an agent → Schedule a digest**. Copy [the routine prompt](prompts/routed.md) into a scheduled task with access to `holmes feed`, or `holmes read` if Bookmark matches is on. The schedule belongs to your agent: change the times there. Holmes has no scheduler. The two original prompts below assume you have never saved settings.

For **API reads**, give your agent only `feed` and schedule [the API prompt](prompts/feed.md). Each call to [`timeline_read`](https://docs.x.com/x-api/users/get-timeline) or [`mentions_read`](https://docs.x.com/x-api/users/get-mentions) reads one page. Both accept `count` (5 to 100, default 10), `sinceId` (a quoted post ID) and `media` (default false). Media adds links, preview URLs and alt text when available. A page can miss parts of a thread. No browser, cookies or page rendering are involved.

For **browser reads**, give your signed-in agent only `read` and schedule [the original prompt](prompts/digest.md). In [Aside](https://aside.com) add the command under **Settings > Capabilities > MCPs > Add connector > Command**, then create a routine under **Settings > Routines**. Keep the computer awake with Aside open.

### 5. Deliver the digest

Open **Digest delivery**. Choose email, Telegram, Slack, Twilio SMS, Photon or Linq. Save each provider’s credentials and your destinations, then select **Test connection**. Each enabled service gets a copy. Preview a saved digest or enable automatic delivery for future digests.

Holmes can send two emails: the digest, and [your new bookmarks](#6-search-your-bookmarks) when you ask for them. Choose how both go out:

| Send with | You need | Limits |
| --- | --- | --- |
| [Resend](https://resend.com) (default) | A verified domain and an API key | Holmes knows Resend accepted the email, not that it arrived. |
| [Cloudflare Email Sending](https://developers.cloudflare.com/email-service/) | A domain set up for sending, your account ID and an API token that can send | The same. On the Workers Free plan it only sends to addresses verified in your account. |
| [Gmail through your agent](channels/README.md#send-from-gmail-with-an-agent) | An agent connected to your Gmail, such as Grok Bot | Plain text only. The agent sends it, and Holmes knows only what the agent reports. |

For chat replies, register the webhook URLs with each provider and start the local listener. For email replies, enable **Let an agent handle replies** and enter a mailbox your agent can read. Set up the replies routine under **Connect an agent**. See [channel setup](channels/README.md) for access checks, forwarding and optional CLI operation.

### 6. Search your bookmarks

Open **Bookmarks** in the control panel, or select the Holmes wordmark. The page needs Bun and both dependency sets, like the rest of the panel.

- **Add bookmarks.** Choose **Check X** or [import a file](#import-a-file). Once you have some, both are in the **⋯** menu, along with **Get older bookmarks**, which reads 100 more. A check can take most of a minute, and search waits for it.
- **Search.** It's keyword search on your computer. Every word has to match the start of a word in the post, its author or its folders. Accents don't matter. Chinese, Japanese and Thai match anywhere in the text. You can also paste a post's link. Press `/` to jump to the search box.
- **Folders.** Open a post to file it in one or more folders. To delete a folder, select it and open the **⋯** menu. Its bookmarks stay. Folders exist only in Holmes. They don't change your folders on X, and X's folders aren't read.
- **Filter and layout.** **Filter** sets the order, shows only posts with pictures and picks two to four columns. Switch between a grid of cards and a compact index. On a phone, that switch is in **Filter** too.
- **Email.** **Email me new bookmarks**, in the **⋯** menu, sends up to 10 of the posts that checks have found since the last one. You see it before it goes. Imported and older posts don't count as new.

Holmes keeps the text, author, dates, links, folders, and each picture's address, size and description in `~/.holmes/bookmarks/archive.sqlite`, readable only by your user account. Delete the `bookmarks` folder to start over. Removing a bookmark on X doesn't remove it here. X doesn't say when you saved a post, so Holmes keeps X's order and leaves the date out.

Pictures aren't copied. The page loads them from `pbs.twimg.com`, so X can see your IP address when it does. Videos open on X.

#### Get bookmarks from Grok Bot

With Bookmarks set to Grok Bot, the page offers a request to copy in place of **Check X**. Paste it to a Bot, download the file it makes and choose **Import a file**. Holmes can't start the Bot or see its progress, and it can't tell whether the list is complete. It tells you if the file says it isn't. [The same risk and limits](#read-x-through-grok-bot) apply. We've tested importing a sample file, not a Bot making one.

#### Import a file

The file is JSON, under 100 MB: a list of bookmarks, or an object with a `bookmarks` list. Only the ID is required. Importing the same file twice adds nothing. Imported posts never count as new for the bookmarks email, even if a check finds them later.

```json
[
  {
    "id": "1900000000000000001",
    "text": "Iron wash over celadon, cone 6.",
    "authorName": "Mara Lindqvist",
    "authorHandle": "example",
    "postedAt": "2026-12-30T09:00:00Z",
    "archivedAt": "2026-12-31T09:00:00Z",
    "folders": ["Glazes"]
  }
]
```

`tweetId` works in place of `id`. An ID that isn't a number also needs the post's `url`. You can add `authorAvatar`, `originalText` for a translated post, X's `entities.urls`, and up to 20 `images`, each with a `url`, `type`, `width`, `height` and `description`. Only pictures on `pbs.twimg.com` are kept.

If no post has a saved date, list them newest first. Holmes keeps that order and leaves the dates out. New posts go right after the post before them in the file, or on top if none of those before them is here yet. Once X sends a post, X's order replaces the file's. A file with gaps doesn't hide anything from a later API check, which reads on until it reaches a post X has sent before.

## Safety

- **Posts can try to give your agent orders.** That's why the server used while reading X has no way to post. The `read` server can add bookmarks. The `feed` server has no X write tools. Direct messages have their own read-only server, so an agent reading public posts can't see them through Holmes. Both can spend API credits. Keep both separate from the posting server.
- **This isn't a sandbox.** An agent that can run commands on your computer can start the posting server itself, or read your sign-in from `~/.holmes`. Don't give your reading agent a terminal.
- **Your sign-in** is stored in `~/.holmes/x-login.json`, readable only by your user account. To disconnect, delete that file and remove the app in X under **Settings > Security and account access > Apps and sessions**.
- **The email step is separate too.** If an agent sends your digest from Gmail, put that in its own routine, with your Gmail and only the `holmes-mail` server from Holmes. The text still quotes strangers' posts, and Holmes can't control what an agent does with your mailbox. A separate routine lowers that risk and doesn't remove it.
- **Email and chat credentials** go in your system's credential store through Bun, which is Keychain on macOS. They're kept separately for each Holmes folder, and the panel never shows them again. Remove them with **Forget credentials**.
- **Failed posts and messages aren't retried.** If X doesn't confirm one, Holmes says so and tells the agent to check before trying again.

## Run it somewhere else

`src/server.ts` and `src/x.ts` use only web-standard APIs, so they also run in places like Cloudflare Workers. Implement the `Host` interface with your own storage and X sign-in, then pass it to `createServer`. These TypeScript exports preserve the original `read` and `post` modes for web hosts. The `feed` and `dms` modes, direct messages, notifications and Bookmark matches run only in the native executable.

## Develop

[Set it up](#set-it-up) first, including both dependency sets. Then check the native server:

```sh
blood check
blood lint
blood test
blood build -o holmes
```

The other checks need Bun 1.5, Python 3.10+ and the OpenSSL CLI with `-addext` support. Leave local port 4815 free.

```sh
bun run check
bun test ./tests
(cd channels && bun run check && bun test)
python3 tests/parity.py
```

After changing `assets/holmes.webp` or the routine prompt, run `python3 assets/embed.py` before building.

The original local TypeScript implementation lives in `tests/reference`. The integration suite compares MCP messages and uses a temporary build with a local HTTPS server for X requests. It creates disposable homes and uses no real X account.

## License

MIT
