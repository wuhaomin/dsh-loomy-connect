/**
 * Read-only Trae desktop credential discovery.
 *
 * Supports the four documented desktop editions (CN / SOLO CN / SG / SOLO SG)
 * via their `globalStorage/storage.json`. The token is decoded in memory only;
 * Electron's storage is never modified. Device identifiers are derived once
 * from the local profile so headers stay stable across requests.
 */
import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir, release } from 'node:os'
import { join } from 'node:path'
import { decodeTcValue } from './decrypt.ts'

export const TRAE_AUTH_FILE_ENV = 'TRAE_AUTH_FILE'
export const TRAE_TOKEN_ENV = 'TRAE_TOKEN'
export const TRAE_EDITION_ENV = 'TRAE_EDITION'

export type TraeEdition = 'cn' | 'solo' | 'sg' | 'solo-sg'

export interface TraeCredential {
  token: string
  refreshToken?: string
  userId?: string
  expiredAtMs?: number
  edition: TraeEdition
  /** Stable machine/device identifiers derived from the local profile. */
  machineId: string
  deviceId: string
  osVersion: string
  deviceType: string
}

export interface TraeRefreshOutcome {
  token: string
  refreshToken?: string
  expiredAtMs?: number
}

export interface TraeAuthStatus {
  state: 'signed-in' | 'signed-out'
  edition?: TraeEdition
  account?: string
  expiredAtMs?: number
}

const AUTH_KEY = 'iCubeAuthInfo://icube.cloudide'
const CLIENT_ID_CN = 'ono9krqynydwx5'
const CLIENT_ID_SG = '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8'
const REFRESH_HOST_CN = 'https://api.trae.cn'
const REFRESH_HOST_SG = 'https://api-sg-central.trae.ai'
const REFRESH_MARGIN_MS = 30 * 60_000

const EDITION_DIRS: Record<TraeEdition, string> = {
  cn: 'Trae CN',
  solo: 'TRAE SOLO CN',
  sg: 'Trae',
  'solo-sg': 'TRAE SOLO',
}

function isWsl(): boolean {
  if (process.platform !== 'linux') return false
  if (process.env['WSL_DISTRO_NAME'] !== undefined || process.env['WSL_INTEROP'] !== undefined) return true
  return release().toLowerCase().includes('microsoft')
}

/** Candidate `storage.json` paths, ordered by edition. */
export function defaultTraeAuthCandidates(): { edition: TraeEdition; path: string }[] {
  const home = homedir()
  const base = (edition: TraeEdition): string => {
    const dir = EDITION_DIRS[edition]
    if (process.platform === 'darwin') return join(home, 'Library', 'Application Support', dir, 'User', 'globalStorage', 'storage.json')
    if (process.platform === 'win32') {
      const appData = process.env['APPDATA'] ?? join(home, 'AppData', 'Roaming')
      return join(appData, dir, 'User', 'globalStorage', 'storage.json')
    }
    return join(home, '.config', dir, 'User', 'globalStorage', 'storage.json')
  }
  const editions: TraeEdition[] = ['cn', 'solo', 'sg', 'solo-sg']
  const candidates = editions.map(edition => ({ edition, path: base(edition) }))
  if (isWsl()) {
    const profile = process.env['USERPROFILE'] ?? `/mnt/c/Users/${home.split(/[\\/]/u).at(-1) ?? ''}`
    const appData = process.env['APPDATA'] ?? join(profile, 'AppData', 'Roaming')
    candidates.unshift(...editions.map(edition => ({
      edition,
      path: join(appData, EDITION_DIRS[edition], 'User', 'globalStorage', 'storage.json'),
    })))
  }
  return candidates
}

export function parseTraeAuthText(text: string): { token: string; refreshToken?: string; userId?: string; expiredAtMs?: number; device: { telemetryMachineId?: string; telemetryDevDeviceId?: string; telemetrySqmId?: string } } | undefined {
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { return undefined }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const storage = parsed as Record<string, unknown>
  const raw = storage[AUTH_KEY]
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  const json = raw.trim().startsWith('{') ? raw.trim() : decodeTcValue(raw)
  if (json === undefined) return undefined
  let auth: unknown
  try { auth = JSON.parse(json) } catch { return undefined }
  if (typeof auth !== 'object' || auth === null || Array.isArray(auth)) return undefined
  const record = auth as Record<string, unknown>
  const token = typeof record['token'] === 'string' ? record['token'].trim() : ''
  if (token === '') return undefined
  const expiredAt = typeof record['expiredAt'] === 'string' ? Date.parse(record['expiredAt']) : NaN
  const device = typeof storage['telemetry'] === 'object' && storage['telemetry'] !== null
    ? storage['telemetry'] as Record<string, unknown>
    : {}
  return {
    token,
    refreshToken: typeof record['refreshToken'] === 'string' ? record['refreshToken'] : undefined,
    userId: typeof record['userId'] === 'string' ? record['userId'] : undefined,
    expiredAtMs: Number.isNaN(expiredAt) ? undefined : expiredAt,
    device: {
      telemetryMachineId: typeof device['machineId'] === 'string' ? device['machineId'] : undefined,
      telemetryDevDeviceId: typeof device['devDeviceId'] === 'string' ? device['devDeviceId'] : undefined,
      telemetrySqmId: typeof device['sqmId'] === 'string' ? device['sqmId'] : undefined,
    },
  }
}

