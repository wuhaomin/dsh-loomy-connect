/** Shared pi-ai provider adapter for non-Loomy upstreams. */
import { createProvider } from '@earendil-works/pi-ai'
import type { Api, AuthContext, CredentialStore, Model, ModelThinkingLevel, Provider, ThinkingLevelMap } from '@earendil-works/pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter, type ResolvedPiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import type { LoomyAdapterHost } from '../adapter.ts'

/** Minimal model shape a provider's catalog exposes to the adapter. */
export interface ProviderModel {
  id: string
  name: string
  contextWindow?: number
  maxTokens?: number
  supportsImages?: boolean
  reasoning?: boolean
  /** Language-neutral billing multiplier, e.g. `x0.79`. */
  rate?: string
  /** Promotional label, e.g. 限时免费. */
  promo?: string
}

const inertAuth: { credentials: CredentialStore; authContext: AuthContext } = {
  credentials: { async read() { return undefined }, async list() { return [] }, async modify() { throw new Error('Credentials are managed by the desktop app') }, async delete() {} },
  authContext: { async env() { return undefined }, async fileExists() { return false } },
}
const noCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const

function modelFields(model: ProviderModel, provider: string, baseUrl: string): Model<Api> {
  const label = [model.name, model.rate, model.promo].filter(part => part !== undefined && part !== '').join(' · ')
  const thinking: Record<ModelThinkingLevel, string | null> = { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' }
  return {
    id: model.id, name: label, provider, api: 'openai-completions', baseUrl,
    input: model.supportsImages === true ? ['text', 'image'] : ['text'],
    reasoning: model.reasoning === true,
    ...(model.reasoning === true ? { thinkingLevelMap: thinking as ThinkingLevelMap } : {}),
    contextWindow: model.contextWindow ?? 200_000, maxTokens: model.maxTokens ?? 32_000, cost: noCost,
  } as unknown as Model<Api>
}

export interface ProviderAdapterOptions {
  provider: string
  displayName: string
  models(): readonly ProviderModel[]
  /** Per-process gateway secret, never the desktop app's session token. */
  token(): string
  host?: LoomyAdapterHost
}

/** Build the adapter pointing at a provider's own loopback gateway. */
export function createProviderGatewayAdapter(options: ProviderAdapterOptions & { baseUrl(): string }): PiAiAdapter {
  const models = (): Model<Api>[] => options.models().map(model => modelFields(model, options.provider, `${options.baseUrl()}/v1`))
  const base = createProvider({
    id: options.provider, name: options.displayName, models: models(), api: openAICompletionsApi(),
    auth: {
      apiKey: {
        name: `${options.displayName} desktop session (loopback gateway)`,
        resolve({ credential }) {
          const apiKey = credential?.key ?? options.token()
          return Promise.resolve({ auth: { apiKey }, source: `${options.displayName} desktop session` })
        },
      },
    },
  })
  const provider: Provider = { ...base, getModels: models }
  const profile: ResolvedPiAiProviderProfile = {
    provider: options.provider, displayName: options.displayName, streamIdleTimeoutMs: 300_000,
    retryPolicy: resolveRetryPolicy(undefined, `dsh-loomy-connect ${options.provider} retryPolicy`),
    configuredMaxTokens: new Map(), modelErrors: new Map(),
    maxRequestImageBytes: 20_971_520, maxRequestImages: 10, imageOffloadCountQuantum: 10,
    requestImagePixelBudget: 4_194_304, requestImageMaxBytes: 1_048_576, piProvider: provider,
  }
  const profiles = new Map([[options.provider, profile]])
  return new PiAiAdapter({
    profiles: () => profiles,
    auth: inertAuth,
    resolveApiKey: async () => options.token(),
    ...(options.host?.resolveAttachments === undefined ? {} : { resolveAttachments: options.host.resolveAttachments }),
    ...(options.host?.resolveImageAccess === undefined ? {} : { resolveImageAccess: options.host.resolveImageAccess }),
  })
}
