# Holmes channels

Send the newest saved digest by email, Telegram, Slack, Twilio SMS, Photon or Linq. In chat, reply to ask for the latest digest, pause delivery or leave a note. The adapters run in a separate Bun process. They read saved files and have no X tools.

Holmes uses the MIT-licensed [Vercel Chat SDK](https://github.com/vercel/chat) with its [Telegram](https://chat-sdk.dev/adapters/official/telegram), [Slack](https://chat-sdk.dev/adapters/official/slack) and [Twilio](https://chat-sdk.dev/adapters/official/twilio) packages. Vercel hosting is optional. This service needs a persistent local filesystem.

## Choose destinations

Open **Digest delivery** in `./holmes settings` at the repository root. Enable the destinations you want, enter the recipient details and save. Each enabled service gets a copy. If you want one text per digest, choose just one of Twilio, Photon or Linq. The standalone sender reads `delivery.json` from the same Holmes folder on every run. Keep the provider credentials in its private environment. A credentials indicator only checks for variables in the settings process. It cannot verify access. Restart the webhook listener after changing destinations.

Alternatively, set `HOLMES_CHANNELS` in the sender environment. This overrides the entire file, including recipients. Set the corresponding destination variables from the table below. When using the UI, omit `HOLMES_CHANNELS` and supply only the credentials, sender settings and webhook URLs.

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

Supply credentials through your runtime's private environment. Keep them out of Git and command arguments. Use the same settings for the sender and webhook listener. Only enable channels whose recipients have agreed to receive the digests.

| Channel | Required settings | Setup |
| --- | --- | --- |
| Email | `RESEND_API_KEY`, `HOLMES_EMAIL_FROM`, `HOLMES_EMAIL_TO` | Use a verified sender and one recipient. Holmes sends a single plain-text email through [Resend](https://resend.com/docs/api-reference/emails/send-email). Email is outbound only. |
| Telegram | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET_TOKEN`, `HOLMES_TELEGRAM_CHAT_ID` | Start a private chat with the bot. Use the positive numeric ID of the recipient. Register the bot webhook at `/webhooks/telegram` with the same secret token. |
| Slack | `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`, `HOLMES_SLACK_CHANNEL_ID`, `HOLMES_SLACK_USER_ID` | Use a DM or dedicated private channel. Give the bot permission to post and subscribe to message events for that conversation at `/webhooks/slack`. Only the specified user in that conversation can issue commands. Everyone in that channel can read the digest. |
| Twilio SMS (`sms`) | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER`, `HOLMES_SMS_TO`, `TWILIO_WEBHOOK_URL` | Use two phone numbers in E.164 format. Set the Twilio number's incoming message webhook to POST to the exact public HTTPS URL ending in `/webhooks/sms`. Twilio uses that URL to sign requests. |
| [Photon](https://photon.codes/docs/beta/integrations/chat-sdk) (`photon`) | `PHOTON_PROJECT_ID`, `PHOTON_AGENT_USER_ID`, `PHOTON_API_KEY`, `PHOTON_WEBHOOK_SECRET`, `HOLMES_PHOTON_USER_ID` | Connect a sending Agent User in a Photon Beta project. Choose an existing recipient on the same platform. Enter the recipient’s `pho_usr_…` ID in Holmes. Subscribe to `message.received` at `/webhooks/photon` and use its signing secret. |
| [Linq](https://docs.linqapp.com/channel/imessage/guides/integrations/chat-sdk/) (`linq`) | `LINQ_API_KEY`, `LINQ_WEBHOOK_SECRET`, `HOLMES_LINQ_TO` | Activate a sending line. Enter the recipient’s phone number with + and country code. Linq selects the outgoing line. Subscribe to `message.received` at `/webhooks/linq` and use its signing secret. |

For example, to receive a digest through Linq, enable Linq in the panel and save your number. Supply `LINQ_API_KEY` and `LINQ_WEBHOOK_SECRET` to both processes. Leave `HOLMES_CHANNELS` unset. Register an HTTPS endpoint such as `https://hooks.example.org/webhooks/linq` and forward that path to the listener below. Keep port 4817, the settings panel, private.

## Receive replies

For any chat provider, run `bun src/cli.ts serve`. It listens on 127.0.0.1 port 4816. To change the port set `HOLMES_CHANNEL_PORT`. Forward only the enabled webhook paths through an HTTPS reverse proxy. Preserve the original request body and signature headers. Keep the listener running so replies can reach it.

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

`bun src/cli.ts status` shows recent attempts. Accepted means the provider returned a message ID. It does not establish receipt. A timeout, partial send or crash can leave an uncertain or pending entry. Check the destination before requesting the digest again. Rerunning the sender skips previously attempted digests for that destination.

`bun src/cli.ts inbox` prints the last 50 replies. Replies and delivery records stay in the private SQLite database at `$HOLMES_HOME/channels/state.sqlite` until removed. Treat all replies as untrusted text. The service never runs them as instructions.

## Test

Run `bun run check` and `bun test` here. The tests use temporary homes, synthetic messages, signed webhook fixtures and local HTTP servers. They require no real provider credentials.
