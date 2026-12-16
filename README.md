# dmarket-p2p-sdk

[![Release](https://img.shields.io/github/v/release/dmarket/p2p-sdk?label=release&include_prereleases)](https://github.com/dmarket/p2p-sdk/releases)
[![GHCR](https://ghcr-badge.egpl.dev/dmarket/p2p-sdk/latest_tag?ignore=latest,snapshot&label=ghcr.io)](https://github.com/orgs/dmarket/packages/container/package/p2p-sdk)

A headless seller client for DMarket P2P trading. It runs next to your trading bot, for one Steam account or a pool of
them, and keeps each account's DMarket P2P deals in sync with Steam: it heartbeats to DMarket as the account, creates and
cancels the trade offers DMarket asks for, and proves and reports their Steam status back.

**The SDK sells nothing by itself.** Your bot lists items and accepts deals through the DMarket Trading API, and
confirms each trade offer the SDK creates with its own Steam Guard emulator. The SDK does the part in between: the
Steam offers and the proofs.

> The trade-tracker logic lives in a separate library, [dmarket/p2p-tracker-core](https://github.com/dmarket/p2p-tracker-core),
> the same core the [DMarket P2P browser extension](https://github.com/dmarket/p2p-extension) runs, consumed as its npm
> package [`@dmarket/p2p-tracker-headless`](https://www.npmjs.com/package/@dmarket/p2p-tracker-headless) and pinned to
> an exact version. This repository owns the process around it: the config file, the logs, health, the local
> management API, the container image and the Linux archive.

**Start here:** [How it fits](#how-it-fits) · [Before you start](#before-you-start) · [Quick start](#quick-start) ·
[Wire it into your bot](#wire-it-into-your-bot) · [Selling](#selling) · [Buying](#buying) ·
[Several Steam accounts](#several-steam-accounts) · [Running a pool](#running-a-pool) ·
[Migration from 1.x](#migration-from-1x) · [Troubleshooting](#troubleshooting)

**Reference:** [Verify what you run](#verify-what-you-run) · [Install from the archive](#install-from-the-archive) ·
[Configuration](#configuration) · [Management API](#management-api) · [Health](#health) · [Proofs](#proofs) ·
[Security](#security) · [Versions and updates](#versions-and-updates) · [Running from source](#running-from-source)

## How it fits

```
          Trading API (list, accept, deal feed)
 your bot ─────────────────────────────────────▶ DMarket
    │                                               ▲
    │ push key + token, read health                 │ heartbeat, offer status, proofs
    ▼                                               │
   SDK  ────────────────────────────────────────────┘
    │
    │ create / cancel / read trade offers
    ▼
  Steam ◀──── your bot's Steam Guard emulator confirms the offer
```

| Who | Does |
|---|---|
| Your bot | Lists items, reads the deal feed, accepts or declines deals, pushes both credentials to the SDK, watches its health |
| Your bot's Steam Guard emulator | Confirms the trade offer the SDK created. The SDK never confirms a trade |
| The SDK | Heartbeats to DMarket, creates and cancels the Steam offers DMarket asks for, watches them, proves and reports their status |

## Before you start

- A DMarket account with your Steam account linked to it. Without the link the SDK reports `STEAM_NOT_LINKED`.
- A DMarket Trading API key pair (public and secret, hex): the same pair your bot signs its Trading API calls with.
- A way for your bot to get a Steam access token for that Steam account, with the `web` or `web:community` audience.
  A refresh token or a `web:store` token is refused. Tokens expire: the bot pushes a fresh one before the SDK warns
  (`STEAM_TOKEN_EXPIRING`, under four hours left).
- A Steam Guard emulator in your bot, holding the account's `identity_secret`, to confirm the offers the SDK creates:
  for example [`node-steamcommunity`](https://github.com/DoctorMcKay/node-steamcommunity)'s
  `acceptConfirmationForObject(identitySecret, steamOfferId)`. The SDK never sees that secret and never confirms.
- A host with Docker on `linux/amd64` or `linux/arm64`, or a Linux host for the [archive](#install-from-the-archive).
  Memory by [Sizing the machine](#sizing-the-machine): about 2 GB for one SDK process with one account; a pool of 400
  accounts at one proof slot, about 2.1 GB.
- A synchronized clock (NTP). More than a minute off DMarket's and every signed request is refused (`CLOCK_SKEW`).
- **A Steam proxy per account, unless the account is meant to reach Steam from the host's own address:** an HTTP
  CONNECT proxy, `http://user:pass@host:port`. While the SDK holds a proxy for an account it never sends that
  account's Steam traffic any other way (see [A proxy per account](#a-proxy-per-account)). Log in to Steam and confirm
  in Steam Guard through the same proxy.

## Quick start

One Steam account, with Docker Compose. The SDK and your bot share one network namespace, owned by a container that
does nothing else, so the SDK's API is on `127.0.0.1:8790` for the bot and nowhere else, and either one can restart
without cutting the other off. Nothing is published on the host.

1. Make a directory with [`examples/compose.yaml`](examples/compose.yaml) and [`examples/seller.mjs`](examples/seller.mjs)
   in it. The `bot` service runs the example seller bot; swap it for your own bot later.

2. Generate a management secret. It guards the SDK's local API:

   ```bash
   openssl rand -hex 32
   ```

3. Write `config.json`. Leave `listenHost` out: in the shared namespace the default, `127.0.0.1`, is right.

   ```json
   {
     "managementSecret": "<the generated secret>",
     "dataDir": "/data"
   }
   ```

4. The image runs as user `node` (uid and gid 1000). Let it read the config, and nobody else:

   ```bash
   chmod 640 config.json && sudo chgrp 1000 config.json
   ```

   Under rootless Docker or user-namespace remapping, host gid 1000 is not the container's: there, give the file the
   group your remapping maps to the container's gid 1000.

5. Give the example bot its credentials. Set `DMARKET_PUBLIC_KEY`, `DMARKET_SECRET_KEY` (your Trading API key pair),
   `STEAM_ACCESS_TOKEN` and `STEAM_PROXY_URL` (the account's Steam proxy, `http://user:pass@host:port`) in your shell
   first; `seller.env` gets the secrets, `steam/token` the Steam access token, `steam/proxy` the proxy:

   ```bash
   umask 077
   printf 'SDK_MANAGEMENT_SECRET=%s\nDMARKET_PUBLIC_KEY=%s\nDMARKET_SECRET_KEY=%s\n' \
     '<the generated secret>' "$DMARKET_PUBLIC_KEY" "$DMARKET_SECRET_KEY" > seller.env
   mkdir -p steam && printf '%s' "$STEAM_ACCESS_TOKEN" > steam/token
   printf '%s' "$STEAM_PROXY_URL" > steam/proxy
   ```

   The bot sends the proxy with every token push, the first one after an SDK restart included: the SDK keeps it in
   memory only, and a token pushed alone after a restart would reach Steam from this host's address. **An account
   meant to reach Steam from this host's own address** skips `steam/proxy` and deletes the `STEAM_PROXY_URL_FILE` line
   from `compose.yaml`; the bot then logs a warning at start. See [A proxy per account](#a-proxy-per-account).

6. Pin the image in `compose.yaml` to the digest you [verified](#verify-what-you-run), and start it:

   ```bash
   docker compose up -d
   ```

   The SDK logs `sdk started`. The bot logs `trading api key pushed` and `steam token pushed` (with `proxy: "sent"`),
   both with `status: 204`, within a few seconds: until the SDK listens, the bot logs `superviseSdk failed` with `ECONNREFUSED` and retries.

7. Check the health from the bot's side of the namespace:

   ```bash
   docker compose exec bot node -e 'fetch("http://127.0.0.1:8790/v1/health", { headers: { Authorization: `Bearer ${process.env.SDK_MANAGEMENT_SECRET}` } }).then((r) => r.text()).then(console.log)'
   ```

   Success looks like `"status": "ok"`, `"problems": []`, `"steamProxy": "set"` and a `lastHeartbeatAt` that is not
   `null`. Anything else:
   see [Troubleshooting](#troubleshooting).

8. List an item for P2P sale through the Trading API (`POST /marketplace-api/v2/offers:batchCreate`, each offer
   with `"offerType": "p2p"`). When someone buys it, the bot accepts the deal, the SDK creates
   the Steam offer, and the bot logs `confirm this offer in Steam Guard` with the offer id. The example bot stops
   there: your own bot hands that `steamOfferId` to its Steam Guard emulator, which confirms it.

To rotate the Steam token, replace `steam/token`, and to move the account to another proxy, `steam/proxy`: the bot
pushes them on its next round. To change the
config, `docker compose restart sdk`: the SDK reads it only at start, and the bot pushes both credentials to the
new SDK by itself.

**A bot on the host instead of in a container:** let the SDK listen on a Unix socket in a host directory the bot can
read, and on nothing else outside the container. Make the directory (`mkdir sdk-run && sudo chown 1000:1000 sdk-run &&
chmod 770 sdk-run`), add `"management": {"writeSecrets": ["<the generated secret>"], "socketPath":
"/run/sdk/sdk.sock"}` to `config.json` in place of `managementSecret`, and run:

```bash
docker run -d --name dmarket-p2p-sdk --restart unless-stopped --memory 2g --ulimit core=0 \
  -v "$PWD/config.json:/config/config.json:ro" -v dmarket-p2p-sdk-data:/data -v "$PWD/sdk-run:/run/sdk" \
  -e DMARKET_SDK_CONFIG=/config/config.json \
  ghcr.io/dmarket/p2p-sdk:2.0.1-beta@sha256:<digest>
```

The bot, running as a user in group 1000, calls `sdk-run/sdk.sock`. A bot that speaks only TCP needs the SDK on
`"listenHost": "0.0.0.0"` with `"management": {"allowNonLocal": true}` and the port published on the host's loopback
only (`-p 127.0.0.1:8790:8790`); the SDK then reports `MANAGEMENT_NOT_LOCAL`. Never publish the port on any other
interface: the API takes your Trading API key and Steam token.

## Wire it into your bot

[`examples/seller.mjs`](examples/seller.mjs) does all of this in dependency-free JavaScript. What
your bot must do:

1. **At start:** start the SDK, push the Trading API key, push the Steam token, then read `GET /v1/health` every 30–60
   seconds.
2. **After every SDK restart, push both again.** The SDK keeps them in memory only, so a restarted SDK has neither:
   health shows `DMARKET_KEY_MISSING` and `STEAM_TOKEN_MISSING`. Without the key the SDK cannot heartbeat, DMarket
   counts you absent, and a deal waiting for your accept times out at your fault.
3. **Send the account's [proxy](#a-proxy-per-account) with every token push**, `{"accessToken": …, "proxy": …}`. The
   SDK keeps the proxy in memory only too: after a restart it holds none, and a token pushed without it reaches Steam
   from this host's address (or is refused, `400 STEAM_PROXY_REQUIRED`, with `steam.proxyRequired` or 1.x's pin file
   on the account `default`).
4. **Keep the Steam token fresh.** Push a new one before `STEAM_TOKEN_EXPIRING` (under four hours left). Under 30
   minutes the SDK creates no offer and starts no proof.
5. **Never restart the SDK over its health.** A restart turns any problem into a missing key. Use health for alerts
   and for deciding what to push; for liveness, `GET /v2/live` (the image's `HEALTHCHECK` asks it). No auto-heal
   containers.
6. **Confirm the SDK's offers with your Steam Guard emulator.** When the feed shows `nextAction:
   SELLER_CONFIRM_TRADE`, confirm the Steam offer `steamOfferId`, within two hours of the accept. The SDK creates the
   offer and never confirms it. Confirm, and log in to Steam, through the account's proxy.
7. **One Steam account per bot through `/v1`,** and one DMarket account with it. A key for another DMarket account is
   refused. Several accounts in one SDK go through `/v2` (see [Running a pool](#running-a-pool)).
8. **Keep the secrets out of your logs.** Do not log request bodies to the SDK. The SDK's own log shows which key and
   account it holds (the key's `publicKey`, the Steam id), never a secret.

```
start SDK
loop every 30–60 s:
    health = GET /v1/health
    if DMARKET_KEY_MISSING in health.problems: PUT /v1/dmarket/key
    if STEAM_TOKEN_MISSING, STEAM_PROXY_MISSING or STEAM_TOKEN_EXPIRED in health.problems, or the token is near expiry:
        PUT /v1/steam/session {accessToken, proxy}      # proxy: every time, if the account has one
    alert on any other problem (see Troubleshooting)
    for each deal in GET /marketplace-api/v2/p2p/deals?role=SELLER&cursor=…: act on it (see Selling)
```

## Selling

Your bot reads the deal feed, `GET /marketplace-api/v2/p2p/deals?role=SELLER&cursor=<cursor>`, every 30–60 seconds,
and keeps the `cursor` each page returns. An empty cursor reads the account's whole history. Items are snapshots
delivered at least once: key them on `recordId`, not `dealId`. `GET /marketplace-api/v2/p2p/deals/{dealId}` reads one
deal.

Where your bot or you have something to do:

| The feed shows | Do | Deadline |
|---|---|---|
| `phase: AWAITING_SELLER_ACCEPT` | make sure the item is not sold elsewhere, then `POST …/p2p/deals/{dealId}:accept` or `:decline` | 12 hours (`sellerAcceptDeadlineTime`) |
| `nextAction: SELLER_CONFIRM_TRADE` | your Steam Guard emulator confirms offer `steamOfferId` | 2 hours from the accept, confirmation included (`offerCreateDeadlineTime`) |
| `nextAction: SELLER_CREATE_TRADE`, `deliveryConsented: false`, `acceptedViaApi: true` | the offer failed and a new one is allowed: `POST …/p2p/deals/{dealId}:createTrade` | the same 2 hours |
| `phase: FROZEN` | bring the SDK back online: a freeze almost always means it was offline | — |

Everything else is the SDK's or the buyer's move: wait. After the buyer accepts, the item sits under Steam's 7-day
trade protection (`AWAITING_TERMINAL`); keep the SDK online until the deal is `COMPLETED`, since the release needs a
fresh proof from it.

An action answers `202` when it was sent; its outcome shows in the feed. A refusal answers `403`, `404` or `409` with
`{"Code": "…", "Message": "…"}`, for example `409 SELLER_OFFLINE` when the SDK is not heartbeating. A refusal writes
nothing to the feed, so the deal will not show up again by itself: retry a refused `:accept` until it is sent, the deal
moves on, or its deadline passes.

Accept only while the SDK can deliver: health not `down`, no `STEAM_TOKEN_MISSING`, `STEAM_TOKEN_EXPIRED`,
`STEAM_SESSION_REJECTED` or `STEAM_WRONG_ACCOUNT`, and more than 30 minutes left on the token
(`steamTokenExpiresAt`). An accepted deal has two hours to get its Steam offer.

When a feed item has `phase: UNSPECIFIED`, or an open deal comes with an empty `nextAction`, read
`GET …/p2p/deals/{dealId}` and act on its `phase` and `nextAction`.

## Buying

A buying account does not need the SDK: buying, the deal feed (`role=BUYER`) and `:cancel` are plain Trading API
calls, and accepting the Steam offer that arrives is your Steam client's job. Accept only offer `steamOfferId` that
gives exactly `steamAssetIds` and asks for nothing.

Run the SDK for a buying account anyway if you want a Steam trade reversal on your side proven: only a party that runs
the SDK proves one. Set `"steamWrites": false` so it never creates or cancels an offer for that account.

## Several Steam accounts

Two layouts:

- **A pool in one SDK:** one process holds every account, under Account ids you choose, with one memory budget and one
  push service. See [Running a pool](#running-a-pool).
- **One SDK per Steam account,** each with its own config, data volume, credentials and memory: one directory per
  account, each a copy of the [Quick start](#quick-start) directory, started as its own Compose project:

```bash
docker compose -p account-a -f account-a/compose.yaml up -d
docker compose -p account-b -f account-b/compose.yaml up -d
```

Every project has its own network namespace, so all of them keep port `8790`. Give each account its own management
secret. Budget about 2 GB of memory per process (see [Sizing the machine](#sizing-the-machine)): from a few accounts
on, a pool in one process costs less.

### A proxy per account

Without a proxy, every account on a host reaches Steam from that host's address. To give an account an address of its
own, push its HTTP proxy with its Steam token, every time: on `/v1` as below (see [Management API](#management-api)),
on `/v2` as the account's `steam` part, `{"accessToken": …, "proxy": …}`.

```bash
printf '{"accessToken":"%s","proxy":"%s"}' "$STEAM_ACCESS_TOKEN" "$STEAM_PROXY_URL" |
  curl -sS -i -X PUT "$SDK/v1/steam/session" -H "Authorization: Bearer $SDK_SECRET" --data-binary @-
```

[`examples/seller.mjs`](examples/seller.mjs) reads the proxy from `STEAM_PROXY_URL_FILE` and sends it with every
token push; [`examples/compose.yaml`](examples/compose.yaml) sets it.

- The proxy is an HTTP CONNECT proxy, `http://user:pass@host:port` (or `http://host:port` without credentials); SOCKS
  is not supported. Every Steam call and the Steam side of every proof go through it. DMarket's API and the notary are
  reached directly, never through it.
- **A proxy is optional, but while it is held it is never bypassed.** An account without one reaches Steam directly.
  Once a token is held with a proxy, no Steam request of that account leaves this host any other way, and a push can
  replace the proxy but never drop it.
- The token and its proxy are held together; a refused push changes neither:

  | Push | Answer |
  |---|---|
  | `{accessToken, proxy: "<url>"}` | held; another URL replaces the held proxy |
  | `{accessToken}`, a proxy held | held: a renewal, the held proxy stays |
  | `{accessToken}`, no proxy held | held, reaching Steam from this host's address; with `steam.proxyRequired` (or 1.x's pin file, on the account `default`), `STEAM_PROXY_REQUIRED` and nothing is held |
  | `{accessToken, proxy: null}`, a proxy held | `STEAM_PROXY_LOCKED`: the proxy can be replaced, never dropped |
  | `{proxy: "<url>"}` with no token (`/v2` only) | replaces the held proxy; `STEAM_TOKEN_REQUIRED` while the account holds no token |

- **Send the proxy with every push, not only the first.** The proxy URL is a secret, kept in memory only, and nothing
  about it survives a restart: a restarted SDK holds none, and a token pushed alone then reaches Steam from this host's
  address (or is refused, where a proxy is required). Health shows `"steamProxy": "none"` until the token comes with its proxy.
- **`"steam": {"proxyRequired": true}`** in the [config](#configuration) makes every account of the process refuse a
  token without a proxy while none is held, and show `STEAM_PROXY_MISSING` meanwhile. Set it when every account has a
  proxy, a pool's above all; it is `false` by default.
- 1.x's `steam-proxy-required` file in `dataDir` keeps the account `default` (the 1.x account) requiring a proxy, as
  in 1.x, while the config does not set `steam.proxyRequired`. Once it does, `true` or `false`, the config decides for
  every account and the SDK removes the file at start, once it holds the `dataDir` lock.
- If the proxy cannot be reached, nothing goes to Steam: there is no fallback to this host's address. Health shows
  `STEAM_PROXY_UNREACHABLE`; creating and cancelling offers wait, and neither is reported failed for it. It clears
  once the proxy answers, or another proxy is pushed.
- The proxy URL is never stored, logged or answered back. Keep it out of the config file. Health says only whether
  one is held: `"steamProxy": "set"` or `"none"`.
- **Log in to Steam and confirm in Steam Guard through the same proxy.** The SDK never logs in and never confirms:
  your bot gets the token and confirms the offers. Done from this host's own address, those requests show Steam the
  address the proxy is there to keep apart from the account.

Process-wide proxy settings (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NODE_USE_ENV_PROXY`) are no substitute: the
SDK ignores them for every request it sends, DMarket and the notary included, not Steam alone, and says so at start
(`PROCESS_PROXY_IGNORED` in health). An account without its own proxy reaches Steam from this host's own address.

## Running a pool

One SDK process can hold a whole pool of Steam accounts, up to `pool.maxAccounts` (500 by default, at most 1000).
Each is a Seller account under an **Account id** you choose (1–64 characters of `A-Z a-z 0-9 . _ -`), with its own
Trading API key, Steam token, proxy and loop state; one account's fault does not stop the others. The accounts share
the process's memory, its proof slots (`prover.poolSize`) and its management API, `/v2`.

### The layout

[`examples/pool-compose.yaml`](examples/pool-compose.yaml) runs the SDK and a push service. The push service reaches
the SDK over the SDK's Unix socket, in a directory both containers mount, and has no network of its own; nothing is
published on the host.

1. Make a directory with [`examples/pool-compose.yaml`](examples/pool-compose.yaml) (as `compose.yaml`) and
   [`examples/pool-operator.mjs`](examples/pool-operator.mjs) in it, and the socket's directory:

   ```bash
   mkdir sdk-run pool && sudo chown 1000:1000 sdk-run pool && chmod 770 sdk-run && chmod 700 pool
   ```

   On Docker Desktop (macOS, Windows) the SDK cannot make its socket in a host directory and stops with `ENOTSUP`:
   there, mount a named volume at `/run/sdk` in both services instead of `./sdk-run`, owned by uid 1000.

2. Generate a write secret for the push service and a read secret for your monitoring, each with
   `openssl rand -hex 32`, and write `config.json` (mode 640, group 1000, as in the [Quick start](#quick-start)):

   ```json
   {
     "management": {
       "writeSecrets": ["<write secret>"],
       "readSecrets": ["<read secret>"],
       "socketPath": "/run/sdk/sdk.sock"
     },
     "dataDir": "/data",
     "pool": { "maxAccounts": 500 },
     "prover": { "poolSize": 2 },
     "steam": { "proxyRequired": true }
   }
   ```

3. Put the write secret in `pool/write-secret` and the pool in `pool/pool.json`, both mode 600 and owned by uid 1000.
   The pool file is the push service's source of truth; every part of an account is optional:

   ```json
   {
     "accounts": [
       {
         "accountId": "bot-001",
         "dmarketKey": { "publicKey": "<hex>", "secretKey": "<hex>" },
         "steam": { "accessToken": "<Steam access token>", "proxy": "http://user:pass@host:port" },
         "steamWrites": true
       }
     ]
   }
   ```

4. Pin the image in `compose.yaml` to the digest you [verified](#verify-what-you-run), set `mem_limit` from
   [Sizing the machine](#sizing-the-machine), and `docker compose up -d`.

The push service logs `sdk not configured: pushing the whole pool`, then one `pushed` line per batch with how many
parts were `accepted`, `unchanged` and `refused`. A refused part is logged with its account, its part and the SDK's
error code, never with the value.

### Configuration keys for a pool

| Key | Default | What it does |
|---|---|---|
| `pool.maxAccounts` | `500` | 1–1000: how many accounts the process holds. A new account beyond it is refused `POOL_FULL`. |
| `prover.poolSize` | `1` | 1–4: how many proofs run at once across the whole pool, and so the memory proofs take. 1.x's `prover.maxConcurrency` is read as this key; setting both refuses the start. |
| `steamWrites` | `true` | The default for an account whose push does not set its own `steamWrites`. |
| `steam.proxyRequired` | `false` | `true` refuses a Steam token without a proxy on every account of the process. Recommended for a pool whose every account has a proxy. |
| `management.writeSecrets` | — | One or two secrets that push, patch and remove. 1.x's `managementSecret` is one write secret; the two keys cannot both be set. |
| `management.readSecrets` | none | Up to two secrets that only read: Pool health, the account list, an account's health. A write secret reads too. |
| `management.socketPath` | none | An absolute path, in a directory that exists, for a Unix socket the API also listens on (mode 0660). |
| `management.allowNonLocal` | `false` | `true` lets `listenHost` be a non-loopback address (see [Transport](#transport)). |

### The push service

The SDK keeps every credential in memory only, and a push never removes an account, so the push service is the source
of truth and the SDK holds a copy. The loop:

1. Read Pool health, `GET /v2/health`, every 30–60 seconds.
2. **`"configured": false`: push the whole pool.** A process is Configured once it has accepted a part of any account
   since it started; until then, after every start and restart, it holds nothing.
3. **`accountsHeld` short of your pool:** page `GET /v2/accounts?limit=1000&after=<nextCursor>` to find the Account ids
   the SDK does not hold, and push those.
4. **A changed value** (a new token before `STEAM_TOKEN_EXPIRING`, a new key, a new proxy): push that part of that
   account.
5. **An account whose problems say a part is missing** (`DMARKET_KEY_MISSING`, `STEAM_TOKEN_MISSING`,
   `STEAM_PROXY_MISSING`): push that part.

Do not push the whole pool every round: each push carries every credential over the wire again. A part equal to the
held one is answered `unchanged` and costs no DMarket call, so a full push after a restart of the push service itself is
harmless, once.

[`examples/pool-operator.mjs`](examples/pool-operator.mjs) does exactly this, in dependency-free JavaScript, and
re-reads its pool file every round: write a fresh token into it and the next round pushes it. It waits out
`429 PUSH_IN_PROGRESS`, logs `POOL_FULL` once instead of pushing the account again, does not resend a value the SDK
refused until the file changes it, and never removes an account.

### Management API `/v2`

Every route takes `Authorization: Bearer <secret>`, checked before the body is read; a wrong one answers `401` and
closes the connection. A request with a body sends `Content-Type: application/json`.

| Route | Secret | Does |
|---|---|---|
| `GET /v2/live` | none | `200 {"alive": true}`: the process serves. Answered only over the Unix socket or from loopback; from anywhere else it is an unknown path: `401`, or `404` with a secret. |
| `GET /v2/health` | read | Pool health: `configured`, `accountsHeld`, `poolSizeLimit`, the proof pool, memory, `security` counts, the process's problems, and the accounts with an open problem (`?accounts=all` for every held one). Always `200`. |
| `GET /v2/accounts` | read | The held accounts in Account id order, `limit` 1–1000 (100 by default): `items[].accountId`, `status`, `publicKey`, `steamId`, `hasNext`, `nextCursor`. |
| `GET /v2/accounts/{accountId}` | read | One account's health; `404 ACCOUNT_NOT_FOUND` when it is not held. |
| `POST /v2/push` | write | `{"accounts": [1 to 1000 accounts]}`, body up to 4 MiB: adds and updates accounts, never removes one. |
| `PATCH /v2/accounts/{accountId}` | write | One account's parts, body up to 16 KiB; answered like one result of a push. A new Account id makes the account, as a push does: `POOL_FULL` applies. |
| `DELETE /v2/accounts/{accountId}` | write | Removes the account (see [Removing an account](#removing-an-account)). |

A push applies each account in request order, and each part (`dmarketKey`, `steam`, `steamWrites`) on its own. It
answers `200` whenever the body is a batch, with one result per account, in the same order:

```json
{
  "results": [
    {
      "index": 0,
      "accountId": "bot-001",
      "refusal": null,
      "parts": {
        "dmarketKey": { "outcome": "accepted", "publicKey": "<hex>" },
        "steam": { "outcome": "unchanged", "steamId": "76561190000000001" },
        "steamWrites": { "outcome": "unchanged" }
      }
    }
  ]
}
```

- `refusal` refuses the account as a whole: `INVALID_ACCOUNT_ID`, `DUPLICATE_ACCOUNT_ID` (the id twice in one push;
  its first entry is applied), `INVALID_BODY` (no part named) or `POOL_FULL`.
- A part is `accepted`, `unchanged` (equal to the held one: not checked with DMarket again) or `refused` with `error`
  and `reason`. The key part: `INVALID_KEY`, `DMARKET_KEY_ACCOUNT_CHANGED`, `DMARKET_ACCOUNT_HELD` (that DMarket
  account is held under another Account id), `DMARKET_UNREACHABLE`, `CLOCK_SKEW`. The Steam part: `INVALID_TOKEN`,
  `INVALID_PROXY`, `STEAM_WRONG_ACCOUNT`, `STEAM_ACCOUNT_HELD`, `STEAM_TOKEN_REQUIRED` (a proxy for an account that
  holds no token), `STEAM_PROXY_LOCKED`, `STEAM_PROXY_REQUIRED`. Any part: `ACCOUNT_NOT_CREATED` (a new account
  whose other part was refused for its identity, so nothing was made) or `INTERNAL`.
- Every new or changed key is checked with DMarket before it is held, at most 16 at once.
- A new account starts its first cycle at a random moment within 90 seconds of the push, so a full pool does not
  heartbeat all at once.
- `refusal: null` does not mean the account is held. A new account is made only when at least one of its parts is
  `accepted`: when every part is refused, each says why and no account is made (`GET /v2/accounts/{accountId}` answers
  `404`). Check the parts, not only `refusal`.
- The parts are judged one by one. A refused key (`INVALID_KEY`) is not a refusal for the account's identity, so a new
  account whose token is accepted is made without a key: it shows `DMARKET_KEY_MISSING` and takes a slot of the pool.
  A key pushed to it later for a DMarket account that links another Steam account is refused
  `DMARKET_KEY_ACCOUNT_CHANGED`: remove the account (`DELETE`) and push it again.
- One push runs at a time: a second one is answered `429 PUSH_IN_PROGRESS` with `Retry-After`, before its body is
  read. `PATCH /v2/accounts/{accountId}` is never answered `429`: it runs beside a push. Pushes, PATCHes and removals that
  name the same Account id run one after another, and those of other ids run side by side; a batch push takes its
  accounts' turns in Account id order, so a later request for an id the batch has not reached yet may run first. A new
  account takes its slot, Steam account and key at once, before it is checked: a request beside it may be refused
  `POOL_FULL`, `STEAM_ACCOUNT_HELD` or `DMARKET_ACCOUNT_HELD` for an account that is then not made. Push it again.

The `/v1` routes of [Management API](#management-api) stay: they are the account `default` of the same process, so a
1.x bot works unchanged next to, or instead of, a push service.

### Pool health and Liveness

Pool health never fails over an account: an account that is `down` shows in `accounts[]` with its problems, and the
process answers `200`. A problem open on half the held accounts or more is also raised to the pool's `problems`, with
`scope: "pool"` and `accountsAffected`. The process's own problems, `scope: "process"`:

| Code | Severity | What to do |
|---|---|---|
| `PROVER_MEMORY_LOW` | degraded | The memory limit does not hold the process and `prover.poolSize` proofs at their peak: raise it (see [Sizing the machine](#sizing-the-machine)). |
| `MEMORY_LIMIT_UNKNOWN` | info | No memory limit can be read, so it cannot be checked. |
| `PROOF_BACKLOG` | degraded | Proofs queue longer than some deals can wait; `affectedDeals` names them. Raise `prover.poolSize` if it repeats. |
| `SCHEDULING_LAG` | degraded | The whole process is slow (event-loop lag p99 over 100 ms): give it CPU, or split the pool. |
| `RATE_LIMITED_POOL` | degraded | DMarket answered too many requests with `429`: every account's requests wait it out (see [The rate guard](#the-rate-guard)). |
| `NOTARY_UNAVAILABLE` | degraded | The notary cannot be reached or is busy; proofs back off. |
| `PROCESS_PROXY_IGNORED` | info | A process-wide proxy variable is set; the SDK ignores it (see [A proxy per account](#a-proxy-per-account)). |
| `MANAGEMENT_NOT_LOCAL` | degraded | The TCP listener is on a non-loopback address (see [Transport](#transport)). |

One more pool problem, `scope: "pool"`, is raised from the accounts at any share of the pool:
`ACCOUNTS_WITHOUT_STEAM_PROXY` (info), with `accountsAffected`: two or more accounts hold a Steam token and no Steam
proxy, so they reach Steam from this host's one address.

The process's problems never appear in an account's health (`GET /v2/accounts/{accountId}`, `accounts[]`): only
`GET /v1/health` repeats `PROVER_MEMORY_LOW` for the account `default`, as 1.x showed it.

An account's own problems are those of [Health](#health) (`CYCLE_FAILED` among them), plus `CYCLE_STALLED`
(degraded): its loop has made no progress for five minutes.

**Liveness is not health.** The image's `HEALTHCHECK` asks `GET /v2/live`: a container is unhealthy only while the
process does not answer. One with no account yet is healthy, and so is one whose every account is `down`. Alert on Pool
health, never restart the SDK over it: a restart drops every credential until the push service pushes them again.

#### Pool health fields

`GET /v2/health` answers these fields; a time is an ISO 8601 instant in UTC, or `null` when it is not known.

| Field | Type | |
|---|---|---|
| `alive` | `true` | Always. |
| `configured` | boolean | A push has been accepted since the process started (see [The push service](#the-push-service)). |
| `accountsHeld`, `accountsWithProblems`, `poolSizeLimit` | number | Accounts held, those with an open problem, and `pool.maxAccounts`. |
| `version`, `libraryVersion` | string | The SDK's and the tracker library's versions. |
| `proofPool` | object | `size` (`prover.poolSize`), `running`, `queued` (numbers), and `atRisk`: the deals predicted to miss their deadline, as pool `affectedDeals`. |
| `schedulingLagP99Ms` | number | The event loop's lag, p99, in milliseconds. |
| `memory` | object | `limitBytes` (number or `null` when none can be read), `residentBytes`, `proverBudgetBytes` (`prover.peakMemoryMb` × `prover.poolSize`, 0 with the prover off), `missingBytes` (how far the limit falls short of `residentBytes` plus `proverBudgetBytes`; 0 when it does not). |
| `security` | object | Counts over the last ten minutes: `proxyReplacements10m`, `forcedRemovals10m`, `unauthorized10m`. |
| `problems[]` | object | `code`, `severity`, `scope` (`process` or `pool`), `since`, `message`, `accountsAffected` (number, `null` for a process problem), `affectedDeals`. |
| `accounts[]` | object | The accounts with a problem, or every one with `?accounts=all`, in Account id order: `accountId`, `status`, `publicKey`, `steamId`, `steamWrites`, `steamTokenExpiresAt`, `steamProxy`, `lastHeartbeatAt`, `problems[]` (as on [Health](#health)), `proofs[]`. |

`proofs[]` lists the account's proof requests in the proof pool:

| Field | Type | |
|---|---|---|
| `dealId` | string | The deal the proof is for. |
| `kind` | `status` or `hold_expiry` | A proof of the deal's status, or the one due when its trade hold ends. |
| `state` | `queued`, `proving` or `failing` | Waiting for a slot, holding one, or failed and waiting to be tried again. |
| `deadline` | time or `null` | When the deal is due; a request with none is ordered last and never at risk. |
| `position` | number or `null` | Its 1-based place while `queued`. |
| `predictedFinishAt` | time or `null` | From the requests ahead and recent proof durations; `null` until a proof has finished since the start. |
| `atRisk` | boolean | Predicted to end too close to its deadline. |

`affectedDeals` of an account problem is
`[{"dealId": string, "deadline": time or null, "steamOfferId": string or null, "transactionId": string or null}]`.
DMarket reuses a deal id when a buyer buys the same offer again, and some problems outlive their deal
(`STEAM_CANCEL_PENDING`, `DIRECTIVE_FAILED`, `OFFER_ACCEPTED_AFTER_CANCEL`): `steamOfferId` names the Steam offer of the
attempt a problem is about, and `transactionId` its deal record, as DMarket tracked it when the problem's event came or
tracks it now; either is `null` when unknown. `deadline` is the tracked attempt's only. A problem whose event named no
offer, for a deal DMarket did not track then, is shown under the attempt it tracks now. Of a pool problem, and in
`proofPool.atRisk`, an element is `{"accountId", "dealId", "deadline"}`. For example, on `GET /v1/health`:

```json
{
  "code": "STEAM_CANCEL_PENDING",
  "severity": "degraded",
  "since": "2026-06-16T12:00:00Z",
  "message": "DMarket asks to cancel a Steam offer: with a usable Steam token held, it runs when DMarket issues it again, which it has not for over 35 minutes: the offer can be cancelled by hand on Steam",
  "affectedDeals": [
    { "dealId": "deal-1", "deadline": null, "steamOfferId": "5512345678", "transactionId": null },
    { "dealId": "deal-2", "deadline": null, "steamOfferId": "5512345679", "transactionId": null }
  ]
}
```

#### The rate guard

One rate guard holds the DMarket requests of every account of the process. It counts DMarket's `429` answers over a
sliding 10 seconds. While that count and the requests in flight together reach 40, no new request starts. Above 20
answers in the window, every account's requests are held until the longest `Retry-After` among them (10 s for an
answer without one); Pool health shows `RATE_LIMITED_POOL` while they are. Each account also backs off by itself after
a `429`: the `Retry-After`, or 30 s doubling with each `429` in a row up to 10 minutes, whichever is longer, plus up to a
quarter more at random.

DMarket counts its request limits per account (per Trading API key), not per address, so a pool's accounts do not
share them. Its edge also watches `429` answers per IP address: many of them from one address in a short time block
that address from all of DMarket for about 10 minutes, longer than DMarket waits before it counts an account offline,
so every account of the pool goes offline at once. The rate guard keeps one process well below that. It knows nothing
of another process or client behind the same address, whose `429` answers count too: run one SDK per IP address.

### Removing an account

`DELETE /v2/accounts/{accountId}` stops the account and drops its credentials:

- With open deals it is refused, `409 ACCOUNT_HAS_OPEN_DEALS`, naming them in `details.openDeals`.
- `?force=true` removes it anyway and answers the deals it abandons in `affectedDeals`. An abandoned deal is not
  delivered by this process; it is counted in Pool health's `security.forcedRemovals10m`.
- The account's loop state stays in `dataDir`: pushed again, under any Account id, the Steam account picks it up.

A push never removes an account: one left out of a push stays held. Take it out of your pool file **and** delete it,
or the push service pushes it back.

### Sizing the machine

```
container memory limit ≥ idle + prover.poolSize × prover.peakMemoryMb + 1 GB
```

- **idle**: the SDK holding the pool and heartbeating, no proof running. Measured 352.5 MB resident for 400 accounts
  after an hour (Linux container, Node 22.23.4, 2026-12-09); 105.7 MB for three accounts in a test environment. It
  grows with the number of accounts, not with proofs.
- **`prover.peakMemoryMb`**: one proof's budget, 700 MB by default. One prover process peaked at 597.9 MB (the kernel's
  high-water mark, a test environment, 2026-12-09, 15 proofs). Proofs run in prover processes beside the SDK,
  `prover.poolSize` at most at once, whatever the pool's size; at pool size 4 the whole container peaked at 2 159.9 MB
  over a 105.7 MB idle, under the 3 929.7 MB the formula allows.
- **1 GB**: the reserve for 30 days of uptime: at a growth of up to 30 MB a day, a month needs at most 900 MB more than
  the first hour.
- **Growth**, measured on the 2.0.0-beta build over a 26-hour run at 400 accounts and 200 live deals, with the pool
  pushed again, Steam proxies rotated and the notary down for a while (Linux container, Node 22.23.4, 2026-12-11/12):
  from hour 6 to hour 26 the hourly minima of resident memory fell by about 15 MB a day and the heap after garbage
  collection by about 1.9 MB a day, both by a linear fit, and resident memory ended at 224 MB. No growth, well inside
  the 30 MB a day.

For 400 accounts, at the default `prover.peakMemoryMb`:

| `prover.poolSize` | idle | proofs | uptime reserve | container limit at least |
|---|---|---|---|---|
| 1 | 352.5 MB | 700 MB | 1 024 MB | 2.1 GB |
| 2 | 352.5 MB | 1 400 MB | 1 024 MB | 2.8 GB |
| 4 | 352.5 MB | 2 800 MB | 1 024 MB | 4.2 GB |

For one account, idle is about 110 MB (one key-only account, Linux container, 2026-12-10), so the limit is at least
1.8 GB: `2g` in Compose. A limit of 768 MB, the 1.x budget, leaves less than 700 MB beside the SDK and reports
`PROVER_MEMORY_LOW`.

Keep the margin. Under plain Docker an out-of-memory kill takes one prover process and the SDK lives on; under
Kubernetes on cgroup v2 it takes the whole container, with every account in it.

The SDK checks part of this: its resident memory, read again on every health read, plus `prover.poolSize` ×
`prover.peakMemoryMb` (700 MB by default) against the container's limit, read at start and after each push that adds
accounts, without the uptime reserve. With `prover.enabled: false` no proof slot is counted. `PROVER_MEMORY_LOW` means
the limit falls short of that by `memory.missingBytes`; `MEMORY_LIMIT_UNKNOWN` means no limit could be read, so nothing
was checked. `memory` in Pool health has the figures (`proverBudgetBytes` is the slots' share). More proof slots finish
proofs sooner and cost `prover.peakMemoryMb` each; more accounts cost only idle memory.

Every account's DMarket requests leave from the SDK's own host, not through the account's Steam proxy, which carries
only that account's Steam traffic. A per-address limit on that path (your firewall, NAT gateway or egress filter)
therefore counts the whole pool, not one account: size it for the sum of the accounts. When DMarket answers `429`,
every account's requests wait it out (`RATE_LIMITED_POOL`).

### Transport

The management API takes every account's Trading API key and Steam token.

- **The Unix socket is the way between containers.** `management.socketPath` on a directory both containers mount, as
  in the layout above; the socket is mode 0660, so the push service runs as uid or gid 1000.
- **Never publish the management port.** No `ports:` on the SDK's service, no `-p`: Docker publishes past the host's
  firewall.
- **A push service on another host is allowed only through mTLS or WireGuard terminated on the SDK's host.** The SDK has
  no TLS: a sniffed connection yields the write secret and every credential pushed over it.
- The TCP listener stays on loopback by default. A non-loopback `listenHost` refuses the start (exit code 2) unless
  `management.allowNonLocal` is `true`; with it the SDK logs an error at start and Pool health carries
  `MANAGEMENT_NOT_LOCAL`. With a specific non-loopback address (not `0.0.0.0` or `::`) the container's health check
  cannot reach the listener: set `management.socketPath` too.
- `GET /v2/live` takes no secret and is therefore answered only over the socket or from loopback.

### Secrets

- **A read secret for monitoring, a write secret for the push service.** A stolen read secret reads health and the
  account list and changes nothing.
- Each secret is at least 256 bits: 64 hex or 43 base64url characters, and random. A shorter or low-diversity one
  refuses the start. `openssl rand -hex 32` makes one.
- **Rotation without a restart.** The config holds up to two write and two read secrets, and `SIGHUP` re-reads them
  (and only them):
  1. Add the next secret beside the current one in `config.json`, then `docker compose kill -s HUP sdk`.
  2. Move the push service to it: in the layout above, replace `pool/write-secret`; the next round uses it.
  3. Remove the old secret from `config.json`, then `docker compose kill -s HUP sdk` again.

  The SDK logs `management secrets reloaded`. A file it cannot use keeps the held secrets and logs why; another key
  changed in the file is ignored until a restart, with a warning naming it.
- **The audit trail.** Every push logs `pool push applied` with the peer (`unix` on the socket), the Account id and
  which parts it applied; every removal logs `account removed` with the peer and whether it was forced. Never a value.
  Pool health's `security` counts, over the last ten minutes, proxy replacements, forced removals and `401` answers:
  alert on any you did not cause.

### Process hardening

- **No core dumps.** The image's entry point sets `ulimit -c 0` before Node starts; keep `ulimits: core: 0` in Compose
  too, and `LimitCORE=0` under systemd.
- **Never set `NODE_OPTIONS` with `--inspect`, `--inspect-brk`, `--inspect-port`, `--inspect-wait`,
  `--heapsnapshot-signal` or `--heapsnapshot-near-heap-limit`.** Each would expose the process's memory; the SDK refuses
  to start (exit code 2) and names the flag.
- The image starts Node with `--disable-sigusr1`, so `SIGUSR1` opens no inspector. The [archive](#install-from-the-archive)
  and a [source run](#running-from-source) do not: there, let no other user signal the SDK's process (its own user,
  nothing else running as it).

### Moving an account between processes

From 1.x, from another pool, or to another machine, one Steam account must never be live in two processes:

1. Stop the old process, or remove the account from it (`DELETE /v2/accounts/{accountId}`; on 1.x, stop the SDK).
2. Wait at least **4 minutes**: DMarket leases each offer to create or cancel to one device for that long, fence
   included.
3. Push the account to the new process.

- **Never run two processes on one live `dataDir`.** The SDK takes a lock in `dataDir` at start and refuses to start
  while a live process holds it; nothing checks across machines.
- **Copy a `dataDir` only from a stopped process.** It holds each account's device id: a copy of a live one clones it,
  and DMarket cannot tell the two processes apart.
- A 1.x `dataDir` is used by 2.0 as it is: no file is renamed or moved. The one exception is 1.x's
  `steam-proxy-required`, which the SDK removes once the config sets `steam.proxyRequired` (see
  [A proxy per account](#a-proxy-per-account)).

### Under Kubernetes

- **Out of memory.** Under plain Docker an out-of-memory kill takes a prover process and the SDK lives on
  (`PROVER_KILLED`). Under Kubernetes it can take the whole container, and with it every account of the pool, until the
  push service pushes them again. Size the limit by the formula above, and do not count on a prover's kill being
  contained.
- **Start-up.** The SDK may wait once, about 35 s, for the `dataDir` lock of a container that died (see
  [Configuration](#configuration)) before it listens. Give the container a `startupProbe`, or a liveness probe with an
  initial delay of at least 40 s; Docker's `HEALTHCHECK --start-period=30s` covers it.
- **Probes run inside the container**: an `exec` probe, `node dist/healthcheck.js`, which asks `GET /v2/live` over the
  socket or loopback as the image's `HEALTHCHECK` does. An `httpGet` or `tcpSocket` probe comes from the node's address,
  not loopback: `/v2/live` answers it `401`, and it would need the listener off loopback.

## Migration from 1.x

2.0 runs a 1.x deployment as it is: the 1.x config, the 1.x `dataDir` and a 1.x bot on the `/v1` routes, which are
the account `default` of the process. What to check before you switch, and what to expect after.

**Check the config.** Each of these refuses the start (exit code 2, log line `config is invalid` or naming the cause):

| 1.x had | 2.0 needs |
|---|---|
| a `managementSecret` under 256 bits, or not random | a new one, `openssl rand -hex 32`; push it to the bot too |
| `"listenHost": "0.0.0.0"` or another non-loopback address | `"management": {"allowNonLocal": true}`, or better the Unix socket, `management.socketPath` (see [Transport](#transport)) |
| both `prover.maxConcurrency` and `prover.poolSize` | one of them; `prover.maxConcurrency` alone is read as `prover.poolSize`, 1–4 |
| `NODE_OPTIONS` with `--inspect…` or `--heapsnapshot…` | none of them (see [Process hardening](#process-hardening)) |

**Check what no longer does what it did:**

- **The proxy pin stays on the 1.x account.** 1.1.0-beta pinned an account to a proxy across restarts by the file
  `steam-proxy-required` in `dataDir`. 2.0 keeps that promise for the account `default`, the one a 1.x bot drives:
  it refuses a token without a proxy, so a bot that pushes the proxy with every token, as
  [`examples/seller.mjs`](examples/seller.mjs) does, works unchanged. The other accounts follow `steam.proxyRequired`.
  Setting `steam.proxyRequired` in the config, `true` or `false`, decides for every account, and the SDK then removes
  the file itself at start.
- **Process-wide proxy variables are ignored** (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NODE_USE_ENV_PROXY`), for
  DMarket and the notary as well as Steam. If your 1.x host sent DMarket through one, it now goes direct.
- **The container's health check is liveness only.** It asks `GET /v2/live`, so a container whose account is `down`
  stays healthy. Alert on `GET /v1/health` (or Pool health), not on the container's state.
- **A first key is checked with DMarket.** While DMarket cannot be reached, `PUT /v1/dmarket/key` answers
  `503 DMARKET_UNREACHABLE` and holds nothing: push it again. The 1.x example bot does.
- **Memory.** 1.x's 768 MB per account is too little: under a 768 MB limit the SDK reports `PROVER_MEMORY_LOW` as
  soon as it holds the account. Size the container by [Sizing the machine](#sizing-the-machine): about 2 GB for one
  account. A 1.x config that sets `prover.peakMemoryMb` (640 was 1.x's default) now sets what each proof slot is
  counted for: drop the key, so the check counts 700 MB.

**Switch.** One process per `dataDir`, so stop the old one first:

1. Stop the 1.x SDK: `docker compose stop sdk`. Leave its data volume.
2. Pin the 2.0 image in `compose.yaml` to the digest you [verified](#verify-what-you-run), set `mem_limit`, and
   `docker compose up -d`. The bot pushes both credentials to the new SDK as after any restart.
3. Check `GET /v1/health`: `version` and `libraryVersion` are the new release's, and `lastHeartbeatAt` moves.

**After the switch, the first cycle proves again.** On each account's first cycle under 2.0 its live deals' current
Steam status is reported again and each decisive transition is proved again (see
[Versions and updates](#versions-and-updates)): about one proof per live deal, at about 15–30 s a proof, one at a time
by default. An account with 10 live deals needs about 5 minutes of proving before a new deal's proof runs. DMarket
refuses the repeated proofs and the deals go on; no problem is raised. Switch outside your busiest hours.

**From several 1.x processes to a pool.** One account at a time, or all of them in one window:

1. Stop the account's 1.x process.
2. Wait at least 4 minutes (see [Moving an account between processes](#moving-an-account-between-processes)).
3. Add the account to the push service's pool file under an Account id of your choice; its next round pushes it.
   Expect the same first-cycle proofs as above, now shared by the pool's `prover.poolSize` slots.

The account's 1.x bot keeps reading the deal feed and confirming offers through the Trading API and Steam Guard as
before; only the pushes to the SDK move to the push service. Do not leave the 1.x bot pushing to `/v1` of the pool: it
would hold the account a second time as `default` (refused `DMARKET_ACCOUNT_HELD` or `STEAM_ACCOUNT_HELD` when the
pool already holds it).

## Troubleshooting

`GET /v1/health` lists the open problems; each clears by itself once its cause is gone. Grouped by what to do:

**Push or fix a credential:** `DMARKET_KEY_MISSING`, `DMARKET_AUTH_FAILED`, `DMARKET_KEY_ACCOUNT_CHANGED`,
`STEAM_TOKEN_MISSING`, `STEAM_TOKEN_EXPIRED`, `STEAM_TOKEN_EXPIRING`, `STEAM_WRONG_ACCOUNT`, `STEAM_SESSION_REJECTED`,
`STEAM_PROXY_MISSING` (push the token with its proxy).

**Fix the host:** `CLOCK_SKEW` (sync the clock), `DMARKET_UNREACHABLE` and `STEAM_UNREACHABLE` (network),
`STEAM_PROXY_UNREACHABLE` (the account's proxy),
`PROVER_MEMORY_LOW` and `PROVER_KILLED` (memory).

**Fix the account on DMarket:** `STEAM_NOT_LINKED`.

**Fix the config:** `STEAM_WRITES_DISABLED`, `PROVER_DISABLED`.

**Update the SDK:** `SDK_UPDATE_DUE`, `SDK_UPDATE_REQUIRED`.

**Waits by itself:** `STEAM_RATE_LIMITED`, `NOTARY_UNAVAILABLE`, `NOTARY_NOT_ADMITTED`, `PROOF_FAILED`,
`DIRECTIVE_FAILED`. Look closer only if one stays.

**Act now:** `STEAM_CANCEL_PENDING`: push a Steam token, and do not confirm that offer. `OFFER_ACCEPTED_AFTER_CANCEL`:
contact DMarket support with the deal id.

The full table is in [Health](#health).

## Verify what you run

Every release's image is signed by digest with [cosign](https://docs.sigstore.dev/cosign/) (3 or later), keyless
through Sigstore, by the CircleCI pipeline that builds it. Check the signature on the digest itself, then run that
digest, never a tag: a tag can be moved, a digest cannot.

1. Take the release's digest from its [GitHub Release](https://github.com/dmarket/p2p-sdk/releases) (the **Image**
   section: `Digest sha256:…`), or read the tag's current one:

   ```bash
   docker buildx imagetools inspect ghcr.io/dmarket/p2p-sdk:2.0.1-beta --format '{{json .Manifest}}' | jq -r .digest
   ```

2. Verify the signature on that digest. The signer and issuer are the release pipeline's, the same as the
   **Verify** section of each GitHub Release prints:

   ```bash
   cosign verify ghcr.io/dmarket/p2p-sdk@sha256:<digest> \
     --certificate-identity https://circleci.com/api/v2/projects/0b7b816d-5a9d-412b-917c-f8fe14c26d1a/pipeline-definitions/d4d5e350-eae4-50ed-a827-99b27acfb08f \
     --certificate-oidc-issuer https://oidc.circleci.com/org/ccd3b83d-9d87-493f-b474-0a0dc676cea3
   ```

3. Run exactly what was verified, by digest:

   ```bash
   docker run -d --name dmarket-p2p-sdk --restart unless-stopped --memory 2g --ulimit core=0 \
     -v "$PWD/config.json:/config/config.json:ro" -v dmarket-p2p-sdk-data:/data \
     -e DMARKET_SDK_CONFIG=/config/config.json \
     ghcr.io/dmarket/p2p-sdk@sha256:<digest>
   ```

   In Compose, pin the service's image the same way; the version tag before `@` is only a label, the digest decides:

   ```yaml
       image: ghcr.io/dmarket/p2p-sdk:2.0.1-beta@sha256:<digest>
   ```

The Linux archives come with `SHA256SUMS` and its Sigstore bundle. Verify the list, then the archive:

```bash
cosign verify-blob SHA256SUMS --bundle SHA256SUMS.sigstore.json \
  --certificate-identity https://circleci.com/api/v2/projects/0b7b816d-5a9d-412b-917c-f8fe14c26d1a/pipeline-definitions/d4d5e350-eae4-50ed-a827-99b27acfb08f \
  --certificate-oidc-issuer https://oidc.circleci.com/org/ccd3b83d-9d87-493f-b474-0a0dc676cea3
sha256sum -c SHA256SUMS --ignore-missing
```

The tracker library inside, `@dmarket/p2p-tracker-headless`, is attested by its own release pipeline: the tarball npm
serves for the version `GET /v1/health` names as `libraryVersion` (2.0.1-beta in this release) verifies with

```bash
npm pack @dmarket/p2p-tracker-headless@2.0.1-beta
cosign verify-blob-attestation dmarket-p2p-tracker-headless-2.0.1-beta.tgz \
  --bundle dmarket-p2p-tracker-headless-2.0.1-beta.tgz.sigstore.json --type slsaprovenance1 \
  --certificate-identity https://circleci.com/api/v2/projects/3443118d-c5bf-4ce8-8eec-9b8247ae948d/pipeline-definitions/045c3bb8-7414-5a87-b971-5732b4f80a38 \
  --certificate-oidc-issuer https://oidc.circleci.com/org/ccd3b83d-9d87-493f-b474-0a0dc676cea3
```

with the bundle from the library's
[GitHub Release](https://github.com/dmarket/p2p-tracker-core/releases/tag/v2.0.1-beta).

## Install from the archive

Each release also ships a self-contained Linux archive per architecture,
`dmarket-p2p-sdk-<version>-linux-<amd64|arm64>.tar.gz`: Node.js (the version the image runs), the built SDK and its
production dependencies, nothing to install. [Verify it](#verify-what-you-run) first, then:

```bash
sudo tar -xzf dmarket-p2p-sdk-2.0.1-beta-linux-amd64.tar.gz -C /opt
sudo ln -sfn /opt/dmarket-p2p-sdk-2.0.1-beta-linux-amd64 /opt/dmarket-p2p-sdk
/opt/dmarket-p2p-sdk/bin/dmarket-p2p-sdk /etc/dmarket-p2p-sdk/config.json
```

Outside a container, keep `listenHost` at its default, `127.0.0.1`, and run your bot on the same host. Under systemd,
with a user of its own that owns `dataDir` and alone can read the config:

```ini
[Unit]
Description=DMarket P2P SDK
After=network-online.target
Wants=network-online.target

[Service]
User=dmarket-p2p
ExecStart=/opt/dmarket-p2p-sdk/bin/dmarket-p2p-sdk /etc/dmarket-p2p-sdk/config.json
Restart=on-failure
MemoryMax=2G
LimitCORE=0
NoNewPrivileges=yes

[Install]
WantedBy=multi-user.target
```

`systemctl stop` sends `SIGTERM`: the SDK ends its prover processes and exits with code 0.

## Configuration

One JSON file, read once at start; its path is the first argument or `DMARKET_SDK_CONFIG`. An unknown key, a value
of the wrong type or one out of range stops the SDK with exit code 2 and the log line `config is invalid`; the error
names the key and never quotes its value.

| Key | Default | Allowed |
|---|---|---|
| `managementSecret` | — | one write secret, as in 1.x; or `management.writeSecrets` (one of the two is required). At least 256 bits: 64 hex or 43 base64url characters, random; a shorter or low-diversity secret refuses the start |
| `management.writeSecrets` | — | one or two secrets that push, patch, remove and read (see [Secrets](#secrets)) |
| `management.readSecrets` | none | up to two secrets that only read |
| `management.socketPath` | none | an absolute path for a Unix socket the API also listens on, mode 0660 |
| `management.allowNonLocal` | `false` | `true` lets `listenHost` be a non-loopback address; without it such a start is refused |
| `dataDir` | required | not blank; each Steam account's loop state goes in an owner-only directory of its own under it |
| `listenHost` | `127.0.0.1` | the address the management API listens on: loopback unless `management.allowNonLocal` |
| `listenPort` | `8790` | 1–65535 |
| `dmarketBaseUrl` | `https://api.dmarket.com` | the DMarket API |
| `steamWrites` | `true` | `false` creates and cancels no Steam offer, whatever DMarket asks: for an account that only buys. The default for an account whose push does not set its own |
| `pool.maxAccounts` | `500` | 1–1000 accounts in the process |
| `prover.enabled` | `true` | `false` makes no proof, and without one no deal advances (see [Proofs](#proofs)) |
| `prover.notaryUrl` | `wss://api.dmarket.com/provenance/v1/` | a `ws://` or `wss://` URL |
| `prover.poolSize` | `1` | 1–4 proofs at once across the process; 1.x's `prover.maxConcurrency` is read as this key |
| `prover.proofsPerChild` | `1` | 1–5 proofs per prover process before it is ended |
| `prover.threadCount` | `2` | 1–16 prover threads per process; each adds about 12 MB to a proof's memory peak |
| `prover.peakMemoryMb` | `700` | above 0: the memory one proof slot is counted for in the memory check |
| `prover.assetsDir` | `null` | where the prover's files are; the tracker library's own by default |
| `steam.proxyRequired` | `false` | `true` refuses a Steam token without a proxy, on every account, while none is held (see [A proxy per account](#a-proxy-per-account)) |

Environment variables: the SDK reads one, and refuses or ignores a few others.

| Variable | Effect |
|---|---|
| `DMARKET_SDK_CONFIG` | the config file's path, when no path is given as the first argument |
| `NODE_OPTIONS` | read by Node; with `--inspect`, `--inspect-brk`, `--inspect-port`, `--inspect-wait`, `--heapsnapshot-signal` or `--heapsnapshot-near-heap-limit` the SDK refuses to start (exit code 2) |
| `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NODE_USE_ENV_PROXY` | ignored by every request of the SDK; set, they raise `PROCESS_PROXY_IGNORED` (see [A proxy per account](#a-proxy-per-account)) |

No credential and no proxy is ever taken from the environment or the config: they come through the management API.
The example bot and push service read theirs from the environment and files; their variables are listed at the top of
[`examples/seller.mjs`](examples/seller.mjs) and [`examples/pool-operator.mjs`](examples/pool-operator.mjs).

The config file holds the management secrets: keep it readable by the SDK's user only. `SIGHUP` re-reads the secrets
and nothing else; any other change needs a restart. The data directory keeps each account's loop state across
restarts; no credential and no proxy is written there.

At start the SDK takes a lock on `dataDir`. When the previous process died without releasing it (a container that was
killed and restarted, or a pod recreated under a new host name), its lock can still look alive for up to 30 s and the
SDK cannot tell by pid; it waits once, 35 s and with a log line saying so, before it takes the lock over, and only then
listens. A lock still refreshed after that wait belongs to a running process, and the start is refused. Under Kubernetes give the
container a `startupProbe` (or an initial delay of at least 40 s) that covers this wait: a liveness or TCP probe that
starts at once kills the container during the wait, and the next start finds the lock lapsed. Under Docker,
`HEALTHCHECK --start-period=30s` or longer is enough.

A process that exits on an uncaught error removes its lock first, so its restart does not wait. A running process
that finds its lock taken by another process, or cannot refresh it three times in a row (15 s; a refresh that hangs
counts once for each period it runs on), stops every account and exits with code 1: two processes on one `dataDir`
would act as one device. A lock lost while the process starts refuses the start before it listens.

## Management API

The 1.x routes, for one Steam account: in 2.0 they are the account `default` of the process, beside the `/v2` routes of
[Running a pool](#running-a-pool). Each requires `Authorization: Bearer <secret>`: a write secret for a push, a read or
write secret for health. Your bot calls them from its own code; the examples below use shell variables, and `printf`
(a shell builtin) keeps the secrets out of the process list.

```bash
export SDK=http://127.0.0.1:8790 SDK_SECRET='<managementSecret>'
```

Push the DMarket Trading API key pair, hex: the 32-byte public key and the secret key as DMarket gives it (64 bytes),
or its 32-byte seed. Push it at every start, and again whenever you rotate the key.

```bash
printf '{"publicKey":"%s","secretKey":"%s"}' "$DMARKET_PUBLIC_KEY" "$DMARKET_SECRET_KEY" |
  curl -sS -i -X PUT "$SDK/v1/dmarket/key" -H "Authorization: Bearer $SDK_SECRET" --data-binary @-
```

Push the Steam access token: at every start, and with a fresh one before the held one expires. With it, every time,
the account's Steam proxy (see [A proxy per account](#a-proxy-per-account)):

```bash
printf '{"accessToken":"%s","proxy":"%s"}' "$STEAM_ACCESS_TOKEN" "$STEAM_PROXY_URL" |
  curl -sS -i -X PUT "$SDK/v1/steam/session" -H "Authorization: Bearer $SDK_SECRET" --data-binary @-
```

Only an account meant to reach Steam from this host's own address leaves `"proxy"` out.

Over the Unix socket, give curl `--unix-socket <socketPath>` and `http://localhost` as the host.

Read the health (see [Health](#health)):

```bash
curl -sS -i "$SDK/v1/health" -H "Authorization: Bearer $SDK_SECRET"
```

| Status | When | `error` |
|---|---|---|
| `204` | a push is held | — |
| `200` | health, unless it is `down` | — |
| `400` | the body is not the JSON object the route takes | `INVALID_BODY` |
| `400` | the key pair is malformed, or DMarket refused it | `INVALID_KEY` |
| `400` | the token is not a Steam access token the SDK will hold: neither the `web` nor the `web:community` audience, a refresh token, expired | `INVALID_TOKEN` |
| `400` | the token push's `proxy` is a string but not an `http://[user:pass@]host:port` URL; nothing is held, the held token and proxy stay | `INVALID_PROXY` |
| `400` | the token push has no `proxy` (or `null`), a proxy is required (`steam.proxyRequired`, or 1.x's pin file on the account `default`), and none is held: push the token with its proxy; nothing is held | `STEAM_PROXY_REQUIRED` |
| `400` | the token push's `proxy` is `null` and a proxy is held: the proxy can be replaced, never dropped; nothing is held | `STEAM_PROXY_LOCKED` |
| `401` | no bearer, or the wrong one; checked before anything else | `UNAUTHORIZED` |
| `404` | no such route | `NOT_FOUND` |
| `405` | a method the route does not take | `METHOD_NOT_ALLOWED` |
| `409` | the key signs for another DMarket account; the held key stays | `DMARKET_KEY_ACCOUNT_CHANGED` |
| `409` | the DMarket or Steam account is already held under another Account id of the process | `DMARKET_ACCOUNT_HELD`, `STEAM_ACCOUNT_HELD` |
| `409` | the account `default` is not held yet and the pool is full | `POOL_FULL` |
| `409` | the token is for another Steam account than the one DMarket links; the held token stays | `STEAM_WRONG_ACCOUNT` |
| `413` | the body is over 16 KiB | `BODY_TOO_LARGE` |
| `500` | the request could not be handled | `INTERNAL` |
| `503` | a key other than the held one, the first included, could not be checked with DMarket; the held key stays, push again | `DMARKET_UNREACHABLE`, or `CLOCK_SKEW` when this host's clock is off |
| `503` | health while it is `down` | — |

DMarket checks every key that is not the held one before it is held, the first one included, Steam token or not. While
DMarket cannot be reached, a first key is answered `503 DMARKET_UNREACHABLE` and nothing is held: push it again.

An error answers `{"error": "<code>", "reason": "<text>"}`. No answer, error or log line carries the secret key, the
Steam token or the proxy. A request's log line records its method, route and status, never its body; a key line names
the key's `publicKey` and a token line its Steam account and what the push did with the proxy (`set`, `unchanged` or
`none`), so the log shows which key and account are held.

An account's errors and warnings are written at most once a minute each: per account and error code, and for the
tracker's events per account, event and deal (or directive), so one deal's repeats never hide another deal's line. The
line after a run held back carries how many were, as `suppressed`; health is not limited.

## Health

`GET /v1/health` is the health of the account `default`; for every account of a pool, see
[Pool health and Liveness](#pool-health-and-liveness). Right after a start, before any push (`503`, since it is
`down`):

```json
{
  "status": "down",
  "problems": [
    {
      "code": "DMARKET_KEY_MISSING",
      "severity": "down",
      "since": "2026-10-23T18:16:23.455Z",
      "message": "push the Trading API key: PUT /v1/dmarket/key",
      "affectedDeals": []
    }
  ],
  "steamTokenExpiresAt": null,
  "steamProxy": "none",
  "lastHeartbeatAt": null,
  "version": "2.0.1-beta",
  "libraryVersion": "2.0.1-beta"
}
```

Once a key is held, the account `default` exists and shows `STEAM_TOKEN_MISSING` until a token is pushed.

`status` is the worst open problem: `down` (the SDK cannot heartbeat as the account, so DMarket counts it absent;
answered with `503`), `degraded` (it heartbeats, but some Steam work or proofs are blocked), or `ok` (no problem, or
`info` ones only). Each problem keeps the time it was first seen in `since`, and `affectedDeals` names the deals it
holds up, with their deadline when known. A problem clears by itself once its cause is gone. `steamProxy` is `set`
while a Steam proxy is held and `none` otherwise; it never shows the proxy.

| Code | Severity | What to do |
|---|---|---|
| `DMARKET_KEY_MISSING` | down | Push the Trading API key. |
| `DMARKET_KEY_ACCOUNT_CHANGED` | degraded | A key for another DMarket account was refused; the held key keeps working. To switch accounts, restart the SDK and push the new key. |
| `DMARKET_AUTH_FAILED` | down | DMarket refused the key (invalid, revoked or banned): push a valid one. If you did not rotate the key yourself, revoke all Trading API keys in the DMarket cabinet now (see [Security](#security)). |
| `CLOCK_SKEW` | down | This host's clock is more than a minute off DMarket's, and every signed request is refused: sync the clock. |
| `DMARKET_UNREACHABLE` | down | No heartbeat has come back for five minutes (network, timeouts or DMarket errors): check the network and `dmarketBaseUrl`. |
| `STEAM_NOT_LINKED` | down | The DMarket account has no Steam account linked: link one on DMarket. |
| `STEAM_TOKEN_MISSING` | degraded | Push a Steam access token. |
| `STEAM_TOKEN_EXPIRED` | degraded | Push a fresh token. |
| `STEAM_TOKEN_EXPIRING` | degraded | Under four hours left: push a fresh token. Under 30 minutes no offer is created and no proof starts. |
| `STEAM_WRONG_ACCOUNT` | degraded | The token is for another Steam account than the one DMarket links to this DMarket account: push a token for the linked one. |
| `STEAM_SESSION_REJECTED` | degraded | Steam refused the session (revoked, or logged out elsewhere): log in again and push the new token. |
| `STEAM_RATE_LIMITED` | degraded | Steam is throttling; the SDK backs off by itself. |
| `STEAM_UNREACHABLE` | degraded | Steam could not be read. Usually passes; check the network if it stays. |
| `STEAM_PROXY_MISSING` | degraded | The account requires a proxy (`steam.proxyRequired`, or 1.x's pin file on the account `default`) and holds none: push the token with its proxy. Until then nothing goes to Steam. |
| `STEAM_PROXY_UNREACHABLE` | degraded | The proxy pushed with the Steam token cannot be reached, so nothing goes to Steam: creating and cancelling offers wait, and neither is reported failed for it. Fix the proxy, or push another one with the token. |
| `SDK_UPDATE_REQUIRED` | degraded | The library is below DMarket's minimum version: update (see [Versions and updates](#versions-and-updates)). The deals in progress are still finished. |
| `SDK_UPDATE_DUE` | info | DMarket's minimum version moves above the library's at the time in `message`: update before then. |
| `NOTARY_UNAVAILABLE` | degraded | The notary cannot be reached or is busy; proofs back off and try again by themselves. Check the network and `prover.notaryUrl` if it stays. |
| `NOTARY_NOT_ADMITTED` | degraded | The notary did not admit the session; proofs wait a minute and try again. |
| `PROVER_KILLED` | degraded | A prover process ran out of memory or past its deadline. The SDK lives and proves again later; raise the memory limit if it repeats. |
| `PROVER_MEMORY_LOW` | degraded | On `GET /v1/health` only, never in an account's health on `/v2`: the process's problem of [Pool health](#pool-health-and-liveness), repeated for `default`. The memory limit (read at start and as accounts are added) leaves less than `prover.peakMemoryMb` per proof slot beside the SDK's memory now. Raise the limit (see [Sizing the machine](#sizing-the-machine)). |
| `PROOF_FAILED` | degraded | A proof for a deal could not be made or delivered; `message` says why. |
| `CYCLE_FAILED` | degraded | The account's last cycle ended in an unexpected error; the next cycle that ends normally clears it. |
| `DIRECTIVE_FAILED` | degraded | Creating or cancelling an offer failed (item gone, trade hold, a Steam error); `message` says which. |
| `STEAM_WRITES_DISABLED` | degraded | DMarket asks this SDK to create or cancel offers while `steamWrites` is `false`, and they go to another device. Set it to `true` on the account that sells. |
| `STEAM_CANCEL_PENDING` | degraded | DMarket asks to cancel an offer and there is no usable Steam token: push one. Until the cancel runs the offer stays open on Steam: do not confirm it. |
| `PROVER_DISABLED` | degraded | The prover is off or its files are missing, and every deal needs a proof: these deals do not advance until it is enabled. |
| `OFFER_ACCEPTED_AFTER_CANCEL` | degraded | An offer DMarket asked to cancel was accepted on Steam: the items changed hands after the deal was cancelled. Contact DMarket support with the deal id. |

Problem codes stay on this machine: none is sent to DMarket.

The SDK logs to stdout, one JSON object per line (`{"ts", "level", "msg", …}`). The first line is `sdk started` with
`version`, `libraryVersion` and `listen`.

## Proofs

Every deal needs proof that Steam really showed the status the SDK reports. The SDK reads that status from Steam
inside a TLS session that DMarket's notary attests (TLSNotary), and sends the proof with its report. A deal does not
advance on a report without one, so a selling account needs the prover on and the memory for it.

The SDK proves in multi-party computation (MPC) mode only: the prover opens the connection to Steam itself, from this
host or through the account's [proxy](#a-proxy-per-account), and the notary takes part in the TLS session without
reaching Steam. The SDK offers no other proof mode.

Proofs run in prover processes apart from the SDK: one is started for a proof and ended after `prover.proofsPerChild`
proofs. Measured in a container, one proof at the default two threads peaks at 510–610 MB of memory and takes 13–19 s of
CPU; `prover.threadCount: 1` needs about 15 MB less and takes longer. On DMarket's notary a proof takes about 15–30 s of
wall time: 13 s for one alone, about 30 s a proof per slot when many queue behind the notary's pacing. One proof runs at
a time by default, for the whole process however many accounts it holds; each more slot of `prover.poolSize` needs about
700 MB more. A prover process that has not connected within 30 s, or is still proving 240 s after, is killed.

- **`PROVER_MEMORY_LOW`**: the SDK compares the container's memory limit (cgroup v2 or v1, read at start and after a
  push that adds accounts) with its own memory now plus `prover.peakMemoryMb` (700 MB) per slot of `prover.poolSize`. Under plain Docker an out-of-memory kill takes the prover process and the SDK lives; under
  Kubernetes it can take the whole container.
- **`PROVER_KILLED`**: a prover process ran out of memory or past its deadline. The SDK reports it and proves again
  later.
- **`prover.enabled: false`** makes no proof and needs no memory for one, so no deal advances: they show as
  `PROVER_DISABLED`, their decisive report is held back, and they wait until their deadline. Leave it on for any
  account that trades.

## Security

What the SDK never does:

- confirm or accept a trade: its only Steam writes are creating an offer and cancelling one, both on DMarket's request;
- generate Steam Guard codes, or read the `identity_secret` or `shared_secret`;
- send anything to Steam's mobile-confirmation endpoints (`mobileconf`);
- act on a trade offer that is not a DMarket deal's.

Where the Steam token goes: to Steam only. For a proof it travels inside the TLS session to Steam that the notary
attests: in TLSNotary the notary sees that session only encrypted, and the proof withholds the part of the request
that carries the token. The token is never sent to DMarket; DMarket requests are signed with the Trading API
key, whose secret half never leaves the SDK either.

### If you receive "You have re-generated your Trading API Keys"

That email means a **new** Trading API key was registered on your DMarket account and every older key, including
the one this SDK is running with, stopped working at that moment. If you did not do it yourself, treat the account
as compromised:

1. In the DMarket cabinet, revoke all Trading API keys (Account → Trading API → *Revoke all*; it asks for your
   password or 2FA). Do this before anything else — a key the attacker registered keeps working until you do.
2. Change your DMarket password and sign out of every browser session.
3. Open your Steam trade offers (`https://steamcommunity.com/my/tradeoffers/sent/`) and cancel any outgoing offer
   you do not recognise, especially one addressed to an account calling itself "DMarket", "D market" or similar.
   DMarket never asks you to send items to an account named DMarket; every P2P deal is a trade with the buyer.
4. Generate a new key and push it to the SDK (`PUT /v1/dmarket/key`) only after step 1.

### How the SDK behaves when the key is refused

A `401` from DMarket is final for a Trading API key: the SDK cannot refresh it. The health endpoint
(`GET /v1/health`) reports the problem `DMARKET_AUTH_FAILED` with severity `down` and answers `503` until a key that
DMarket accepts is pushed; the log carries one `ReLoginNeeded` error line. Heartbeats back off while the key is
refused: 30 seconds, then 1, 2, 4 and 8 minutes, then every 15 minutes. Pushing a new key, or a heartbeat that gets
through, starts the wait over at 30 seconds. Poll `/v1/health` from your bot and page yourself on
`DMARKET_AUTH_FAILED`, because this is exactly what a stolen or rotated key looks like from the inside.

Neither credential is written to disk, logged, or returned by the API or the health output. The logs carry public keys,
Steam ids and deal ids, never a secret.

**Keep the management API on the host.** It accepts the Trading API key and the Steam token, and anyone who can reach
it with a write secret can replace them. Share a network namespace with your bot (the [Quick start](#quick-start)
layout), or a Unix socket ([Transport](#transport)); never publish the port. To report a vulnerability, see
[SECURITY.md](SECURITY.md).

## Versions and updates

Two versions matter: the SDK's own (`version`) and that of the `@dmarket/p2p-tracker-headless` library inside it
(`libraryVersion`). `GET /v1/health` answers both, and the `sdk started` log line carries both. On an image they are
the labels `org.opencontainers.image.version` and `com.dmarket.p2p-tracker-headless.version`:

```bash
docker inspect --format '{{ index .Config.Labels "com.dmarket.p2p-tracker-headless.version" }}' ghcr.io/dmarket/p2p-sdk:2.0.1-beta
```

**Image tags.** A release `X.Y.Z` is tagged `X.Y.Z`, `X.Y` and `latest`. A pre-release such as `2.0.1-beta` gets its
exact tag only, never `X.Y` or `latest`: pin it by that tag, or better by the digest you
[verified](#verify-what-you-run).

**Compatibility.** During the beta, a release may change the config file or the management API;
[CHANGELOG.md](CHANGELOG.md) says what changed. From `1.0.0` the SDK follows Semantic Versioning: an incompatible
change to the config file or the management API only in a major release.

**Upgrading to 2.0 with a 1.x `dataDir`.** On each account's first cycle under 2.0, its live deals' current Steam status
is reported again and each decisive transition is proved again: what 1.x stored does not say which Steam offer it was
about, so 2.0 starts every deal's record over once. With N live deals in the pool, expect about N proofs queued in the
proof pool at once, ordered by deal deadline; at about 15–30 s a proof on DMarket's notary (see [Proofs](#proofs)) that
is roughly N ÷ `prover.poolSize` × 30 s of proving (200 deals at a pool size of 4: about 25 minutes), and a new deal's
proof waits behind them. DMarket refuses a proof of a transition it already holds and the deal goes on as before; the
SDK raises no problem for it. Plan the upgrade outside your busiest hours.

**Updates DMarket requires.** DMarket sets a minimum version for the tracker library (`libraryVersion`), not for the
SDK, so an update can be required whatever the SDK's own version says. `SDK_UPDATE_DUE` (info) means the minimum is
about to move above `libraryVersion`; `SDK_UPDATE_REQUIRED` (degraded) means it already has, and the SDK keeps
finishing the deals it has. Either clears after an update to a release whose `libraryVersion` is at or above the
minimum: change the image tag in `compose.yaml` to the new release (and its verified digest), then
`docker compose up -d`; or install the newer archive.
Your bot pushes both credentials to the new SDK as after any restart.

## Running from source

Node.js 22 or newer.

```bash
git clone https://github.com/dmarket/p2p-sdk.git && cd p2p-sdk
npm ci && npm run build
node dist/main.js /path/to/config.json
```

Outside a container keep `listenHost` at its default, `127.0.0.1`. See [CONTRIBUTING.md](CONTRIBUTING.md) for
development and conventions.

## License

[MIT](LICENSE)
