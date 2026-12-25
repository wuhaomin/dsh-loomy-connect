/** Trae provider: credential, catalog, guard, loopback gateway, adapter. */
import type { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import type { LoomyAdapterHost } from '../../adapter.ts'
import { createProviderGateway, type ProviderGateway } from '../../gateway.ts'
import { UpstreamGuard, guardOptionsFromEnv, type GuardStats } from '../../guard.ts'
import { createProviderGatewayAdapter } from '../adapter.ts'
import { TraeAuthStore, type TraeAuthStatus } from './auth.ts'
import { TraeCatalog } from './catalog.ts'
import { TraeUpstreamClient, prepareTraeBody } from './upstream.ts'

export const TRAE_PROVIDER = 'trae'
export const TRAE_DISPLAY_NAME = 'Trae'

export interface TraeProviderStatus extends TraeAuthStatus {
  modelCount: number
  guard: GuardStats
}

export interface TraeProvider {
  gateway: ProviderGateway
  adapter: PiAiAdapter
  catalog: TraeCatalog
  auth: TraeAuthStore
  guard: UpstreamGuard
  status(): Promise<TraeProviderStatus>
  refresh(): Promise<void>
}

export interface TraeProviderOptions {
  authFile?: () => string | undefined
  edition?: () => 'cn' | 'solo' | 'sg' | 'solo-sg' | undefined
  guard?: UpstreamGuard
  logger?: { warn(...args: unknown[]): void }
  host?: LoomyAdapterHost
}

export function createTraeProvider(options: TraeProviderOptions = {}): TraeProvider {
  const client = new TraeUpstreamClient()
  const auth = new TraeAuthStore({
    authFile: options.authFile,
    edition: options.edition,
    refresh: credential => client.refreshToken(credential),
  })
  const catalog = new TraeCatalog()
  const guard = options.guard ?? new UpstreamGuard(guardOptionsFromEnv())
  const gateway = createProviderGateway({
    handler: {
      provider: TRAE_PROVIDER,
      models: () => catalog.current(),
      credential: () => auth.resolve(),
      prepareBody: prepareTraeBody,
      chatStream: (credential, body, signal) => client.chatStream(credential, body, signal),
      guard,
      logger: options.logger,
    },
  })
  const adapter = createProviderGatewayAdapter({
    provider: TRAE_PROVIDER,
    displayName: TRAE_DISPLAY_NAME,
    models: () => catalog.current(),
    baseUrl: gateway.baseUrl,
    token: gateway.token,
    host: options.host,
  })
  return {
    gateway,
    adapter,
    catalog,
    auth,
    guard,
    async status() {
      const state = await auth.status()
      return { ...state, modelCount: catalog.current().length, guard: guard.stats() }
    },
    async refresh() {
      const credential = await auth.resolve()
      await catalog.refreshFromApi(client, credential)
    },
  }
}
