/**
 * WorkBuddy upstream client (CN / Global), normalized to OpenAI chat
 * completions. Endpoints and header conventions follow the public
 * Sliverkiss/workbuddy2api and chunleiding/dsh-workbuddy-bridge references.
 */
import { normalizeHeaders } from '../../guard.ts'
import type { WorkBuddyCredential, WorkBuddyRefreshOutcome } from './auth.ts'
import type { ProviderModel } from '../adapter.ts'

const CN_CHAT_BASE = 'https://copilot.tencent.com'
const CN_BILLING_BASE = 'https://www.codebuddy.cn'
const GLOBAL_BASE = 'https://www.workbuddy.ai'
const CLIENT_UA = 'CLI/2.63.2 CodeBuddy/2.63.2'
const JSON_TIMEOUT_MS = 30_000

export function workbuddyRegion(domain: string | undefined): 'cn' | 'global' {
  const lowered = (domain ?? '').trim().toLowerCase()
  return lowered === 'workbuddy.ai' || lowered.endsWith('.workbuddy.ai') ? 'global' : 'cn'
}

function chatBase(credential: WorkBuddyCredential): string {
  return workbuddyRegion(credential.domain) === 'global' ? GLOBAL_BASE : CN_CHAT_BASE
}

function billingBase(credential: WorkBuddyCredential): string {
  return workbuddyRegion(credential.domain) === 'global' ? GLOBAL_BASE : CN_BILLING_BASE
}

function commonHeaders(credential: WorkBuddyCredential): Record<string, string | undefined> {
  const origin = workbuddyRegion(credential.domain) === 'global' ? GLOBAL_BASE : CN_BILLING_BASE
  return {
    Accept: 'application/json, text/plain, */*',
    'X-Requested-With': 'XMLHttpRequest',
    Origin: origin,
    Referer: `${origin}/`,
    'User-Agent': CLIENT_UA,
  }
}

/** Chat headers: the refresh token must never accompany a chat request. */
export function workbuddyChatHeaders(credential: WorkBuddyCredential): Record<string, string> {
  return normalizeHeaders({
    ...commonHeaders(credential),
    Authorization: `Bearer ${credential.accessToken}`,
    'Content-Type': 'application/json',
    ...credential.uid === undefined ? { 'X-No-User-Id': '1' } : { 'X-User-Id': credential.uid },
    ...credential.enterpriseId === undefined ? { 'X-No-Enterprise-Id': '1' } : { 'X-Enterprise-Id': credential.enterpriseId },
    ...credential.domain === undefined || credential.domain === '' ? { 'X-No-Department-Info': '1' } : { 'X-Domain': credential.domain },
    'X-Product': 'SaaS',
  })
}

/** Normalize an OpenAI chat body for the WorkBuddy upstream. */
export function prepareWorkBuddyBody(source: string): string {
  let parsed: unknown
  try { parsed = JSON.parse(source) } catch { return source }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return source
  const body = parsed as Record<string, unknown>
  body['stream'] = true
  if (Array.isArray(body['messages'])) {
    for (const message of body['messages']) {
      if (typeof message === 'object' && message !== null && !Array.isArray(message)) {
        const wrapped = message as Record<string, unknown>
        if (wrapped['role'] === 'developer') wrapped['role'] = 'system'
      }
    }
  }
  const choice = body['tool_choice']
  if (typeof choice === 'object' && choice !== null && !Array.isArray(choice)) {
    const wrapped = choice as Record<string, unknown>
    const type = typeof wrapped['type'] === 'string' ? wrapped['type'].trim().toLowerCase() : ''
    if (type === 'none') {
      delete body['tool_choice']
      delete body['tools']
      delete body['functions']
    } else if (type === 'auto' || type === 'required') {
      body['tool_choice'] = type
    } else if (type === 'function') {
      const fn = typeof wrapped['function'] === 'object' && wrapped['function'] !== null
        ? wrapped['function'] as Record<string, unknown>
        : undefined
      const name = (typeof fn?.['name'] === 'string' ? fn['name'] : typeof wrapped['name'] === 'string' ? wrapped['name'] : '').trim()
      body['tool_choice'] = name === '' ? 'auto' : name
    } else {
      delete body['tool_choice']
    }
  } else if (typeof choice === 'string' && choice.trim().toLowerCase() === 'none') {
    delete body['tool_choice']
    delete body['tools']
    delete body['functions']
  }
  return JSON.stringify(body)
}

