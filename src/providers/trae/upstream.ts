/**
 * Trae IDE upstream client (CN / SG editions), mapping OpenAI chat
 * completions onto Trae's `/api/ide/v1/chat` and `/api/ide/v1/model_list`.
 *
 * Protocol references: A-23187/trae-api (MIT) and qtfy2021/trae-local-api.
 * Every header is fixed and derived from stable local device metadata so the
 * request shape matches the desktop client without per-request fingerprint churn.
 */
import { randomUUID } from 'node:crypto'
import { normalizeHeaders } from '../../guard.ts'
import type { ProviderModel } from '../adapter.ts'
import { traeRefreshTarget, type TraeCredential, type TraeEdition, type TraeRefreshOutcome } from './auth.ts'
import { createTraeSseTransformer } from './sse.ts'

const BASE_CN = 'https://trae-api-cn.mchost.guru'
const BASE_SG = 'https://a0ai-api-sg.byteintlapi.com'
const APP_ID = '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8'
const IDE_VERSION = '3.3.67'
const IDE_VERSION_CODE = '20260401'
const JSON_TIMEOUT_MS = 30_000

export function traeApiBase(edition: TraeEdition): string {
  return edition === 'sg' || edition === 'solo-sg' ? BASE_SG : BASE_CN
}

/** Fixed header set shared by Trae requests; device fields never rotate. */
export function traeHeaders(credential: TraeCredential): Record<string, string> {
  return normalizeHeaders({
    'x-app-id': APP_ID,
    'x-device-brand': 'generic',
    'x-device-cpu': 'Intel',
    'x-device-id': credential.deviceId,
    'x-device-type': credential.deviceType,
    'x-ide-token': credential.token,
    Authorization: `Cloud-IDE-JWT ${credential.token}`,
    'x-uid': credential.userId,
    'x-ide-version': IDE_VERSION,
    'x-ide-version-code': IDE_VERSION_CODE,
    'x-ide-version-type': 'release',
    'x-machine-id': credential.machineId,
    'x-os-version': credential.osVersion,
    'x-request-id': randomUUID(),
    Accept: 'text/event-stream',
    'Content-Type': 'application/json',
  })
}

function messageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map(part => {
      if (typeof part === 'string') return part
      if (typeof part === 'object' && part !== null) {
        const wrapped = part as Record<string, unknown>
        return typeof wrapped['text'] === 'string' ? wrapped['text'] : ''
      }
      return ''
    }).join('\n')
  }
  return ''
}

/** Convert an OpenAI chat-completions body into Trae's `/api/ide/v1/chat` body. */
export function prepareTraeBody(source: string): string {
  let parsed: unknown
  try { parsed = JSON.parse(source) } catch { throw new Error('invalid JSON request body') }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('invalid JSON request body')
  const body = parsed as Record<string, unknown>
  const messages = Array.isArray(body['messages']) ? body['messages'] : []
  if (messages.length === 0) throw new Error('trae requires at least one message')
  const model = typeof body['model'] === 'string' ? body['model'] : ''
  if (model === '') throw new Error('trae requires a model id')
  const history = messages.slice(0, -1).filter((message): message is Record<string, unknown> =>
    typeof message === 'object' && message !== null && !Array.isArray(message))
  const last = messages.at(-1) as Record<string, unknown>
  const currentTurn = history.filter(item => item['role'] === 'user').length
  const lastAssistant = [...history].reverse().find(item => item['role'] === 'assistant')
  const variables = JSON.stringify({
    locale: 'zh-cn',
    current_time: new Date().toISOString().replace('T', ' ').slice(0, 19),
  })
  return JSON.stringify({
    chat_history: history.map(item => ({
      role: item['role'],
      content: messageText(item['content']),
      status: 'success',
      locale: 'zh-cn',
    })),
    context_resolvers: [],
    conversation_id: randomUUID(),
    current_turn: currentTurn,
    generate_suggested_questions: false,
    intent_name: 'general_qa_intent',
    is_preset: true,
    last_llm_response_info: lastAssistant === undefined
      ? {}
      : { turn: Math.max(0, currentTurn - 1), is_error: false, response: messageText(lastAssistant['content']) },
    model_name: model,
    multi_media: [],
    provider: '',
    session_id: randomUUID(),
    user_input: messageText(last['content']),
    valid_turns: Array.from({ length: currentTurn }, (_, index) => index),
    variables,
  })
}

