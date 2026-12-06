import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import { createLocalStore } from '../src/storage/local'
import { createMemoryStore } from '../src/storage/memory'
import { createR2Store } from '../src/storage/r2'
import { createS3Store } from '../src/storage/s3'
import { newKey, storeContract } from './storage-contract'

const dirs: string[] = []
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'blob-'))
  dirs.push(d)
  return d
}
afterAll(() => {
  for (const d of dirs) {
    try {
      chmodSync(d, 0o700)
    } catch {}
    rmSync(d, { recursive: true, force: true })
  }
})

describe.each([
  ['memory', () => createMemoryStore()],
  ['local', () => createLocalStore(tmp())],
])('%s store', (_n, make) => {
  storeContract(make)
})

describe('local store', () => {
  test('creates nested dirs on put and leaves no temp files', async () => {
    const dir = join(tmp(), 'not', 'yet')
    const store = createLocalStore(dir)
    const key = newKey()
    await store.put(key, new Uint8Array([1, 2]), 'image/png')
    const leaf = join(dir, ...key.split('/').slice(0, -1))
    expect(readdirSync(leaf)).toEqual([key.split('/').at(-1)])
  })
  test.skipIf(process.getuid?.() === 0)('check fails when dir is not writable', async () => {
    const dir = tmp()
    const ro = join(dir, 'ro')
    mkdirSync(ro)
    chmodSync(ro, 0o500)
    await expect(createLocalStore(ro).check()).rejects.toThrow()
    expect(existsSync(join(ro, 'healthz'))).toBe(false)
  })
  test('concurrent health checks do not race and leave nothing behind', async () => {
    const dir = tmp()
    const store = createLocalStore(dir)
    await Promise.all(Array.from({ length: 20 }, () => store.check()))
    expect(readdirSync(join(dir, 'healthz'))).toEqual([])
  })
})

describe('r2 store check', () => {
  const fakeBucket = (head: () => Promise<unknown>) => {
    const calls: string[] = []
    const bucket = {
      head: async (k: string) => {
        calls.push(`head:${k}`)
        return head()
      },
      list: async () => {
        calls.push('list')
        return { objects: [] }
      },
    }
    return { calls, bucket: bucket as unknown as R2Bucket }
  }
  test('a missing probe object is healthy; uses head, not list', async () => {
    const { calls, bucket } = fakeBucket(async () => null)
    await createR2Store(bucket).check()
    expect(calls).toEqual(['head:healthz/probe'])
  })
  test('a thrown error is unhealthy', async () => {
    const { bucket } = fakeBucket(async () => {
      throw new Error('r2 down')
    })
    await expect(createR2Store(bucket).check()).rejects.toThrow('r2 down')
  })
})

