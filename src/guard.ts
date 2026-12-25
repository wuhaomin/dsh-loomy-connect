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

export type GuardErrorKind = 'quota_exceeded' | 'circuit_open' | 'rate_limited'
export type CircuitState = 'closed' | 'open' | 'half-open'

export interface GuardOptions {
  /** Shortest gap between two accepted upstream calls, in milliseconds. */
  minIntervalMs?: number
  /** Sliding-window request ceiling per minute. */
  maxRequestsPerMinute?: number
  /** Sliding-window request ceiling per hour. */
  maxRequestsPerHour?: number
  /** Maximum simultaneous in-flight upstream calls. */
  maxConcurrency?: number
  /** Sliding-window estimated token ceiling per hour. */
  maxTokensPerHour?: number
  /** Maximum retries when establishing an upstream connection. */
  maxRetries?: number
  /** Base delay for exponential backoff, in milliseconds. */
  retryBaseMs?: number
  /** Upper bound for one backoff delay, in milliseconds. */
  retryMaxMs?: number
  /** Consecutive failures before the circuit opens. */
  failureThreshold?: number
  /** How long the circuit stays open before a half-open probe. */
  cooldownMs?: number
  /** Injectable clock for tests. */
  now?: () => number
  /** Injectable cancellable sleep for tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

export interface GuardStats {
  /** Calls that reached an upstream attempt (retries excluded). */
  requests: number
  /** Calls rejected before reaching an upstream (quota or circuit). */
  rejected: number
  /** Retry attempts performed after a 429/5xx or transport error. */
  retries: number
  /** Calls whose final upstream answer was not ok. */
  failures: number
  circuit: CircuitState
  /** Requests in the last 60 seconds. */
  requestsLastMinute: number
  /** Requests in the last 60 minutes. */
  requestsLastHour: number
  /** Estimated tokens in the last 60 minutes. */
  tokensLastHour: number
  /** Currently in-flight upstream calls. */
  active: number
}

export class GuardError extends Error {
  constructor(
    readonly kind: GuardErrorKind,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message)
    this.name = 'GuardError'
  }
}

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const MAX_RETRY_AFTER_MS = 60_000

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason ?? new Error('aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error('aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Parse `Retry-After` in seconds or HTTP-date form; `undefined` when absent. */
export function parseRetryAfter(value: string | null, now = Date.now): number | undefined {
  if (value === null || value.trim() === '') return undefined
  const seconds = Number(value.trim())
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.round(seconds * 1000))
  }
  const date = Date.parse(value)
  return Number.isNaN(date) ? undefined : Math.min(MAX_RETRY_AFTER_MS, Math.max(0, date - now()))
}

/** Rough token estimate for quota accounting; deliberately conservative. */
export function estimateRequestTokens(body: string): number {
  return Math.max(1, Math.ceil(body.length / 3))
}

function isAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
}

interface Lease {
  settle(ok: boolean): void
  release(): void
}

/**
 * One guard instance per upstream provider.
 *
 * `run` acquires a single slot for the whole logical request, including its
 * retries, so retrying an upstream failure never amplifies the configured rate.
 */
export class UpstreamGuard {
  private readonly now: () => number
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  private readonly minIntervalMs: number
  private readonly maxRequestsPerMinute: number
  private readonly maxRequestsPerHour: number
  private readonly maxConcurrency: number
  private readonly maxTokensPerHour: number
  private readonly maxRetries: number
  private readonly retryBaseMs: number
  private readonly retryMaxMs: number
  private readonly failureThreshold: number
  private readonly cooldownMs: number

  private requestTimes: number[] = []
  private tokenTimes: { at: number; tokens: number }[] = []
  private active = 0
  private concurrencyWaiters: (() => void)[] = []
  private lastAcceptedAt = -Infinity
  private queue: Promise<void> = Promise.resolve()
  private consecutiveFailures = 0
  private openedAt = -Infinity
  private state: CircuitState = 'closed'
  private halfOpenInFlight = false
  private requests = 0
  private rejected = 0
  private retries = 0
  private failures = 0

