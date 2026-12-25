/** A credential-protected loopback gateway; DSH never receives Loomy's session token. */
import { readLoomyCredential } from './auth.ts'
import type { LoomyCatalog } from './catalog.ts'
import { createProviderGateway, type ProviderGateway } from './gateway.ts'
import { UpstreamGuard, guardOptionsFromEnv } from './guard.ts'
import { LoomyUpstreamClient, prepareLoomyBody } from './upstream.ts'

export type LoomyShim = ProviderGateway
/**
 * Where the desktop app's auth file lives. A thunk is accepted so the value the
 * Plugin configuration card writes takes effect on the next request instead of
 * only after a Harness restart — the shim is built before settings attach.
 */
export type LoomyAuthFile = string | (() => string | undefined)
export interface LoomyShimOptions {
  catalog: LoomyCatalog
  authFile?: LoomyAuthFile
  logger?: { warn(...args: unknown[]): void }
  /** Override the Loomy upstream guard (defaults to env-configured guard). */
  guard?: UpstreamGuard
}

/** Resolve a possibly-dynamic auth-file location at call time. */
export function resolveAuthFile(value: LoomyAuthFile | undefined): string | undefined {
  return typeof value === 'function' ? value() : value
}

export function createLoomyShim(options: LoomyShimOptions): LoomyShim {
  const client = new LoomyUpstreamClient()
  const guard = options.guard ?? new UpstreamGuard(guardOptionsFromEnv())
  return createProviderGateway({
    handler: {
      provider: 'loomy',
      models: () => options.catalog.current(),
      credential: () => readLoomyCredential(resolveAuthFile(options.authFile)),
      prepareBody: prepareLoomyBody,
      chatStream: (credential, body, signal) => client.chatStream(credential, body, signal),
      guard,
      logger: options.logger,
    },
  })
}
