import { ImageAttachmentAccess } from "@deepseek-ai/dsh-llm";
import Schema from "@deepseek-ai/schemastery";
import { PiAiAdapter } from "@deepseek-ai/dsh-llm-pi-ai";
import { IncomingMessage, ServerResponse } from "node:http";
import { Context } from "@deepseek-ai/cordis";
import { AttachmentStore, ImageAttachmentRef } from "@deepseek-ai/dsh-attachment";
/**
 * The `localStorage` key Loomy's renderer keeps the sign-in session under.
 *
 * Only the Windows build relies on it: there Loomy keeps the session in the
 * renderer's own storage and never writes the `auth-session.json` sidecar the
 * macOS build leaves in its Electron data dir.
 */
declare const LOOMY_AUTH_SESSION_KEY = "loomy-auth-session";
interface LoomyCredential {
  session: string;
  userId: string;
  /** Already-masked phone number Loomy stores alongside the session, for display only. */
  maskedPhone?: string;
}
/** The first existing auth file, or the primary platform default when none yet. */
declare function defaultLoomyAuthPath(): string;
/** The first existing config file, or the primary platform default when none yet. */
declare function defaultLoomyConfigPath(): string;
declare function parseLoomyAuth(text: string): LoomyCredential | undefined;
/**
 * Every session cached in one LevelDB log, oldest first.
 *
 * The log is append-only, so several records can share the key; `loggedInAt`
 * decides which is current rather than file order.
 */
declare function extractLoomyAuthSessions(text: string): LoomyCredential[];
/** The newest session in Loomy's localStorage, or undefined when there is none. */
declare function readLoomySessionFromStorage(dir?: string): Promise<LoomyCredential | undefined>;
declare function readLoomyCredential(authFile?: string): Promise<LoomyCredential>;
interface LoomyModel {
  id: string;
  name: string;
  /**
   * Context window in tokens, exactly when the source carries one.
   *
   * Loomy's `/v1/models` fills `context_length` for chat models but leaves it
   * off some image generators, and the offline snapshot should not invent
   * numbers either — `undefined` means unknown, which the card renders as
   * `未提供` instead of a plausible-looking guess.
   */
  contextWindow: number | undefined;
  maxTokens: number | undefined;
  supportsImages: boolean;
  reasoning: boolean;
  /** Points multiplier Loomy prints in the model name — 3 for `x3.0`. */
  rate?: number;
  /** Promotional label Loomy prints in the model name, e.g. 限时免费. */
  promo?: string;
  /** True for image generators: listed for reference, never served to DSH. */
  image?: boolean;
}
/** Parse Loomy's `/v1/models` response; every entry that has an id survives. */
declare function parseLoomyApiModels(text: string): readonly LoomyModel[];
/** Parse Loomy's generated OpenCode config, the source the macOS build writes. */
declare function parseLoomyModels(text: string): readonly LoomyModel[];
/**
 * The account's model list.
 *
 * Loomy's `/v1/models` is authoritative and carries the rates, so it is the
 * preferred source; the generated OpenCode config is the fallback for builds
 * or sessions where the API cannot be reached.
 */
declare class LoomyCatalog {
  private served;
  private discovered;
  /** Models DSH can actually call. */
  current(): readonly LoomyModel[];
  /** Everything Loomy lists, image generators included, for the card to show. */
  all(): readonly LoomyModel[];
  private accept;
  refreshFromApi(credential: LoomyCredential, signal?: AbortSignal): Promise<void>;
  refreshFromFile(configFile?: string): Promise<void>;
}
/**
 * Shared upstream-protection guard for every provider this plugin proxies.
 *
 * The goal is to keep traffic inside a normal, human-like envelope so a local
 * agent loop cannot trip an upstream rate limit or risk the account: a minimum
 * gap between requests, bounded concurrency, minute/hour quotas, bounded
 * exponential backoff with jitter on 429/5xx, and a circuit breaker that stops
 * hammering an upstream that is already failing. It never forges device
 * fingerprints or tries to evade platform controls — it simply avoids abuse.
 *
 * @module dsh-loomy-connect/guard
 */
