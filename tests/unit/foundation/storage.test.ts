import { Buffer } from 'node:buffer'
import { describe, expect, it, vi } from 'vitest'
import { AppStateSchema, createInitialAppState, type AppState, type NodeRecord, type SourceRecord } from '../../../src/shared/state.js'
import {
  AtomicEncryptedStore, type AsyncCryptoProvider, type EncryptedFilePort,
} from '../../../src/main/storage/atomic-encrypted-store.js'
import { StateRepository, SUBSCRIPTIONS_STATE_FILENAME } from '../../../src/main/storage/state-repository.js'
import { toManagerStateDto } from '../../../src/main/bindings/state-dto.js'
import { ManagerStateDtoSchema, type SubscriptionRoute } from '../../../src/shared/contracts.js'
import { StandalonePreferencesSchema } from '../../../src/main/standalone/preferences.js'

const databasePath = `synthetic/${SUBSCRIPTIONS_STATE_FILENAME}`
const legacyPath = 'synthetic/state-v1.bin'
const preferencesPath = 'synthetic/standalone-v1.bin'
const uid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
const source = (n = 1): SourceRecord => ({
  id: uid(n), subscriptionName: `示例订阅 ${n}`, url: 'https://example.invalid/list?token=synthetic-token',
  lastReadAt: '2026-01-02T03:04:05.000Z', groups: [{ name: '前置组', type: 'select', proxies: ['前置节点'] }],
})
const node = (n = 1001, sourceId = uid(1)): NodeRecord => ({
  id: uid(n), sourceId, name: `节点 ${n}`, rawMapping: { name: `节点 ${n}`, type: 'ss', nested: { password: 'synthetic-password' } },
  sourceStatus: 'present',
})
const binding = (n = 1) => ({ id: uid(60_000 + n), port: 4000 + n, label: '', nodeId: uid(1001) })
const populated = (): AppState => ({ ...createInitialAppState(), sources: [source()], nodes: [node()], portBindings: [binding()] })

class MemoryFiles implements EncryptedFilePort {
  readonly data = new Map<string, Uint8Array>()
  readonly reads: string[] = []
  readonly writes: string[] = []
  failWrites = false
  beforeWrite?: () => Promise<void>

  async read(path: string): Promise<Uint8Array> {
    this.reads.push(path)
    const value = this.data.get(path)
    if (!value) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
    return value
  }

  async writeAtomic(path: string, bytes: Uint8Array): Promise<void> {
    await this.beforeWrite?.()
    if (this.failWrites) throw new Error('synthetic filesystem path')
    this.data.set(path, new Uint8Array(bytes))
    this.writes.push(path)
  }
}

class TestCrypto implements AsyncCryptoProvider {
  available = true
  shouldReEncrypt = false
  failDecrypt = false

  async isAsyncEncryptionAvailable(): Promise<boolean> {
    return this.available
  }

  async encryptStringAsync(value: string): Promise<Uint8Array> {
    return new TextEncoder().encode(`mock:${Buffer.from(value, 'utf8').toString('base64')}`)
  }

  async decryptStringAsync(value: Uint8Array): Promise<{ result: string; shouldReEncrypt: boolean }> {
    if (this.failDecrypt) throw new Error('synthetic key failure')
    const encoded = new TextDecoder().decode(value)
    if (!/^mock:[A-Za-z0-9+/]+=*$/.test(encoded)) throw new Error('bad synthetic ciphertext')
    return { result: Buffer.from(encoded.slice(5), 'base64').toString('utf8'), shouldReEncrypt: this.shouldReEncrypt }
  }
}

function createStore(files = new MemoryFiles(), crypto = new TestCrypto()) {
  return { files, crypto, store: new AtomicEncryptedStore<AppState>(databasePath, AppStateSchema, crypto, files) }
}

function gate() {
  let open!: () => void
  const pending = new Promise<void>((resolve) => { open = resolve })
  return { open, pending }
}

