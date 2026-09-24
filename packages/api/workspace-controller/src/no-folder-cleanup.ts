/**
 * Empty no-folder directory reclamation. A no-folder Session's directory is
 * removed after archiving while it is empty and no unarchived Session records
 * it as its working directory, and made again before the Session leaves the
 * archive.
 */
import { mkdir, realpath, rmdir } from 'node:fs/promises'
import { dirname, win32 } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from './index.ts'

/** Error codes that leave a directory in place without being a failure. */
const RETAINED_CODES = new Set(['ENOTEMPTY', 'EEXIST', 'ENOENT', 'EBUSY', 'EPERM'])

/**
 * Compare two canonical directory paths by the platform's case rules.
 * @param left - canonical absolute path.
 * @param right - canonical absolute path.
 * @param platform - path platform.
 * @returns whether both name the same directory.
 */
function samePath(left: string, right: string, platform: NodeJS.Platform): boolean {
  return platform === 'win32' ? win32.normalize(left).toLowerCase() === win32.normalize(right).toLowerCase() : left === right
}

/** Removes empty no-folder directories of archived Sessions and restores them on unarchive. */
export class NoFolderCleanup {
  static inject = ['workspaceController', 'workspaceRegistry', 'sessionQuery']

  private readonly lifetime = new AbortController()
  private readonly pending = new Set<Promise<void>>()
  /** The latest reclamation per Session; unarchiving waits for it. */
  private readonly attempts = new Map<SessionId, Promise<void>>()
  private sweep: Promise<void> = Promise.resolve()
  private readonly platform = process.platform

  /**
   * @param ctx - scope injecting the Workspace controller and registry and the Session query.
   */
  constructor(private readonly ctx: Context) {
    ctx.on('workspace/session-archived', ({ sessionId }) => {
      this.attempts.set(sessionId, this.track(this.reclaim([sessionId])))
    })
    ctx.on('workspace/session-unarchiving', async ({ sessionId }) => {
      // Another archived Session can share this directory, so every pending removal settles first.
      await Promise.all([this.sweep, ...this.attempts.values()])
      this.attempts.delete(sessionId)
      await this.restore(sessionId)
    })
    ctx.effect(() => async () => {
      this.lifetime.abort(new Error('no-folder cleanup stopped'))
      await Promise.allSettled(this.pending)
      this.attempts.clear()
    }, 'workspace-controller: drain no-folder cleanup')
    this.sweep = this.track(this.reclaim(undefined))
  }

  private track(task: Promise<void>): Promise<void> {
    const settled = task.catch((error: unknown) => {
      if (this.lifetime.signal.aborted) return
      this.ctx.logger.warn('no-folder directory cleanup failed: %s', error)
    })
    this.pending.add(settled)
    void settled.then(() => { this.pending.delete(settled) })
    return settled
  }

  /** The canonical no-folder parent, or undefined when it does not exist yet. */
  private async root(): Promise<string | undefined> {
    const signal = this.lifetime.signal
    const root = await this.ctx.workspaceController.noFolderRoot(signal)
    try {
      return await realpath(root)
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  /**
   * Remove the empty no-folder directories of archived Sessions.
   * @param sessionIds - the newly archived Sessions, or undefined to visit every archived Session.
   */
  private async reclaim(sessionIds: readonly SessionId[] | undefined): Promise<void> {
    const signal = this.lifetime.signal
    const root = await this.root()
    if (root === undefined) return
    const records = await this.ctx.sessionQuery.listSessions(signal)
    signal.throwIfAborted()
    const archived = new Set(this.ctx.workspaceRegistry.archivedSessionIds)
    const targets = sessionIds === undefined ? archived : new Set(sessionIds.filter(id => archived.has(id)))
    const retained = records.filter(record => !archived.has(record.header.id)).map(record => record.header.cwd)
    const candidates = new Set<string>()
    for (const record of records) {
      const cwd = record.header.cwd
      if (!targets.has(record.header.id) || cwd === undefined) continue
      if (!samePath(dirname(cwd), root, this.platform)) continue
      if (retained.some(other => other !== undefined && samePath(other, cwd, this.platform))) continue
      candidates.add(cwd)
    }
    for (const cwd of candidates) {
      signal.throwIfAborted()
      try {
        // A non-recursive removal refuses a directory that holds any entry.
        await rmdir(cwd)
      } catch (error: unknown) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === undefined || !RETAINED_CODES.has(code)) throw error
      }
    }
  }

  /**
   * Make an unarchiving no-folder Session's directory again.
   * @param sessionId - the Session about to leave the archive.
   */
  private async restore(sessionId: SessionId): Promise<void> {
    try {
      const signal = this.lifetime.signal
      const root = await this.root() ?? await this.ctx.workspaceController.noFolderRoot(signal)
      const record = (await this.ctx.sessionQuery.listSessions(signal))
        .find(candidate => candidate.header.id === sessionId)
      const cwd = record?.header.cwd
      if (cwd === undefined || !samePath(dirname(cwd), root, this.platform)) return
      await mkdir(cwd, { recursive: true })
    } catch (error: unknown) {
      this.ctx.logger.warn('Session %s unarchived, but its no-folder directory was not made: %s', sessionId, error)
    }
  }
}