type GuardErrorKind = 'quota_exceeded' | 'circuit_open' | 'rate_limited';
type CircuitState = 'closed' | 'open' | 'half-open';
interface GuardOptions {
  /** Shortest gap between two accepted upstream calls, in milliseconds. */
  minIntervalMs?: number;
  /** Sliding-window request ceiling per minute. */
  maxRequestsPerMinute?: number;
  /** Sliding-window request ceiling per hour. */
  maxRequestsPerHour?: number;
  /** Maximum simultaneous in-flight upstream calls. */
  maxConcurrency?: number;
  /** Sliding-window estimated token ceiling per hour. */
  maxTokensPerHour?: number;
  /** Maximum retries when establishing an upstream connection. */
  maxRetries?: number;
  /** Base delay for exponential backoff, in milliseconds. */
  retryBaseMs?: number;
  /** Upper bound for one backoff delay, in milliseconds. */
  retryMaxMs?: number;
  /** Consecutive failures before the circuit opens. */
  failureThreshold?: number;
  /** How long the circuit stays open before a half-open probe. */
  cooldownMs?: number;
  /** Injectable clock for tests. */
  now?: () => number;
  /** Injectable cancellable sleep for tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}
interface GuardStats {
  /** Calls that reached an upstream attempt (retries excluded). */
  requests: number;
  /** Calls rejected before reaching an upstream (quota or circuit). */
  rejected: number;
  /** Retry attempts performed after a 429/5xx or transport error. */
  retries: number;
  /** Calls whose final upstream answer was not ok. */
  failures: number;
  circuit: CircuitState;
  /** Requests in the last 60 seconds. */
  requestsLastMinute: number;
  /** Requests in the last 60 minutes. */
  requestsLastHour: number;
  /** Estimated tokens in the last 60 minutes. */
  tokensLastHour: number;
  /** Currently in-flight upstream calls. */
  active: number;
}
declare class GuardError extends Error {
  readonly kind: GuardErrorKind;
  readonly retryAfterMs?: number | undefined;
  constructor(kind: GuardErrorKind, message: string, retryAfterMs?: number | undefined);
}
/** Parse `Retry-After` in seconds or HTTP-date form; `undefined` when absent. */
declare function parseRetryAfter(value: string | null, now?: () => number): number | undefined;
/** Rough token estimate for quota accounting; deliberately conservative. */
declare function estimateRequestTokens(body: string): number;
/**
 * One guard instance per upstream provider.
 *
 * `run` acquires a single slot for the whole logical request, including its
 * retries, so retrying an upstream failure never amplifies the configured rate.
 */
declare class UpstreamGuard {
  private readonly now;
  private readonly sleep;
  private readonly minIntervalMs;
  private readonly maxRequestsPerMinute;
  private readonly maxRequestsPerHour;
  private readonly maxConcurrency;
  private readonly maxTokensPerHour;
  private readonly maxRetries;
  private readonly retryBaseMs;
  private readonly retryMaxMs;
  private readonly failureThreshold;
  private readonly cooldownMs;
  private requestTimes;
  private tokenTimes;
  private active;
  private concurrencyWaiters;
  private lastAcceptedAt;
  private queue;
  private consecutiveFailures;
  private openedAt;
  private state;
  private halfOpenInFlight;
  private requests;
  private rejected;
  private retries;
  private failures;
  constructor(options?: GuardOptions);
  /** A snapshot of the guard's counters, safe to expose in a status document. */
  stats(): GuardStats;
  /** Forget all counters and close the circuit (for status-card refresh). */
  reset(): void;
  /**
   * Execute one upstream call under the guard.
   *
   * Retries only the *connection-establishment* phase: once a 2xx response is
   * returned, its body is streamed to the caller and is never replayed.
   */
  run(estimatedTokens: number, attempt: () => Promise<Response>, signal?: AbortSignal): Promise<Response>;
  private prune;
  private refreshCircuit;
  /**
   * Serialize admission so the minimum interval and the concurrency ceiling
   * cannot be raced by parallel requests arriving in the same tick.
   */
  private acquire;
  private wakeConcurrencyWaiters;
  /** Returns true when another attempt should be made. */
  private backoff;
}
/** Build a fixed header set; callers cannot smuggle arbitrary headers upstream. */
declare function normalizeHeaders(entries: Record<string, string | undefined>): Record<string, string>;
/** Guard options parsed from environment variables, shared by all providers. */
declare function guardOptionsFromEnv(): GuardOptions;
interface GatewayHandler<Credential = unknown> {
  /** Provider id used in the `/v1/models` payload. */
  provider: string;
  /** Current model ids DSH is allowed to request. */
  models(): readonly {
    id: string;
  }[];
  /** Resolve the provider's own credential from disk, on demand. */
  credential(): Promise<Credential>;
  /** Normalize an OpenAI chat-completions body for this provider's upstream. */
  prepareBody(source: string): string;
  /** Send the normalized body upstream and return the raw SSE response. */
  chatStream(credential: Credential, body: string, signal: AbortSignal): Promise<Response>;
  /** Per-provider protection guard. */
  guard: UpstreamGuard;
  logger?: {
    warn(...args: unknown[]): void;
  };
}
interface ProviderGateway {
  ready: Promise<void>;
  baseUrl(): string;
  token(): string;
  close(): Promise<void>;
}
/** Keep session-shaped strings and upstream details out of local error replies. */
declare function redactUpstreamError(value: unknown): string;
declare function createProviderGateway<Credential>(options: {
  handler: GatewayHandler<Credential>;
}): ProviderGateway;
type LoomyShim = ProviderGateway;
/**
 * Where the desktop app's auth file lives. A thunk is accepted so the value the
 * Plugin configuration card writes takes effect on the next request instead of
 * only after a Harness restart — the shim is built before settings attach.
 */
