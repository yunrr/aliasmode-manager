import { readFile } from 'node:fs/promises'
import writeFileAtomic from 'write-file-atomic'
import { z } from 'zod'
import type { SafeError } from '../../shared/contracts.js'

export interface AsyncCryptoProvider {
  isAsyncEncryptionAvailable(): Promise<boolean>
  encryptStringAsync(plainText: string): Promise<Uint8Array>
  decryptStringAsync(cipherText: Uint8Array): Promise<{ result: string; shouldReEncrypt: boolean }>
}

export interface EncryptedFilePort {
  read(path: string): Promise<Uint8Array>
  writeAtomic(path: string, data: Uint8Array): Promise<void>
}

export class EncryptedStoreError extends Error {
  constructor(readonly code: Extract<SafeError['code'], `STORAGE_${string}`>) {
    super(code)
    this.name = 'EncryptedStoreError'
  }
}

export class NodeEncryptedFilePort implements EncryptedFilePort {
  async read(path: string): Promise<Uint8Array> {
    return readFile(path)
  }

  async writeAtomic(path: string, data: Uint8Array): Promise<void> {
    await writeFileAtomic(path, Buffer.from(data), { mode: 0o600 })
  }
}

export class AtomicEncryptedStore<T> {
  constructor(
    private readonly path: string,
    private readonly schema: z.ZodType<T>,
    private readonly crypto: AsyncCryptoProvider,
    private readonly files: EncryptedFilePort = new NodeEncryptedFilePort(),
  ) {}

  async load(): Promise<T | null> {
    await this.ensureEncryptionAvailable()

    let bytes: Uint8Array
    try {
      bytes = await this.files.read(this.path)
    } catch (error) {
      if (isMissingFile(error)) return null
      throw new EncryptedStoreError('STORAGE_READ_FAILED')
    }

    let decrypted: { result: string; shouldReEncrypt: boolean }
    try {
      decrypted = await this.crypto.decryptStringAsync(bytes)
    } catch {
      throw new EncryptedStoreError('STORAGE_DECRYPT_FAILED')
    }

    let value: unknown
    try {
      value = JSON.parse(decrypted.result) as unknown
    } catch {
      throw new EncryptedStoreError('STORAGE_CORRUPT')
    }

    const parsed = this.schema.safeParse(value)
    if (!parsed.success) throw new EncryptedStoreError('STORAGE_CORRUPT')

    if (decrypted.shouldReEncrypt) await this.writeValidated(parsed.data)
    return parsed.data
  }

  async save(value: T): Promise<void> {
    const parsed = this.schema.safeParse(value)
    if (!parsed.success) throw new EncryptedStoreError('STORAGE_CORRUPT')
    await this.ensureEncryptionAvailable()
    await this.writeValidated(parsed.data)
  }

  private async ensureEncryptionAvailable(): Promise<void> {
    let available: boolean
    try {
      available = await this.crypto.isAsyncEncryptionAvailable()
    } catch {
      throw new EncryptedStoreError('STORAGE_ENCRYPTION_UNAVAILABLE')
    }
    if (!available) throw new EncryptedStoreError('STORAGE_ENCRYPTION_UNAVAILABLE')
  }

  private async writeValidated(value: T): Promise<void> {
    let cipherText: Uint8Array
    try {
      const plainText = JSON.stringify(value)
      if (plainText === undefined) throw new Error('serialization failed')
      cipherText = await this.crypto.encryptStringAsync(plainText)
    } catch {
      throw new EncryptedStoreError('STORAGE_WRITE_FAILED')
    }

    try {
      await this.files.writeAtomic(this.path, cipherText)
    } catch {
      throw new EncryptedStoreError('STORAGE_WRITE_FAILED')
    }
  }
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}
