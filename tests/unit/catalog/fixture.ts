import { vi } from 'vitest'
import { AtomicEncryptedStore, type EncryptedFilePort } from '../../../src/main/storage/atomic-encrypted-store.js'
import { StateRepository } from '../../../src/main/storage/state-repository.js'
import type { ApiResult } from '../../../src/shared/contracts.js'
import { AppStateSchema, createInitialAppState, type AppState, type NodeRecord, type SourceRecord } from '../../../src/shared/state.js'

export const id = (serial: number): string => `d0000000-0000-4000-8000-${serial.toString(16).padStart(12, '0')}`
export const source = (serial: number, subscriptionName = `订阅 ${serial}`): SourceRecord => ({
  id: id(serial), subscriptionName, url: `https://source-${serial}.example.test/catalog?token=synthetic-only`,
  lastReadAt: '2020-01-01T00:00:00.000Z', groups: [],
})
export const proxy = (name: string, fields: Record<string, unknown> = {}) => ({
  name, type: 'ss', server: 'synthetic-server.invalid', port: 443,
  cipher: 'aes-128-gcm', password: 'synthetic-proxy-secret', ...fields,
})
export function node(serial: number, origin: SourceRecord, name: string, sourceStatus: NodeRecord['sourceStatus'] = 'present'): NodeRecord {
  return { id: id(serial), sourceId: origin.id, name, rawMapping: proxy(name), sourceStatus }
}

export async function memoryRepository(initial: AppState = createInitialAppState()) {
  let stored: Uint8Array | undefined
  const files = {
    read: vi.fn<EncryptedFilePort['read']>(async () => {
      if (!stored) throw Object.assign(new Error('Synthetic missing bytes'), { code: 'ENOENT' })
      return stored
    }),
    writeAtomic: vi.fn<EncryptedFilePort['writeAtomic']>(async (_path, bytes) => { stored = bytes }),
  }
  // Bytes stay in memory; no native safeStorage, filesystem, or network.
  const crypto = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (text: string) => Buffer.from(text),
    decryptStringAsync: async (bytes: Uint8Array) => ({ result: Buffer.from(bytes).toString('utf8'), shouldReEncrypt: false }),
  }
  const createStore = () => new AtomicEncryptedStore('synthetic-state', AppStateSchema, crypto, files)
  const store = createStore()
  await store.save(initial)

  const reopen = () => new StateRepository(createStore())
  const repository = reopen()
  await repository.read()
  return { repository, reopen, files }
}

export function value<T>(result: ApiResult<T>): T {
  if (!result.ok) throw new Error(result.error.code)
  return result.value
}

export const error = (code: string) => ({ ok: false, error: { code } })
