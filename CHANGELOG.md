# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html), and commit messages follow
[Conventional Commits](https://www.conventionalcommits.org/).

## [Unreleased]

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

[Unreleased]: https://github.com/dmarket/p2p-sdk/compare/v1.1.0-beta...main
[1.1.0-beta]: https://github.com/dmarket/p2p-sdk/compare/v1.0.0-beta...v1.1.0-beta
[1.0.0-beta]: https://github.com/dmarket/p2p-sdk/releases/tag/v1.0.0-beta
