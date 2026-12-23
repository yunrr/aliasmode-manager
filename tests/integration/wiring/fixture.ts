import { vi } from 'vitest'
import { AtomicEncryptedStore, type EncryptedFilePort } from '../../../src/main/storage/atomic-encrypted-store.js'
import { StateRepository, SUBSCRIPTIONS_STATE_FILENAME } from '../../../src/main/storage/state-repository.js'
import { AppStateSchema, createInitialAppState, type AppState } from '../../../src/shared/state.js'
import { safeError, type ApiResult, type ManagerApi, type StandaloneStatus } from '../../../src/shared/contracts.js'
import type { SubscriptionPayload } from '../../../src/main/subscriptions/import.js'

export const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
export const date = '2026-12-21T00:00:00.000Z'
export const url = 'https://fixture.example.invalid/secret-synthetic-subscription'
export const server = 'fixture-node.example.invalid'
export const credentials = 'synthetic-only-password'
export const payload: SubscriptionPayload = {
  proxies: ['甲', '乙', '丙'].map(name => ({ name, type: 'socks5', server, port: 1080 })), groups: [],
}

export function seed(): AppState {
  const state = createInitialAppState()
  state.sources.push({ id: id(1), subscriptionName: '订阅甲', url, lastReadAt: date, groups: [] })
  state.nodes = payload.proxies.map((rawMapping, index) => ({
    id: id(index + 2), sourceId: id(1), name: String(rawMapping.name), rawMapping: structuredClone(rawMapping), sourceStatus: 'present',
  }))
  return state
}

export function value<T>(result: ApiResult<T>): T {
  if (!result.ok) throw new Error(`Unexpected failure: ${result.error.code}`)
  return result.value
}

export function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(settle => { resolve = settle })
  return { promise, resolve }
}

const idle: StandaloneStatus = {
  configured: false, closeToTray: false, phase: 'unconfigured', ports: [], pendingChanges: false, issue: null,
}

export function fakeStandalone() {
  const status = { ok: true, value: idle } as const
  return {
    boot: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    shutdown: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    getStandalone: vi.fn<ManagerApi['getStandalone']>().mockResolvedValue(status),
    manageStandalone: vi.fn<ManagerApi['manageStandalone']>().mockResolvedValue(status),
    pingNodes: vi.fn<ManagerApi['pingNodes']>().mockResolvedValue({ ok: false, error: safeError('NOT_READY', 'ping', '') }),
  }
}

export async function harness(initial = seed()) {
  // Stand-in for OS encryption: opaque handles and a virtual file, never touches disk.
  const encrypted = new Map<string, string>()
  let bytes: Uint8Array | undefined
  const crypto = {
    isAsyncEncryptionAvailable: vi.fn(async () => true),
    encryptStringAsync: vi.fn(async (plain: string) => {
      const handle = `virtual-ciphertext-${encrypted.size}`
      encrypted.set(handle, plain)
      return Buffer.from(handle)
    }),
    decryptStringAsync: vi.fn(async (cipher: Uint8Array) => ({ result: encrypted.get(Buffer.from(cipher).toString())!, shouldReEncrypt: false })),
  }
  const files = {
    read: vi.fn(async () => {
      if (!bytes) throw { code: 'ENOENT' }
      return bytes
    }),
    writeAtomic: vi.fn(async (_path: string, data: Uint8Array) => { bytes = data }),
  } satisfies EncryptedFilePort
  const createStore = () => new AtomicEncryptedStore(SUBSCRIPTIONS_STATE_FILENAME, AppStateSchema, crypto, files)
  const store = createStore()
  await store.save(initial)

  const open = async () => {
    const backing = new StateRepository(createStore())
    return { backing, snapshot: await backing.read() }
  }
  return { ...await open(), open, crypto, files, persistedBytes: () => bytes }
}
