// Node only (node:fs). Never import from the Workers entry.
import { randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { assertStorageKey, type BlobStore } from './types'

const isNotFound = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT'

export function createLocalStore(dir: string): BlobStore {
  const pathOf = (key: string) => {
    assertStorageKey(key)
    return join(dir, ...key.split('/'))
  }
  async function write(file: string, data: Uint8Array) {
    await mkdir(dirname(file), { recursive: true })
    // Same-directory temp file + rename: readers never see a partial object.
    const tmp = `${file}.tmp-${randomBytes(6).toString('hex')}`
    try {
      await writeFile(tmp, data)
      await rename(tmp, file)
    } catch (err) {
      await unlink(tmp).catch(() => {})
      throw err
    }
  }
  return {
    kind: 'local',
    async put(key, data) {
      await write(pathOf(key), data)
    },
    async get(key) {
      const file = pathOf(key)
      try {
        const { size } = await stat(file)
        const body = Readable.toWeb(createReadStream(file)) as unknown as ReadableStream<Uint8Array>
        return { body, size }
      } catch (err) {
        if (isNotFound(err)) return null
        throw err
      }
    },
    async delete(key) {
      await unlink(pathOf(key)).catch((err) => {
        if (!isNotFound(err)) throw err
      })
    },
    async check() {
      // A unique name per call: concurrent health checks must not race on one file.
      const file = join(dir, 'healthz', `probe-${randomBytes(6).toString('hex')}`)
      await write(file, new Uint8Array([1]))
      await unlink(file).catch((err) => {
        if (!isNotFound(err)) throw err
      })
    },
  }
}