interface Envelope { code: number; msg: string; data: unknown }

async function readEnvelope(response: Response): Promise<Envelope> {
  const text = await response.text()
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { throw new Error('workbuddy upstream returned non-JSON') }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('workbuddy upstream returned an unexpected document')
  }
  const document = parsed as Record<string, unknown>
  return {
    code: typeof document['code'] === 'number' ? document['code'] : 0,
    msg: typeof document['msg'] === 'string' ? document['msg'] : '',
    data: document['data'],
  }
}

export class WorkBuddyUpstreamClient {
  async chatStream(credential: WorkBuddyCredential, body: string, signal?: AbortSignal): Promise<Response> {
    return fetch(`${chatBase(credential)}/v2/chat/completions`, {
      method: 'POST',
      headers: workbuddyChatHeaders(credential),
      body,
      ...signal === undefined ? {} : { signal },
    })
  }

  async refreshToken(credential: WorkBuddyCredential): Promise<WorkBuddyRefreshOutcome> {
    const response = await fetch(`${chatBase(credential)}/v2/plugin/auth/token/refresh`, {
      method: 'POST',
      headers: normalizeHeaders({
        ...commonHeaders(credential),
        'X-Refresh-Token': credential.refreshToken,
        'X-Auth-Refresh-Source': 'workbuddy',
        ...credential.enterpriseId === undefined ? {} : { 'X-Enterprise-Id': credential.enterpriseId },
      }),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw new Error(`workbuddy token refresh failed: ${envelope.msg.slice(0, 160)}`)
    const data = typeof envelope.data === 'object' && envelope.data !== null ? envelope.data as Record<string, unknown> : {}
    const accessToken = typeof data['accessToken'] === 'string' ? data['accessToken'] : ''
    if (accessToken === '') throw new Error('workbuddy token refresh returned no accessToken')
    return {
      accessToken,
      refreshToken: typeof data['refreshToken'] === 'string' ? data['refreshToken'] : undefined,
      expiresInSec: typeof data['expiresIn'] === 'number' ? data['expiresIn'] : undefined,
      domain: typeof data['domain'] === 'string' ? data['domain'] : undefined,
    }
  }

  /** Fetch the account's CLI-agent model roster. */
  async models(credential: WorkBuddyCredential): Promise<readonly ProviderModel[]> {
    const response = await fetch(`${chatBase(credential)}/console/enterprises/personal/models`, {
      headers: normalizeHeaders({
        ...commonHeaders(credential),
        Authorization: `Bearer ${credential.accessToken}`,
      }),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw new Error(`workbuddy model catalog failed: ${envelope.msg.slice(0, 160)}`)
    return parseWorkBuddyModels(JSON.stringify(envelope.data))
  }

  /** Aggregated remaining credits, for the status card. */
  async credits(credential: WorkBuddyCredential): Promise<number | undefined> {
    const now = new Date()
    const format = (date: Date): string => [
      date.getFullYear().toString().padStart(4, '0'),
      (date.getMonth() + 1).toString().padStart(2, '0'),
      date.getDate().toString().padStart(2, '0'),
    ].join('-') + ' ' + [
      date.getHours().toString().padStart(2, '0'),
      date.getMinutes().toString().padStart(2, '0'),
      date.getSeconds().toString().padStart(2, '0'),
    ].join(':')
    const response = await fetch(`${billingBase(credential)}/v2/billing/meter/get-user-resource`, {
      method: 'POST',
      headers: normalizeHeaders({
        Authorization: `Bearer ${credential.accessToken}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...credential.uid === undefined ? {} : { 'X-User-Id': credential.uid },
        ...credential.enterpriseId === undefined ? {} : { 'X-Enterprise-Id': credential.enterpriseId, 'X-Tenant-Id': credential.enterpriseId },
        ...credential.domain === undefined || credential.domain === '' ? {} : { 'X-Domain': credential.domain },
      }),
      body: JSON.stringify({
        PageNumber: 1,
        PageSize: 100,
        ProductCode: 'p_tcaca',
        Status: [0, 3],
        PackageEndTimeRangeBegin: format(now),
        PackageEndTimeRangeEnd: format(new Date(now.getTime() + 365 * 101 * 24 * 3600 * 1000)),
      }),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw new Error(`workbuddy credits failed: ${envelope.msg.slice(0, 160)}`)
    const wrapper = typeof envelope.data === 'object' && envelope.data !== null ? envelope.data as Record<string, unknown> : {}
    const responseData = typeof wrapper['Response'] === 'object' && wrapper['Response'] !== null ? wrapper['Response'] as Record<string, unknown> : {}
    const inner = typeof responseData['Data'] === 'object' && responseData['Data'] !== null ? responseData['Data'] as Record<string, unknown> : {}
    const accounts = Array.isArray(inner['Accounts']) ? inner['Accounts'] : []
    let total = 0
    for (const raw of accounts) {
      if (typeof raw !== 'object' || raw === null) continue
      const account = raw as Record<string, unknown>
      const num = (key: string): number => typeof account[key] === 'number' ? account[key] as number : 0
      const size = num('CycleCapacitySize')
      const cycleRemain = num('CycleCapacityRemain')
      const cycleUsed = num('CycleCapacityUsed')
      const remain = size > 0 ? cycleRemain : (cycleRemain > 0 || cycleUsed > 0 ? cycleRemain : num('CapacityRemain'))
      if (remain > 0) total += remain
    }
    return total
  }
}

const BADGE_PREFIX = 'badge:'

function billingOf(model: Record<string, unknown>): { rate?: string; promo?: string } {
  const raw = typeof model['credits'] === 'string' ? model['credits'].trim() : ''
  const rate = raw === '' ? undefined : raw.replace(/\s+credits?$/iu, '').trim()
  const tags = Array.isArray(model['tags']) ? model['tags'] : []
  const badges: string[] = []
  for (const tag of tags) {
    if (typeof tag === 'string' && tag.toLowerCase().startsWith(BADGE_PREFIX)) {
      const label = tag.slice(BADGE_PREFIX.length).split(':')[0] ?? ''
      if (label !== '') badges.push(label)
    }
  }
  return { rate, promo: badges.length === 0 ? undefined : badges.join(' · ') }
}

/** Parse the `data` object of WorkBuddy's `/console/enterprises/personal/models`. */
export function parseWorkBuddyModels(text: string): readonly ProviderModel[] {
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { return [] }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return []
  const data = parsed as Record<string, unknown>
  const models = Array.isArray(data['models']) ? data['models'] : []
  const agents = Array.isArray(data['agents']) ? data['agents'] : []
  let cliIds: string[] | undefined
  for (const agent of agents) {
    if (typeof agent === 'object' && agent !== null) {
      const wrapped = agent as Record<string, unknown>
      if (wrapped['name'] === 'cli' && Array.isArray(wrapped['models'])) {
        cliIds = wrapped['models'].filter((id): id is string => typeof id === 'string')
        break
      }
    }
  }
  if (cliIds === undefined || cliIds.length === 0) return []
  const byId = new Map<string, ProviderModel>()
  for (const entry of models) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const model = entry as Record<string, unknown>
    const id = typeof model['id'] === 'string' ? model['id'].trim() : ''
    if (id === '' || model['disabled'] === true) continue
    const input = typeof model['maxInputTokens'] === 'number' ? model['maxInputTokens'] : 0
    const output = typeof model['maxOutputTokens'] === 'number' ? model['maxOutputTokens'] : 0
    if (input <= 0 || output <= 0) continue
    const reasoning = model['reasoning']
    const supports = model['supportsReasoning'] === true || (typeof reasoning === 'object' && reasoning !== null)
    const billing = billingOf(model)
    byId.set(id, {
      id,
      name: typeof model['name'] === 'string' && model['name'] !== '' ? model['name'] : id,
      contextWindow: input,
      maxTokens: output,
      supportsImages: model['supportsImages'] === true && model['disabledMultimodal'] !== true,
      reasoning: supports,
      ...billing.rate === undefined ? {} : { rate: billing.rate },
      ...billing.promo === undefined ? {} : { promo: billing.promo },
    })
  }
  return cliIds.map(id => byId.get(id)).filter((model): model is ProviderModel => model !== undefined)
}

/** Offline fallback CLI roster observed on the CN endpoint. */
export const FALLBACK_WORKBUDDY_MODELS: readonly ProviderModel[] = [
  { id: 'auto', name: 'Auto', contextWindow: 168_000, maxTokens: 32_000, supportsImages: true, reasoning: true },
  { id: 'hy3', name: 'Hy3', contextWindow: 192_000, maxTokens: 64_000, supportsImages: true, reasoning: true, rate: 'x0.00', promo: '限时免费' },
  { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1_000_000, maxTokens: 48_000, supportsImages: true, reasoning: true, rate: 'x0.79' },
  { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', contextWindow: 1_000_000, maxTokens: 32_000, supportsImages: true, reasoning: true, rate: 'x0.06' },
  { id: 'glm-5.2', name: 'GLM-5.2', contextWindow: 1_000_000, maxTokens: 48_000, supportsImages: true, reasoning: true, rate: 'x0.79' },
  { id: 'glm-5.1', name: 'GLM-5.1', contextWindow: 200_000, maxTokens: 48_000, supportsImages: false, reasoning: true, rate: 'x0.79' },
  { id: 'kimi-k3-1', name: 'Kimi-K3', contextWindow: 1_000_000, maxTokens: 32_000, supportsImages: true, reasoning: true, rate: 'x1.62' },
  { id: 'kimi-k2.7', name: 'Kimi-K2.7-Code', contextWindow: 256_000, maxTokens: 32_000, supportsImages: true, reasoning: true, rate: 'x0.57' },
  { id: 'kimi-k2.6', name: 'Kimi-K2.6', contextWindow: 256_000, maxTokens: 32_000, supportsImages: true, reasoning: true, rate: 'x0.52' },
  { id: 'minimax-m3', name: 'MiniMax-M3', contextWindow: 512_000, maxTokens: 128_000, supportsImages: true, reasoning: true, rate: 'x0.25' },
  { id: 'deepseek-v4-flash', name: 'Deepseek-V4-Flash', contextWindow: 1_000_000, maxTokens: 50_000, supportsImages: true, reasoning: true, rate: 'x0.17' },
  { id: 'deepseek-v4-pro', name: 'Deepseek-V4-Pro', contextWindow: 1_000_000, maxTokens: 50_000, supportsImages: true, reasoning: true, rate: 'x0.51' },
  { id: 'hy4-preview', name: 'Hy4 preview', contextWindow: 1_000_000, maxTokens: 64_000, supportsImages: true, reasoning: true, rate: 'x0.00', promo: '限时免费' },
  { id: 'hy3-x', name: 'Hy3', contextWindow: 192_000, maxTokens: 64_000, supportsImages: true, reasoning: true, rate: 'x0.05' },
]
