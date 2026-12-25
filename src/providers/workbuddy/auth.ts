/**
 * Read-only WorkBuddy desktop credential discovery.
 *
 * The desktop app never has its files modified by this plugin. An expired
 * access token can be refreshed in memory through the app's own refresh
 * endpoint, but the refreshed token is never written back to disk.
 */
import { readFile } from 'node:fs/promises'
import { homedir, release } from 'node:os'
import { basename, join } from 'node:path'

export const WORKBUDDY_AUTH_FILE_ENV = 'WORKBUDDY_AUTH_FILE'
export const WORKBUDDY_TOKEN_ENV = 'WORKBUDDY_TOKEN'

export interface WorkBuddyCredential {
  accessToken: string
  refreshToken?: string
  /** Epoch milliseconds, when the on-disk document carries an expiry. */
  expiresAtMs?: number
  uid?: string
  domain?: string
  enterpriseId?: string
  nickname?: string
}

export interface WorkBuddyRefreshOutcome {
  accessToken: string
  refreshToken?: string
  expiresInSec?: number
  domain?: string
}

export interface WorkBuddyAuthStatus {
  state: 'signed-in' | 'signed-out'
  account?: string
  expiresAtMs?: number
}

const DESKTOP_AUTH_RELATIVE_PATH = ['CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info'] as const
const REFRESH_MARGIN_MS = 5 * 60_000

function isWsl(): boolean {
  if (process.platform !== 'linux') return false
  if (process.env['WSL_DISTRO_NAME'] !== undefined || process.env['WSL_INTEROP'] !== undefined) return true
  return release().toLowerCase().includes('microsoft')
}

function windowsPathForWsl(value: string | undefined): string | undefined {
  const path = value?.trim()
  if (path === undefined || path === '' || path.startsWith('/')) return path
  const match = /^([a-z]):[\\/](.*)$/iu.exec(path)
  return match === null ? undefined : join('/mnt', match[1]!.toLowerCase(), ...match[2]!.split(/[\\/]+/u))
}

/** Platform-default candidate paths for the WorkBuddy desktop auth file. */
export function defaultWorkBuddyAuthCandidates(): string[] {
  const home = homedir()
  if (process.platform === 'darwin') {
    return [join(home, 'Library', 'Application Support', ...DESKTOP_AUTH_RELATIVE_PATH)]
  }
  if (process.platform === 'win32') {
    return [
      join(home, 'AppData', 'Local', ...DESKTOP_AUTH_RELATIVE_PATH),
      join(home, 'AppData', 'Roaming', ...DESKTOP_AUTH_RELATIVE_PATH),
    ]
  }
  if (process.platform === 'linux') {
    const linux = join(home, '.config', ...DESKTOP_AUTH_RELATIVE_PATH)
    if (!isWsl()) return [linux]
    const profile = windowsPathForWsl(process.env['USERPROFILE']) ?? join('/mnt/c/Users', basename(home))
    const local = windowsPathForWsl(process.env['LOCALAPPDATA']) ?? join(profile, 'AppData', 'Local')
    const roaming = windowsPathForWsl(process.env['APPDATA']) ?? join(profile, 'AppData', 'Roaming')
    return [join(local, ...DESKTOP_AUTH_RELATIVE_PATH), join(roaming, ...DESKTOP_AUTH_RELATIVE_PATH), linux]
  }
  return []
}