type LoomyAuthFile = string | (() => string | undefined);
interface LoomyShimOptions {
  catalog: LoomyCatalog;
  authFile?: LoomyAuthFile;
  logger?: {
    warn(...args: unknown[]): void;
  };
  /** Override the Loomy upstream guard (defaults to env-configured guard). */
  guard?: UpstreamGuard;
}
/** Resolve a possibly-dynamic auth-file location at call time. */
declare function resolveAuthFile(value: LoomyAuthFile | undefined): string | undefined;
declare function createLoomyShim(options: LoomyShimOptions): LoomyShim;
declare const LOOMY_PROVIDER = "loomy";
/**
 * Host services the adapter needs to carry images through pi-ai.
 *
 * DSH 0.2.x resolves the deployment's durable attachment store per request and
 * rejects an image-bearing conversation without one (`UNSUPPORTED_CONTENT`), so
 * the plugin has to forward these two hooks from its cordis context. Both stay
 * optional: a profile with no attachment service simply cannot carry images.
 */
interface LoomyAdapterHost {
  /** The deployment's durable attachment store, resolved per request. */
  resolveAttachments?: () => AttachmentStore | undefined;
  /** Bridge one stored attachment reference into the current execution world. */
  resolveImageAccess?: (attachments: AttachmentStore, ref: ImageAttachmentRef) => ImageAttachmentAccess | undefined;
}
/** What {@link createLoomyAdapter} hands back. */
interface LoomyAdapter {
  adapter: PiAiAdapter;
  /** Rebuild the adapter's provider snapshot; call after a catalog update. */
  invalidate(): void;
}
declare function createLoomyAdapter(catalog: LoomyCatalog, shim: LoomyShim, host?: LoomyAdapterHost): LoomyAdapter;
declare const LOOMY_API_BASE = "https://loomyad.xunfei.cn/api/v1";
declare class LoomyUpstreamClient {
  /**
   * The account's model list, carrying Loomy's own rate labels.
   *
   * Preferred over Loomy's generated OpenCode config: it is the same list the
   * app renders, it exists on every platform, and it is the only source that
   * says what each model costs.
   */
  models(credential: LoomyCredential, signal?: AbortSignal): Promise<string>;
  chatStream(credential: LoomyCredential, body: string, signal?: AbortSignal): Promise<Response>;
}
/** Preserve tool calls; add the options Loomy sends for agent conversations. */
declare function prepareLoomyBody(source: string): string;
/**
 * Shared loopback gates for the plugin's local HTTP surfaces: the credential
 * shim and the same-origin web-status route. Both are only ever meant to be
 * addressed through the machine's loopback interface.
 *
 * @module dsh-loomy-connect/loopback
 */
/**
 * A `Host` header value names loopback. A DNS-rebinding page (an attacker
 * domain re-resolved to 127.0.0.1) still sends its own domain in `Host`, so
 * this check drops those before any routing happens.
 */
declare function loopbackHost(value: string | undefined): boolean;
/**
 * A browser-sent `Origin` must be loopback. Non-browser clients (the OpenAI
 * client pi-ai drives) send no `Origin` at all and pass.
 */
