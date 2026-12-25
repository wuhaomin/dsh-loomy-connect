# DSH Loomy Connect

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

[简体中文](README.md) | English

Exposes the text models bundled with the **Loomy**, **WorkBuddy** and **Trae** desktop apps to [DeepSeek Harness](https://github.com/deepseek-ai) (DSH), without an API key.

The plugin reads each desktop app's on-disk sign-in session and model manifest read-only. Nothing is copied, uploaded, or rewritten. All upstream calls pass through a per-provider rate, concurrency and circuit-breaker guard to keep traffic inside a normal envelope.

| Contribution | Surface | Description |
|---|---|---|
| Model providers | Host | Registers `loomy`, `workbuddy` and `trae` providers; each discovers its model list at startup |
| Settings card | Browser | Three tabs — **Points**, **Models** and **Providers** — under **Settings → Plugin configuration** |
| Upstream guard | Host | Per-provider minimum interval, minute/hour quotas, concurrency cap, bounded exponential backoff and circuit breaker |

## Contents

- [Features](#features)
- [Installation](#installation)
- [Configuration](#configuration)
- [Account protection](#account-protection)
- [Security model](#security-model)
- [Known limitations](#known-limitations)
- [Troubleshooting](#troubleshooting)
- [Further documentation](#further-documentation)
- [License](#license)
- [Disclaimer](#disclaimer)
- [Acknowledgments](#acknowledgments)

## Features

- **Zero configuration**: once installed and enabled, Loomy's models appear directly in DSH's model selector.
- **Model auto-discovery**: the account's model list is fetched at startup; only models with text output are served.
- **Rates and promos**: the settings card's **Models** tab lists every model with its points multiplier (`x3.0`) and flags limited-time free ones, following Loomy's own numbers.
- **Account and credits**: the card's status row shows the signed-in account (masked phone); the **Points** tab shows long-lived and daily credits — read from the same data Loomy's own UI renders from.
- **Model details**: the **Models** tab renders a three-column table of each model's name, context window (when Loomy's list provides it), and points rate; image models are listed after the chat models.
- **Three sources**: Loomy, WorkBuddy (CodeBuddy desktop sign-in) and Trae (CN / SOLO CN / SG / SOLO SG) activate automatically for whichever app is signed in; switch quota sources right in DSH's model selector.
- **Account protection**: independent rate limits and quotas, bounded concurrency, 429/5xx backoff and a circuit breaker per provider; fixed header sets and stable device identifiers — no fingerprint rotation or multi-account pools.
- **Bilingual**: card copy follows the DSH interface language.

## Installation

| | |
|---|---|
| **Loomy / WorkBuddy / Trae desktop app** | At least one installed and signed in |
| **DeepSeek Harness** | `>= 0.1.5-rc.1` |
| **Node.js** | `>= 22` |

From GitHub:

```sh
dsh plugin --profile web add github:wuhaomin/dsh-loomy-connect
dsh web
```

From a local checkout — preferred while developing, since it needs no publish step:

```sh
dsh plugin --profile web add /absolute/path/to/dsh-loomy-connect
dsh web
```

Verifying:

```sh
dsh --profile web --dump-config     # expect `llm-loomy`, `llm-workbuddy`, `llm-trae` entries
```

`--dump-config` only composes the config tree; it does not instantiate the plugin. To confirm the plugin actually boots, run `dsh web` and check for **Loomy** in the model selector.

## Configuration

Paths are auto-detected per platform, so configuration is normally unnecessary. The overrides below target non-standard installs.

| Variable | Overrides |
|---|---|
| `LOOMY_AUTH_FILE` | Loomy sign-in session `auth-session.json` path |
| `LOOMY_CONFIG_FILE` | Loomy model manifest `opencode.json` path |
| `LOOMY_LOCAL_STORAGE_DIR` | Loomy credits cache `Local Storage/leveldb` directory |
| `WORKBUDDY_AUTH_FILE` | WorkBuddy `workbuddy-desktop.info` path |
| `WORKBUDDY_TOKEN` / `WORKBUDDY_REFRESH_TOKEN` / `WORKBUDDY_UID` / `WORKBUDDY_DOMAIN` | Manual WorkBuddy credentials (skips disk discovery) |
| `TRAE_AUTH_FILE` / `TRAE_EDITION` | Trae `storage.json` path and edition (`cn` / `solo` / `sg` / `solo-sg`) |
| `TRAE_TOKEN` / `TRAE_REFRESH_TOKEN` / `TRAE_USER_ID` | Manual Trae credentials (skips disk discovery) |

Resolution order per lookup: **plugin config (`authFile` / `configFile` / `workbuddyAuthFile` / `traeAuthFile` / `traeEdition`) → environment variable → detected default**. Individual providers can be disabled via `providers.loomy` / `providers.workbuddy` / `providers.trae`.

Default paths are probed across macOS and Windows; the first existing path wins:

| Platform | Sign-in session | Model manifest | Credits cache |
|---|---|---|---|
| Windows | `%APPDATA%/loomy/auth-session.json` | `%APPDATA%/loomy-opencode/opencode.json` | `%APPDATA%/loomy/Local Storage/leveldb` |

## Account protection

Each provider owns an `UpstreamGuard`. A logical request (including its retries) occupies one slot so retries never amplify the configured rate.

| Mechanism | Default | Environment variable |
|---|---|---|
| Minimum request interval | 1200 ms | `DLC_MIN_INTERVAL_MS` |
| Requests per minute | 20 | `DLC_MAX_RPM` |
| Requests per hour | 600 | `DLC_MAX_RPH` |
| Max concurrency | 2 | `DLC_MAX_CONCURRENCY` |
| Estimated tokens per hour | 2,000,000 | `DLC_MAX_TOKENS_PER_HOUR` |
| 429/5xx and transport retries | 2, exponential backoff + jitter, honors `Retry-After` | `DLC_MAX_RETRIES` / `DLC_RETRY_BASE_MS` / `DLC_RETRY_MAX_MS` |
| Failure circuit breaker | opens after 5 failures for 60 s, half-open probe | `DLC_CIRCUIT_FAILURE_THRESHOLD` / `DLC_CIRCUIT_COOLDOWN_MS` |

Requests are normalized: each gateway sends only a fixed header set for its provider, Trae's device identifiers are derived once from local `telemetry` and stay stable, and refresh tokens never appear in chat headers. The **Providers** tab of the settings card shows hourly requests, rejections and circuit state.

> The guard keeps traffic within a normal, human-like envelope to reduce the chance of hitting rate limits or risk controls. It does not forge device fingerprints, rotate identities or pool accounts, and cannot guarantee a platform will never restrict an account.

## Security model

| Boundary | Mechanism |
|---|---|
| Network exposure | Every gateway binds `127.0.0.1` only |
| Client authentication | Per-process random secret per gateway, compared with `timingSafeEqual` |
| DNS rebinding | `Host` must be loopback |
| Cross-site simple requests | `Origin`, when sent, must be loopback; request body must be `application/json` |
| Token custody | Each session token is read from disk inside the gateway per request; DSH never holds it; in-memory refreshes are never written back to desktop app files |
| Error redaction | Upstream error messages strip token-shaped strings before reaching the browser |

Threat model: protects against other local processes and against web pages running in the user's browser. It does **not** protect against code running as the same user, which can read the same files the plugin reads.

## Known limitations

- Depends on Loomy's client interface (not an official public API); Loomy updates may require plugin changes.
- The model list and its rates come from Loomy's API; when it is unreachable the plugin falls back to Loomy's generated config, and only then to a built-in snapshot.
- Credits are read from Loomy's local cache — Loomy exposes no credits endpoint. When no cache exists the card omits credits rather than showing 0.
- The model manifest is read at startup; restart DSH after Loomy adds or removes models.
- If the sign-in path is not detected on Windows, set `LOOMY_AUTH_FILE` explicitly.
- WorkBuddy and Trae token refreshes live in memory only; if a refresh fails, sign in again in the desktop app.
- Trae CN / SOLO CN stores credentials in a local `tc` encrypted format; the plugin decodes your own local credential read-only. If the format changes, supply `TRAE_TOKEN` manually.
- Trae's SSE converter follows the public `/api/ide/v1/chat` reference; upstream endpoint or event changes may require updating `src/providers/trae/`.

## Troubleshooting

| Symptom | Cause |
|---|---|
| Card never appears under Plugin configuration | Host half did not register the namespace; see item 4 in [docs/internals.en.md](docs/internals.en.md#browser-half) |
| Plugin listed under Plugins but no card | Same as above — the Plugins tab reflects installed entries, not served namespaces |
| `Cannot read properties of undefined (reading 'authFile')` at boot | Missing runtime `Config` export; see [docs/internals.en.md](docs/internals.en.md#cordis-config-schema) |
| Card shows "not signed in" though Loomy is signed in | Session path not detected; set `LOOMY_AUTH_FILE` |
| `502` on every chat request | Gateway could not read a valid session, usually a path detection problem |
| Model list is stale | Restart DSH or trigger a settings change |
| Credits empty | Loomy has not cached a summary yet, or `LOOMY_LOCAL_STORAGE_DIR` is wrong |
| A provider shows "Not signed in" | That desktop app is signed out or its path was not detected; set `WORKBUDDY_AUTH_FILE` / `TRAE_AUTH_FILE` or the corresponding TOKEN variable |
| `429` or `503` responses | Guard rejected the call (quota or circuit); slow down, raise `DLC_*` limits, and respect `Retry-After` |

## Further documentation

Architecture, gateway, and browser-card constraints are documented in [docs/internals.en.md](docs/internals.en.md) (中文版 [docs/internals.md](docs/internals.md)).

## License

[MIT](LICENSE)

## Disclaimer

- This project is for **personal learning and research only**. It drives your own Loomy / WorkBuddy / Trae accounts on your own machine. Do not use it commercially or beyond reasonable personal use.
- You must comply with each platform's terms of service. Any consequence of using this project — including account restrictions, depleted credits, or service interruption — is yours to bear.
- The author is not liable for any direct or indirect loss arising from the use or misuse of this project.
- This project is not affiliated with, endorsed by, or sponsored by Loomy, iFlytek, WorkBuddy, Tencent, Trae, ByteDance, or DeepSeek. Product names are used to describe compatibility only; trademarks belong to their respective owners.

## Acknowledgments

The DSH provider architecture follows [dsh-workbuddy-connect](https://github.com/corrinehu/dsh-workbuddy-connect) / [dsh-workbuddy-bridge](https://github.com/chunleiding/dsh-workbuddy-bridge) (MIT); WorkBuddy upstream protocol references [workbuddy2api](https://github.com/Sliverkiss/workbuddy2api) (MIT); Trae upstream protocol references [trae-api](https://github.com/A-23187/trae-api) and [trae-local-api](https://github.com/qtfy2021/trae-local-api) (MIT).