describe('v2 private state schema', () => {
  it('keeps new business state empty and validates HTTPS sources, exact records and bound missing nodes', () => {
    expect(createInitialAppState()).toEqual({ schemaVersion: 2, revision: 0, sources: [], nodes: [], portBindings: [] })
    const state = populated()
    state.nodes[0].sourceStatus = 'missing'
    expect(AppStateSchema.parse(state)).toEqual(state)
    for (const invalid of [
      { ...state, schemaVersion: 1 }, { ...state, theme: 'dark' }, { ...state, revision: Number.MAX_SAFE_INTEGER + 1 },
      { ...state, sources: [{ ...source(), url: 'http://example.invalid/' }] },
      { ...state, sources: [{ ...source(), url: `https://example.invalid/${'a'.repeat(8192)}` }] },
      { ...state, sources: [{ ...source(), subscriptionName: '  ' }] },
      { ...state, sources: [{ ...source(), subscriptionName: '名'.repeat(129) }] },
      { ...state, sources: [{ ...source(), lastReadAt: 'yesterday' }] },
      { ...state, sources: [{ ...source(), groups: [{ a: 1 }, []] }] },
      { ...state, sources: [{ ...source(), id: 'invalid' }] },
      { ...state, nodes: [{ ...node(), sourceStatus: 'unverified' }] },
      { ...state, portBindings: [{ ...binding(), port: 0 }] },
    ]) expect(AppStateSchema.safeParse(invalid).success).toBe(false)
    expect(AppStateSchema.safeParse({ ...state, nodes: [{ ...node(), sourceStatus: 'ambiguous' }] }).success).toBe(true)
  })

  it('keeps absent routes omitted and projects only the selected route with existing redaction', () => {
    const state = populated()
    state.sources[0].subscriptionName = state.sources[0].url
    state.nodes[0].name = 'password=synthetic-password'
    state.portBindings[0].label = 'C:/synthetic/local'
    const dto = toManagerStateDto(state)
    expect(dto).not.toHaveProperty('subscriptionRoute')
    expect(dto.sources[0].subscriptionName).toBe('订阅名称已隐藏')
    expect(dto.nodes[0].name).toBe('节点名称已隐藏')
    expect(dto.portBindings[0].label).toBe('标签内容已隐藏')
    const route = { mode: 'node', nodeId: uid(2001) } as const
    const routed = toManagerStateDto(AppStateSchema.parse({ ...state, subscriptionRoute: route }))
    expect(ManagerStateDtoSchema.parse(routed)).toStrictEqual({ ...dto, subscriptionRoute: route })
    expect(routed.nodes.some((node) => node.id === route.nodeId)).toBe(false)
    expect(JSON.stringify(routed)).not.toMatch(/synthetic-token|synthetic-password|synthetic\/local/)
    expect(AppStateSchema.safeParse({ ...state, subscriptionRoute: undefined }).success).toBe(false)
  })

  it('rejects dangerous keys, non-JSON values, accessors and recursive data under raw records', () => {
    const cycle: Record<string, unknown> = {}
    cycle.self = cycle
    const accessor = vi.fn(() => 'synthetic')
    const getter = Object.defineProperty({}, 'key', { enumerable: true, get: accessor })
    const decoratedArray = Object.assign([1], { private: 2 })
    const state = populated()
    const tooDeep = Array.from({ length: 70 }).reduce<unknown>((inner) => ({ nested: inner }), 0)
    for (const rawMapping of [
      JSON.parse('{"nested":{"__proto__":{"unsafe":true}}}'), { nested: { constructor: { prototype: {} } } },
      { nested: { prototype: {} } }, Object.create({ inherited: true }), { nested: Infinity }, { nested: NaN },
      { nested: undefined }, { nested: 1n }, { nested: new Date(0) }, { nested: Symbol('synthetic') },
      { nested: Array(1) }, { nested: decoratedArray }, { nested: getter }, cycle, tooDeep,
    ]) expect(AppStateSchema.safeParse({ ...state, nodes: [{ ...node(), rawMapping }] }).success).toBe(false)
    expect(AppStateSchema.safeParse({ ...state, sources: [{ ...source(), groups: [cycle] }] }).success).toBe(false)
    expect(accessor).not.toHaveBeenCalled()
  })

  it('rejects repeated IDs, repeated ports and dangling node or source references', () => {
    const state = populated()
    const nodeId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    for (const invalid of [
      { ...state, sources: [source(), source()] },
      { ...state, nodes: [{ ...node(), id: nodeId }, { ...node(1002), id: nodeId.toUpperCase() }], portBindings: [] },
      { ...state, portBindings: [binding(), { ...binding(), port: 5000 }] },
      { ...state, portBindings: [binding(), { ...binding(2), port: binding().port }] },
      { ...state, sources: [] }, { ...state, nodes: [] },
    ]) expect(AppStateSchema.safeParse(invalid).success).toBe(false)
  })

  it('enforces exact quantity limits in private state, including the total across sources', () => {
    const initial = createInitialAppState()
    const sources = Array.from({ length: 100 }, (_, i) => source(i + 1))
    expect(AppStateSchema.safeParse({ ...initial, sources }).success).toBe(true)
    expect(AppStateSchema.safeParse({ ...initial, sources: [...sources, source(101)] }).success).toBe(false)
    const nodes = Array.from({ length: 50_000 }, (_, i) => node(1001 + i, uid(1 + Math.floor(i / 5000))))
    expect(AppStateSchema.safeParse({ ...initial, sources, nodes }).success).toBe(true)
    expect(AppStateSchema.safeParse({ ...initial, sources, nodes: [...nodes, node(51_001, uid(11))] }).success).toBe(false)
    expect(AppStateSchema.safeParse({ ...initial, sources, nodes: [...nodes.slice(0, 5000), node(51_001)] }).success).toBe(false)
    const portBindings = Array.from({ length: 512 }, (_, i) => ({ ...binding(i + 1), nodeId: null }))
    expect(AppStateSchema.safeParse({ ...initial, portBindings }).success).toBe(true)
    expect(AppStateSchema.safeParse({ ...initial, portBindings: [...portBindings, binding(513)] }).success).toBe(false)
  })
})