declare function loopbackOrigin(value: string | undefined): boolean;
/** Minimal model shape a provider's catalog exposes to the adapter. */
interface ProviderModel {
  id: string;
  name: string;
  contextWindow?: number;
  maxTokens?: number;
  supportsImages?: boolean;
  reasoning?: boolean;
  /** Language-neutral billing multiplier, e.g. `x0.79`. */
  rate?: string;
  /** Promotional label, e.g. 限时免费. */
  promo?: string;
}
interface ProviderAdapterOptions {
  provider: string;
  displayName: string;
  models(): readonly ProviderModel[];
  /** Per-process gateway secret, never the desktop app's session token. */
  token(): string;
  host?: LoomyAdapterHost;
}
/** Build the adapter pointing at a provider's own loopback gateway. */
declare function createProviderGatewayAdapter(options: ProviderAdapterOptions & {
  baseUrl(): string;
}): PiAiAdapter;
declare const WORKBUDDY_AUTH_FILE_ENV = "WORKBUDDY_AUTH_FILE";
declare const WORKBUDDY_TOKEN_ENV = "WORKBUDDY_TOKEN";
interface WorkBuddyCredential {
  accessToken: string;
  refreshToken?: string;
  /** Epoch milliseconds, when the on-disk document carries an expiry. */
  expiresAtMs?: number;
  uid?: string;
  domain?: string;
  enterpriseId?: string;
  nickname?: string;
}
interface WorkBuddyRefreshOutcome {
  accessToken: string;
  refreshToken?: string;
  expiresInSec?: number;
  domain?: string;
}
interface WorkBuddyAuthStatus {
  state: 'signed-in' | 'signed-out';
  account?: string;
  expiresAtMs?: number;
}
/** Platform-default candidate paths for the WorkBuddy desktop auth file. */
declare function defaultWorkBuddyAuthCandidates(): string[];
/** Parse either the nested OAuth document or the flat panel document. */
declare function parseWorkBuddyAuth(text: string): WorkBuddyCredential | undefined;
interface WorkBuddyAuthStoreOptions {
  authFile?: () => string | undefined;
  refresh?: (credential: WorkBuddyCredential) => Promise<WorkBuddyRefreshOutcome>;
}
/**
 * Resolves the active credential at request time, with a single-flight refresh
 * when the access token is near expiry. Never writes to the desktop app's files.
 */
