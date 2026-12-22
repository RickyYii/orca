import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FileWriteBase64Chunk } from '../../../shared/rpc-contract/filesystem/files-mutation-params'
import { RuntimeFileMutations } from '../../runtime/files/file-mutations'
import { streamExternalFileToRuntime } from './runtime-upload-file-stream'

// Stands in for the connection between the two computers.
const receiveChunk = vi.hoisted(() => vi.fn<(params: unknown) => Promise<unknown>>())
vi.mock('./runtime-upload-file-mutation', () => ({
  callRuntimeUploadFileMutation: async (_userDataPath: string, call: { params: unknown }) => {
    await receiveChunk(call.params)
    return { ok: true }
  }
}))
vi.mock('../../runtime/files/chat-scratch-file-root', () => ({
  resolveRuntimeAuthorizedPath: async (path: string) => path
}))

let root: string | null = null

afterEach(async () => {
  if (root) {
    await rm(root, { recursive: true, force: true })
    root = null
  }
})

describe('upload into a remote workspace', () => {
  it.skipIf(process.platform === 'win32')(
    'keeps an executable script runnable and a text file plain',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'orca-upload-exec-'))
      root = dir
      const repo = join(dir, 'repo')
      await mkdir(repo)
      // Untyped mocks: authorization is stubbed above, so the store itself is never read.
      const host = new RuntimeFileMutations({
        requireStore: vi.fn(),
        resolveRuntimeFileTarget: vi
          .fn()
          .mockResolvedValue({ worktree: { path: repo }, executionHostId: 'local' })
      })
      receiveChunk.mockImplementation(async (params) => {
        const chunk = FileWriteBase64Chunk.parse(params)
        await host.writeFileExplorerFileBase64Chunk(
          chunk.worktree,
          chunk.relativePath,
          chunk.contentBase64,
          chunk.append === true,
          undefined,
          undefined,
          'local',
          chunk.createMode
        )
      })
      const commit = async (name: string) => {
        await host.commitFileExplorerUpload(
          'wt',
          `${name}.tmp`,
          name,
          undefined,
          undefined,
          'local'
        )
        return (await stat(join(repo, name))).mode
      }
      const upload = async (name: string, sourceMode: number) => {
        const source = join(dir, name)
        await writeFile(source, '#!/bin/sh\necho ok\n')
        await chmod(source, sourceMode)
        const { size, ino, dev, mtimeMs } = await stat(source)
        await streamExternalFileToRuntime({
          environmentId: 'env',
          userDataPath: dir,
          sourceRootPath: source,
          entryRelativePath: '',
          expected: { byteLength: size, inode: ino, deviceId: dev, modifiedAtMs: mtimeMs },
          worktree: 'wt',
          relativePath: `${name}.tmp`
        })
        return commit(name)
      }

      expect((await upload('build.sh', 0o755)) & 0o100).toBe(0o100)
      expect((await upload('notes.txt', 0o444)) & 0o311).toBe(0o200)

      // An older client sends no mode.
      await receiveChunk({ worktree: 'wt', relativePath: 'old.sh.tmp', contentBase64: '' })
      expect((await commit('old.sh')) & 0o311).toBe(0o200)
    }
  )
})
