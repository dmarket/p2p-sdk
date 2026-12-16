# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html), and commit messages follow
[Conventional Commits](https://www.conventionalcommits.org/).

## [Unreleased]

## [2.0.1-beta] - 2026-12-15

### Added

- Each element of an account problem's `affectedDeals` names `steamOfferId` and `transactionId` (`null` when unknown).
  DMarket reuses a deal id when a buyer buys the same offer again, and a problem that outlives its deal
  (`STEAM_CANCEL_PENDING`, `DIRECTIVE_FAILED`, `OFFER_ACCEPTED_AFTER_CANCEL`) is now kept per attempt, by its Steam
  offer, or by its deal record when its event named no offer: an earlier attempt's problem is no longer merged with
  the tracked one, nor shown with its deadline, and a success or a lease of the new attempt no longer clears or
  prolongs the earlier one's failure. A cancel that names no offer settles every waiting cancel of the deal. A problem
  whose event named no offer, of a deal DMarket did not track then, knows neither and is taken for the attempt tracked
  now. Needs the tracker library 2.0.1-beta.

### Changed

- Built on the tracker library `@dmarket/p2p-tracker-headless` 2.0.1-beta
  ([release notes](https://github.com/dmarket/p2p-tracker-core/releases/tag/v2.0.1-beta)), installed from npm at that
  exact version. Its `ws` is still raised to 8.23.2 by an override.

### Fixed

- The hints of `STEAM_TOKEN_MISSING`, `STEAM_PROXY_UNREACHABLE` and `STEAM_CANCEL_PENDING` on an account of a pool named
  `PUT /v1/steam/session`, which pushes to the account `default`; they now name the account's own
  `PATCH /v2/accounts/{accountId}`, as the other hints already did. The account `default` keeps its `/v1` hints.

## [2.0.0-beta] - 2026-12-11

**Raise the memory limit to 2 GB before upgrading (768 MB degrades: `PROVER_MEMORY_LOW`).** See **Upgrading from
1.x**.

A pool of Steam accounts in one SDK. A 1.x bot with its 1.x config keeps working unchanged for its one account, apart
from the changes under **Changed** and **Upgrading from 1.x**.

### Added

- One SDK process holds up to `pool.maxAccounts` Steam accounts (500 by default, 1–1000), each under an Account id the
  operator chooses, with its own credentials, proxy and loop state. A fault of one account does not stop the others.
- The `/v2` management API: `POST /v2/push` adds and updates many accounts at once, part by part (`dmarketKey`,
  `steam`, `steamWrites`), with one result per account and part (`accepted`, `unchanged` or `refused`), and never
  removes one; `PATCH /v2/accounts/{accountId}` updates one; `DELETE /v2/accounts/{accountId}` removes one, refused
  with open deals unless `?force=true`; `GET /v2/accounts` lists the held accounts a page at a time;
  `GET /v2/accounts/{accountId}` reads one account's health.
- Pool health, `GET /v2/health`: whether the process is configured (`configured: false` after every start, until a
  push is accepted: push the whole pool), how many accounts it holds, its proof pool, memory, the process's own problems
  (`PROOF_BACKLOG`, `SCHEDULING_LAG`, `RATE_LIMITED_POOL`, `ACCOUNTS_WITHOUT_STEAM_PROXY`, `MEMORY_LIMIT_UNKNOWN`,
  `MANAGEMENT_NOT_LOCAL`, …), account problems open on half the pool or more, and the accounts with problems. It answers
  `200` whatever the accounts' health.
- Two problems of one account: `CYCLE_STALLED` (degraded), its loop has made no progress for five minutes, and
  `CYCLE_FAILED` (degraded), its last cycle ended in an unexpected error, cleared by the next cycle that ends normally.
  A 1.x bot sees `CYCLE_FAILED` on `/v1/health` too.
- `GET /v2/live`, the liveness check: no secret, answered only over the Unix socket or from loopback.
- One proof pool for the whole process: `prover.poolSize`, 1–4 proofs at once (1 by default, as in 1.x), whatever the number of
  accounts. Memory is bounded by `idle + prover.poolSize × 700 MB`; the README's "Sizing the machine" has the formula.
- New accounts start their first cycle spread over 90 seconds, at most 20 in any second.
- Read and write management secrets: `management.readSecrets` only read, `management.writeSecrets` also push, patch
  and remove. Up to two of each, re-read on `SIGHUP` without a restart, so a secret is rotated by adding the next one,
  `SIGHUP`, moving the push service, dropping the old one, `SIGHUP`.
- `management.socketPath`: the management API also listens on a Unix socket (mode 0660), the recommended way between
  containers.
- An audit log line for every push (`pool push applied`, with the peer, the Account id and the parts applied) and every
  removal (`account removed`); Pool health's `security` counts proxy replacements, forced removals and `401` answers
  over the last ten minutes. Never a value.
- An account's repeated error or warning is written at most once a minute: per account and error code, and for the
  tracker's events per account, event and deal (or directive). The next line carries the count held back as
  `suppressed`.
- At most one push runs at a time: a second is answered `429 PUSH_IN_PROGRESS` with `Retry-After`. The bearer is
  checked from the headers before any body byte is read, and slow or excess connections are dropped: at most 64 open
  at once, over TCP and the Unix socket together.
- The README's "Running a pool": the layout, the push model, the `/v2` API, Pool health and Liveness, removal, sizing,
  transport, secrets, process hardening, moving an account between processes, and Kubernetes. A push service example,
  `examples/pool-operator.mjs`, that reads Pool health and pushes only what is missing or changed, over the Unix
  socket, and `examples/pool-compose.yaml` to run it beside the SDK.

### Changed

- **The `/v1` routes are the account `default` of the process.** `PUT /v1/dmarket/key`, `PUT /v1/steam/session` and
  `GET /v1/health` take the same bodies and give the same answers as in 1.x, for that one account.
- **Breaking for a 1.x bot: the container's `HEALTHCHECK` now asks `GET /v2/live`:** a container is unhealthy only while
  the SDK does not answer. A container whose one account is offline, or `down`, is no longer reported unhealthy, and one
  with no account pushed yet is healthy. Watch `GET /v1/health` (or Pool health) for the account.
- **Breaking for a 1.x bot: a management secret is at least 256 bits** (64 hex or 43 base64url characters) and random. A
  shorter one, or one of low diversity, now refuses the start (exit code 2). `openssl rand -hex 32` makes one.
- **Breaking for a 1.x bot: a non-loopback `listenHost` refuses the start** (exit code 2) unless
  `management.allowNonLocal` is `true`; with it the SDK logs an error at start and reports `MANAGEMENT_NOT_LOCAL`. A 1.x
  config with `"listenHost": "0.0.0.0"` needs the new key, or the Unix socket instead.
- **Breaking for a 1.x bot: every new key is checked with DMarket before it is held, the first one included.** In 1.x a
  first key was held unchecked; on `/v1` a first key pushed while DMarket is unreachable is now answered
  `503 DMARKET_UNREACHABLE` instead of `204`, and is held once pushed again.
- **1.1.0-beta's per-account Proxy pin gives way to the process-wide `steam.proxyRequired`.** A held proxy still can
  be replaced and never dropped (`STEAM_PROXY_LOCKED`) while the process runs. Set `steam.proxyRequired: true` to
  refuse a token without a proxy on every account (`STEAM_PROXY_REQUIRED`, `STEAM_PROXY_MISSING`).
  `STEAM_PROXY_PIN_FAILED` is gone. A `dataDir` that holds 1.x's `steam-proxy-required` file keeps its account
  `default` fail-closed, as in 1.x, while the config does not set `steam.proxyRequired`; the other accounts follow
  `steam.proxyRequired`. Once the config sets it, `true` or `false`, it decides for every account and the SDK removes
  the file itself at start, saying so in the log.
- No request of the SDK honours a process-wide proxy setting (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`,
  `NODE_USE_ENV_PROXY`): DMarket, the notary and Steam go out directly, or through the account's own Steam proxy for
  Steam. Before, with `NODE_USE_ENV_PROXY=1` set, DMarket and the Steam calls of an account without a proxy went
  through the process-wide proxy. The start-up warning and `PROCESS_PROXY_IGNORED` in health now say DMarket as well
  as Steam, and name `NODE_USE_ENV_PROXY`.
- `prover.maxConcurrency` is read as `prover.poolSize` (setting both refuses the start); its range is now 1–4.
  `prover.peakMemoryMb` is the memory one proof slot is counted for, now 700 MB by default (was 640); with
  `prover.enabled: false` no slot is counted.
- `steamWrites` in the config is the default for an account whose push does not set its own.
- The SDK takes a lock file in `dataDir` and refuses to start while another live process holds it. A lock left by a
  process that died is taken over, after one wait of about 35 s when its holder cannot be judged by pid (a restarted
  container, a recreated pod). A process that exits on an uncaught error removes its lock first, so its restart does
  not wait; one that loses its lock while running (taken by another process, or not refreshed three times in a row, a
  refresh that hangs counting each period) stops every account and exits with code 1, and one that loses it while
  starting refuses the start before it listens. Only the lock's holder settles a 1.x pin file: a start the lock refuses
  leaves it as it is.
- **Breaking for a 1.x bot: the image refuses to start with an inspector or heap-snapshot flag in `NODE_OPTIONS`**
  (`--inspect`, `--inspect-brk`, `--inspect-port`, `--inspect-wait`, `--heapsnapshot-signal` or
  `--heapsnapshot-near-heap-limit`). It also disables core dumps, ignores `SIGUSR1` as an inspector signal, and caps the
  JavaScript heap at 1 GiB.
- Built on the tracker library `@dmarket/p2p-tracker-headless` 2.0.0-beta
  ([release notes](https://github.com/dmarket/p2p-tracker-core/releases/tag/v2.0.0-beta)), installed from npm at that
  exact version; its tarball is attested keyless by the library's release pipeline (README, "Verify what you run").

### Upgrading from 1.x

- **Raise the memory limit to 2 GB before upgrading (768 MB degrades: `PROVER_MEMORY_LOW`).** The memory check
  counts 700 MB per proof slot beside the SDK's own memory, so 1.x's 768 MB for one account leaves too little and the SDK
  reports `PROVER_MEMORY_LOW` as soon as it holds the account. Give one account about 2 GB (`mem_limit: 2g` in the
  example Compose file); the README's "Sizing the machine" has the formula, and "Migration from 1.x" the whole switch.
- **The config and `dataDir` carry over.** A 1.x config starts 2.0 unless its `managementSecret` is under 256 bits or
  its `listenHost` is not loopback (see **Changed**). A 1.x `dataDir` is used as it is: nothing is renamed or moved,
  except that 1.x's `steam-proxy-required` is removed once the config sets `steam.proxyRequired` (see **Changed**).
- **The first cycle proves again.** 1.x's stored deal state does not say which Steam offer it was about, so on each
  account's first cycle under 2.0 its live deals' current status is reported again and each decisive transition is
  proved again: about one proof per live deal, queued by deadline, roughly N ÷ `prover.poolSize` × 30 s of proving for N
  live deals (about 15–30 s a proof on DMarket's notary), with new proofs behind them. DMarket refuses the repeated
  proofs and the deals go on; no problem is raised. Plan the upgrade outside the busiest hours.
- **Moving an account between processes**, from 1.x included: stop the old process, or remove the account from it;
  wait at least 4 minutes; push the account to the new process. Never run two processes on one live `dataDir`, and
  copy a `dataDir` only from a stopped process: a copy of a live one clones the account's device id, and DMarket cannot
  tell the two processes apart. Nothing checks across machines.
- **Under Kubernetes**, give the container a `startupProbe`, or a liveness probe with an initial delay of at least 40 s,
  as an `exec` probe running `node dist/healthcheck.js`: the SDK may wait about 35 s for a dead holder's `dataDir` lock
  before it listens, and `/v2/live` does not answer a probe that comes from the node's address. Docker's
  `HEALTHCHECK --start-period=30s` covers the wait. An out-of-memory kill under plain Docker takes a prover process and
  the SDK lives; under Kubernetes it can take the whole container and every account in it.

## [1.1.0-beta] - 2026-12-01

### Added

- A proxy per Steam account: `PUT /v1/steam/session {accessToken, proxy}` sends that account's Steam calls and the
  Steam side of its proofs through an HTTP CONNECT proxy, `http://[user:pass@]host:port`. DMarket and the notary stay
  direct. A push without `proxy` keeps the held one; a malformed one answers `400 INVALID_PROXY`. The proxy is never
  stored, logged or answered back.
- A proxy is optional, but once set it is never bypassed. The first token held with a proxy pins the account to one,
  across restarts, by the file `steam-proxy-required` in `dataDir`, which holds no part of the proxy. A pinned account
  answers `"proxy": null` with `400 STEAM_PROXY_LOCKED`, and a token pushed without a proxy while none is held since
  start with `400 STEAM_PROXY_REQUIRED`. Deleting the file un-pins the account at the next start. A pinned start
  also pins the tracker library itself, which then refuses the same pushes and sends no Steam request and starts no
  proof while no proxy is held.
- `steam.proxyRequired` in the config (default `false`) pins an account from its first start.
- `STEAM_PROXY_MISSING` in health (degraded): the account is pinned and no proxy is held since start, so nothing goes
  to Steam until the token is pushed with its proxy. Health's `steamProxy` says `set` or `none`, never the proxy.
- `STEAM_PROXY_UNREACHABLE` in health (degraded), naming the deals it holds up: nothing goes to Steam while the proxy
  cannot be reached, there is no fallback to the host's address, and offer creates and cancels wait rather than fail.
- The example bot reads the account's proxy from `STEAM_PROXY_URL_FILE` and sends it with every token push, since a
  restarted SDK holds none; it pushes again on `STEAM_PROXY_MISSING`, and accepts no deal while the proxy is missing
  or down. The example Compose file sets it, and the README's quick start writes it.
- A container `HEALTHCHECK`: the image reports unhealthy while `GET /v1/health` answers `503` (health `down`, a
  refused key included), so it shows in `docker ps` and `docker compose ps`. It reads the port and the management
  secret from the SDK's own config file.
- What to do after DMarket's "You have re-generated your Trading API Keys": steps in the README's Security section
  and in `SECURITY.md`. `DMARKET_AUTH_FAILED`'s message now says to revoke all Trading API keys in the DMarket cabinet
  unless you rotated the key yourself.

### Changed

- `PUT /v1/steam/session` no longer ignores a `proxy` field: a token pushed with one is held with it. A `proxy` that
  is neither a string nor `null` answers `400 INVALID_BODY`. **For a bot that already sends `proxy`:** until now the
  field was ignored and the token was held regardless. Now a malformed proxy is refused (`400 INVALID_PROXY`) and
  nothing is held, and a valid one routes and pins the account. A bot that never sends `proxy` sees no change.
- The README now says that proofs run in MPC mode only: the prover reaches Steam itself, through the account's proxy
  when one is pushed.
- Built on the tracker library `@dmarket/p2p-tracker-headless` 1.5.0-beta
  ([release notes](https://github.com/dmarket/p2p-tracker-core/releases/tag/v1.5.0-beta)): the Steam proxy per
  account and its pin, enforced in the library too; after a refused Trading API key the heartbeat backs off instead
  of retrying every cycle; and the single-trade history read reaches Steam again. The library now brings `undici`, the
  HTTP client its Steam calls go through a proxy with (MIT, listed in `THIRD_PARTY_NOTICES.md`).

## [1.0.0-beta] - 2026-10-28

### Added

- Source code at [github.com/dmarket/p2p-sdk](https://github.com/dmarket/p2p-sdk): one commit, tag and GitHub Release
  per released version, with the same notes and signed files as the release itself.
- Built on the tracker library `@dmarket/p2p-tracker-headless` 1.1.0-beta
  ([release notes](https://github.com/dmarket/p2p-tracker-core/releases/tag/v1.1.0-beta)): among its fixes, a Trading
  API key is sent in the case it was pushed in, a cancel Steam did not confirm is no longer reported as done, and
  `libraryVersion` in health reports the library's real version.
- Project setup: TypeScript build, lint and tests, with CI on Node 22 and 24.
- A guide to running the SDK next to a trading bot: Docker and source runs, the config file, the management API,
  health codes, proofs, security, updates and versions.
- Container image for `linux/amd64` and `linux/arm64`: Node 22 slim pinned by digest, a non-root user, `/data` for
  the loop state, labels with the SDK's and the tracker library's versions. CircleCI builds and smoke-tests it on
  every branch and pushes it to `ghcr.io/dmarket/p2p-sdk` from an approved release branch; a stable release
  also gets its git tag and a GitHub Release.
- Dependabot for the tracker library, the development tools and the image's base.
- Signed releases: the image is signed by digest with cosign, keyless through Sigstore, and a stable release's GitHub
  Release carries Linux archives for `amd64` and `arm64` (Node.js pinned to the image's version, the built SDK and its
  production dependencies, ready to run), their `SHA256SUMS` and its Sigstore bundle.
- A reference Compose file (`examples/compose.yaml`) where the SDK and the bot share a network namespace held by a
  container of its own, so a restart of either keeps the other's network, and an example seller bot
  (`examples/seller.mjs`, no dependencies) that pushes both credentials after every SDK restart and accepts deals.
- The README leads with a trader's path: how the parts fit, prerequisites, a Quick start, the bot's duties, selling,
  buying, several accounts, troubleshooting by action, verifying signatures and installing from the archive.
- Pre-release versions (`X.Y.Z-beta`, `X.Y.Z-rc.1`): released from `release/vX.Y.Z-<pre>` like a stable version, but
  the image gets only its exact tag, never `X.Y` or `latest`, and the GitHub Release is marked a pre-release.

[Unreleased]: https://github.com/dmarket/p2p-sdk/compare/v2.0.1-beta...main
[2.0.1-beta]: https://github.com/dmarket/p2p-sdk/compare/v2.0.0-beta...v2.0.1-beta
[2.0.0-beta]: https://github.com/dmarket/p2p-sdk/compare/v1.1.0-beta...v2.0.0-beta
[1.1.0-beta]: https://github.com/dmarket/p2p-sdk/compare/v1.0.0-beta...v1.1.0-beta
[1.0.0-beta]: https://github.com/dmarket/p2p-sdk/releases/tag/v1.0.0-beta
