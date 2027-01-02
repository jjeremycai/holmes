# ![Holmes, in pixel art: a feed is scrolled, a post is bookmarked, a post is written and an email is sent](assets/demo.gif)

<sub>An illustration, not a screen recording of the app.</sub>

**You are Holmes. Billy is your proxy to use X:** an agent that reads your feed, writes you a digest, and posts only what you approve. You get a digest instead of a feed, and you post without seeing how it did.

- **Digest.** Billy reads your home timeline and mentions through the X API, a browser, or its own X connection, picks up to 10 posts worth your time, and leaves out likes, views and follower counts.
- **Post.** You tell Billy what to post. The API publishes your approved words and returns the link. In a browser, you review the draft and send it yourself. With Agent, Billy uses its own X posting tool or draft card after you approve the exact words.
- **Bookmark.** Ask Billy to save a post, and it lands in your X bookmarks and on your Holmes Bookmarks page. You can also let each digest bookmark up to 3 posts in 6 hours that match your interests. That's off until you turn it on.
- **Search what you saved.** The Bookmarks page keeps a copy of your bookmarks on your computer. Search as you type, [sort them into folders](#6-search-your-bookmarks) and email yourself the new ones.
- **Message.** Ask Billy to read your DMs, or send one with the exact words and recipient you approve. X is moving DMs to encrypted X Chat, which Holmes reaches through a browser or Billy's own X Chat tools.
- **Notifications.** The browser covers the whole tab. The API only has mentions, and Holmes says so.

![The Holmes Bookmarks page in a dark theme. Search and folders with counts are on the left. A three-column grid of saved posts shows pictures of pottery, a harbour, mountains and a poster.](assets/bookmarks.webp)

<sub>The Bookmarks page, with invented people, posts and pictures.</sub>

![The Holmes settings page, with Browser, API or Agent for the feed, bookmarks, posting and direct messages](assets/settings.webp)

The settings page runs on your computer too. Pick Browser, API or Agent for each task, write your instructions, and read saved digests.

The standalone server is written in [Blood](https://blood-lang.org/). One native executable runs every mode. The Bookmarks page and the optional [channel adapters](channels/README.md) for email, SMS, iMessage, Slack and Telegram are TypeScript and run on Bun. Digests arrive from **Billy** by default.

It's a small [MCP](https://modelcontextprotocol.io) server, so any agent that speaks MCP can be Billy. [Grok Bot](#use-it-with-grok-bot) is one of them, and you don't need it.

**You run Holmes yourself, with your own accounts and keys.** There's no Holmes service to sign up for. By default everything stays in one folder on your computer. The [Cloudflare Workers](#optional-cloudflare-workers) are optional and run in your own account.

> [!WARNING]
> **Browser mode can get your X account permanently suspended.** [X's developer guidelines](https://github.com/xdevplatform/docs/blob/main/developer-guidelines.mdx) say non-API automation, including browser automation, results in permanent suspension. The API is the route X permits. A browser signed in to X can also post and send messages, even when your agent only has the Holmes read server.

## What it costs

With **Agent**, Holmes makes no X API calls of its own. Billy uses whatever X tools it already has. Reading your home timeline or bookmarks through an X plugin can spend your X credits. Grok Bot's built-in search of public posts doesn't. With **Browser**, reads have no X API fee. With **API**, you bring your own developer app and pay X directly. [X lists these rates](https://docs.x.com/x-api/getting-started/pricing) and can change them.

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

You need [Blood 0.0.25](https://github.com/anomalyco/blood/releases/tag/v0.0.25) to build Holmes, and [Bun 1.5](https://bun.com/docs/installation) for the control panel. On a Mac with Apple Silicon, install the Xcode command line tools with `xcode-select --install`, then Blood:

```sh
mkdir -p ~/blood && cd ~/blood
base=https://github.com/anomalyco/blood/releases/download/v0.0.25
curl -fsSLO "$base/blood-0.0.25-macos-arm64.tar.gz"
curl -fsSLO "$base/SHA256SUMS.txt"
shasum -a 256 --ignore-missing -c SHA256SUMS.txt
tar xzf blood-0.0.25-macos-arm64.tar.gz
export PATH="$HOME/blood:$PATH"
cd ~
```

Add the `export` line to `~/.zshrc` to keep `blood` available in new terminals. Blood 0.0.25 has no Intel Mac build. On Linux you need Clang, libcurl and OpenSSL development headers, and the commands are [under Grok Bot](#use-it-with-grok-bot). The native server uses libcurl for HTTPS and the system SHA-256 implementation for sign-in.

Then get Holmes and build it:

```sh
git clone https://github.com/jjeremycai/holmes
cd holmes
blood pkg fetch
blood build -o holmes
# For the control panel, Bookmarks, delivery and agent replies, install both dependency sets
bun install --frozen-lockfile
(cd channels && bun install --frozen-lockfile)
# Optional local launcher on macOS
mac/install.sh
```

### Choose how Holmes uses X

Open **Holmes** from Applications, or run `./holmes settings` and open [the control panel](http://127.0.0.1:4817/). The Mac launcher uses the executable and dependencies in this checkout. Keep the folder in place. Closing the tab leaves the service running. Reopen Holmes after restarting your Mac. Start the listener and automatic delivery again if needed. To use another port, add it, as in `./holmes settings 4818`. `0` picks a free one.

On a wide window, **Bookmarks** and **Settings** are in the sidebar. On a narrow window or phone they're at the top right.

| Task | Browser | API | Agent |
| --- | --- | --- | --- |
| Feed and notifications | Billy opens Following and the notifications tab. | Holmes requests the timeline and mentions directly. Follows, likes, reposts and X notices are missing. | Billy reads your timeline and mentions with its own X tools under Holmes's limits. |
| Bookmarks | Billy reads or saves bookmarks in the browser. | Holmes fetches up to 20 bookmarks for digests, and reads or saves them on request. | Billy reads and saves bookmarks with its own X tools and records saves back to Holmes for the console. |
| Posting | Billy opens a draft for you to review and submit. | Holmes publishes the exact post or reply you approved. | Billy posts or opens a draft card with its own X tools only after you approve the exact words. |
| Direct messages | Billy reads them in X; to send, it fills in the message and you press Send. | Holmes reads and sends unencrypted messages only. | Billy reads and sends messages (including encrypted X Chat) with its own X tools after approval. |

**Two-way sync between console and agent.** Whatever you set in the console—routes, interests, Bookmark matches, read limits and delivery—commands Billy: Holmes re-reads `~/.holmes/routes.json` and `~/.holmes/interests.md` on each tool call, and exposes `settings_read` so Billy can check your current settings at any time. In the other direction, digests saved with `digest_save` and bookmarks saved or reported with `bookmark_match` and `bookmark_record` are stored in `~/.holmes` and appear in the console: digests under **Digests and sync** in Settings, and confirmed bookmarks on the **Bookmarks** page.

**Browser.** If any task uses Browser, choose which one Billy uses. Holmes shows its setup steps and names it in the instructions it returns. It doesn't install, start or control any of them.

| Browser | How it reaches X |
| --- | --- |
| [Aside](https://aside.com) (default) | Aside's own browser, signed in to X. |
| [Playwright MCP](https://github.com/microsoft/playwright/tree/main/packages/extension#readme) | Your signed-in Chrome, through Microsoft's Playwright Extension. You choose the tabs and approve each connection. It can still read cookies from the whole profile, and Microsoft says it is not a security boundary. |
| [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp/blob/main/docs/advanced-usage.md#user-data-directory) | A separate Chrome profile signed in only to X. Attaching it to your normal profile would expose every open window. |
| [agent-browser](https://agent-browser.dev/sessions) | A separate profile signed in only to X, in its own copy of Chrome. |
| [Blood Browser](https://github.com/context-dot-dev/blood-browser) (experimental) | It doesn't yet. In our test of version 0.1.14, X never got past its loading screen. Other sites load, so an agent can use it for linked articles while Holmes uses the API. It hasn't had a security audit. |
| Another browser | Any agent that runs local MCP servers and controls a browser signed in to X, such as Browser Use, Claude in Chrome, ChatGPT in Chrome or Grok's built-in browser. |

The separate profiles live in `~/.holmes/browsers`. Delete a profile's folder to remove its X sign-in from this computer.

**Direct messages.** From January 1, 2027, [X upgrades eligible one-to-one chats to encrypted X Chat](https://docs.x.com/xchat/migrate-from-legacy-dms). The older API that Holmes uses still covers past unencrypted messages from the last 30 days and people without X Chat keys. It can't read or send in encrypted chats. Choose Browser or Agent for X Chat.

**The Bookmarks page** follows the Bookmarks choice. On API, **Check for new bookmarks** reads your newest ones. On Browser or Agent, Holmes never calls the X API from that page. Bookmarks Billy saves and reports still appear there, and you can import a file and search everything.

**Bookmark matches.** When on, an agent using `read` can bookmark posts during a digest with `bookmark_match` (and confirm agent-saved matches with `bookmark_record`). Holmes enforces three in any rolling six hours across all your agents, including agent-reported matches, and requires quoting words from your saved interests. Holmes can't check that the post really fits. The `feed` server never gets bookmark-writing tools.

Choose **Save choices** to apply the settings to the native servers sharing this Holmes folder. They check `~/.holmes/routes.json` on each X tool call. Use the same `HOLMES_HOME` for settings and your agents if you changed it. The settings page checks for a saved login locally. Sign-in starts only when you choose **Connect X**.

For scheduled digests, use `feed` (or `read` when Bookmark matches is on or Bookmarks uses Agent) with [the connection-aware prompt](prompts/routed.md). Holmes returns instructions for Browser and Agent tasks and never switches to another connection if one fails.

Until you first save, `feed` uses the API and `read` relies on your agent for the timeline and mentions. Both use the API for bookmarks. The posting server uses the API and offers posts only. Holmes calls the X API for a task only when its choice is exactly API. **Use defaults** selects Browser for the feed and direct messages, API for bookmarks and posting, Aside as the browser, and leaves Bookmark matches off. You still need to save. Settings saved by an older version keep working with those defaults for the new choices.

### 1. Connect X

Skip API sign-in if all tasks use Browser or Agent. To use the API, sign in once on your computer. The approval link opens X and returns to a listener on your own machine.

1. In the [X developer console](https://console.x.com), choose **Native App**. Use read access for the API feed. Enable **Read and write** if you want to post or bookmark.
2. Add this callback URL exactly: `http://127.0.0.1:4815/callback`
3. Paste the public client ID under **Connect your X app**. Choose write access only if you want to post or bookmark. Select **Connect X**, then approve on X.

For direct messages through the API, give the app **Read and write and Direct message** permission and choose direct message access too. Without write access, Holmes can read messages but not send them. A sign-in from before this option doesn't cover messages, so sign in again. In a terminal, use `./holmes login YOUR_CLIENT_ID`, with `--read-only` to leave out write access and `--dms` to add messages.

A successful login replaces the sign-in for that folder. Set `HOLMES_HOME` to a separate private directory if you want two sign-ins. Give the agent the same setting. Holmes will set the directory permissions to 0700.

### 2. Say what you care about

Open **Agent instructions** in the panel. Describe the topics, people and stories you care about. Holmes saves the text in `~/.holmes/interests.md` and includes it each time Billy calls `digest_start` or `settings_read`. You can also edit the file directly.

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
| `holmes mcp [MODE]` | Prints the MCP configuration. Defaults to `feed`, or `read` when Bookmark matches is on or Bookmarks uses `agent`. |
| `holmes set feed=agent posting=agent` | Saves how Holmes uses X (`browser`, `api` or `agent`). Also takes `bookmarks`, `messages`, `saves` and `browser`. |
| `holmes routine` | Prints the digest prompt to schedule. |
| `holmes bookmarks COUNT [CURSOR]` | Prints one page of 1 to 100 bookmarks, as X sends it. Pass the `next_token` from one page as `CURSOR` to get the next. Needs Bookmarks set to API and a sign-in. Each run can cost credits. The Bookmarks page uses it. |
| `holmes export [FILE]` | Exports portable routes, interests, saved digests and bookmarks as JSON (never credentials). |
| `holmes import [FILE] [--activity-only]` | Imports a sync bundle. `--activity-only` merges digests and bookmarks without changing routes or interests. |

These are commands, not MCP tools, so an agent reading X through Holmes can't use them to change its own access. You still create the X app and approve any sign-in. Use a different agent for setup than the one that reads your feed on a schedule.

**Or do it yourself.** Open **Connect an agent**. Copy the generated MCP configuration or add the displayed command and arguments in your client. The configuration includes the digest server and, when enabled, the replies server. Keep the post server separate.

| Command | What it can do |
| --- | --- |
| `/path/to/holmes/holmes feed` | Read the home timeline, mentions, notifications, bookmarks and console settings (`settings_read`). Start, save and read digests. No X writes or bookmark write-back. |
| `/path/to/holmes/holmes read` | Start, save and read digests. Read and add bookmarks, record agent-saved bookmarks (`bookmark_record`), and read console settings (`settings_read`). After you save settings, read the timeline, mentions and notifications too, and save matches if you turned that on. |
| `/path/to/holmes/holmes dms` | Read direct messages and nothing else. Give this only to an agent you ask to read them, not to a scheduled routine. |
| `/path/to/holmes/holmes post` | Post to X, including replies. After you save settings, send direct messages too. It cannot read anything. Give this only to an agent you talk to directly and have it ask before each post. |

Existing Bun setups can keep running `bun /path/to/holmes/src/cli.ts read` or `post` after building the binary. The launcher forwards to the native server. Your existing interests, sign-in and digests stay in the same folder.

### Use it with Grok Bot

Skip this if you use another agent. Holmes works the same without Grok Bot.

[Grok Bot already searches and reads public X posts](https://docs.grok.com/grok-bot/computer-and-apps#search-and-read-x), read-only and without your X account. Its X connector signs in as you for your home timeline, mentions, bookmarks, posting via a confirmation card, and encrypted X Chat DMs. Reading your timeline or bookmarks through it can spend your X credits. Choose the **Agent** route so Grok Bot uses that X connection while Holmes supplies your interests, remembers past digests, strips engagement counts, enforces bookmark-match limits, and records saved digests and bookmarks for the console. Use Grok Bot's own search for public posts, and don't read the same timeline through two routes.

Grok Bot [starts local MCP servers on its own cloud computer](https://docs.grok.com/grok-bot/mcp#transports), not on yours. It needs its own copy of Holmes there, with its own `~/.holmes` folder. Paste this to a Bot:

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

If Grok Bot's X connector is connected, switch that copy to the **Agent** route so Holmes needs no X sign-in or browser on the Bot's computer:

```sh
./holmes set feed=agent bookmarks=agent posting=agent messages=agent
```

`setup` prints the exact entry for this copy (`holmes-read` when `bookmarks=agent` or `saves=on`, otherwise `holmes-feed`). Add it under **Connect apps > Add a custom connector** with the type **Command**, or let the Bot add it:

| Field | Value |
| --- | --- |
| Name | `holmes-read` |
| Command | `/usr/bin/env` |
| Arguments | `HOLMES_HOME=/home/YOU/.holmes /workspace/holmes/holmes read` |

**Console and folder sync on Grok Bot.** Because Grok Bot's Linux computer does not share `~/.holmes` with your Mac, you have two ways to use the console with it:

- **Run the console on Grok Bot's computer.** Run `/workspace/holmes/holmes settings` there and open `http://127.0.0.1:4817/` in the Bot's browser. It shares the exact `HOLMES_HOME` that Billy's MCP server reads and writes, so route and interest changes apply immediately and saved digests and bookmarks appear live.
- **Sync bundles between your Mac console and Grok Bot.** Under **Digests and sync → Sync with another Holmes folder** on your Mac (or `./holmes export > sync.json`), export your routes and interests and have Billy run `./holmes import` on its computer. To pull Billy's saved digests and bookmarks back into your Mac console, run `./holmes export` on the Bot's computer and import on your Mac with `./holmes import --activity-only` (the default in the console's import box), which merges digests and bookmarks without letting the remote copy alter your local routes or instructions. (Between local Macs where you control both filesystems, you can also point `HOLMES_HOME` at the same private synced folder.)

If you use Holmes's **API** or **Browser** route on Grok Bot instead of **Agent**, open the Bot's computer to sign in: for the API, open the approval link in that computer's browser; for **Browser**, sign in to X there and choose **Grok Bot** as the browser. Then ask the Bot to make a routine from `holmes routine`. Routines run while your own computer is off.

- **Every Bot on your account shares that computer**, including its files, its browser and any command server you add. Separate Bots don't keep reading and posting apart. If you connect X directly to Holmes there, sign in with `--read-only`, so X itself refuses posts made with that sign-in, and leave `post` and `dms` out. A browser signed in to X can still post.
- **Bots have a command line**, so the sandbox warning under [Safety](#safety) applies. Any local X sign-in is a file they can read; the **Agent** route avoids storing `x-login.json` on the Bot's disk.
- **Updates remove installed packages.** Files in `/workspace` and the home folder stay. If Holmes stops starting, run the `apt-get` lines again.
- If you [host Holmes yourself](#run-it-somewhere-else), choose **Remote HTTPS** instead. Enter its URL and an `Authorization` header with your key. Never put Holmes on a public address without a key.

#### Choose how Grok Bot reads X

Each copy of Holmes has its own settings, so choose this in the copy on Grok Bot's computer.

| Choice there | What it uses | What to know |
| --- | --- | --- |
| **Agent** | Grok Bot's own X tools | Reading your home timeline or bookmarks through its X plugin can spend your X credits. Its built-in search of public posts doesn't, but it can't see your timeline or bookmarks. |
| **Browser**, with **Grok Bot** as the browser | The X tab you signed in to on that computer | No X credits. The suspension risk above applies: X's guidelines list no exception for Grok Bot, and it may decline to use X in its browser. |
| **API** | Your own X app | X bills your app. Sign in with `--read-only`. |

With Agent, Holmes tells the Bot to stop and ask before switching to another way. Holmes can only instruct a Bot, not control it. We haven't tested this with a real Bot.

### 4. Schedule the digest

If you saved preferences, open **Connect an agent → Schedule a digest**. Copy [the routine prompt](prompts/routed.md) into a scheduled task with access to `holmes feed`, or `holmes read` if Bookmark matches is on or Bookmarks uses Agent. The schedule belongs to your agent: change the times there. Holmes has no scheduler. The two original prompts below assume you have never saved settings.

For **API reads**, give your agent only `feed` and schedule [the API prompt](prompts/feed.md). Each call to [`timeline_read`](https://docs.x.com/x-api/users/get-timeline) or [`mentions_read`](https://docs.x.com/x-api/users/get-mentions) reads one page. Both accept `count` (5 to 100, default 10), `sinceId` (a quoted post ID) and `media` (default false). Media adds links, preview URLs and alt text when available. A page can miss parts of a thread. No browser, cookies or page rendering are involved.

For **browser reads**, give your signed-in agent only `read` and schedule [the original prompt](prompts/digest.md). In [Aside](https://aside.com) add the command under **Settings > Capabilities > MCPs > Add connector > Command**, then create a routine under **Settings > Routines**. Keep the computer awake with Aside open.

### 5. Deliver the digest

Open **Digest delivery**. Outgoing digests come from **Billy** by default (`Billy <address>` by email and `Billy for Holmes · YYYY-MM-DD HH:MM` in chat and text); change **Sender name** or set `HOLMES_SENDER_NAME` to override it. Choose email, Telegram, Slack, Twilio SMS, Photon or Linq. Save each provider’s credentials and your destinations, then select **Test connection**. Each enabled service gets a copy. Preview a saved digest or enable automatic delivery for future digests.

Holmes can send two emails: the digest, and [your new bookmarks](#6-search-your-bookmarks) when you ask for them. Choose how both go out:

| Send with | You need | Limits |
| --- | --- | --- |
| [Resend](https://resend.com) (default) | A verified domain and an API key | Holmes knows Resend accepted the email, not that it arrived. |
| [Cloudflare Email Worker](#2-email-sending-workersemail) | A domain set up for sending, and the Worker deployed to your account with its secret | The same, for Cloudflare. On the Workers Free plan it only sends to addresses verified in your account. |
| [Cloudflare API](https://developers.cloudflare.com/email-service/) | A domain set up for sending, your account ID and an API token that can send | No Worker to deploy. Otherwise the same as the Worker. |
| [Gmail through your agent](channels/README.md#send-from-gmail-with-an-agent) | An agent connected to your Gmail, such as Grok Bot | Plain text only. The agent sends it, and Holmes knows only what the agent reports. |

For chat replies, register the webhook URLs with each provider and start the local listener. For email replies, enable **Let an agent handle replies** and enter a mailbox your agent can read. Set up the replies routine under **Connect an agent**. See [channel setup](channels/README.md) for access checks, forwarding and optional CLI operation.

### 6. Search your bookmarks

Open **Bookmarks** in the control panel, or select the Holmes wordmark. The page needs Bun and both dependency sets, like the rest of the panel.

- **Add bookmarks.** Choose **Check X** or [import a file](#import-a-file). Once you have some, both are in the **⋯** menu, along with **Get older bookmarks**, which reads 100 more. A check can take most of a minute, and search waits for it.
- **Search.** It's keyword search on your computer. Every word has to match the start of a word in the post, its author, its folders or the interest it matched. Accents don't matter. Chinese, Japanese and Thai match anywhere in the text. You can also paste a post's link. Press `/` to jump to the search box.
- **Folders.** Open a post to file it in one or more folders. To delete a folder, select it and open the **⋯** menu. Its bookmarks stay. Folders exist only in Holmes. They don't change your folders on X, and X's folders aren't read.
- **Filter and layout.** **Filter** sets the order, shows only posts with pictures and picks two to four columns. Switch between a grid of cards and a compact index. On a phone, that switch is in **Filter** too.
- **Email.** **Email me new bookmarks**, in the **⋯** menu, sends up to 10 of the posts that checks have found since the last one. You see it before it goes. Imported and older posts don't count as new.

Holmes keeps the text, author, dates, links, folders, and each picture's address, size and description in `~/.holmes/bookmarks/archive.sqlite`, readable only by your user account. Delete the `bookmarks` folder to start over. Removing a bookmark on X doesn't remove it here. X doesn't say when you saved a post, so Holmes keeps X's order and leaves the date out.

Pictures aren't copied. The page loads them from `pbs.twimg.com`, so X can see your IP address when it does. Videos open on X.

#### Get bookmarks from your agent

With Bookmarks set to Agent, the page offers a request to copy in place of **Check X**. Paste it to Grok Bot or another agent that can reach X, download the file it makes and choose **Import a file**. The agent has to say first whether it will use an X plugin, which can spend your X credits, or a browser, which carries the suspension risk. Holmes can't start the agent or see its progress, and it can't tell whether the list is complete. It tells you if the file says it isn't. We've tested importing a sample file, not an agent making one.

#### What else appears here

Bookmarks that Billy saves for you show up by themselves, along with any from a [folder sync](#use-it-with-grok-bot) or your [hosted library](#1-bookmarks-library-workersbookmarks). Each post appears once. If Billy matched it to one of your interests, opening the post shows which. Posts that Billy was asked to save but hasn't confirmed stay under **Digests and sync** in Settings.

Posts from **Check X** or a file, and your folders, reach the hosted library once you [upload them](#what-is-sent-and-when). A folder sync doesn't include them. Agents don't see them through `bookmarks_read` unless **Sync now** has brought the library's newest 500 back into the record they read.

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

## Optional Cloudflare Workers

Everything in Holmes works locally without deploying anything. Two small Workers in [`workers/`](workers/) add a hosted private bookmarks page and Resend-free digest email on your own Cloudflare account:

### 1. Bookmarks library (`workers/bookmarks`)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/jjeremycai/holmes/tree/main/workers/bookmarks)

Your Bookmarks page, online and private: the same sidebar, search, folders, cards and post view, on your own Cloudflare account. It can hold everything in your local archive and keep several computers the same.

It leaves out what needs your computer (Check X, importing, email, Settings) and adds **Lock**, **Remove from library** and an **Only interest matches** filter.

#### Deploy it

You need a Cloudflare account and a GitHub or GitLab account.

1. In Holmes, open **Settings → Digests and sync → Hosted bookmarks library (Cloudflare)** and choose **Generate key**. Keep the copied key somewhere safe. `openssl rand -hex 32` works too.
2. Press the **Deploy to Cloudflare** button above. Sign in, and connect the GitHub or GitLab account where Cloudflare should put your copy of the code.
3. Keep the suggested names or choose your own. Cloudflare creates the D1 database for you.
4. Paste your key as `HOLMES_LIBRARY_KEY`, replacing any example text. The Worker refuses to run with the example.
5. Leave the build and deploy commands as they are. The deploy command, `npm run deploy`, sets up the database and then publishes the Worker. Choose to create and deploy.
6. Open the `workers.dev` address it gives you and unlock it with the key. It is empty until Holmes sends something.
7. Back in Holmes, enter that address and the key, then choose **Save library** and **Test connection**.

Or from a clone: `cd workers/bookmarks && npm install`, create a database with `npx wrangler d1 create holmes-bookmarks`, put its ID in `wrangler.jsonc`, run `npm run deploy`, then `npx wrangler secret put HOLMES_LIBRARY_KEY`.

#### What is sent, and when

- **Bookmarks Billy saves** go to the library as they are saved, while **Send new bookmarks automatically** is on. **Sync now** also sends the ones Billy recorded earlier.
- **Everything else**, meaning posts from Check X, imported files and your folders, stays on your computer until you choose **Upload bookmarks…** and confirm. Holmes first checks what the library already has, then tells you how many bookmarks will go and where. Updating Holmes never starts this.
- **After that upload**, new bookmarks and folder changes follow a few seconds after they happen, or only with **Sync now** if automatic sending is off. The Bookmarks page says so under its **⋯** menu. **Stop sending** ends it, and leaves what is already online.
- **Sync now** also brings in what changed online or on your other computers, with no limit on how many. An interrupted sync goes on from where it stopped.

Pictures aren't copied. The library keeps their addresses on X and your browser loads them from there, as the local page does.

When two sides disagree:

- Folder changes from both sides are combined. A folder deleted on one side goes from the other, unless posts were added to it there since.
- If a post itself differs, changes this computer hasn't sent yet win. Otherwise the library's copy does. Blanks are always filled from the other side.
- **Remove from library** takes a post offline only. Your computer keeps its copy and won't send it again. If Billy saves that post again, it comes back.
- If you point Holmes at another library, or the library's database is replaced, nothing is sent until you agree again.

#### Update one you already have

Your bookmarks stay. The update adds columns and tables and fills them in from what is there.

- **Deployed with the button:** your repository is a separate copy, so it doesn't get updates by itself. Copy `src/`, `migrations/`, `package.json` and `tsconfig.json` from [`workers/bookmarks`](workers/bookmarks) over yours. Keep your own `wrangler.jsonc`, since it holds your Worker's name and database ID, and add the `workers_dev`, `preview_urls`, `redact_query_string` and `ratelimits` settings from ours. Leave `workers_dev` out if you turned that address off. Commit, and Cloudflare deploys it.
- **Deployed from a clone:** save your `database_id`, pull, put it back in `wrangler.jsonc`, then run `npm install && npm run deploy` in `workers/bookmarks`.

Update the Worker before or after Holmes, in either order. Older versions of Holmes keep working with the new Worker. A newer Holmes with an older Worker syncs only what Billy saves, and tells you to update.

#### What it costs

It fits the **Workers Free** plan: 100,000 requests, 5 million D1 rows read and 100,000 rows written a day, and 500 MB for one database. Measured locally with 10,000 short posts:

| | Rows read | Rows written |
| --- | --- | --- |
| Upload all 10,000 | 135,000 | 74,000 |
| Add one post | about 10 | about 7 |
| Open the page | about 450, or 37,000 after a change | 0 or 1 |
| Search | 500 to 60,000, more for common words and for Chinese, Japanese or Thai | 0 |

More than about 13,000 posts may not fit in one day's free writes. If the limit stops an upload, choose **Sync now** after 00:00 UTC and it goes on. On the paid plan ($5 a month) the first 50 million writes a month are included.

#### Privacy

- Nothing answers without `HOLMES_LIBRARY_KEY`, and the Worker won't start with a missing, short or example key. Your browser stays unlocked for 30 days in a cookie that scripts can't read. Changing the key ends every session.
- Sign-in allows about 10 tries a minute from one address. Your key's length is the real protection, so use a generated one.
- The page runs only its own script, loads pictures only from X, and asks search engines to stay away. Cloudflare preview addresses are off, and searches are kept out of the logs.
- You can put Cloudflare Access in front of it too. Holmes would then need to be let through, because it signs in with the key alone.
- To set the address and key outside the panel, use `HOLMES_LIBRARY_URL` and `HOLMES_LIBRARY_KEY`.

### 2. Email sending (`workers/email`)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/jjeremycai/holmes/tree/main/workers/email)

Sends digest emails through Cloudflare Email Service's native `send_email` Worker binding (`EMAIL`) instead of Resend, keeping `Billy <address>` as the default sender, `Holmes · YYYY-MM-DD` subjects, `Reply-To`, local SQLite delivery records and no-auto-resend rules.

- **Setup & privacy.** Your sending domain must use Cloudflare DNS and have Email Sending enabled (**Compute → Email Service → Email Sending → Onboard Domain**, or `npx wrangler email sending enable yourdomain.com`). Generate a key with `openssl rand -hex 32` and paste it as `HOLMES_EMAIL_KEY` during deploy, replacing the example text. Nothing answers without it, and the Worker refuses a missing, short or example key.
- **What it costs.** On **Workers Free**, Cloudflare Email Sending is free to [verified destination addresses](https://developers.cloudflare.com/email-service/platform/pricing/) on your Cloudflare account (ideal when sending digests to yourself). On **Workers Paid** ($5/month), 3,000 outbound emails/month to any address are included ($0.35 per 1,000 after), and verified-destination sends do not count against the quota.
- **Point Holmes at it.** In **Digest delivery → Email**, choose **Cloudflare Email Worker** under **Send with**, enter your Worker URL, `Sender email` (`digest@yourdomain.com`) and `Email Worker secret` (`HOLMES_EMAIL_KEY`), click **Save credentials**, then **Save delivery** and **Test connection**. For CLI/environment deployments (`HOLMES_CHANNELS=email`), set `HOLMES_EMAIL_WORKER_URL`, `HOLMES_EMAIL_WORKER_KEY`, `HOLMES_EMAIL_FROM` and `HOLMES_EMAIL_TO`.

Or from a clone: run `npm install` and `npm run deploy` in `workers/email`, then `npx wrangler secret put HOLMES_EMAIL_KEY`.

**If you deployed with the example key, replace it now.** That text is public, so anyone who found your Worker could send email from your domain. Run `npx wrangler secret put HOLMES_EMAIL_KEY --name holmes-email` with a new key, using your Worker's name, or change it in Cloudflare under the Worker's **Settings → Variables and Secrets**. Save the same key in Holmes as **Email Worker secret**. Then update the Worker. A key you generated keeps working.

**Limit what a leaked key could do.** The Worker sends to one address at a time and about 10 emails a minute. To allow only your own addresses, add `ALLOWED_TO` and `ALLOWED_FROM` the same way, with `npx wrangler secret put ALLOWED_TO`. Each takes one address, or several separated by commas.

**Update one you already have.** Deployed with the button: copy `src/`, `package.json` and `tsconfig.json` from [`workers/email`](workers/email) over your copy, and delete its lockfile if it has one. Keep your Worker's `name` in `wrangler.jsonc` and take the other settings from ours. Commit, and Cloudflare deploys it. From a clone: pull, then run `npm install && npm run deploy` in `workers/email`. If you set `ALLOWED_TO` or `ALLOWED_FROM` in the dashboard, check they're still there afterwards.

To try either Worker on your computer without deploying, run `npm install` in its folder, copy `.dev.vars.example` to `.dev.vars`, put a generated key in it and run `npm run dev`. Emails are only printed, not sent.

## Safety

- **Posts can try to give Billy orders.** That's why the server used while reading X has no way to post or send DMs, and why settings changes are CLI and console commands, never MCP tools. The `read` server can add or record bookmarks; `bookmark_record` and `digest_save` record items locally and cannot change routes or interests. The `feed` server has no X write tools. Direct messages have their own read-only server, so an agent reading public posts can't see them through Holmes. Keep reading servers separate from the posting server.
- **This isn't a sandbox.** An agent that can run commands on your computer can start the posting server itself, or read your sign-in from `~/.holmes`. Don't give your reading agent a terminal on the machine holding your credentials.
- **Your sign-in** is stored in `~/.holmes/x-login.json`, readable only by your user account. To disconnect, delete that file and remove the app in X under **Settings > Security and account access > Apps and sessions**.
- **The email step is separate too.** If an agent sends your digest from Gmail, put that in its own routine, with your Gmail and only the `holmes-mail` server from Holmes. The text still quotes strangers' posts, and Holmes can't control what an agent does with your mailbox. A separate routine lowers that risk and doesn't remove it.
- **Email and chat credentials** go in your system's credential store through Bun, which is Keychain on macOS. They're kept separately for each Holmes folder, and the panel never shows them again. Remove them with **Forget credentials**.
- **Failed posts and messages aren't retried.** If X doesn't confirm one, Holmes says so and tells Billy to check before trying again.

## Run it somewhere else

`src/server.ts` and `src/x.ts` use only web-standard APIs, so they also run in places like Cloudflare Workers. Implement the `Host` interface with your own storage and X sign-in, then pass it to `createServer`. These TypeScript exports preserve the original `read` and `post` modes for web hosts. The `feed` and `dms` modes, direct messages, notifications, the Agent route and Bookmark matches run in the native executable.

## Develop

[Set it up](#set-it-up) first, including both dependency sets. Then check the native server:

```sh
blood check
blood lint
blood test
blood build -o holmes
```

The other checks need Bun 1.5, Python 3.10+ (newer than the one Apple includes) and the OpenSSL CLI with `-addext` support. Leave local port 4815 free.

```sh
bun run check
bun test ./tests
(cd channels && bun run check && bun test)
python3 tests/parity.py
```

After changing `assets/holmes.webp`, `assets/bookmarks.html`, `src/frame.blood` or the routine prompt, run `python3 assets/embed.py` before building. Both Bookmarks pages, the local one and the Worker's, come from `assets/bookmarks.html`. A test fails when a generated file is out of date.

The original local TypeScript implementation lives in `tests/reference`. The integration suite compares MCP messages and uses a temporary build with a local HTTPS server for X requests. It creates disposable homes and uses no real X account.

## License

MIT