declare class WorkBuddyAuthStore {
  private readonly options;
  private cached;
  private refreshInFlight;
  constructor(options?: WorkBuddyAuthStoreOptions);
  private candidates;
  private readDisk;
  /** Read-only sign-in summary, never refreshes and never throws. */
  status(): Promise<WorkBuddyAuthStatus>;
  /** Current credential without refreshing. */
  current(): Promise<WorkBuddyCredential | undefined>;
  /** Credential ready for an upstream call, refreshed once if near expiry. */
  resolve(): Promise<WorkBuddyCredential>;
}
/** Chat headers: the refresh token must never accompany a chat request. */
declare function workbuddyChatHeaders(credential: WorkBuddyCredential): Record<string, string>;
/** Normalize an OpenAI chat body for the WorkBuddy upstream. */
declare function prepareWorkBuddyBody(source: string): string;
declare class WorkBuddyUpstreamClient {
  chatStream(credential: WorkBuddyCredential, body: string, signal?: AbortSignal): Promise<Response>;
  refreshToken(credential: WorkBuddyCredential): Promise<WorkBuddyRefreshOutcome>;
  /** Fetch the account's CLI-agent model roster. */
  models(credential: WorkBuddyCredential): Promise<readonly ProviderModel[]>;
  /** Aggregated remaining credits, for the status card. */
  credits(credential: WorkBuddyCredential): Promise<number | undefined>;
}
/** Parse the `data` object of WorkBuddy's `/console/enterprises/personal/models`. */
declare function parseWorkBuddyModels(text: string): readonly ProviderModel[];
/** Offline fallback CLI roster observed on the CN endpoint. */
declare const FALLBACK_WORKBUDDY_MODELS: readonly ProviderModel[];
declare class WorkBuddyCatalog {
  private served;
  current(): readonly ProviderModel[];
  refreshFromApi(client: WorkBuddyUpstreamClient, credential: WorkBuddyCredential): Promise<void>;
}
declare const WORKBUDDY_PROVIDER = "workbuddy";
declare const WORKBUDDY_DISPLAY_NAME = "WorkBuddy";
interface WorkBuddyProviderStatus extends WorkBuddyAuthStatus {
  modelCount: number;
  guard: GuardStats;
}
interface WorkBuddyProvider {
  gateway: ProviderGateway;
  adapter: PiAiAdapter;
  catalog: WorkBuddyCatalog;
  auth: WorkBuddyAuthStore;
  guard: UpstreamGuard;
  status(): Promise<WorkBuddyProviderStatus>;
  refresh(): Promise<void>;
}
interface WorkBuddyProviderOptions {
  authFile?: () => string | undefined;
  guard?: UpstreamGuard;
  logger?: {
    warn(...args: unknown[]): void;
  };
  host?: LoomyAdapterHost;
}
declare function createWorkBuddyProvider(options?: WorkBuddyProviderOptions): WorkBuddyProvider;
declare const TRAE_AUTH_FILE_ENV = "TRAE_AUTH_FILE";
declare const TRAE_TOKEN_ENV = "TRAE_TOKEN";
declare const TRAE_EDITION_ENV = "TRAE_EDITION";
type TraeEdition = 'cn' | 'solo' | 'sg' | 'solo-sg';
interface TraeCredential {
  token: string;
  refreshToken?: string;
  userId?: string;
  expiredAtMs?: number;
  edition: TraeEdition;
  /** Stable machine/device identifiers derived from the local profile. */
  machineId: string;
  deviceId: string;
  osVersion: string;
  deviceType: string;
}
interface TraeRefreshOutcome {
  token: string;
  refreshToken?: string;
  expiredAtMs?: number;
}
interface TraeAuthStatus {
  state: 'signed-in' | 'signed-out';
  edition?: TraeEdition;
  account?: string;
  expiredAtMs?: number;
}
/** Candidate `storage.json` paths, ordered by edition. */
declare function defaultTraeAuthCandidates(): {
  edition: TraeEdition;
  path: string;
}[];
declare function parseTraeAuthText(text: string): {
  token: string;
  refreshToken?: string;
  userId?: string;
  expiredAtMs?: number;
  device: {
    telemetryMachineId?: string;
    telemetryDevDeviceId?: string;
    telemetrySqmId?: string;
  };
} | undefined;
interface TraeAuthStoreOptions {
  authFile?: () => string | undefined;
  edition?: () => TraeEdition | undefined;
  refresh?: (credential: TraeCredential) => Promise<TraeRefreshOutcome>;
}
declare class TraeAuthStore {
  private readonly options;
  private cached;
  private refreshInFlight;
  private readonly processDevice;
  constructor(options?: TraeAuthStoreOptions);
  private candidates;
  private readDisk;
  status(): Promise<TraeAuthStatus>;
  current(): Promise<TraeCredential | undefined>;
  resolve(): Promise<TraeCredential>;
}
/** Refresh endpoint host and client id per edition. */
declare function traeRefreshTarget(edition: TraeEdition): {
  host: string;
  clientId: string;
};
/** Decode a `tc`-prefixed base64 value back to its UTF-8 JSON text. */
declare function decodeTcValue(base64: string): string | undefined;
/**
 * Split arbitrary SSE bytes into events and emit OpenAI frames.
 *
 * Handles both CN frames (`event:output` + `data:…` + blank line) and SG frames
 * that carry no `event:` line, by dispatching as soon as a data line identifies
 * itself. Queue notices are dropped rather than injected into the assistant
 * text, so they cannot pollute the conversation history.
 */