function expiryToMs(value: number): number {
  if (value <= 0) return 0
  return value > 1e12 ? value : value * 1000
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** Parse either the nested OAuth document or the flat panel document. */
export function parseWorkBuddyAuth(text: string): WorkBuddyCredential | undefined {
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { return undefined }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const document = parsed as Record<string, unknown>
  const nested = typeof document['auth'] === 'object' && document['auth'] !== null
  const auth = (nested ? document['auth'] : document) as Record<string, unknown>
  const identity = (nested && typeof document['account'] === 'object' && document['account'] !== null
    ? document['account'] : document) as Record<string, unknown>
  const accessToken = typeof auth['accessToken'] === 'string' ? auth['accessToken'].trim() : ''
  if (accessToken === '') return undefined
  return {
    accessToken,
    refreshToken: optionalString(auth['refreshToken']),
    expiresAtMs: typeof auth['expiresAt'] === 'number' ? expiryToMs(auth['expiresAt']) : undefined,
    uid: optionalString(identity['uid']),
    domain: optionalString(auth['domain']),
    enterpriseId: optionalString(identity['enterpriseId']),
    nickname: optionalString(identity['nickname']),
  }
}

export interface WorkBuddyAuthStoreOptions {
  authFile?: () => string | undefined
  refresh?: (credential: WorkBuddyCredential) => Promise<WorkBuddyRefreshOutcome>
}

/**
 * Resolves the active credential at request time, with a single-flight refresh
 * when the access token is near expiry. Never writes to the desktop app's files.
 */
export class WorkBuddyAuthStore {
  private cached: WorkBuddyCredential | undefined
  private refreshInFlight: Promise<WorkBuddyCredential> | undefined

  constructor(private readonly options: WorkBuddyAuthStoreOptions = {}) {}

  private candidates(): string[] {
    const explicit = this.options.authFile?.()?.trim() || process.env[WORKBUDDY_AUTH_FILE_ENV]?.trim()
    return explicit === undefined || explicit === '' ? defaultWorkBuddyAuthCandidates() : [explicit]
  }

  private async readDisk(): Promise<WorkBuddyCredential | undefined> {
    for (const candidate of this.candidates()) {
      try {
        const found = parseWorkBuddyAuth(await readFile(candidate, 'utf8'))
        if (found !== undefined) return found
      } catch {
        // Missing file or unreadable candidate: try the next one.
      }
    }
    return undefined
  }

  /** Read-only sign-in summary, never refreshes and never throws. */
  async status(): Promise<WorkBuddyAuthStatus> {
    try {
      const credential = await this.current()
      if (credential === undefined) return { state: 'signed-out' }
      const account = credential.nickname ?? credential.uid
      return {
        state: 'signed-in',
        ...account === undefined ? {} : { account },
        ...credential.expiresAtMs === undefined ? {} : { expiresAtMs: credential.expiresAtMs },
      }
    } catch { return { state: 'signed-out' } }
  }

  /** Current credential without refreshing. */
  async current(): Promise<WorkBuddyCredential | undefined> {
    const disk = await this.readDisk()
    if (disk !== undefined && (this.cached === undefined || disk.accessToken !== this.cached.accessToken)) {
      // Desktop app signed in or switched accounts: its file wins.
      this.cached = disk
    }
    return this.cached
  }

  /** Credential ready for an upstream call, refreshed once if near expiry. */
  async resolve(): Promise<WorkBuddyCredential> {
    const envToken = process.env[WORKBUDDY_TOKEN_ENV]?.trim()
    if (envToken !== undefined && envToken !== '') {
      return {
        accessToken: envToken,
        refreshToken: process.env['WORKBUDDY_REFRESH_TOKEN']?.trim() || undefined,
        uid: process.env['WORKBUDDY_UID']?.trim() || undefined,
        domain: process.env['WORKBUDDY_DOMAIN']?.trim() || undefined,
      }
    }
    const credential = await this.current()
    if (credential === undefined) {
      throw new Error('workbuddy: no signed-in WorkBuddy account found; sign in in the WorkBuddy desktop app or set WORKBUDDY_TOKEN')
    }
    const expiresAt = credential.expiresAtMs
    const needsRefresh = expiresAt !== undefined && expiresAt > 0 && expiresAt - Date.now() < REFRESH_MARGIN_MS
    if (!needsRefresh || this.options.refresh === undefined || credential.refreshToken === undefined || credential.refreshToken === '') {
      return credential
    }
    this.refreshInFlight ??= this.options.refresh(credential).then(outcome => {
      const refreshed: WorkBuddyCredential = {
        ...credential,
        accessToken: outcome.accessToken,
        refreshToken: outcome.refreshToken ?? credential.refreshToken,
        expiresAtMs: outcome.expiresInSec === undefined ? credential.expiresAtMs : Date.now() + outcome.expiresInSec * 1000,
        domain: outcome.domain ?? credential.domain,
      }
      this.cached = refreshed
      return refreshed
    }).finally(() => { this.refreshInFlight = undefined })
    return this.refreshInFlight
  }
}