export class TraeUpstreamClient {
  /** POST the chat endpoint, translating Trae's SSE into OpenAI frames. */
  async chatStream(credential: TraeCredential, body: string, signal?: AbortSignal): Promise<Response> {
    const response = await fetch(`${traeApiBase(credential.edition)}/api/ide/v1/chat`, {
      method: 'POST',
      headers: traeHeaders(credential),
      body,
      ...signal === undefined ? {} : { signal },
    })
    if (!response.ok || response.body === null) return response
    const parsed = JSON.parse(body) as Record<string, unknown>
    const model = typeof parsed['model_name'] === 'string' ? parsed['model_name'] : 'trae'
    return new Response(response.body.pipeThrough(createTraeSseTransformer(model)), {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' },
    })
  }

  /** GET the account's available model configs. */
  async models(credential: TraeCredential): Promise<readonly ProviderModel[]> {
    const response = await fetch(`${traeApiBase(credential.edition)}/api/ide/v1/model_list?type=llm_raw_chat`, {
      headers: { ...traeHeaders(credential), Accept: 'application/json' },
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    if (!response.ok) throw new Error(`trae model list failed (HTTP ${response.status})`)
    return parseTraeModels(await response.text())
  }

  /** Refresh an expiring JWT in memory; never writes back to storage.json. */
  async refreshToken(credential: TraeCredential): Promise<TraeRefreshOutcome> {
    const { host, clientId } = traeRefreshTarget(credential.edition)
    const response = await fetch(`${host}/cloudide/api/v3/trae/oauth/ExchangeToken`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ClientID: clientId,
        RefreshToken: credential.refreshToken,
        ClientSecret: '-',
        UserID: credential.userId ?? '',
      }),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    if (!response.ok) throw new Error(`trae token refresh failed (HTTP ${response.status})`)
    const document = await response.json() as { Result?: Record<string, unknown> }
    const result = document.Result
    const token = typeof result?.['Token'] === 'string' ? result['Token'] : ''
    if (token === '') throw new Error('trae token refresh returned no Token')
    const expireAt = typeof result?.['TokenExpireAt'] === 'string' ? Date.parse(result['TokenExpireAt']) : NaN
    return {
      token,
      refreshToken: typeof result?.['RefreshToken'] === 'string' ? result['RefreshToken'] : undefined,
      expiredAtMs: Number.isNaN(expireAt) ? undefined : expireAt,
    }
  }
}

/** Parse Trae's `model_configs` list into provider models. */
export function parseTraeModels(text: string): readonly ProviderModel[] {
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { return [] }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return []
  const configs = (parsed as Record<string, unknown>)['model_configs']
  if (!Array.isArray(configs)) return []
  const models: ProviderModel[] = []
  for (const entry of configs) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const config = entry as Record<string, unknown>
    const id = typeof config['name'] === 'string' ? config['name'].trim() : ''
    if (id === '') continue
    const name = typeof config['display_name'] === 'string' && config['display_name'] !== ''
      ? config['display_name'] : id
    const context = typeof config['context_length'] === 'number' ? config['context_length'] : undefined
    const output = typeof config['max_output_tokens'] === 'number' ? config['max_output_tokens'] : undefined
    models.push({
      id,
      name,
      contextWindow: context,
      maxTokens: output,
      supportsImages: config['supports_images'] === true,
      reasoning: config['supports_reasoning'] === true || config['reasoning'] === true,
    })
  }
  return models
}

/** Offline fallback for Trae CN's commonly available models. */
export const FALLBACK_TRAE_MODELS: readonly ProviderModel[] = [
  { id: 'glm-5.2', name: 'GLM-5.2', contextWindow: 1_000_000, maxTokens: 48_000, supportsImages: true, reasoning: true },
  { id: 'glm-5.1', name: 'GLM-5.1', contextWindow: 200_000, maxTokens: 48_000, supportsImages: false, reasoning: true },
  { id: 'DeepSeek-V4-Pro', name: 'DeepSeek-V4-Pro', contextWindow: 1_000_000, maxTokens: 50_000, supportsImages: false, reasoning: true },
  { id: 'DeepSeek-V4-Flash', name: 'DeepSeek-V4-Flash', contextWindow: 1_000_000, maxTokens: 50_000, supportsImages: false, reasoning: true },
  { id: 'qwen-3.7-plus', name: 'Qwen 3.7 Plus', contextWindow: 200_000, maxTokens: 32_000, supportsImages: true, reasoning: true },
  { id: 'kimi-k2.6', name: 'Kimi K2.6', contextWindow: 256_000, maxTokens: 32_000, supportsImages: true, reasoning: true },
  { id: 'minimax-m3', name: 'MiniMax M3', contextWindow: 512_000, maxTokens: 128_000, supportsImages: true, reasoning: true },
]