describe('s3 store (fake fetch)', () => {
  const o = {
    endpoint: 'http://s3.test:9000',
    bucket: 'bkt',
    region: 'auto',
    accessKeyId: 'AK',
    secretAccessKey: 'SK',
    forcePathStyle: true,
  }
  function recorder(status: (m: string) => number) {
    const calls: Request[] = []
    const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input as Request, init)
      calls.push(req)
      return new Response(req.method === 'GET' && status('GET') === 200 ? 'abc' : null, {
        status: status(req.method),
      })
    }) as typeof fetch
    return { calls, f }
  }

  test('s3 signs requests and uses path style', async () => {
    const { calls, f } = recorder((m) => (m === 'PUT' || m === 'GET' || m === 'HEAD' ? 200 : 204))
    const s = createS3Store(o, f)
    const key = newKey()
    await s.put(key, new Uint8Array([1, 2, 3]), 'image/png')
    expect(calls[0]?.method).toBe('PUT')
    expect(calls[0]?.url).toBe(`http://s3.test:9000/bkt/${key}`)
    expect(calls[0]?.headers.get('authorization')).toMatch(/^AWS4-HMAC-SHA256 /)
    expect(calls[0]?.headers.get('x-amz-content-sha256')).toBeTruthy()
    expect(calls[0]?.headers.get('content-type')).toBe('image/png')
    const got = await s.get(key)
    expect(got?.size).toBe(3)
    await s.delete(key)
    expect(calls[2]?.method).toBe('DELETE')
    await s.check()
    expect(calls[3]?.method).toBe('HEAD')
    expect(calls[3]?.url).toBe('http://s3.test:9000/bkt')
  })
  test('get 404 returns null; delete accepts 204 and 404; failures throw', async () => {
    const s404 = createS3Store(o, recorder(() => 404).f)
    expect(await s404.get(newKey())).toBeNull()
    await s404.delete(newKey())
    await createS3Store(o, recorder(() => 204).f).delete(newKey())
    const s500 = createS3Store(o, recorder(() => 500).f)
    await expect(s500.put(newKey(), new Uint8Array([1]), 'image/png')).rejects.toThrow()
    await expect(s500.get(newKey())).rejects.toThrow()
    await expect(s500.check()).rejects.toThrow()
  })
  test('an endpoint path prefix is kept (path and virtual-hosted style)', async () => {
    const key = newKey()
    for (const [endpoint, forcePathStyle, url] of [
      ['http://gw.test:9000/s3/', true, `http://gw.test:9000/s3/bkt/${key}`],
      ['http://gw.test:9000/s3//', true, `http://gw.test:9000/s3/bkt/${key}`],
      ['http://gw.test:9000/s3', false, `http://bkt.gw.test:9000/s3/${key}`],
      ['http://gw.test:9000/', true, `http://gw.test:9000/bkt/${key}`],
    ] as const) {
      const { calls, f } = recorder(() => 200)
      await createS3Store({ ...o, endpoint, forcePathStyle }, f).put(
        key,
        new Uint8Array([1]),
        'image/png',
      )
      expect(calls[0]?.url).toBe(url)
    }
  })
  test('check times out instead of hanging', async () => {
    const hang = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
      })) as typeof fetch
    const t0 = Date.now()
    await expect(createS3Store({ ...o, checkTimeoutMs: 30 }, hang).check()).rejects.toThrow()
    expect(Date.now() - t0).toBeLessThan(2000)
  })
  test('virtual-hosted style puts the bucket in the host', async () => {
    const { calls, f } = recorder(() => 200)
    const key = newKey()
    await createS3Store({ ...o, forcePathStyle: false }, f).put(
      key,
      new Uint8Array([1]),
      'image/png',
    )
    expect(calls[0]?.url).toBe(`http://bkt.s3.test:9000/${key}`)
  })
})

const e = process.env
// Network round trips to a freshly started container: allow more than the 5 s default.
describe.skipIf(!e.TEST_S3_ENDPOINT)('s3 store (real S3 / SeaweedFS)', { timeout: 30_000 }, () => {
  const opts = {
    endpoint: e.TEST_S3_ENDPOINT ?? '',
    bucket: e.TEST_S3_BUCKET ?? 'test',
    region: e.TEST_S3_REGION ?? 'us-east-1',
    accessKeyId: e.TEST_S3_ACCESS_KEY_ID ?? '',
    secretAccessKey: e.TEST_S3_SECRET_ACCESS_KEY ?? '',
    forcePathStyle: true,
  }
  const store = async () => {
    const s = createS3Store(opts)
    // Create the bucket on first use (409 means it already exists).
    await s.check().catch(async () => {
      const { AwsClient } = await import('aws4fetch')
      const c = new AwsClient({ ...opts, service: 's3' })
      const r = await c.fetch(`${opts.endpoint}/${opts.bucket}`, { method: 'PUT' })
      if (!r.ok && r.status !== 409) throw new Error(`create bucket: ${r.status}`)
    })
    return s
  }
  storeContract(store)
})
