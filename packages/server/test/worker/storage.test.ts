import { env } from 'cloudflare:workers'
import { describe } from 'vitest'
import { createR2Store } from '../../src/storage/r2'
import { storeContract } from '../storage-contract'

describe('r2 store (miniflare)', () => {
  storeContract(() => createR2Store(env.ATTACHMENTS))
})
