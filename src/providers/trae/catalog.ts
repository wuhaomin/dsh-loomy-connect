/** Trae model catalog: upstream model_configs with an offline fallback. */
import type { ProviderModel } from '../adapter.ts'
import type { TraeCredential } from './auth.ts'
import { FALLBACK_TRAE_MODELS, type TraeUpstreamClient } from './upstream.ts'

export class TraeCatalog {
  private served: readonly ProviderModel[] = FALLBACK_TRAE_MODELS

  current(): readonly ProviderModel[] { return this.served }

  async refreshFromApi(client: TraeUpstreamClient, credential: TraeCredential): Promise<void> {
    const models = await client.models(credential)
    if (models.length > 0) this.served = models
  }
}
