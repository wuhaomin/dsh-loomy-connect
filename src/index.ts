/** DSH provider registration for Loomy, WorkBuddy and Trae desktop models. */
import type { Context } from '@deepseek-ai/cordis'
import { resolveImageAttachmentAccess } from '@deepseek-ai/dsh-llm'
import Schema from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-settings'
import { LoomyCatalog } from './catalog.ts'
import { createLoomyAdapter, LOOMY_PROVIDER } from './adapter.ts'
import { readLoomyCredential } from './auth.ts'
import { createLoomyShim } from './shim.ts'
import { readLoomyPoints, resetLoomyPointsCache } from './points.ts'
import { registerLoomyStatusRoute } from './web-status.ts'
import { UpstreamGuard, guardOptionsFromEnv } from './guard.ts'
import { createWorkBuddyProvider, WORKBUDDY_DISPLAY_NAME, WORKBUDDY_PROVIDER } from './providers/workbuddy/index.ts'
import { createTraeProvider, TRAE_DISPLAY_NAME, TRAE_PROVIDER } from './providers/trae/index.ts'
import type { LoomyAdapterHost } from './adapter.ts'
import type { ProviderWebStatus } from './status-paths.ts'

export const name = 'llm-loomy'
export const inject = ['llm']

/**
 * Runtime config schema. cordis resolves a loader entry's config through this
 * schema before calling `apply`. Without a schema it passes the raw value
 * straight through — `undefined` for an entry whose patch has no `config:`
 * block — and reading a field off that aborts the entire plugin tree at boot.
 */
export const Config = Schema.object({
  authFile: Schema.string().description("Loomy desktop auth file (defaults to the app's own location)"),
  configFile: Schema.string().description("Loomy model configuration file (defaults to the app's own location)"),
  workbuddyAuthFile: Schema.string().description("WorkBuddy desktop auth file (defaults to the app's own location)"),
  traeAuthFile: Schema.string().description("Trae storage.json (defaults to the app's own location)"),
  traeEdition: Schema.string().description('Trae edition: cn, solo, sg, or solo-sg'),
  providers: Schema.object({
    loomy: Schema.boolean().default(true).description('Expose Loomy models in DSH'),
    workbuddy: Schema.boolean().default(true).description('Expose WorkBuddy models in DSH'),
    trae: Schema.boolean().default(true).description('Expose Trae models in DSH'),
  }).default({ loomy: true, workbuddy: true, trae: true }).description('Enabled upstream providers'),
})

/** Config as seen inside {@link apply}. */
export interface ConfigShape {
  authFile?: string
  configFile?: string
  workbuddyAuthFile?: string
  traeAuthFile?: string
  traeEdition?: string
  providers?: { loomy?: boolean; workbuddy?: boolean; trae?: boolean }
}

/**
 * Settings namespace owning this provider's configuration section.
 *
 * The Plugin configuration tab dispatches its cards by namespace, so this
 * string is load-bearing twice: the host half registers the namespace here and
 * the browser half registers its card under the same key. A namespace no host
 * serves is never dispatched — the card would exist and simply never render.
 */
export const LOOMY_SETTINGS_NS = 'loomy'

/** Minimum gap between two forced refreshes; each one costs upstream calls. */
const REFRESH_THROTTLE_MS = 5_000

function hostHooks(ctx: Context): LoomyAdapterHost {
  return {
    // DSH 0.2.x asks the adapter for the deployment's durable attachment store
    // on every request whose history carries an image; without these hooks
    // such a conversation fails with UNSUPPORTED_CONTENT before it ever
    // reaches the loopback gateway. `fs` maps the stored host path into the
    // sandbox the model tools actually run in.
    resolveAttachments: () => ctx.get('attachments'),
    resolveImageAccess: (attachments, ref) => resolveImageAttachmentAccess(
      attachments,
      hostPath => ctx.get('fs')?.processPathFromHostPath(hostPath),
      ref,
    ),
  }
}

