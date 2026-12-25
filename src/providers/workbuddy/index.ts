/** WorkBuddy provider: credential, catalog, guard, loopback gateway, adapter. */
import type { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import type { LoomyAdapterHost } from '../../adapter.ts'
import { createProviderGateway, type ProviderGateway } from '../../gateway.ts'
import { UpstreamGuard, guardOptionsFromEnv, type GuardStats } from '../../guard.ts'
import { createProviderGatewayAdapter } from '../adapter.ts'
import { WorkBuddyAuthStore, type WorkBuddyAuthStatus } from './auth.ts'
import { WorkBuddyCatalog } from './catalog.ts'
import { WorkBuddyUpstreamClient, prepareWorkBuddyBody } from './upstream.ts'

export const WORKBUDDY_PROVIDER = 'workbuddy'
export const WORKBUDDY_DISPLAY_NAME = 'WorkBuddy'

export interface WorkBuddyProviderStatus extends WorkBuddyAuthStatus {
  modelCount: number
  guard: GuardStats
}

export interface WorkBuddyProvider {
  gateway: ProviderGateway
  adapter: PiAiAdapter
  catalog: WorkBuddyCatalog
  auth: WorkBuddyAuthStore
  guard: UpstreamGuard
  status(): Promise<WorkBuddyProviderStatus>
  refresh(): Promise<void>
}

export interface WorkBuddyProviderOptions {
  authFile?: () => string | undefined
  guard?: UpstreamGuard
  logger?: { warn(...args: unknown[]): void }
  host?: LoomyAdapterHost
}

export function createWorkBuddyProvider(options: WorkBuddyProviderOptions = {}): WorkBuddyProvider {
  const client = new WorkBuddyUpstreamClient()
  const auth = new WorkBuddyAuthStore({
    authFile: options.authFile,
    refresh: credential => client.refreshToken(credential),
  })
  const catalog = new WorkBuddyCatalog()
  const guard = options.guard ?? new UpstreamGuard(guardOptionsFromEnv())
  const gateway = createProviderGateway({
    handler: {
      provider: WORKBUDDY_PROVIDER,
      models: () => catalog.current(),
      credential: () => auth.resolve(),
      prepareBody: prepareWorkBuddyBody,
      chatStream: (credential, body, signal) => client.chatStream(credential, body, signal),
      guard,
      logger: options.logger,
    },
  })
  const adapter = createProviderGatewayAdapter({
    provider: WORKBUDDY_PROVIDER,
    displayName: WORKBUDDY_DISPLAY_NAME,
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
