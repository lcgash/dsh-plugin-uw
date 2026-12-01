/**
 * Persistent store for union workspaces: `<DSH home>/union-workspaces.json`.
 *
 * The DSH home follows the harness convention: an explicit `$DSH_HOME` when
 * set (blank is ignored), otherwise `~/.dsh` under the operating system home
 * (`~` resolves through Node's own `homedir()`, which is `USERPROFILE` on
 * Windows and `HOME` on POSIX — never a shell builtin). Stores from releases
 * that always wrote `~/.dsh` are read once when `$DSH_HOME` moves the home and
 * then migrated into the active home, so an upgrade never looks like lost data.
 *
 * Loads both legacy shapes (a bare union array) and the current
 * `{ unions, marks }` object so pre-0.1.0 data migrates losslessly.
 * Writes run through the host fs service with an explicit
 * `danger-full-access` sandbox policy because the store lives OUTSIDE every
 * session workspace (it is a user-level DSH config file, like other profile
 * state in the DSH home). When the home cannot be resolved the store
 * disables persistence with one visible warning instead of failing silently.
 */
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { FileSystem } from './host-types.ts'
import type { Union, UnionStore } from './protocol.ts'
import { isUnderPath, baseName } from './path-utils.ts'

/** File name of the store inside the DSH home. */
const STORE_FILE = 'union-workspaces.json'

/** Environment variable that overrides the default `~/.dsh` home. */
const DSH_HOME_ENV = 'DSH_HOME'

/** Trailing-slash normalization for path comparisons. */
function norm(path: string): string {
  return String(path).replace(/\/+$/, '')
}

/** OS home directory, or `null` when Node cannot resolve one. */
function osHome(): string | null {
  try {
    const home = homedir().trim()
    return home.length > 0 ? home : null
  } catch {
    return null
  }
}

/**
 * Expand the supported tilde forms against the OS home, leaving `~user` forms
 * and ordinary paths untouched (mirrors the harness home-path helper). `null`
 * signals a tilde that cannot be resolved, so persistence disables loudly
 * instead of creating a literal `~` directory under the working directory.
 */
function expandHomePath(path: string): string | null {
  if (path === '~') return osHome()
  if (path.startsWith('~/') || path.startsWith('~\\')) {
    const home = osHome()
    return home === null ? null : join(home, path.slice(2))
  }
  return path
}

/**
 * Resolve the DSH home with the harness's documented precedence: an explicit
 * `$DSH_HOME`, then `~/.dsh`. A blank override is treated as unset so it
 * never resolves to the current directory.
 */
function resolveDshHome(): string | null {
  const configured = process.env[DSH_HOME_ENV]?.trim()
  if (configured !== undefined && configured.length > 0) {
    const expanded = expandHomePath(configured)
    return expanded === null ? null : resolve(expanded)
  }
  const home = osHome()
  return home === null ? null : resolve(join(home, '.dsh'))
}

/** True for the fs layer's "no such entry" answers, which are absence rather than failure. */
function isNotFound(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && (code === 'FS_NOT_FOUND' || code === 'ENOENT' || code === 'ENOTDIR')
}

/** De-duplicate members and reject containment pairs (a member cannot nest another). */
function cleanMembers(members: readonly string[] | undefined): string[] {
  const out: string[] = []
  for (const raw of members ?? []) {
    const p = norm(raw)
    if (!p || out.includes(p)) continue
    if (out.some((m) => isUnderPath(p, m) || isUnderPath(m, p))) continue
    out.push(p)
  }
  return out
}

/** Validate and normalize one union record; `null` when it cannot be a union. */
export function sanitizeUnion(raw: unknown): Union | null {
  if (typeof raw !== 'object' || raw === null) return null
  const u = raw as Record<string, unknown>
  const members = cleanMembers(Array.isArray(u.members) ? u.members as string[] : undefined)
  if (members.length < 2) return null
  const id = String(u.id ?? 'u' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6))
  const title = String(u.title ?? (baseName(members[0]) || 'workspace'))
  const preset = u.preset === 'workspace-write' ? u.preset : 'danger-full-access'
  const workspaceId = typeof u.workspaceId === 'string' && u.workspaceId.length > 0 ? u.workspaceId : undefined
  return { id, title, members, preset, ...(workspaceId ? { workspaceId } : {}) }
}

/** Backend for the union store. */
export class UnionStoreBackend {
  private storePath: string | null = null
  private legacyPath: string | null = null
  private ready: Promise<void> | null = null
  private warnedMissingPath = false
  private data: UnionStore = { unions: [], marks: {} }

  constructor(private readonly fs: FileSystem) {}

  /**
   * Resolve the store file inside the DSH home.
   *
   * The active home is always the write target. When `$DSH_HOME` differs from
   * the default `~/.dsh` and only the legacy `~/.dsh/union-workspaces.json`
   * exists, that file is read once and then migrated into the active home, so
   * an upgrade neither loses data nor keeps writing outside `$DSH_HOME`.
   * Idempotent: `load()`/`save()` await the same resolution.
   * Unresolvable home leaves `storePath` null and warns once.
   */
  discoverStorePath(): Promise<void> {
    this.ready ??= this.resolveStorePath()
    return this.ready
  }

