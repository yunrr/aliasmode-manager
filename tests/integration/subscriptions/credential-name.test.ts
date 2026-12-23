import { expect, it } from 'vitest'
import { CatalogService } from '../../../src/main/catalog/catalog-service.js'
import { parseSubscription } from '../../../src/main/subscriptions/parse-subscription.js'
import { memoryRepository, value } from '../../unit/catalog/fixture.js'

const password = 'projection-fixture-tail'
const compound = `fixture-user:${password}`
const auth = encodeURIComponent(compound)
const text = [
  `hy2://${compound}@skipped.example.test#${encodeURIComponent(password)}`,
  `hysteria2://named.example.test?auth=${auth}#Fixture%20edge`,
  `hy2://anonymous.example.test?password=${auth}`,
].join('\r\n')

it.each([
  { envelope: 'plaintext', body: text },
  { envelope: 'Base64', body: Buffer.from(text).toString('base64') },
])('keeps the password component out of the $envelope catalog projection', async ({ body }) => {
  const { repository } = await memoryRepository()
  const catalog = new CatalogService(repository, async (_url, signal) => ({
    ok: true, value: parseSubscription(body, () => signal.throwIfAborted()),
  }))
  const dto = value(await catalog.saveSubscription({ url: 'https://feed.example.test/fixture', expectedRevision: 0 }))
  expect(JSON.stringify(dto).includes(password)).toBe(false)
  expect(dto.sources.map(({ nodeCount, skippedCount }) => ({ nodeCount, skippedCount }))).toEqual([{ nodeCount: 2, skippedCount: 1 }])
  expect(dto.nodes.some(({ name }) => name === 'Fixture edge')).toBe(true)
  expect(dto.nodes.some(({ name }) => /^hysteria2-[0-9a-f]{16}$/.test(name))).toBe(true)
  const saved = await repository.read()
  expect(saved.nodes.map(({ rawMapping }) => rawMapping.password === compound)).toEqual([true, true])
})