declare function createTraeSseTransformer(model: string): TransformStream<Uint8Array, Uint8Array>;
declare function traeApiBase(edition: TraeEdition): string;
/** Fixed header set shared by Trae requests; device fields never rotate. */
declare function traeHeaders(credential: TraeCredential): Record<string, string>;
/** Convert an OpenAI chat-completions body into Trae's `/api/ide/v1/chat` body. */
declare function prepareTraeBody(source: string): string;
declare class TraeUpstreamClient {
  /** POST the chat endpoint, translating Trae's SSE into OpenAI frames. */
  chatStream(credential: TraeCredential, body: string, signal?: AbortSignal): Promise<Response>;
  /** GET the account's available model configs. */
  models(credential: TraeCredential): Promise<readonly ProviderModel[]>;
  /** Refresh an expiring JWT in memory; never writes back to storage.json. */
  refreshToken(credential: TraeCredential): Promise<TraeRefreshOutcome>;
}
/** Parse Trae's `model_configs` list into provider models. */
declare function parseTraeModels(text: string): readonly ProviderModel[];
/** Offline fallback for Trae CN's commonly available models. */
declare const FALLBACK_TRAE_MODELS: readonly ProviderModel[];
declare class TraeCatalog {
  private served;
  current(): readonly ProviderModel[];
  refreshFromApi(client: TraeUpstreamClient, credential: TraeCredential): Promise<void>;
}
declare const TRAE_PROVIDER = "trae";
declare const TRAE_DISPLAY_NAME = "Trae";
interface TraeProviderStatus extends TraeAuthStatus {
  modelCount: number;
  guard: GuardStats;
}
interface TraeProvider {
  gateway: ProviderGateway;
  adapter: PiAiAdapter;
  catalog: TraeCatalog;
  auth: TraeAuthStore;
  guard: UpstreamGuard;
  status(): Promise<TraeProviderStatus>;
  refresh(): Promise<void>;
}
interface TraeProviderOptions {
  authFile?: () => string | undefined;
  edition?: () => 'cn' | 'solo' | 'sg' | 'solo-sg' | undefined;
  guard?: UpstreamGuard;
  logger?: {
    warn(...args: unknown[]): void;
  };
  host?: LoomyAdapterHost;
}
declare function createTraeProvider(options?: TraeProviderOptions): TraeProvider;
/**
 * Read Loomy's own points summary straight off disk.
 *
 * Loomy is an Electron app whose renderer keeps the account's points summary in
 * `localStorage` under the key `loomy-points-summary`, shaped
 * `{ balance, dailyBalance, updatedAt, … }`. Loomy's own sidebar reads that
 * cache to render 永久积分 / 每日赠送积分, so the numbers the card shows are
 * the same numbers the user sees in the app.
 *
 * There is no documented HTTP endpoint for this: the model gateway at
 * `loomyad.xunfei.cn` answers 404 for `/v1/credits`, and the points calls the
 * renderer makes go through `window.electronAPI.points.*` IPC, which only the
 * running app can serve. Reading the cache is therefore the only external way
 * to get these numbers, and it is read-only.
 *
 * Chromium's `localStorage` lives in a LevelDB log, which is append-only: a
 * key's old values stay in the file behind newer ones. We parse every candidate
 * record and keep the newest by `updatedAt` rather than trusting file order.
 *
 * @module dsh-loomy-connect/points
 */
/** The localStorage key Loomy's renderer writes the points summary to. */
declare const LOOMY_POINTS_KEY = "loomy-points-summary";
/** The first existing localStorage dir, or the primary platform default when none yet. */
declare function defaultLoomyLocalStorageDir(): string;
/** One account's points split the way Loomy's own UI presents it. */
interface LoomyPointsSummary {
  /** Long-lived points — Loomy labels these 永久积分. */
  permanent: number;
  /** Points refilled each sign-in day — Loomy labels these 每日赠送积分. */
  daily: number;
  /** ISO timestamp of the last time Loomy refreshed the summary. */
  updatedAt?: string;
}
/** Parse one cached record, keeping only the fields the card renders. */
declare function parseLoomyPointsRecord(raw: string): LoomyPointsSummary | undefined;
/** Every cached summary in one LevelDB log, oldest first. */
declare function extractLoomyPoints(text: string): LoomyPointsSummary[];
/** Newest record wins; `updatedAt` decides, file order breaks ties. */
declare function newestLoomyPoints(records: readonly LoomyPointsSummary[]): LoomyPointsSummary | undefined;
/**
 * Read the account's points summary from Loomy's localStorage.
 *
 * Returns `undefined` when Loomy has never cached a summary (or is not
 * installed) so the card can degrade instead of showing a bogus zero.
 */
