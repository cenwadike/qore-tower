# Qore Tower

[![Built on QoreChain](https://build.qorechain.io/badge/qore-tower.svg)](https://build.qorechain.io/p/qore-tower)

Qore Tower is the watchtower for QoreChain. It watches the Native, EVM and SVM runtimes through one pipeline and tells you within seconds when something you care about happens, by Telegram, email or a signed webhook.

When a classical key is compromised, the first defence is knowing. Qore Tower gives builders and wallet owners that early warning in plain language, for example "1 QOR sent from qor1wjjq…jjd67s", with a link straight to the explorer. It is open source and free to run, and one rule works the same way on every VM.

```
listeners (3 VMs) -> Redis "events" -> matcher (rules from MongoDB) -> Redis "deliveries" -> Telegram / email / webhook
```

## Run it locally (about 5 minutes, no Auth0 needed)

Requires Node 20+ and Docker.

```bash
docker compose up -d                  # Redis + MongoDB
cp .env.example .env                  # AUTH_DISABLED=true by default
npm install
npm run dev                           # API, workers, listeners and the UI, all on :3001
```

Open http://localhost:3001. The front end is plain HTML, CSS and JS in `web/`, served by the same process. There is no build step; edit a file and refresh.

Native and EVM listeners connect to the **testnet** endpoints by default. Change them in `.env`.

## Test delivery without waiting for the chain

1. Open https://webhook.site and copy your unique URL.
2. In the UI: New alert -> Native -> event type `transfer` -> Webhook -> paste the URL.
3. Push a fake event (change the `id` each time, repeated ids are ignored on purpose):

```bash
curl -X POST localhost:3001/api/dev/test-event -H 'content-type: application/json' -d '{
  "vm":"native","id":"native-TEST1","height":1,"txHash":"TEST1",
  "events":[{"type":"transfer","attrs":{"sender":"qor1a","recipient":"qor1b","amount":"25000000uqor"}}]
}'
```

You should see the payload on webhook.site and a "Sent" row on the dashboard within ~8 seconds.
`/api/dev/test-event` only exists when `DEV_ENDPOINTS=true`. Turn it off outside local use.

## Delivery channels

- **Telegram**: create a bot with @BotFather, set `TELEGRAM_BOT_TOKEN`. Users message the bot `/start` and it replies with their chat ID, which they paste into the alert.
- **Email**: pick one provider (checked in this order).
  - **Brevo API (recommended for trying it out):** set `BREVO_API_KEY` (starts with `xkeysib-`), `EMAIL_FROM` (a sender you verified in Brevo) and optionally `EMAIL_FROM_NAME`. Verify one sender address in Brevo with the 6-digit code; no domain is required, but a sender on your own domain delivers better (Brevo swaps free-mail senders like Gmail for its own address). Brevo may need to activate transactional sending on a new account, and the free plan allows about 300 emails a day. An address Brevo refuses as a recipient fails at once without retries; rate limits and server errors are retried 3 times.
  - **SMTP:** `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `EMAIL_FROM` (Gmail app password, Brevo SMTP, SendGrid, SES...).
  - **Resend:** `RESEND_API_KEY`; its test sender only reaches your own account email.
- **Webhook**: `POST` JSON `{rule, vm, txHash, height, summary}`. Headers `X-Qore-Timestamp` and `X-Qore-Signature: sha256=<hmac>` where the HMAC-SHA256 is over `"<timestamp>.<raw body>"` using `WEBHOOK_SECRET`. Retries 3 times with exponential backoff.

## Try Telegram and webhooks

**Telegram**
1. In Telegram, message **@BotFather**, send `/newbot`, and copy the token it gives you.
2. Put it in `.env` as `TELEGRAM_BOT_TOKEN=...` and restart `npm run dev`.
3. Run `npx tsx scripts/telegram-test.ts`. It checks the token and prints your bot's link. Open it and press **Start**: while the app is running, the bot replies with your chat ID.
4. Run `npx tsx scripts/telegram-test.ts <your chat ID>` to send a test message. A "chat not found" error means you haven't pressed Start yet.
5. Create an alert with Telegram and that chat ID. For a group, add the bot, send `/start` in the group, and use the negative ID it replies with.

**Webhook**
- *Fastest:* make a URL at https://webhook.site and use it as the target.
- *With signature checking, on your machine:* set `ALLOW_PRIVATE_WEBHOOKS=true` in `.env` and restart, run `npx tsx scripts/webhook-receiver.ts`, then create an alert with Webhook and the URL `http://localhost:4000/hook`. The receiver prints each payload and whether the signature is VALID. To show it to others, expose port 4000 with a tunnel (ngrok or cloudflared) and use the https URL (then `ALLOW_PRIVATE_WEBHOOKS` is not needed).

To fire an alert without waiting for the chain, use the `/api/dev/test-event` command above.

## Real Auth0

1. Auth0 dashboard -> Applications -> create a **Single Page Application**. Allowed Callback, Logout and Web Origins URLs: `http://localhost:3001` (your real domain in production).
2. APIs -> create an API with an identifier like `https://qore-alerts-api`.
3. `.env`: set `AUTH_DISABLED=false`, `AUTH0_DOMAIN`, `AUTH0_CLIENT_ID`, `AUTH0_AUDIENCE`.

The browser gets these from `/config.json` and loads Auth0's library from `node_modules` (no CDN). The API verifies the access token against your tenant's JWKS and scopes every rule and delivery to the token's `sub`.

## Layout

| File | Job |
|---|---|
| `server/index.ts` | Starts everything |
| `server/config.ts` | Env validation |
| `server/db.ts` | MongoDB + Redis connections, the two queues |
| `server/auth.ts` | Auth0 JWT check |
| `server/api.ts` | Rules (create, list, delete), recent deliveries, dev test endpoint |
| `server/listeners.ts` | Native, EVM, SVM subscriptions -> normalized events -> queue |
| `server/match.ts` | Pure matching logic (unit tested) |
| `server/matcher.ts` | Rule cache, dedupe, creates deliveries |
| `server/deliver.ts` | Delivery worker, records sent/failed |
| `server/channels.ts` | Telegram, email, webhook, target validation |
| `server/types.ts` | Rule, event and delivery schemas |
| `server/stats.ts` | Events per minute and last block height per chain (in memory) |
| `server/apikeys.ts` | Generates and hashes API keys |
| `server/pipeline.ts` | Builds the Pipeline screen's data: sources, rule match counts, destination success rates, delivery trace |
| `server/web.ts` | Serves `web/`, `/config.json` and the Auth0 browser library |
| `web/index.html` | Sign in, Pipeline, Deliveries and New rule screens (one page; `#/`, `#/deliveries`, `#/new` switch view) |
| `web/styles.css` | All styling |
| `web/app.js` | Auth0 sign-in, API calls, rendering, form logic |

## The screens

- **Pipeline** (home): chain sources (block height, events per minute, ok/idle/off), your rules with 24h match counts and a Delete button (shown on hover on desktop, always visible on touch screens), destinations with 24h success rates, and the delivery trace (received, matched, sent, with times). It refreshes every 5 seconds. One call, `GET /api/pipeline`, feeds it.
- **Deliveries**: the last 50 notifications with the same trace.
- **Channels**: which delivery channels this server is set up for (Telegram bot token, which email provider, webhook signing), plus how to verify webhook signatures. Secrets are never shown.
- **API keys**: create and revoke keys so scripts can use the same API as the browser. A key is shown once when created; only its hash is stored.
- **New rule**: the form.

Each delivery stores when the listener received the event, when a rule matched, and every send attempt, so the trace is real data. Deliveries made before this version show their match time as the received time. The 24h counts read up to 20,000 of your most recent deliveries.

Events per minute and block heights are held in this process's memory, so they reset on restart and show "idle" until the first event arrives.

## API keys

Create one on the API keys screen, then send it as a bearer token:

```bash
curl -H "Authorization: Bearer qr_..." http://localhost:3001/api/rules          # list your rules
curl -H "Authorization: Bearer qr_..." http://localhost:3001/api/pipeline       # everything the Pipeline screen shows
curl -X POST -H "Authorization: Bearer qr_..." -H 'content-type: application/json' \
  http://localhost:3001/api/rules -d '{"vm":"native","name":"my rule","channel":"webhook","target":"https://example.com/hook","spec":{"eventType":"transfer","conditions":[]}}'
```

A key acts as the person who created it. Keys cannot create or revoke other keys; that needs a signed-in session. Each person can have 10 keys.

## How rules match

- **Native**: an optional event type (e.g. `transfer`), an optional **involving address** (a `qor1...` address that appears anywhere in the event: sender, recipient, delegator...), and 1 optional filter on an attribute. Set at least one of event type or address. Only successful transactions trigger alerts.
  - `transfer` + no address = every transfer. `transfer` + your address = transfers to or from you. Address only = anything your address does.
- **EVM**: a Solidity event signature, an optional **contract address**, an optional **involving address** (matches if it is any address in the event, e.g. either side of a `Transfer`), and 1 optional filter on a decoded argument. Leave the contract empty to watch the event on every contract.
- **SVM**: a program ID and/or text that appears in the transaction logs. (Logs don't list accounts, so there is no wallet-address filter for SVM.)
- Identical alerts are refused (same network, filters, channel and destination). If duplicates already exist, they notify only once per event.
- `at least` compares integers; for values like `25000000uqor` it uses the leading number. Amounts are raw chain units.

## Test with real testnet events

1. Add `DEBUG_EVENTS=true` to `.env` and restart. The terminal now prints one line per chain event the listeners receive, whether or not a rule matches. This is the quickest proof that data is flowing:
   `event: native h=... tx=... events=transfer,message -> ignored (no rule)`
2. **Native, your address.** Get a testnet `qor1...` address (the Dashboard's testnet wallet or QoreX). Create an alert: Native, event type `transfer`, involving address = that address, webhook to https://webhook.site. Then claim test QOR at https://dashboard.qorechain.io/faucet (sign-in required, 100 QOR per 24 h). The faucet payment should arrive as a real transfer to your address. A small send to or from that address also works.
3. **Native, all transfers.** Same alert with the address left empty. Alerts fire whenever anyone transfers.
4. **EVM.** Create an alert: EVM, contract empty, event `Transfer(address indexed from, address indexed to, uint256 value)`. This fires on any ERC-20-style transfer on the testnet. Add an involving address to narrow it to one wallet.

If `DEBUG_EVENTS` shows events but your alert stays silent, compare the printed event types and your rule. If it shows nothing for a long time, the testnet may simply be quiet, or the listener is not receiving.

## Known limits (read before relying on this)

- **No backfill.** If a listener disconnects, events during the gap are lost. The Native listener reconnects with backoff; the EVM (viem) and SVM (web3.js) clients reconnect themselves. `/health` shows the last height seen per VM so you can spot stalls.
- **Native listener is untested against a live node.** It assumes tx results carry `events[].attributes[]` in the usual Cosmos shape. If your alerts never fire on real transfers, log one `tx.result` and compare.
- **The SDK's public mainnet preset has no EVM websocket endpoint**, so EVM alerts default to testnet. Set `QORE_EVM_WS_URL` if you have a mainnet one.
- **SVM is off by default** and needs `QORE_SVM_RPC_URL`.
- Webhook URL checks block private hostnames but do not resolve DNS, so they don't stop DNS-rebinding tricks. Put outbound traffic behind a proxy if you open this to strangers.
- One process runs everything. Fine for a first release, not for high volume. Alerts are capped at 25 per user.

## Tests

```bash
npm test          # matcher: native, EVM (real ABI-encoded logs), SVM
npm run typecheck
```

There are no automated front-end tests in the repo.