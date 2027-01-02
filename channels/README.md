# Holmes channels

Send the newest saved digest by email, Telegram, Slack, Twilio SMS, Photon or Linq. You are Holmes, and deliveries arrive from **Billy** by default: emails send as `Billy <address>` (keeping the `Holmes · YYYY-MM-DD` subject line so reply matching stays intact), chat and text digests open with `Billy for Holmes · YYYY-MM-DD HH:MM`, and the Chat SDK bot persona defaults to `Billy`. Override the name in **Digest delivery → Sender name** or with `HOLMES_SENDER_NAME`.

In chat, reply to ask for the latest digest, pause delivery or leave a note. The adapters are TypeScript and run in a separate Bun process. They send when you run the command or turn on automatic delivery in settings. The digest itself runs on Billy's schedule. They read saved files and have no X tools.

The control panel's Bookmarks page runs here too. It keeps its archive in `$HOLMES_HOME/bookmarks/archive.sqlite` and reads X through the `holmes bookmarks` command, so this process never sees your X sign-in. That command refuses unless Bookmarks is set to API. On every choice, it also copies in confirmed bookmarks from `$HOLMES_HOME/bookmarks.json`, where agents, folder sync and the hosted library record them. Those and imported files never count as new for the bookmarks email. `src/library.ts` keeps the archive and the [hosted library](../README.md#what-is-sent-and-when) the same. It sends nothing until you have confirmed an upload in Settings. [Using it](../README.md#6-search-your-bookmarks) is covered in the main README.

