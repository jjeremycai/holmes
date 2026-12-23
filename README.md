# Holmes

Use X through your agents. You get a digest instead of a feed, and you post without seeing how it did.

- **Digest.** An agent with a browser reads your Following feed, picks up to 10 posts worth your time, and leaves out likes, views and follower counts.
- **Post.** You tell an agent what to post. It posts your words and gives you the link, with no numbers.
- **Bookmark.** Ask any agent to save a post, and it lands in your X bookmarks.

Holmes is early. The tests pass, but it hasn't had weeks of real use yet.

It's a small [MCP](https://modelcontextprotocol.io) server, so any agent that speaks MCP can use it. By default everything stays in one folder on your computer.

> [!WARNING]
> **X can suspend your account for this.** [X's automation rules](https://help.x.com/en/rules-and-policies/x-automation) forbid scripting its website, and an agent reading your feed in a browser may count. Posting and bookmarking use X's official API and don't carry that risk. Reading does, so decide whether your account is worth it.

## What it costs

You bring your own X developer app and pay X directly. Reading your feed through a browser agent costs nothing in X fees. In December 2026 X charged:

| Action | Price |
| --- | --- |
| Post | $0.015, or $0.20 with a link in it |
| Bookmark a post | $0.005 |
| Read one of your own bookmarks, through an app you own | $0.001 |

Each digest reads your 20 newest bookmarks to learn your taste, which is at most 2 cents. [Check X's current prices](https://docs.x.com/x-api/getting-started/pricing) before you start.

## Set it up

You need [Bun](https://bun.sh) 1.5 or newer.

```sh
git clone https://github.com/jjeremycai/holmes
cd holmes
bun install
```

### 1. Connect X

You can skip this if you only want digests.

1. In the [X developer console](https://console.x.com), create an app with **Read and write** permission and the type **Native App**.
2. Add this callback URL exactly: `http://127.0.0.1:4815/callback`
3. Copy the app's **OAuth 2.0 Client ID** and run:

```sh
bun src/cli.ts login YOUR_CLIENT_ID
```

### 2. Say what you care about

Write it in plain words in `~/.holmes/interests.md`:

```md
I run a small ceramics studio. I care about glazes, kilns, craft business
and design. I always want to see posts from @someone. No politics.
```

### 3. Add it to your agents

Holmes runs as two separate servers:

| Command | What it can do |
| --- | --- |
| `bun /path/to/holmes/src/cli.ts read` | Save and read digests, read your bookmarks, and bookmark posts |
| `bun /path/to/holmes/src/cli.ts post` | Post to X, and nothing else |

Give the agent that reads X only `read`. Give `post` to an agent you talk to directly, and have it ask before each post. If an app can't find `bun`, use the full path that `which bun` prints.

### 4. Schedule the digest

In an agent that can use a browser where you're signed in to X, schedule [the digest prompt](prompts/digest.md) once or twice a day.

In [Aside](https://aside.com), for example: add the `read` command under **Settings > Capabilities > MCPs > Add connector > Command**, then create a routine under **Settings > Routines** with the prompt. Your computer has to be awake with Aside open.

## Safety

- **Posts can try to give your agent orders.** That's why the server used while reading X has no way to post. It can bookmark, so the worst a hostile post can do through it is save something or write a bad digest.
- **This isn't a sandbox.** An agent that can run commands on your computer can start the posting server itself, or read your sign-in from `~/.holmes`. Don't give your reading agent a terminal.
- **Your sign-in** is stored in `~/.holmes/x-login.json`, readable only by your user account. To disconnect, delete that file and remove the app in X under **Settings > Security and account access > Apps and sessions**.
- **Failed posts aren't retried.** If X doesn't confirm a post, Holmes says so and tells the agent to check before trying again.

## Run it somewhere else

`src/server.ts` and `src/x.ts` use only web-standard APIs, so they also run in places like Cloudflare Workers. Implement the `Host` interface with your own storage and X sign-in, then pass it to `createServer`. `src/local.ts` is the version that uses your computer.

## Develop

```sh
bun test
bun run check
```

The tests use a stand-in for X and never reach your account.

## License

MIT