  private async resolveStorePath(): Promise<void> {
    const home = resolveDshHome()
    if (home === null) {
      this.warnMissingPath()
      return
    }
    const preferred = join(home, STORE_FILE)
    this.storePath = preferred
    if (await this.exists(preferred)) return
    const legacyHome = osHome()
    const legacy = legacyHome === null ? null : resolve(join(legacyHome, '.dsh', STORE_FILE))
    if (legacy !== null && legacy !== preferred && await this.exists(legacy)) this.legacyPath = legacy
  }

  /** True when the path holds an existing regular file; denial is reported, not swallowed. */
  private async exists(path: string): Promise<boolean> {
    try {
      const target = await this.fs.resolve(path)
      const info = await this.fs.stat(target)
      return info?.type === 'file'
    } catch (error) {
      if (!isNotFound(error)) console.warn('[union-workspace] cannot inspect store path:', path, String(error))
      return false
    }
  }

  /** Make the store usable on its own: start discovery if a caller skipped it. */
  private async whenReady(): Promise<void> {
    await this.discoverStorePath()
  }

  /** Warn once when persistence is disabled, so the failure is never silent. */
  private warnMissingPath(): void {
    if (this.warnedMissingPath) return
    this.warnedMissingPath = true
    console.warn('[union-workspace] cannot resolve the DSH home (DSH_HOME/OS home); union workspace persistence is disabled')
  }

  /** Read and normalize the store; missing/invalid files start empty. */
  async load(): Promise<void> {
    await this.whenReady()
    if (!this.storePath) {
      this.warnMissingPath()
      return
    }
    const readPath = this.legacyPath ?? this.storePath
    try {
      const target = await this.fs.resolve(readPath)
      const text = await this.fs.readText(target)
      if (!text) {
        this.legacyPath = null
        return
      }
      const parsed: unknown = JSON.parse(text)
      if (Array.isArray(parsed)) {
        this.data = { unions: parsed.map(sanitizeUnion).filter((u): u is Union => u !== null), marks: {} }
      } else if (typeof parsed === 'object' && parsed !== null) {
        const p = parsed as Record<string, unknown>
        this.data = {
          unions: Array.isArray(p.unions) ? p.unions.map(sanitizeUnion).filter((u): u is Union => u !== null) : [],
          marks: typeof p.marks === 'object' && p.marks !== null ? p.marks as Record<string, string> : {},
        }
      }
      if (this.legacyPath !== null) {
        const legacy = this.legacyPath
        this.legacyPath = null
        // The write lands in the active home; the legacy file stays as a backup.
        if (await this.persist()) {
          console.warn('[union-workspace] migrated legacy union store', legacy, '->', this.storePath)
        }
      }
    } catch (error) {
      // A brand-new install has no store yet: absence is not a failure.
      this.legacyPath = null
      if (isNotFound(error)) return
      console.error('[union-workspace] load store failed:', String(error))
    }
  }

  /** Persist the store under the DSH home with an explicit full-access policy. */
  async save(): Promise<void> {
    await this.whenReady()
    await this.persist()
  }

  /** Write `data` to the resolved store path; true when the write landed. */
  private async persist(): Promise<boolean> {
    if (!this.storePath) {
      this.warnMissingPath()
      return false
    }
    try {
      const target = await this.fs.resolve(this.storePath)
      await this.fs.writeText(
        target,
        JSON.stringify(this.data, null, 2),
        undefined,
        undefined,
        { mode: 'danger-full-access', workspaceRoot: '/' },
      )
      return true
    } catch (error) {
      console.error('[union-workspace] save store failed:', String(error))
      return false
    }
  }

  get unions(): readonly Union[] {
    return this.data.unions
  }

  /** Replace the full union list (the browser half owns ordering/edits). */
  async replaceUnions(unions: readonly Union[]): Promise<void> {
    this.data.unions = unions.map(sanitizeUnion).filter((u): u is Union => u !== null)
    await this.save()
  }

  union(id: string): Union | undefined {
    return this.data.unions.find((u) => u.id === id)
  }

  /** Persist a workspace id on a union (lazily set by ensurePrimary). */
  async setUnionWorkspace(id: string, workspaceId: string): Promise<void> {
    const union = this.data.unions.find((u) => u.id === id)
    if (!union || union.workspaceId === workspaceId) return
    union.workspaceId = workspaceId
    await this.save()
  }

  mark(sessionId: string, unionId: string): void {
    this.data.marks[sessionId] = unionId
    void this.save()
  }

  unmark(sessionId: string): void {
    delete this.data.marks[sessionId]
    void this.save()
  }

  unionOf(sessionId: string): Union | undefined {
    const id = this.data.marks[sessionId]
    return id ? this.union(id) : undefined
  }
}