describe('encrypted state storage', () => {
  it('does not encrypt or save on an empty open, read, or restart when decryption would fail', async () => {
    const { files, crypto, store } = createStore()
    const encrypt = vi.spyOn(crypto, 'encryptStringAsync')
    const decrypt = vi.spyOn(crypto, 'decryptStringAsync')
    const repository = new StateRepository(store)
    const empty = createInitialAppState()
    await expect(repository.initialize(createInitialAppState)).resolves.toStrictEqual(empty)
    await expect(repository.read()).resolves.toStrictEqual(empty)

    crypto.failDecrypt = true
    const reopened = new StateRepository(createStore(files, crypto).store)
    await expect(reopened.initialize(createInitialAppState)).resolves.toStrictEqual(empty)
    await expect(reopened.read()).resolves.toStrictEqual(empty)
    expect(encrypt).not.toHaveBeenCalled()
    expect(decrypt).not.toHaveBeenCalled()
    expect(files.writes).toEqual([])
    expect(files.data.has(databasePath)).toBe(false)
  })

  it('validates and isolates the initial in-memory snapshot', async () => {
    const { files, store } = createStore()
    const repository = new StateRepository(store)
    await expect(repository.initialize(() => ({ ...createInitialAppState(), nodes: [node()] }))).rejects.toThrow()

    const initial = populated()
    const opened = await repository.initialize(() => initial)
    initial.nodes[0].rawMapping.nested = { password: 'changed-input' }
    opened.nodes[0].rawMapping.nested = { password: 'changed-output' }
    const read = await repository.read()
    expect(read).toStrictEqual(populated())
    read.nodes[0].rawMapping.nested = { password: 'changed-read' }
    await expect(repository.read()).resolves.toStrictEqual(populated())
    expect(files.writes).toEqual([])
  })

  it('leaves the v2 file absent and keeps independent preferences and the old database untouched', async () => {
    const { files, crypto, store } = createStore()
    expect(SUBSCRIPTIONS_STATE_FILENAME).toBe('subscriptions-v2.bin')
    const legacy = new Uint8Array([0x01, 0x02])
    files.data.set(legacyPath, legacy)
    const preference = { core: { path: 'C:/synthetic/core.exe', sha256: 'a'.repeat(64) }, closeToTray: true }
    const preferences = new AtomicEncryptedStore(preferencesPath, StandalonePreferencesSchema, crypto, files)
    await preferences.save(preference)
    const oldPreferences = files.data.get(preferencesPath)
    const repository = new StateRepository(store)
    await expect(repository.initialize(createInitialAppState)).resolves.toEqual(createInitialAppState())
    expect(files.reads).toEqual([databasePath])
    expect(files.writes).toEqual([preferencesPath])
    expect(files.data.has(databasePath)).toBe(false)
    expect(files.data.get(legacyPath)).toBe(legacy)
    expect(files.data.get(preferencesPath)).toBe(oldPreferences)
    await expect(preferences.load()).resolves.toEqual(preference)
  })

  it('round-trips groups in encrypted v2 state while old v2 bindings remain ungrouped', async () => {
    const { files, crypto, store } = createStore()
    const legacy = populated()
    const oldBytes = await crypto.encryptStringAsync(JSON.stringify(legacy))
    files.data.set(databasePath, oldBytes)
    const repository = new StateRepository(store)
    await expect(repository.initialize(createInitialAppState)).resolves.toStrictEqual(legacy)
    expect(legacy.portBindings[0]).not.toHaveProperty('group')
    const grouped = { ...legacy.portBindings[0], group: 'Team  A' }
    await expect(repository.mutate(0, (state) => ({ ...state, portBindings: [grouped] }))).resolves.toMatchObject({ ok: true, value: { revision: 1 } })
    expect(await new StateRepository(createStore(files, crypto).store).initialize(createInitialAppState)).toMatchObject({ revision: 1, portBindings: [grouped] })
    expect(toManagerStateDto(await repository.read()).portBindings[0].group).toBe('Team  A')
  })

  it('opens old encrypted v2 bindings without a rewrite and retains optional descriptions on round-trip', async () => {
    const { files, crypto, store } = createStore()
    const legacy = populated()
    const plaintext = JSON.stringify(legacy)
    expect(AppStateSchema.parse(JSON.parse(plaintext))).toStrictEqual(legacy)
    files.data.set(databasePath, await crypto.encryptStringAsync(plaintext))
    const repository = new StateRepository(store)
    const opened = await repository.initialize(createInitialAppState)
    expect(opened).toStrictEqual(legacy)
    expect(opened.portBindings[0]).not.toHaveProperty('description')
    expect(files.writes).toEqual([])
    const row = { ...legacy.portBindings[0], description: '  工作 / 日常  ' }
    for (const invalid of [null, 1, '字'.repeat(1025)]) {
      const raw = { ...opened, portBindings: [{ ...row, description: invalid }] }
      expect(AppStateSchema.safeParse(JSON.parse(JSON.stringify(raw))).success).toBe(false)
    }
    await expect(repository.mutate(0, (state) => ({ ...state, portBindings: [row] }))).resolves.toMatchObject({ ok: true })
    const reopened = await new StateRepository(createStore(files, crypto).store).initialize(createInitialAppState)
    expect(reopened).toStrictEqual({ ...legacy, revision: 1, portBindings: [row] })
    expect(toManagerStateDto(reopened).portBindings[0].description).toBe(row.description)
  })

  it('round-trips new optional metadata with encrypted v2 state and opens old v2 without migration', async () => {
    const { files, crypto, store } = createStore()
    const legacy = populated()
    const oldBytes = await crypto.encryptStringAsync(JSON.stringify(legacy))
    files.data.set(databasePath, oldBytes)
    const repository = new StateRepository(store)
    await expect(repository.initialize(createInitialAppState)).resolves.toStrictEqual(legacy)
    expect(files.writes).toEqual([])
    const metadata = { skippedCount: 3, usage: { upload: 0, total: 50, expire: 1_800_000_000 }, autoUpdateMinutes: 15 }
    const updated = { ...legacy, revision: 1, sources: [{ ...legacy.sources[0], ...metadata }] }
    await expect(repository.mutate(0, current => ({ ...current, sources: updated.sources }))).resolves.toStrictEqual({ ok: true, value: updated })
    const ciphertext = new TextDecoder().decode(files.data.get(databasePath))
    expect(ciphertext).toMatch(/^mock:/)
    expect(ciphertext).not.toMatch(/schemaVersion|synthetic-token|synthetic-password|autoUpdateMinutes|skippedCount/)
    const reopened = new StateRepository(createStore(files, crypto).store)
    await expect(reopened.initialize(createInitialAppState)).resolves.toStrictEqual(updated)
    const dto = toManagerStateDto(await reopened.read())
    expect(ManagerStateDtoSchema.parse(dto)).toStrictEqual(dto)
    expect(dto.sources).toStrictEqual([{
      id: legacy.sources[0].id, subscriptionName: legacy.sources[0].subscriptionName, lastReadAt: legacy.sources[0].lastReadAt,
      nodeCount: 1, ...metadata,
    }])
    expect(JSON.stringify(dto)).not.toMatch(/synthetic-token|synthetic-password|"url"|"rawMapping"|"groups"/)
    expect(files.writes).toEqual([databasePath])
  })

  it.each([
    { mode: 'direct' }, { mode: 'node', nodeId: uid(2001) }, { mode: 'local', protocol: 'socks5', port: 4001 },
  ] satisfies SubscriptionRoute[])('reopens the route through encrypted v2 storage and keeps it across an unrelated write: $mode', async (subscriptionRoute) => {
    const { files, crypto, store } = createStore()
    const oldState = createInitialAppState()
    await store.save(oldState)
    const repository = new StateRepository(createStore(files, crypto).store)
    await expect(repository.initialize(createInitialAppState)).resolves.toStrictEqual(oldState)
    const persisted = { ...oldState, revision: 1, subscriptionRoute }
    await expect(repository.mutate(0, (state) => ({ ...state, subscriptionRoute }))).resolves.toStrictEqual({ ok: true, value: persisted })
    const reopened = new StateRepository(createStore(files, crypto).store)
    await expect(reopened.initialize(createInitialAppState)).resolves.toStrictEqual(persisted)
    const renamed = { ...persisted, revision: 2, sources: [source()] }
    await expect(reopened.mutate(1, (state) => ({ ...state, sources: [source()] }))).resolves.toStrictEqual({ ok: true, value: renamed })
    expect(new TextDecoder().decode(files.data.get(databasePath))).not.toContain('subscriptionRoute')
    await expect(createStore(files, crypto).store.load()).resolves.toStrictEqual(renamed)
  })

  it('fails closed without even reading the file when platform encryption is unavailable', async () => {
    const { files, crypto, store } = createStore()
    const initialFactory = vi.fn(createInitialAppState)
    crypto.available = false
    await expect(new StateRepository(store).initialize(initialFactory)).rejects.toMatchObject({ code: 'STORAGE_ENCRYPTION_UNAVAILABLE' })
    await expect(store.save(createInitialAppState())).rejects.toMatchObject({ code: 'STORAGE_ENCRYPTION_UNAVAILABLE' })
    expect(initialFactory).not.toHaveBeenCalled()
    expect(files.reads).toEqual([])
    expect(files.writes).toEqual([])
  })

  it('does not reinitialize or rotate data on decrypt, JSON or v2 validation failures', async () => {
    const { files, crypto, store } = createStore()
    const initialFactory = vi.fn(createInitialAppState)
    const unreadable = new TextEncoder().encode('not-mock-ciphertext')
    files.data.set(databasePath, unreadable)
    await expect(new StateRepository(store).initialize(initialFactory)).rejects.toMatchObject({ code: 'STORAGE_DECRYPT_FAILED' })
    expect(files.data.get(databasePath)).toBe(unreadable)
    crypto.shouldReEncrypt = true
    for (const plaintext of [
      '{broken', JSON.stringify({ ...populated(), schemaVersion: 1 }),
      ...[null, { mode: 'node', nodeId: 'not-a-uuid' }, { mode: 'local', protocol: 'http', port: 0 },
        { mode: 'local', protocol: 'http', port: 4001, host: '127.0.0.1' },
      ].map((subscriptionRoute) => JSON.stringify({ ...populated(), subscriptionRoute })),
      ...[{ skippedCount: -1 }, { autoUpdateMinutes: 14 }, { usage: {} }, { usage: { total: '5' } },
        { usage: { expire: Number.MAX_SAFE_INTEGER + 1 } }, { usage: { total: 5, authorization: 'synthetic' } },
      ].map((metadata) => JSON.stringify({ ...populated(), sources: [{ ...source(), ...metadata }] })),
    ]) {
      const corrupt = await crypto.encryptStringAsync(plaintext)
      files.data.set(databasePath, corrupt)
      await expect(new StateRepository(store).initialize(initialFactory)).rejects.toMatchObject({ code: 'STORAGE_CORRUPT' })
      expect(files.data.get(databasePath)).toBe(corrupt)
    }
    expect(initialFactory).not.toHaveBeenCalled()
    expect(files.writes).toEqual([])
  })

  it('atomically re-encrypts only a valid snapshot when safeStorage requests rotation', async () => {
    const { files, crypto, store } = createStore()
    await store.save(populated())
    const priorBytes = files.data.get(databasePath)
    crypto.shouldReEncrypt = true
    files.failWrites = true
    await expect(store.load()).rejects.toMatchObject({ code: 'STORAGE_WRITE_FAILED' })
    expect(files.data.get(databasePath)).toBe(priorBytes)
    files.failWrites = false
    await expect(store.load()).resolves.toEqual(populated())
    expect(files.writes).toEqual([databasePath, databasePath])
  })

  it('serializes the first atomic save and rechecks revisions before stale callbacks run', async () => {
    const { files, crypto, store } = createStore()
    const repository = new StateRepository(store)
    await repository.initialize(createInitialAppState)
    const entered = gate(), release = gate()
    files.beforeWrite = async () => { entered.open(); await release.pending }
    const first = repository.mutate(0, (state) => ({ ...state, sources: [source()] }))
    await entered.pending
    const hadFileBeforeCommit = files.data.has(databasePath)
    const stale = vi.fn((state: AppState) => ({ ...state, sources: [source(2)] }))
    const second = repository.mutate(0, stale)
    let readCompleted = false
    const read = repository.read().then((state) => { readCompleted = true; return state })
    await Promise.resolve()
    expect(readCompleted).toBe(false)
    expect(stale).not.toHaveBeenCalled()
    release.open()
    await expect(first).resolves.toMatchObject({ ok: true, value: { revision: 1, sources: [source()] } })
    await expect(second).resolves.toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT' } })
    await expect(read).resolves.toMatchObject({ revision: 1, sources: [source()] })
    expect(stale).not.toHaveBeenCalled()
    expect(hadFileBeforeCommit).toBe(false)

    const reopened = new StateRepository(createStore(files, crypto).store)
    await expect(reopened.initialize(createInitialAppState)).resolves.toStrictEqual({
      ...createInitialAppState(), revision: 1, sources: [source()],
    })
    expect(files.writes).toEqual([databasePath])
  })

  it('leaves the original snapshot and no file after a failed first save, then retries with the same revision', async () => {
    const { files, store } = createStore()
    const repository = new StateRepository(store)
    await repository.initialize(createInitialAppState)
    files.failWrites = true
    await expect(repository.mutate(0, () => populated())).resolves.toMatchObject({
      ok: false, error: { code: 'STORAGE_WRITE_FAILED', retryable: true },
    })
    await expect(repository.read()).resolves.toStrictEqual(createInitialAppState())
    expect(files.data.has(databasePath)).toBe(false)
    expect(files.writes).toEqual([])

    files.failWrites = false
    const committed = { ...populated(), revision: 1 }
    await expect(repository.mutate(0, () => populated())).resolves.toStrictEqual({ ok: true, value: committed })
    await expect(repository.read()).resolves.toStrictEqual(committed)
    expect(files.writes).toEqual([databasePath])
  })

  it('does not publish an invalid candidate or failed write and allows recovery with the same revision', async () => {
    const { files, store } = createStore()
    await store.save(createInitialAppState())
    const repository = new StateRepository(store)
    await repository.initialize(createInitialAppState)
    const original = files.data.get(databasePath)
    await expect(repository.mutate(0, (state) => ({ ...state, nodes: [node()] }))).resolves.toMatchObject({
      ok: false, error: { code: 'VALIDATION_FAILED' },
    })
    files.failWrites = true
    const result = await repository.mutate(0, () => populated())
    expect(result).toMatchObject({ ok: false, error: { code: 'STORAGE_WRITE_FAILED' } })
    expect(JSON.stringify(result)).not.toContain('synthetic filesystem path')
    expect(files.data.get(databasePath)).toBe(original)
    await expect(repository.read()).resolves.toEqual(createInitialAppState())
    files.failWrites = false
    await expect(repository.mutate(0, () => populated())).resolves.toEqual({ ok: true, value: { ...populated(), revision: 1 } })
    await expect(new StateRepository(store).initialize(createInitialAppState)).resolves.toEqual({ ...populated(), revision: 1 })
  })

  it('detaches nested input and returned values from the authoritative persisted snapshot', async () => {
    const { store } = createStore()
    const repository = new StateRepository(store)
    await repository.initialize(createInitialAppState)
    const nested = { password: 'original' }
    const result = await repository.mutate(0, () => ({ ...populated(), nodes: [{ ...node(), rawMapping: { nested } }] }))
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('mutation did not succeed')
    nested.password = 'mutated-input'
    const returned = result.value.nodes[0].rawMapping.nested as typeof nested
    returned.password = 'mutated-output'
    const observed = await repository.read()
    expect(observed.nodes[0].rawMapping.nested).toEqual({ password: 'original' })
    await expect(store.load()).resolves.toEqual(observed)
  })
})