function stableDeviceFields(telemetry: { telemetryMachineId?: string; telemetryDevDeviceId?: string; telemetrySqmId?: string }): {
  machineId: string; deviceId: string; osVersion: string; deviceType: string
} {
  // Derive a stable identifier from the local profile; never rotate per
  // request — device churn is a classic signal that triggers account risk controls.
  const seed = telemetry.telemetryMachineId ?? telemetry.telemetryDevDeviceId ?? telemetry.telemetrySqmId ?? randomBytes(16).toString('hex')
  const machineId = createHash('sha256').update(seed).digest('hex').slice(0, 64)
  const deviceId = createHash('sha256').update(machineId).digest('hex').slice(0, 32)
  const osVersion = process.platform === 'win32' ? 'Windows 10' : process.platform === 'darwin' ? 'macOS' : 'Linux'
  const deviceType = process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux'
  return { machineId, deviceId, osVersion, deviceType }
}

export interface TraeAuthStoreOptions {
  authFile?: () => string | undefined
  edition?: () => TraeEdition | undefined
  refresh?: (credential: TraeCredential) => Promise<TraeRefreshOutcome>
}

export class TraeAuthStore {
  private cached: TraeCredential | undefined
  private refreshInFlight: Promise<TraeCredential> | undefined
  private readonly processDevice = stableDeviceFields({})

  constructor(private readonly options: TraeAuthStoreOptions = {}) {}

  private candidates(): { edition: TraeEdition; path: string }[] {
    const explicit = this.options.authFile?.()?.trim() || process.env[TRAE_AUTH_FILE_ENV]?.trim()
    const edition = this.options.edition?.() ?? (process.env[TRAE_EDITION_ENV]?.trim() as TraeEdition | undefined)
    if (explicit !== undefined && explicit !== '') {
      return [{ edition: edition === 'sg' || edition === 'solo-sg' ? edition : 'cn', path: explicit }]
    }
    const all = defaultTraeAuthCandidates()
    return edition === undefined ? all : all.filter(candidate => candidate.edition === edition)
  }

  private async readDisk(): Promise<TraeCredential | undefined> {
    for (const candidate of this.candidates()) {
      try {
        const parsed = parseTraeAuthText(await readFile(candidate.path, 'utf8'))
        if (parsed === undefined) continue
        return {
          token: parsed.token,
          refreshToken: parsed.refreshToken,
          userId: parsed.userId,
          expiredAtMs: parsed.expiredAtMs,
          edition: candidate.edition,
          ...stableDeviceFields(parsed.device),
        }
      } catch {
        // Missing or unreadable candidate: try the next one.
      }
    }
    return undefined
  }

  async status(): Promise<TraeAuthStatus> {
    try {
      const credential = await this.current()
      if (credential === undefined) return { state: 'signed-out' }
      return {
        state: 'signed-in',
        edition: credential.edition,
        ...credential.userId === undefined ? {} : { account: credential.userId },
        ...credential.expiredAtMs === undefined ? {} : { expiredAtMs: credential.expiredAtMs },
      }
    } catch { return { state: 'signed-out' } }
  }

  async current(): Promise<TraeCredential | undefined> {
    const disk = await this.readDisk()
    if (disk !== undefined && (this.cached === undefined || disk.token !== this.cached.token)) this.cached = disk
    return this.cached
  }

  async resolve(): Promise<TraeCredential> {
    const envToken = process.env[TRAE_TOKEN_ENV]?.trim()
    if (envToken !== undefined && envToken !== '') {
      const edition = this.options.edition?.() ?? (process.env[TRAE_EDITION_ENV]?.trim() as TraeEdition | undefined) ?? 'cn'
      return {
        token: envToken,
        refreshToken: process.env['TRAE_REFRESH_TOKEN']?.trim() || undefined,
        userId: process.env['TRAE_USER_ID']?.trim() || undefined,
        edition: edition === 'sg' || edition === 'solo-sg' ? edition : 'cn',
        ...this.processDevice,
      }
    }
    const credential = await this.current()
    if (credential === undefined) {
      throw new Error('trae: no signed-in Trae account found; sign in in the Trae IDE or set TRAE_TOKEN')
    }
    const expiresAt = credential.expiredAtMs
    const needsRefresh = expiresAt !== undefined && expiresAt > 0 && expiresAt - Date.now() < REFRESH_MARGIN_MS
    if (!needsRefresh || this.options.refresh === undefined || credential.refreshToken === undefined || credential.refreshToken === '') {
      return credential
    }
    this.refreshInFlight ??= this.options.refresh(credential).then(outcome => {
      const refreshed: TraeCredential = {
        ...credential,
        token: outcome.token,
        refreshToken: outcome.refreshToken ?? credential.refreshToken,
        expiredAtMs: outcome.expiredAtMs ?? credential.expiredAtMs,
      }
      this.cached = refreshed
      return refreshed
    }).finally(() => { this.refreshInFlight = undefined })
    return this.refreshInFlight
  }
}

/** Refresh endpoint host and client id per edition. */
export function traeRefreshTarget(edition: TraeEdition): { host: string; clientId: string } {
  return edition === 'sg' || edition === 'solo-sg'
    ? { host: REFRESH_HOST_SG, clientId: CLIENT_ID_SG }
    : { host: REFRESH_HOST_CN, clientId: CLIENT_ID_CN }
}