  constructor(options: GuardOptions = {}) {
    this.now = options.now ?? Date.now
    this.sleep = options.sleep ?? defaultSleep
    this.minIntervalMs = options.minIntervalMs ?? 1_200
    this.maxRequestsPerMinute = options.maxRequestsPerMinute ?? 20
    this.maxRequestsPerHour = options.maxRequestsPerHour ?? 600
    this.maxConcurrency = options.maxConcurrency ?? 2
    this.maxTokensPerHour = options.maxTokensPerHour ?? 2_000_000
    this.maxRetries = options.maxRetries ?? 2
    this.retryBaseMs = options.retryBaseMs ?? 800
    this.retryMaxMs = options.retryMaxMs ?? 8_000
    this.failureThreshold = options.failureThreshold ?? 5
    this.cooldownMs = options.cooldownMs ?? 60_000
  }

  /** A snapshot of the guard's counters, safe to expose in a status document. */
  stats(): GuardStats {
    this.refreshCircuit()
    this.prune()
    const now = this.now()
    return {
      requests: this.requests,
      rejected: this.rejected,
      retries: this.retries,
      failures: this.failures,
      circuit: this.state,
      requestsLastMinute: this.requestTimes.filter(at => now - at < MINUTE_MS).length,
      requestsLastHour: this.requestTimes.length,
      tokensLastHour: this.tokenTimes.reduce((sum, entry) => sum + entry.tokens, 0),
      active: this.active,
    }
  }

  /** Forget all counters and close the circuit (for status-card refresh). */
  reset(): void {
    this.requestTimes = []
    this.tokenTimes = []
    this.active = 0
    this.wakeConcurrencyWaiters()
    this.lastAcceptedAt = -Infinity
    this.consecutiveFailures = 0
    this.openedAt = -Infinity
    this.state = 'closed'
    this.halfOpenInFlight = false
    this.requests = 0
    this.rejected = 0
    this.retries = 0
    this.failures = 0
  }

  /**
   * Execute one upstream call under the guard.
   *
   * Retries only the *connection-establishment* phase: once a 2xx response is
   * returned, its body is streamed to the caller and is never replayed.
   */
  async run(
    estimatedTokens: number,
    attempt: () => Promise<Response>,
    signal?: AbortSignal,
  ): Promise<Response> {
    const lease = await this.acquire(estimatedTokens, signal)
    let attemptNo = 0
    try {
      for (;;) {
        if (isAborted(signal)) throw signal?.reason ?? new Error('aborted')
        let response: Response
        try {
          response = await attempt()
        } catch (error: unknown) {
          if (isAborted(signal) || isAbortError(error)) throw error
          if (!(await this.backoff(attemptNo, undefined, signal))) {
            lease.settle(false)
            throw error
          }
          attemptNo += 1
          continue
        }
        if (response.status === 429 || response.status >= 500) {
          const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'), this.now)
          await response.body?.cancel().catch(() => {})
          if (!(await this.backoff(attemptNo, retryAfterMs, signal))) {
            lease.settle(false)
            return response
          }
          attemptNo += 1
          continue
        }
        lease.settle(response.ok)
        return response
      }
    } finally {
      lease.release()
    }
  }

  private prune(): void {
    const now = this.now()
    this.requestTimes = this.requestTimes.filter(at => now - at < HOUR_MS)
    this.tokenTimes = this.tokenTimes.filter(entry => now - entry.at < HOUR_MS)
  }

  private refreshCircuit(): void {
    if (this.state === 'open' && this.now() - this.openedAt >= this.cooldownMs) {
      this.state = 'half-open'
      this.halfOpenInFlight = false
    }
  }