export function apply(ctx: Context, config: ConfigShape = {}): void {
  // The authoritative section: the composition entry until the settings
  // provider attaches, then the resolved section (user layer over entry). The
  // shim and the status route both read through this thunk, so a path the card
  // writes takes effect on the next request instead of the next restart.
  let source: () => ConfigShape = () => config
  const authFile = (): string | undefined => source().authFile
  const configFile = (): string | undefined => source().configFile
  const workbuddyAuthFile = (): string | undefined => source().workbuddyAuthFile
  const traeAuthFile = (): string | undefined => source().traeAuthFile
  const traeEdition = (): 'cn' | 'solo' | 'sg' | 'solo-sg' | undefined => {
    const value = source().traeEdition
    return value === 'cn' || value === 'solo' || value === 'sg' || value === 'solo-sg' ? value : undefined
  }
  const enabled = (name: 'loomy' | 'workbuddy' | 'trae'): boolean => source().providers?.[name] !== false

  const catalog = new LoomyCatalog()
  const loomyGuard = new UpstreamGuard(guardOptionsFromEnv())
  const shim = createLoomyShim({ catalog, authFile, logger: ctx.logger, guard: loomyGuard })
  const workbuddy = createWorkBuddyProvider({ authFile: workbuddyAuthFile, logger: ctx.logger, host: hostHooks(ctx) })
  const trae = createTraeProvider({ authFile: traeAuthFile, edition: traeEdition, logger: ctx.logger, host: hostHooks(ctx) })

  const providerStatus = async (): Promise<ProviderWebStatus[]> => {
    const rows: ProviderWebStatus[] = []
    if (enabled('loomy')) {
      let account: string | undefined
      let state: 'signed-in' | 'signed-out' = 'signed-out'
      try {
        const credential = await readLoomyCredential(authFile())
        account = credential.maskedPhone
        state = 'signed-in'
      } catch { /* signed out */ }
      rows.push({
        id: LOOMY_PROVIDER, displayName: 'Loomy', state,
        ...account === undefined ? {} : { account },
        modelCount: catalog.current().length,
        guard: loomyGuard.stats(),
      })
    }
    if (enabled('workbuddy')) {
      const status = await workbuddy.status()
      rows.push({
        id: WORKBUDDY_PROVIDER, displayName: WORKBUDDY_DISPLAY_NAME,
        state: status.state,
        ...status.account === undefined ? {} : { account: status.account },
        modelCount: status.modelCount,
        guard: status.guard,
      })
    }
    if (enabled('trae')) {
      const status = await trae.status()
      rows.push({
        id: TRAE_PROVIDER, displayName: TRAE_DISPLAY_NAME,
        state: status.state,
        ...status.account === undefined ? {} : { account: status.account },
        modelCount: status.modelCount,
        guard: status.guard,
      })
    }
    return rows
  }

  // The settings card lives in the browser, so it needs a host route to ask.
  // webServer is optional (a headless profile serves no browser).
  ctx.inject(['webServer'], webCtx => registerLoomyStatusRoute(webCtx, {
    credential: async () => {
      try { return await readLoomyCredential(authFile()) } catch { return undefined }
    },
    points: () => readLoomyPoints(),
    modelCount: () => catalog.current().length,
    models: () => catalog.all().map(model => ({
      id: model.id,
      name: model.name,
      ...model.rate === undefined ? {} : { rate: model.rate },
      ...model.promo === undefined ? {} : { promo: model.promo },
      ...model.image === true ? { image: true } : {},
      ...model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow },
    })),
    providers: providerStatus,
    refresh: async () => {
      // The card's button is the only caller, but it can be clicked repeatedly:
      // one refresh per window is plenty, and each one hits upstream APIs.
      const now = Date.now()
      if (now - lastRefresh < REFRESH_THROTTLE_MS) return
      lastRefresh = now
      resetLoomyPointsCache()
      await reapply?.()
    },
  }))

  // Set once the provider is live, so an early `onChange` (installSection calls
  // it synchronously at attach, before the adapter exists) is a harmless no-op.
  let reapply: (() => Promise<void>) | undefined
  let lastRefresh = 0

  // Registering the namespace is what makes the browser card reachable: the
  // Plugin configuration tab renders the intersection of the namespaces the
  // host serves and the cards claiming them. Without this the host provider
  // works but the plugin is invisible outside the read-only plugin inventory.
  ctx.inject(['settings'], settingsCtx => {
    // DSH 0.1.x exposes installSection; newer dsh-settings type snapshots omit
    // it, so keep the runtime call behind a narrow structural cast.
    const settings = settingsCtx.settings as typeof settingsCtx.settings & {
      installSection?: (
        ctx: Context, ns: string, schema: typeof Config, config: ConfigShape,
        hooks: { setSource(next: () => ConfigShape): void; onChange(): void },
      ) => void
    }
    settings.installSection?.(ctx, LOOMY_SETTINGS_NS, Config, config, {
      setSource(next) { source = next },
      onChange() { void reapply?.() },
    })
  })

  let closed = false
  ctx.effect(() => () => {
    closed = true
    void Promise.all([shim.close(), workbuddy.gateway.close(), trae.gateway.close()])
  })

  const register = async (): Promise<void> => {
    if (closed) return
    await Promise.all([shim.ready, workbuddy.gateway.ready, trae.gateway.ready])
    if (closed) return
    const releases: (() => void)[] = []
    if (enabled(LOOMY_PROVIDER)) {
      const loomy = createLoomyAdapter(catalog, shim, hostHooks(ctx))
      releases.push(ctx.llm.registerAdapter([LOOMY_PROVIDER], loomy.adapter))
      releases.push(ctx.llm.registerConfigurableProviders([{ provider: LOOMY_PROVIDER, displayName: 'Loomy', settingsNs: LOOMY_SETTINGS_NS, settingsPath: [], declared: false }]))
    }
    if (enabled(WORKBUDDY_PROVIDER)) {
      releases.push(ctx.llm.registerAdapter([WORKBUDDY_PROVIDER], workbuddy.adapter))
      releases.push(ctx.llm.registerConfigurableProviders([{ provider: WORKBUDDY_PROVIDER, displayName: WORKBUDDY_DISPLAY_NAME, settingsNs: LOOMY_SETTINGS_NS, settingsPath: [], declared: false }]))
    }
    if (enabled(TRAE_PROVIDER)) {
      releases.push(ctx.llm.registerAdapter([TRAE_PROVIDER], trae.adapter))
      releases.push(ctx.llm.registerConfigurableProviders([{ provider: TRAE_PROVIDER, displayName: TRAE_DISPLAY_NAME, settingsNs: LOOMY_SETTINGS_NS, settingsPath: [], declared: false }]))
    }
    ctx.effect(() => () => { for (const release of releases) release() })
    reapply = async () => {
      if (closed) return
      // Each provider's own list is authoritative; a failure on one upstream
      // leaves the other providers untouched.
      if (enabled(LOOMY_PROVIDER)) {
        try {
          try { await catalog.refreshFromApi(await readLoomyCredential(authFile())) }
          catch { await catalog.refreshFromFile(configFile()) }
        } catch (error) {
          ctx.logger.warn('dsh-loomy-connect: using fallback Loomy catalog', error)
        }
      }
      if (enabled(WORKBUDDY_PROVIDER)) {
        try { await workbuddy.refresh() }
        catch (error) { ctx.logger.warn('dsh-loomy-connect: using fallback WorkBuddy catalog', error) }
      }
      if (enabled(TRAE_PROVIDER)) {
        try { await trae.refresh() }
        catch (error) { ctx.logger.warn('dsh-loomy-connect: using fallback Trae catalog', error) }
      }
    }
    await reapply()
  }
  void register().catch(error => ctx.logger.error('dsh-loomy-connect: failed to start loopback gateways', error))
}