Holmes uses the MIT-licensed [Vercel Chat SDK](https://github.com/vercel/chat) with its [Telegram](https://chat-sdk.dev/adapters/official/telegram), [Slack](https://chat-sdk.dev/adapters/official/slack) and [Twilio](https://chat-sdk.dev/adapters/official/twilio) packages. Vercel hosting is optional. This service needs a persistent local filesystem.

## Set up delivery in Holmes

1. Open **Digest delivery** in Holmes. Leave **Sender name** blank for `Billy` or enter your own name, then enable a provider and enter one destination. Each enabled service gets its own copy. Pick a single phone provider if you want one text per digest.
2. Choose **Save credentials** for each provider, then **Save delivery**. The worker uses [Bun’s credential store](https://bun.com/docs/runtime/secrets), backed by Keychain on macOS, scoped to the Holmes folder. Only field presence comes back to the panel. Blank credential fields keep existing values. **Forget credentials** removes that provider’s saved entries after confirmation. A separate environment variable can still supply a value.
3. Choose **Test connection**. These checks send no messages. They check the Resend domain list, the Email Worker, Cloudflare sending limits, Telegram private chat, Slack bot identity, Twilio number, Photon users or Linq lines. A restricted Resend key may only confirm recognition. The Cloudflare API check doesn't show whether your domain is set up or whether the token may send. Tests cannot prove delivery or incoming webhook reachability.
4. Choose **Preview latest** to review a digest and its recipients before sending. **Start automatic delivery** requires confirmation and watches for a newer completed digest every 15 seconds. It does not generate the digest. Billy does that on its schedule. Delivery attempts and replies appear under **Inbox, agent drafts and delivery history**.
5. For chat replies, expand **Webhook addresses and listener port**. Enter the public HTTPS base URL of a proxy you manage. Forward only the listed paths to the local port and register them with the providers. For Twilio, use the exact generated address. Start, stop or restart the listener in the panel. Keep the settings port private.

Closing the browser tab leaves Holmes running. Changing saved destinations or credentials stops the managed listener and automatic delivery. Start them again after changes or restarting Holmes. Existing hosted routines run independently.

## Choose how email is sent

Pick one under **Digest delivery → Email → Send with**. Both the digest and the new-bookmarks email use it. Settings saved before this choice existed use Resend.

| | Resend | Cloudflare Email Worker | Cloudflare API | Gmail through your agent |
| --- | --- | --- | --- | --- |
| You need | A verified domain and an API key | A domain on Cloudflare DNS set up under **Email Service > Email Sending**, and [the Worker](../README.md#2-email-sending-workersemail) with its URL and secret | The same domain setup, your account ID and an API token with the Email Sending Edit permission | An agent connected to your Gmail, such as Grok Bot |
| Format | HTML and plain text | HTML and plain text | HTML and plain text | Plain text |
| Who sends | Holmes | Your Worker, when Holmes asks | Holmes | The agent |
| Holmes knows | The provider accepted it | The provider accepted it | The provider accepted it | Only what the agent reports |

The emails load post pictures from X when you open them. Your mail app may block or proxy those.

**Cloudflare.** The two choices are separate, and Holmes never uses one in place of the other. With **Cloudflare Email Worker**, this computer holds only the Worker's secret, and the Worker can limit senders and recipients. An email over about 500 KB goes to the Worker as text, and the Worker makes simple HTML from it. With **Cloudflare API**, Holmes calls the [REST API](https://developers.cloudflare.com/email-service/api/send-emails/rest-api/) from your computer with your token. On the Workers Free plan both only send to addresses verified in your account.

Neither has an idempotency key. Holmes records each email before sending and never repeats one with an unclear result, so a timeout can mean a missing email but not a second copy. After an unclear bookmarks email, those posts are included again the next time new ones arrive and you choose to send. If Cloudflare clearly refuses, the panel says why and you can send again. Resend requests carry an idempotency key as well.

### Send from Gmail with an agent

Holmes has no access to Gmail. It writes the email, and your agent sends it.

1. Choose **Gmail through your agent**, enter your address and save. Do this in the copy of Holmes the agent uses. Grok Bot runs [its own copy](../README.md#use-it-with-grok-bot) on its own computer, so open the panel there, and install Bun and both dependency sets there first.
2. Connect Gmail to the agent. In Grok Bot, that's the Gmail app.
3. Add the `holmes-mail` server shown in the panel under **Connect an agent → Send email from Gmail with an agent**.
4. Put the prompt shown there in its own routine, scheduled after the digest. Running a routine to test it sends a real email.

`holmes-mail` has two tools. `email_next` takes no arguments. It returns the newest digest, or a bookmarks email you approved on the Bookmarks page, with the one address you saved. Each is handed out once. `email_report` records what the agent says happened. If the agent reports that an email definitely wasn't sent, Holmes offers it again, three times at most. The server can't connect to anything and has no access to credentials or X.

Know the limits before you turn this on:

- **Holmes can't check the mailbox.** Delivery history says "sent, as reported by your agent". If the agent doesn't report, it says "not confirmed".
- **Holmes can't enforce the address.** It names one recipient, but the agent's Gmail connection can write to anyone and read your mail. A post quoted in the digest could try to misuse that. A separate routine lowers the risk and doesn't remove it. In Grok Bot, every Bot shares one computer, so separate Bots aren't a security boundary.
- **Approvals can hold it up.** Grok Bot may ask before sending. An approval raised by a routine expires after 30 minutes.

## Agent replies

Enable **Let an agent handle replies** and save. Under **Connect an agent**, copy the generated stdio configuration. Add the replies server to a separate routine, give it the reply prompt and a schedule, and verify `reply_list` works. The agent sees existing and future private notes. Turning access off blocks new tool calls. The server provides no sending or publishing tool.

For email, enter a mailbox the agent can read. New digests sent through Resend or either Cloudflare choice use that address as Reply-To. Gmail through your agent doesn't. The agent uses its own mailbox connection to check the original thread and sender authentication before calling `email_reply_save`. Holmes matches the configured sender, inbox and reply subject and deduplicates by message ID. It relies on the agent for mailbox verification. There is no automatic mailbox polling by Holmes. Chat commands stay local. Email replies are notes, including messages that look like commands. The agent can call `reply_resolve` once per pending note to save a local result or draft.

## Optional CLI setup

Alternatively, set `HOLMES_CHANNELS` in the sender environment. This overrides the entire file, including recipients. Set the corresponding destination variables from the table below, and optionally `HOLMES_SENDER_NAME` (defaults to `Billy`). When using the panel, omit `HOLMES_CHANNELS`. The standalone sender can use credentials saved in the panel.

## Preview

From the repository root, run

```sh
cd channels
bun install --frozen-lockfile
# Skip this line if you chose destinations in the UI
export HOLMES_CHANNELS=email,linq
bun src/cli.ts preview
```

Preview needs no credentials. It prints the formatted digest locally. Keep that output private. Select only the channels you intend to use.

By default the service reads `$HOLMES_HOME/digests` or `~/.holmes/digests`. It recognizes `YYYY-MM-DD-HHMMSS.md`. To use a folder of existing Aside reader copies, set `HOLMES_DIGEST_DIR` to that folder. It recognizes `YYYY-MM-DD HH.MM.SS Holmes morning.txt` and the corresponding evening files. The latest timestamp wins. Only the reading copy goes out. A trailing fenced JSON archive is excluded.

## Connect one destination per provider

For environment-only deployments use these settings. Keep them out of Git and command arguments. Use the same settings for the sender and webhook listener. Only enable channels whose recipients have agreed to receive the digests.

| Channel | Required settings | Setup |
| --- | --- | --- |
| Email (Resend) | `RESEND_API_KEY`, `HOLMES_EMAIL_FROM`, `HOLMES_EMAIL_TO` | Default email provider. Use a verified sender and one recipient. When `HOLMES_EMAIL_FROM` is a bare address, Holmes sends from `Billy <address>` (or `$HOLMES_SENDER_NAME <address>`); an explicit `Name <address>` is kept as given. Subject is `Holmes · YYYY-MM-DD` through [Resend](https://resend.com/docs/api-reference/emails/send-email). |
| Email (Cloudflare Worker) | `HOLMES_EMAIL_WORKER_URL`, `HOLMES_EMAIL_WORKER_KEY`, `HOLMES_EMAIL_FROM`, `HOLMES_EMAIL_TO` | Deploy [`workers/email`](../workers/email) to your Cloudflare account and onboard your sending domain in Cloudflare Email Sending. Uses the same `Billy <address>` sender, `Holmes · YYYY-MM-DD` subject, `HOLMES_REPLY_TO` header and one-attempt delivery ledger as Resend. Free to verified destination addresses on Workers Free. |
| Email (Cloudflare API) | `HOLMES_EMAIL_PROVIDER=cloudflare-api`, `HOLMES_CLOUDFLARE_ACCOUNT_ID`, `HOLMES_CLOUDFLARE_API_TOKEN`, `HOLMES_EMAIL_FROM`, `HOLMES_EMAIL_TO` | Sends from this computer with no Worker. Same sender, subject, Reply-To and one-attempt rules. |
| Email (Gmail) | `HOLMES_EMAIL_PROVIDER=gmail`, `HOLMES_EMAIL_TO` | Needs [an agent that sends it](#send-from-gmail-with-an-agent). |
| Telegram | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET_TOKEN`, `HOLMES_TELEGRAM_CHAT_ID` | Name your bot `Billy` in BotFather if you want the chat profile to match. Start a private chat, use the positive numeric recipient ID, and register `/webhooks/telegram` with the same secret token. |
| Slack | `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`, `HOLMES_SLACK_CHANNEL_ID`, `HOLMES_SLACK_USER_ID` | Name your Slack bot `Billy` in your app settings, use a DM or dedicated private channel, and subscribe to message events at `/webhooks/slack`. Only the specified user in that conversation can issue commands. |
| Twilio SMS (`sms`) | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER`, `HOLMES_SMS_TO`, `TWILIO_WEBHOOK_URL` | Use two phone numbers in E.164 format. Set the Twilio number's incoming message webhook to POST to the exact public HTTPS URL ending in `/webhooks/sms`. Messages start with `Billy for Holmes · ...`. |
| [Photon](https://photon.codes/docs/beta/integrations/chat-sdk) (`photon`) | `PHOTON_PROJECT_ID`, `PHOTON_AGENT_USER_ID`, `PHOTON_API_KEY`, `PHOTON_WEBHOOK_SECRET`, `HOLMES_PHOTON_USER_ID` | Connect a sending Agent User (named `Billy` if desired) in a Photon Beta project. Enter the recipient’s `pho_usr_…` ID and subscribe to `message.received` at `/webhooks/photon`. |
| [Linq](https://docs.linqapp.com/channel/imessage/guides/integrations/chat-sdk/) (`linq`) | `LINQ_API_KEY`, `LINQ_WEBHOOK_SECRET`, `HOLMES_LINQ_TO` | Activate a sending line, enter the recipient’s phone number with + and country code, and subscribe to `message.received` at `/webhooks/linq`. Messages start with `Billy for Holmes · ...`. |

For example, to receive a digest through Linq, enable Linq in the panel and save your number. Supply `LINQ_API_KEY` and `LINQ_WEBHOOK_SECRET` to both processes. Leave `HOLMES_CHANNELS` unset. Register an HTTPS endpoint such as `https://hooks.example.org/webhooks/linq` and forward that path to the listener below. Keep port 4817, the settings panel, private.

## Receive replies

If you manage the listener outside the panel, run `bun src/cli.ts serve`. It listens on 127.0.0.1 port 4816. To change the port set `HOLMES_CHANNEL_PORT`. Forward only the enabled webhook paths through an HTTPS reverse proxy. Preserve the original request body and signature headers. Keep the listener running so replies can reach it.

| Message | Result |
| --- | --- |
| LATEST | Read the newest digest on demand. |
| MORE | Read the next Twilio, Photon or Linq part. Long Telegram and Slack digests are split automatically. |
| PAUSE or RESUME | Suspend or resume scheduled sends to this destination. LATEST still works. |
| HELP | List the commands. |
| Other text | Save a private note in the local inbox, associated with the last digest sent to this destination when available. No automated response or changes to X. |

Use plain text in chat. Photon and Linq require a signed event from the configured recipient in a direct conversation. Telegram also accepts commands like `/latest`. Twilio handles carrier opt-out keywords. One SMS part can incur charges for multiple carrier segments. Twilio, Photon and Linq send only the first part until the recipient asks for more.

## Send a digest

`bun src/cli.ts send --confirm` sends the latest digest to **all configured destinations**. To schedule delivery, run this command after each digest is saved. Starting the webhook listener alone sends no digests.

`bun src/cli.ts status` shows recent attempts. Accepted means the provider returned a message ID. It does not establish receipt. Refused means the provider said no and nothing was sent. A timeout, partial send or crash can leave an uncertain or pending entry. Check the destination before requesting the digest again. Rerunning the sender skips previously attempted digests for that destination.

`bun src/cli.ts inbox` prints the last 50 replies. Replies and delivery records stay in the private SQLite database at `$HOLMES_HOME/channels/state.sqlite` until removed. Treat all replies as untrusted text. The service never runs them as instructions.

## Test

Run `bun run check` and `bun test` here. The tests use temporary homes, synthetic messages, signed webhook fixtures and local HTTP servers. They require no real provider credentials.