declare function readLoomyPoints(dir?: string): Promise<LoomyPointsSummary | undefined>;
/** Drop the memoized read; tests and the status route use this. */
declare function resetLoomyPointsCache(): void;
/** Node-free constants and types shared by the Host and browser halves. */
/** Plugin-owned status endpoint consumed by its browser half. */
declare const LOOMY_STATUS_PATH = "/plugins/dsh-loomy-connect/status";
/** The account's points split the way Loomy's own UI presents it. */
interface LoomyWebPoints {
  /** Long-lived points — Loomy labels these 永久积分. */
  permanent: number;
  /** Points refilled each sign-in day; 每日赠送积分. Resets to 5000 daily. */
  daily: number;
  /** ISO timestamp of Loomy's last refresh, so the card can show staleness. */
  updatedAt?: string;
}
/** One model as Loomy lists it, including the rate it bills at. */
interface LoomyWebModel {
  id: string;
  /** Loomy's own display name, which carries the rate (e.g. `…（x3.0）`). */
  name: string;
  /** Points multiplier Loomy prints in the name — 3 for `x3.0`. */
  rate?: number;
  /** Promotional label Loomy prints in the name, e.g. 限时免费. */
  promo?: string;
  /** True for image generators: listed for reference, never served to DSH. */
  image?: boolean;
  /**
   * Context window in tokens, when Loomy's list carries one. Absent means
   * unknown — e.g. some image generators ship without `context_length` — and
   * the card renders that as `未提供` rather than guessing.
   */
  contextWindow?: number;
}
/** A provider's guard counters, safe to display without any credential data. */
interface GuardWebStats {
  requests: number;
  rejected: number;
  retries: number;
  failures: number;
  circuit: 'closed' | 'open' | 'half-open';
  requestsLastMinute: number;
  requestsLastHour: number;
  tokensLastHour: number;
  active: number;
}
/** One of the providers this plugin exposes to DSH. */
interface ProviderWebStatus {
  id: 'loomy' | 'workbuddy' | 'trae';
  displayName: string;
  state: 'signed-in' | 'signed-out';
  account?: string;
  modelCount: number;
  guard?: GuardWebStats;
}
/** The JSON document the plugin card renders. */
type LoomyWebStatus = {
  status: 'signed-out';
  providers?: ProviderWebStatus[];
} | {
  status: 'signed-in';
  /** Masked sign-in identity (Loomy stores a masked phone number). */
  account?: string;
  /** How many models the plugin is currently serving. */
  modelCount: number;
  /** Every model the account can reach, including image generators. */
  models?: LoomyWebModel[];
  points?: LoomyWebPoints;
  pointsError?: string;
  providers?: ProviderWebStatus[];
} | {
  status: 'error';
  message: string;
  providers?: ProviderWebStatus[];
};
/** Constructor dependencies. */
interface LoomyStatusRouteOptions {
  /** Current sign-in state; `undefined` means signed out. */
  credential: () => Promise<LoomyCredential | undefined>;
  /** Points summary, or `undefined` when Loomy has not cached one. */
  points: () => Promise<LoomyPointsSummary | undefined>;
  /** How many models the plugin currently serves. */
  modelCount: () => number;
  /** Every model the account can reach, for the card to list with its rate. */
  models?: () => LoomyWebModel[];
  /**
   * Re-pull the catalog and drop the memoized points read. Called for an
   * explicit refresh only — the card's polling pass must stay cheap.
   */
  refresh?: () => Promise<void>;
  /** Sign-in state and guard counters for every provider this plugin serves. */
  providers?: () => Promise<ProviderWebStatus[]>;
}
/**
 * Assemble the card's status document.
 *
 * `force` re-reads everything before answering: the model list is re-pulled and
 * the memoized points read is dropped. Without it the answer is assembled from
 * whatever the host already holds, which is what the card's polling wants.
 *
 * Points come from Loomy's own cache, so a missing or unreadable cache
 * degrades to `pointsError` rather than failing the whole document.
 */
declare function loomyWebStatus(deps: LoomyStatusRouteOptions, force?: boolean): Promise<LoomyWebStatus>;
/** The status route's request handler, extracted so tests can mount it on a bare server. */
declare function loomyStatusHandler(deps: LoomyStatusRouteOptions): (req: IncomingMessage, res: ServerResponse) => Promise<void>;
/** Mount the GET status route on an optional webServer context. */
declare function registerLoomyStatusRoute(ctx: Context, deps: LoomyStatusRouteOptions): void;
declare const name = "llm-loomy";
declare const inject: string[];
/**
 * Runtime config schema. cordis resolves a loader entry's config through this
 * schema before calling `apply`. Without a schema it passes the raw value
 * straight through — `undefined` for an entry whose patch has no `config:`
 * block — and reading a field off that aborts the entire plugin tree at boot.
 */
