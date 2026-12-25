/**
 * Credential-protected loopback gateway shared by every provider.
 *
 * The DSH side only ever holds the per-process random key; each provider's own
 * session token is resolved on demand inside this process and never crosses
 * back to the caller. Every upstream call goes through that provider's guard.
 *
 * @module dsh-loomy-connect/gateway
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { GuardError, estimateRequestTokens, type UpstreamGuard } from './guard.ts'
import { loopbackHost, loopbackOrigin } from './loopback.ts'

const REQUEST_BODY_LIMIT = 64 * 1024 * 1024
const REQUEST_TIMEOUT_MS = 20 * 60 * 1000

export interface GatewayHandler<Credential = unknown> {
  /** Provider id used in the `/v1/models` payload. */
  provider: string
  /** Current model ids DSH is allowed to request. */
  models(): readonly { id: string }[]
  /** Resolve the provider's own credential from disk, on demand. */
  credential(): Promise<Credential>
  /** Normalize an OpenAI chat-completions body for this provider's upstream. */
  prepareBody(source: string): string
  /** Send the normalized body upstream and return the raw SSE response. */
  chatStream(credential: Credential, body: string, signal: AbortSignal): Promise<Response>
  /** Per-provider protection guard. */
  guard: UpstreamGuard
  logger?: { warn(...args: unknown[]): void }
}

export interface ProviderGateway {
  ready: Promise<void>
  baseUrl(): string
  token(): string
  close(): Promise<void>
}

function json(res: ServerResponse, status: number, value: unknown, headers?: Record<string, string>): void {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    ...headers,
  })
  res.end(body)
}

function authorized(req: IncomingMessage, secret: string): boolean {
  const bearer = /^Bearer\s+(.+)$/iu.exec(req.headers.authorization ?? '')?.[1]
  if (bearer === undefined) return false
  const a = Buffer.from(bearer); const b = Buffer.from(secret)
  return a.length === b.length && timingSafeEqual(a, b)
}

function isJson(req: IncomingMessage): boolean {
  const type = req.headers['content-type']
  return typeof type === 'string' && type.trim().toLowerCase().startsWith('application/json')
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []; let length = 0
  for await (const chunk of req) {
    const buffer = Buffer.from(chunk); length += buffer.length
    if (length > REQUEST_BODY_LIMIT) throw new Error('request body too large')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** Keep session-shaped strings and upstream details out of local error replies. */
export function redactUpstreamError(value: unknown): string {
  return (value instanceof Error ? value.message : String(value))
    .replace(/[A-Za-z0-9_-]{24,}/gu, '[redacted]')
    .slice(0, 500)
}

export function createProviderGateway<Credential>(options: { handler: GatewayHandler<Credential> }): ProviderGateway {
  const secret = randomBytes(32).toString('base64url')
  const server = createServer((req, res) => { void handle(req, res) })
  const ready = new Promise<void>((resolve, reject) => { server.once('listening', resolve); server.once('error', reject) })
  server.listen(0, '127.0.0.1')
  const baseUrl = (): string => {
    const address = server.address(); if (address === null || typeof address === 'string') throw new Error('Provider gateway is not listening')
    return `http://127.0.0.1:${address.port}`
  }
  const { handler } = options

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!loopbackHost(req.headers.host)) return json(res, 403, { error: { message: 'loopback host required' } })
    if (!loopbackOrigin(req.headers.origin)) return json(res, 403, { error: { message: 'loopback origin required' } })
    if (!authorized(req, secret)) return json(res, 401, { error: { message: 'invalid gateway credential' } })
    const url = req.url ?? '/'
    if (req.method === 'GET' && url.startsWith('/healthz')) return json(res, 200, { ok: true })
    if (req.method === 'GET' && url.startsWith('/v1/models')) {
      return json(res, 200, {
        object: 'list',
        data: handler.models().map(model => ({ id: model.id, object: 'model', created: 0, owned_by: handler.provider })),
      })
    }
    if (req.method !== 'POST' || !url.startsWith('/v1/chat/completions')) return json(res, 404, { error: { message: 'not found' } })
    if (!isJson(req)) return json(res, 415, { error: { message: 'Content-Type must be application/json' } })
    // Abort upstream work as soon as the caller goes away, with a hard ceiling
    // in case a stream stalls without ever closing. The signal hangs off the
    // response: IncomingMessage closes as soon as its body is consumed.
    const controller = new AbortController()
    res.on('close', () => { if (!res.writableEnded) controller.abort() })
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
    try {
      const body = handler.prepareBody(await readBody(req))
      const credential = await handler.credential()
      const response = await handler.guard.run(estimateRequestTokens(body), () => handler.chatStream(credential, body, signal), signal)
      if (!response.ok) {
        const detail = redactUpstreamError((await response.text().catch(() => '')).slice(0, 400))
        const status = response.status === 429 || response.status === 402 ? response.status : 502
        return json(res, status, { error: { message: `${handler.provider} upstream failed (HTTP ${response.status})${detail === '' ? '' : `: ${detail}`}` } })
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' })
      if (response.body === null) { res.end('data: [DONE]\n\n'); return }
      const stream = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0])
      let sawDone = false
      stream.on('data', (chunk: Buffer) => { if (chunk.includes('[DONE]')) sawDone = true })
      stream.on('error', (error: unknown) => {
        handler.logger?.warn(`dsh-loomy-connect: ${handler.provider} upstream stream failed mid-flight`, error)
        if (!sawDone && res.writable) res.end('data: [DONE]\n\n')
      })
      stream.pipe(res)
    } catch (error: unknown) {
      if (res.headersSent) { res.end(); return }
      if (error instanceof GuardError) {
        const status = error.kind === 'circuit_open' ? 503 : 429
        return json(res, status, { error: { message: redactUpstreamError(error.message), code: error.kind } },
          error.retryAfterMs === undefined ? undefined : { 'Retry-After': String(Math.ceil(error.retryAfterMs / 1000)) })
      }
      json(res, 502, { error: { message: redactUpstreamError(error) } })
    }
  }

  return {
    ready,
    baseUrl,
    token: () => secret,
    close: () => new Promise((resolve, reject) => {
      server.close(error => error === undefined ? resolve() : reject(error))
      server.closeAllConnections()
    }),
  }
}
