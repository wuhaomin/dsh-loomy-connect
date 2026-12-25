/** WorkBuddy model catalog: upstream CLI roster with an offline fallback. */
import type { ProviderModel } from '../adapter.ts'
import { FALLBACK_WORKBUDDY_MODELS, type WorkBuddyUpstreamClient } from './upstream.ts'
import type { WorkBuddyCredential } from './auth.ts'

export class WorkBuddyCatalog {
  private served: readonly ProviderModel[] = FALLBACK_WORKBUDDY_MODELS

  current(): readonly ProviderModel[] { return this.served }

  async refreshFromApi(client: WorkBuddyUpstreamClient, credential: WorkBuddyCredential): Promise<void> {
    const models = await client.models(credential)
    if (models.length > 0) this.served = models
  }
}