declare const Config: Schema<Schemastery.ObjectS<NoInfer<{
  authFile: Schema<string, string, "plain">;
  configFile: Schema<string, string, "plain">;
  workbuddyAuthFile: Schema<string, string, "plain">;
  traeAuthFile: Schema<string, string, "plain">;
  traeEdition: Schema<string, string, "plain">;
  providers: Schema<Schemastery.ObjectS<NoInfer<{
    loomy: Schema<boolean, boolean, "defined">;
    workbuddy: Schema<boolean, boolean, "defined">;
    trae: Schema<boolean, boolean, "defined">;
  }>>, Schemastery.ObjectT<NoInfer<{
    loomy: Schema<boolean, boolean, "defined">;
    workbuddy: Schema<boolean, boolean, "defined">;
    trae: Schema<boolean, boolean, "defined">;
  }>>, "defined">;
}>>, Schemastery.ObjectT<NoInfer<{
  authFile: Schema<string, string, "plain">;
  configFile: Schema<string, string, "plain">;
  workbuddyAuthFile: Schema<string, string, "plain">;
  traeAuthFile: Schema<string, string, "plain">;
  traeEdition: Schema<string, string, "plain">;
  providers: Schema<Schemastery.ObjectS<NoInfer<{
    loomy: Schema<boolean, boolean, "defined">;
    workbuddy: Schema<boolean, boolean, "defined">;
    trae: Schema<boolean, boolean, "defined">;
  }>>, Schemastery.ObjectT<NoInfer<{
    loomy: Schema<boolean, boolean, "defined">;
    workbuddy: Schema<boolean, boolean, "defined">;
    trae: Schema<boolean, boolean, "defined">;
  }>>, "defined">;
}>>, "plain">;
/** Config as seen inside {@link apply}. */
interface ConfigShape {
  authFile?: string;
  configFile?: string;
  workbuddyAuthFile?: string;
  traeAuthFile?: string;
  traeEdition?: string;
  providers?: {
    loomy?: boolean;
    workbuddy?: boolean;
    trae?: boolean;
  };
}
/**
 * Settings namespace owning this provider's configuration section.
 *
 * The Plugin configuration tab dispatches its cards by namespace, so this
 * string is load-bearing twice: the host half registers the namespace here and
 * the browser half registers its card under the same key. A namespace no host
 * serves is never dispatched — the card would exist and simply never render.
 */
declare const LOOMY_SETTINGS_NS = "loomy";
declare function apply(ctx: Context, config?: ConfigShape): void;
export { type CircuitState, Config, ConfigShape, FALLBACK_TRAE_MODELS, FALLBACK_WORKBUDDY_MODELS, type GatewayHandler, GuardError, type GuardErrorKind, type GuardOptions, type GuardStats, type GuardWebStats, LOOMY_API_BASE, LOOMY_AUTH_SESSION_KEY, LOOMY_POINTS_KEY, LOOMY_PROVIDER, LOOMY_SETTINGS_NS, LOOMY_STATUS_PATH, type LoomyAdapter, type LoomyAuthFile, LoomyCatalog, type LoomyCredential, type LoomyModel, type LoomyPointsSummary, type LoomyShim, type LoomyShimOptions, type LoomyStatusRouteOptions, LoomyUpstreamClient, type LoomyWebPoints, type LoomyWebStatus, type ProviderAdapterOptions, type ProviderGateway, type ProviderModel, type ProviderWebStatus, TRAE_AUTH_FILE_ENV, TRAE_DISPLAY_NAME, TRAE_EDITION_ENV, TRAE_PROVIDER, TRAE_TOKEN_ENV, type TraeAuthStatus, TraeAuthStore, TraeCatalog, type TraeCredential, type TraeEdition, type TraeProvider, TraeUpstreamClient, UpstreamGuard, WORKBUDDY_AUTH_FILE_ENV, WORKBUDDY_DISPLAY_NAME, WORKBUDDY_PROVIDER, WORKBUDDY_TOKEN_ENV, type WorkBuddyAuthStatus, WorkBuddyAuthStore, WorkBuddyCatalog, type WorkBuddyCredential, type WorkBuddyProvider, WorkBuddyUpstreamClient, apply, createLoomyAdapter, createLoomyShim, createProviderGateway, createProviderGatewayAdapter, createTraeProvider, createTraeSseTransformer, createWorkBuddyProvider, decodeTcValue, defaultLoomyAuthPath, defaultLoomyConfigPath, defaultLoomyLocalStorageDir, defaultTraeAuthCandidates, defaultWorkBuddyAuthCandidates, estimateRequestTokens, extractLoomyAuthSessions, extractLoomyPoints, guardOptionsFromEnv, inject, loomyStatusHandler, loomyWebStatus, loopbackHost, loopbackOrigin, name, newestLoomyPoints, normalizeHeaders, parseLoomyApiModels, parseLoomyAuth, parseLoomyModels, parseLoomyPointsRecord, parseRetryAfter, parseTraeAuthText, parseTraeModels, parseWorkBuddyAuth, parseWorkBuddyModels, prepareLoomyBody, prepareTraeBody, prepareWorkBuddyBody, readLoomyCredential, readLoomyPoints, readLoomySessionFromStorage, redactUpstreamError, registerLoomyStatusRoute, resetLoomyPointsCache, resolveAuthFile, traeApiBase, traeHeaders, traeRefreshTarget, workbuddyChatHeaders };