  /**
   * Serialize admission so the minimum interval and the concurrency ceiling
   * cannot be raced by parallel requests arriving in the same tick.
   */
  private async acquire(estimatedTokens: number, signal?: AbortSignal): Promise<Lease> {
    const prior = this.queue
    let releaseQueue!: () => void
    this.queue = new Promise<void>(resolve => { releaseQueue = resolve })
    await prior
    try {
      this.refreshCircuit()
      if (this.state === 'open') {
        this.rejected += 1
        throw new GuardError('circuit_open', 'upstream circuit is open; try again later', this.cooldownMs)
      }
      if (this.state === 'half-open' && this.halfOpenInFlight) {
        this.rejected += 1
        throw new GuardError('circuit_open', 'upstream circuit is half-open; one probe in flight', this.cooldownMs)
      }
      this.prune()
      const now = this.now()
      const minute = this.requestTimes.filter(at => now - at < MINUTE_MS).length
      const hour = this.requestTimes.length
      const tokens = this.tokenTimes.reduce((sum, entry) => sum + entry.tokens, 0)
      if (minute >= this.maxRequestsPerMinute || hour >= this.maxRequestsPerHour || tokens + estimatedTokens > this.maxTokensPerHour) {
        this.rejected += 1
        const retryAfterMs = minute >= this.maxRequestsPerMinute || tokens + estimatedTokens > this.maxTokensPerHour
          ? MINUTE_MS
          : HOUR_MS
        throw new GuardError('quota_exceeded', 'upstream usage quota exceeded; slow down', retryAfterMs)
      }
      const wait = this.minIntervalMs - (now - this.lastAcceptedAt)
      if (wait > 0) await this.sleep(wait, signal)
      while (this.active >= this.maxConcurrency) {
        await new Promise<void>((resolve, reject) => {
          const waiter = (): void => {
            signal?.removeEventListener('abort', onAbort)
            resolve()
          }
          const onAbort = (): void => {
            const index = this.concurrencyWaiters.indexOf(waiter)
            if (index >= 0) this.concurrencyWaiters.splice(index, 1)
            reject(signal?.reason ?? new Error('aborted'))
          }
          this.concurrencyWaiters.push(waiter)
          signal?.addEventListener('abort', onAbort, { once: true })
        })
      }
      const acceptedAt = this.now()
      this.lastAcceptedAt = acceptedAt
      this.requestTimes.push(acceptedAt)
      this.tokenTimes.push({ at: acceptedAt, tokens: estimatedTokens })
      this.requests += 1
      this.active += 1
      if (this.state === 'half-open') this.halfOpenInFlight = true
      let settled = false
      return {
        settle: ok => {
          if (settled) return
          settled = true
          if (ok) {
            this.consecutiveFailures = 0
            if (this.state === 'half-open') {
              this.state = 'closed'
              this.halfOpenInFlight = false
            }
          } else {
            this.failures += 1
            this.consecutiveFailures += 1
            if (this.state === 'half-open' || this.consecutiveFailures >= this.failureThreshold) {
              this.state = 'open'
              this.openedAt = this.now()
              this.halfOpenInFlight = false
            }
          }
        },
        release: () => {
          this.active = Math.max(0, this.active - 1)
          this.wakeConcurrencyWaiters()
        },
      }
    } finally {
      releaseQueue()
    }
  }

  private wakeConcurrencyWaiters(): void {
    if (this.active < this.maxConcurrency && this.concurrencyWaiters.length > 0) {
      const next = this.concurrencyWaiters.shift()
      next?.()
    }
  }

  /** Returns true when another attempt should be made. */
  private async backoff(attemptNo: number, retryAfterMs: number | undefined, signal?: AbortSignal): Promise<boolean> {
    if (attemptNo >= this.maxRetries) return false
    const exponential = Math.min(this.retryMaxMs, this.retryBaseMs * 2 ** attemptNo)
    const jitter = 0.8 + Math.random() * 0.4
    const delay = Math.min(MAX_RETRY_AFTER_MS, Math.max(retryAfterMs ?? 0, exponential * jitter))
    this.retries += 1
    await this.sleep(delay, signal)
    return true
  }
}

/** Build a fixed header set; callers cannot smuggle arbitrary headers upstream. */
export function normalizeHeaders(
  entries: Record<string, string | undefined>,
): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(entries)) {
    if (value === undefined || value === '') continue
    if (!/^[A-Za-z0-9-]+$/u.test(key)) continue
    result[key] = value.trim().replace(/[\r\n]/gu, '')
  }
  return result
}

/** Guard options parsed from environment variables, shared by all providers. */
export function guardOptionsFromEnv(): GuardOptions {
  const num = (name: string): number | undefined => {
    const raw = process.env[name]
    if (raw === undefined || raw.trim() === '') return undefined
    const value = Number(raw)
    return Number.isFinite(value) && value >= 0 ? value : undefined
  }
  return {
    minIntervalMs: num('DLC_MIN_INTERVAL_MS'),
    maxRequestsPerMinute: num('DLC_MAX_RPM'),
    maxRequestsPerHour: num('DLC_MAX_RPH'),
    maxConcurrency: num('DLC_MAX_CONCURRENCY'),
    maxTokensPerHour: num('DLC_MAX_TOKENS_PER_HOUR'),
    maxRetries: num('DLC_MAX_RETRIES'),
    retryBaseMs: num('DLC_RETRY_BASE_MS'),
    retryMaxMs: num('DLC_RETRY_MAX_MS'),
    failureThreshold: num('DLC_CIRCUIT_FAILURE_THRESHOLD'),
    cooldownMs: num('DLC_CIRCUIT_COOLDOWN_MS'),
  }
}