export { createLoomyAdapter, LOOMY_PROVIDER, type LoomyAdapter } from './adapter.ts'
export { createLoomyShim, resolveAuthFile, type LoomyAuthFile, type LoomyShim, type LoomyShimOptions } from './shim.ts'
export { LoomyCatalog, parseLoomyApiModels, parseLoomyModels, type LoomyModel } from './catalog.ts'
export {
  defaultLoomyAuthPath,
  defaultLoomyConfigPath,
  extractLoomyAuthSessions,
  LOOMY_AUTH_SESSION_KEY,
  parseLoomyAuth,
  readLoomyCredential,
  readLoomySessionFromStorage,
  type LoomyCredential,
} from './auth.ts'
export { LOOMY_API_BASE, LoomyUpstreamClient, prepareLoomyBody } from './upstream.ts'
export { loopbackHost, loopbackOrigin } from './loopback.ts'
export { createProviderGateway, redactUpstreamError, type GatewayHandler, type ProviderGateway } from './gateway.ts'
export {
  estimateRequestTokens,
  GuardError,
  guardOptionsFromEnv,
  normalizeHeaders,
  parseRetryAfter,
  UpstreamGuard,
  type CircuitState,
  type GuardErrorKind,
  type GuardOptions,
  type GuardStats,
} from './guard.ts'
export { createProviderGatewayAdapter, type ProviderAdapterOptions, type ProviderModel } from './providers/adapter.ts'
export {
  defaultWorkBuddyAuthCandidates,
  parseWorkBuddyAuth,
  WorkBuddyAuthStore,
  WORKBUDDY_AUTH_FILE_ENV,
  WORKBUDDY_TOKEN_ENV,
  type WorkBuddyAuthStatus,
  type WorkBuddyCredential,
} from './providers/workbuddy/auth.ts'
export {
  FALLBACK_WORKBUDDY_MODELS,
  parseWorkBuddyModels,
  prepareWorkBuddyBody,
  WorkBuddyUpstreamClient,
  workbuddyChatHeaders,
} from './providers/workbuddy/upstream.ts'
export { WorkBuddyCatalog } from './providers/workbuddy/catalog.ts'
export {
  createWorkBuddyProvider,
  WORKBUDDY_DISPLAY_NAME,
  WORKBUDDY_PROVIDER,
  type WorkBuddyProvider,
} from './providers/workbuddy/index.ts'
export {
  defaultTraeAuthCandidates,
  parseTraeAuthText,
  TraeAuthStore,
  traeRefreshTarget,
  TRAE_AUTH_FILE_ENV,
  TRAE_EDITION_ENV,
  TRAE_TOKEN_ENV,
  type TraeAuthStatus,
  type TraeCredential,
  type TraeEdition,
} from './providers/trae/auth.ts'
export { decodeTcValue } from './providers/trae/decrypt.ts'
export { createTraeSseTransformer } from './providers/trae/sse.ts'
export {
  FALLBACK_TRAE_MODELS,
  parseTraeModels,
  prepareTraeBody,
  TraeUpstreamClient,
  traeApiBase,
  traeHeaders,
} from './providers/trae/upstream.ts'
export { TraeCatalog } from './providers/trae/catalog.ts'
export { createTraeProvider, TRAE_DISPLAY_NAME, TRAE_PROVIDER, type TraeProvider } from './providers/trae/index.ts'
export {
  LOOMY_POINTS_KEY,
  defaultLoomyLocalStorageDir,
  extractLoomyPoints,
  newestLoomyPoints,
  parseLoomyPointsRecord,
  readLoomyPoints,
  resetLoomyPointsCache,
  type LoomyPointsSummary,
} from './points.ts'
export { LOOMY_STATUS_PATH, type GuardWebStats, type LoomyWebPoints, type LoomyWebStatus, type ProviderWebStatus } from './status-paths.ts'
export { loomyStatusHandler, loomyWebStatus, registerLoomyStatusRoute, type LoomyStatusRouteOptions } from './web-status.ts'
