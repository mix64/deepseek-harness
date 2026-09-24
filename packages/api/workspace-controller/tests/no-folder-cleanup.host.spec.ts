import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import RemoteAccessService from '@deepseek-ai/dsh-api-remote-access'
import { brandString } from '@deepseek-ai/dsh-brand'
import WorkspaceController from '../src/index.ts'
import { MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'

const roots: Context[] = []
const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose()))
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface StoredSession {
  readonly id: SessionId
  readonly cwd: string
}

/**
 * A Host with persisted Sessions whose headers both the registry and the Session query read.
 * @param sessions - stored Sessions; the array stays live, so a test can add more.
 * @param beforeController - runs after the registry starts and before the controller loads.
 */
async function harness(
  sessions: StoredSession[],
  beforeController: (ctx: Context, documents: string) => Promise<void> = async () => {},
) {
  const documents = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-no-folder-cleanup-')))
  tempDirs.push(documents)
  const ctx = new Context()
  roots.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', new MemoryStorageBackend())
  const storageDomain = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', storageDomain)
  ctx.provide('storageDomain', storageDomain)
  const headers = () => sessions.map(session => ({ id: session.id, cwd: session.cwd, createdAt: '2026-11-01T00:00:00.000Z' }))
  ctx.provide('sessionPersistence', { list: () => Promise.resolve(headers().map(header => ({ header }))) } as never)
  ctx.provide('sessionQuery', {
    listSessions: () => Promise.resolve(headers().map(header => ({ header, live: false, persisted: true }))),
  } as never)
  await ctx.plugin(WorkspaceRegistry)
  await beforeController(ctx, documents)
  const dispose = (): void => {}
  ctx.provide('typert', {
    lookups: { configure: () => dispose },
    contexts: { configureHost: () => dispose },
    resources: { register: vi.fn(() => dispose) },
  } as never)
  new RemoteAccessService(ctx)
  const controller = new WorkspaceController(ctx, { documentsDirectory: documents })
  const root = join(documents, 'deepseek-harness', 'no-folder')
  return { controller, ctx, documents, root }
}

/** Make one directory below `parent`, optionally holding a file. */
function stage(parent: string, name: string, file = false): string {
  const path = join(parent, name)
  mkdirSync(path, { recursive: true })
  if (file) writeFileSync(join(path, 'notes.txt'), 'kept')
  return path
}

const id = (value: string): SessionId => brandString<SessionId>(value)

describe('no-folder directory cleanup', () => {
  it('removes an empty directory on archive and makes it again on unarchive', async () => {
    const sessions: StoredSession[] = []
    const { ctx, root } = await harness(sessions)
    const empty = stage(root, '20261101-000000-aaaaaa')
    const filled = stage(root, '20261101-000001-bbbbbb', true)
    sessions.push({ id: id('session-empty'), cwd: empty }, { id: id('session-filled'), cwd: filled })

    await ctx.workspaceRegistry.archiveSession(id('session-empty'))
    await ctx.workspaceRegistry.archiveSession(id('session-filled'))
    await vi.waitFor(() => { expect(existsSync(empty)).toBe(false) })
    expect(existsSync(join(filled, 'notes.txt'))).toBe(true)

    await ctx.workspaceRegistry.unarchiveSession(id('session-empty'))
    expect(existsSync(empty)).toBe(true)
  })

  it('keeps a directory that an unarchived Session also records', async () => {
    const sessions: StoredSession[] = []
    const { ctx, root } = await harness(sessions)
    const shared = stage(root, '20261101-000000-cccccc')
    sessions.push({ id: id('session-parent'), cwd: shared }, { id: id('session-fork'), cwd: shared })

    await ctx.workspaceRegistry.archiveSession(id('session-parent'))
    await ctx.workspaceRegistry.unarchiveSession(id('session-parent'))
    expect(existsSync(shared)).toBe(true)

    await ctx.workspaceRegistry.archiveSession(id('session-fork'))
    await ctx.workspaceRegistry.archiveSession(id('session-parent'))
    await vi.waitFor(() => { expect(existsSync(shared)).toBe(false) })
  })

  it('sweeps archived Sessions at startup and leaves directories outside the no-folder parent', async () => {
    const sessions: StoredSession[] = []
    let archived = ''
    let elsewhere = ''
    let active = ''
    await harness(sessions, async (ctx, documents) => {
      const root = join(documents, 'deepseek-harness', 'no-folder')
      archived = stage(root, '20261101-000000-dddddd')
      active = stage(root, '20261101-000001-eeeeee')
      elsewhere = stage(documents, 'project')
      sessions.push(
        { id: id('session-archived'), cwd: archived },
        { id: id('session-active'), cwd: active },
        { id: id('session-elsewhere'), cwd: elsewhere },
      )
      await ctx.workspaceRegistry.archiveSession(id('session-archived'))
      await ctx.workspaceRegistry.archiveSession(id('session-elsewhere'))
    })

    await vi.waitFor(() => { expect(existsSync(archived)).toBe(false) })
    expect(existsSync(active)).toBe(true)
    expect(existsSync(elsewhere)).toBe(true)
  })
})
