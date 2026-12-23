import { Composer, isAlias, isMap, isScalar, isSeq, Lexer, Parser, Scalar, type CST, type YAMLMap } from 'yaml'
import { SubscriptionFailure } from './failure.js'
import { checkedSubscriptionText } from './subscription-document.js'

const MAX_LEXEMES = 650_000
const MAX_PARSER_STACK = 64
const MAX_VALUE_DEPTH = 32
const MAX_EXPANDED_NODES = 200_000
const MAX_EXPANDED_TEXT = 8 * 1024 * 1024 // UTF-16 code units in expanded scalar values and keys.
const forbiddenKeys = new Set(['__proto__', 'prototype', 'constructor'])
const safeTags = new Set(['map', 'seq', 'str', 'null', 'bool', 'int', 'float'].map((tag) => `tag:yaml.org,2002:${tag}`))

type YamlValue = null | string | number | boolean | YamlValue[] | YamlMapping
export type YamlMapping = { [key: string]: YamlValue }

export function isYamlMapping(node: unknown): node is YamlMapping {
  return node !== null && typeof node === 'object' && !Array.isArray(node)
}

function invalid(): never {
  throw new SubscriptionFailure('SUBSCRIPTION_FORMAT')
}

function limit(): never {
  throw new SubscriptionFailure('SUBSCRIPTION_LIMIT')
}

function* boundedTokens(text: string, checkpoint: () => void): Generator<CST.Token> {
  const parser = new Parser()
  let count = 0
  for (const lexeme of new Lexer().lex(text)) {
    if (++count > MAX_LEXEMES) limit()
    if (count % 1024 === 0) checkpoint()
    // Guard the CST before handing it to the recursive composer.
    for (const token of parser.next(lexeme)) {
      if (parser.stack.length > MAX_PARSER_STACK) limit()
      yield token
    }
    if (parser.stack.length > MAX_PARSER_STACK) limit()
  }
  yield* parser.end()
}

function composeMapping(text: string, checkpoint: () => void): YAMLMap {
  // The yaml debug flags log the raw lexemes/CST independently of logLevel.
  if (process.env.LOG_TOKENS || process.env.LOG_STREAM) throw new SubscriptionFailure('SUBSCRIPTION_FETCH')
  let interrupted = false
  const duringComposition = () => {
    try { checkpoint() } catch (error) {
      interrupted = true
      throw error
    }
  }
  try {
    const composer = new Composer({
      version: '1.2', schema: 'core', strict: true, merge: false,
      resolveKnownTags: false, uniqueKeys: false, logLevel: 'silent',
    })
    let root: YAMLMap | undefined
    for (const doc of composer.compose(boundedTokens(text, duringComposition))) {
      if (root || doc.errors.length || doc.warnings.length || !isMap(doc.contents)) invalid()
      root = doc.contents
    }
    if (!root) invalid()
    return root
  } catch (error) {
    if (interrupted || error instanceof SubscriptionFailure) throw error
    // Do not surface a library exception containing source text or a tag/key name.
    if (error instanceof RangeError) limit()
    return invalid()
  }
}

function expandMapping(root: YAMLMap, checkpoint: () => void): YamlMapping {
  const anchors = new Map<string, { value?: YamlValue }>()
  let nodes = 0
  let textUnits = 0
  function spend(depth: number, value?: unknown): void {
    if (typeof value === 'string') textUnits += value.length
    if (++nodes > MAX_EXPANDED_NODES || depth > MAX_VALUE_DEPTH || textUnits > MAX_EXPANDED_TEXT) limit()
    if (nodes % 1024 === 0) checkpoint()
  }

  function copyAlias(value: YamlValue, depth: number): YamlValue {
    spend(depth, value)
    if (Array.isArray(value)) return value.map((item) => copyAlias(item, depth + 1))
    if (!isYamlMapping(value)) return value
    const copy = Object.create(null) as YamlMapping
    for (const [key, item] of Object.entries(value)) {
      spend(depth + 1, key)
      copy[key] = copyAlias(item, depth + 1)
    }
    return copy
  }

  function expandMap(node: YAMLMap, depth: number): YamlMapping {
    const result = Object.create(null) as YamlMapping
    const keys = new Set<string>()
    let merge: YamlValue | undefined
    for (const { key, value } of node.items) {
      if (!isScalar(key) || typeof key.value !== 'string' || keys.has(key.value) || forbiddenKeys.has(key.value)) invalid()
      keys.add(key.value)
      expand(key, depth + 1)
      const item = expand(value, depth + 1)
      if (key.value === '<<') {
        if (key.type !== Scalar.PLAIN || key.tag !== undefined) invalid()
        merge = item
      } else result[key.value] = item
    }
    if (merge !== undefined) {
      // Explicit keys win, then the leftmost source wins. Still validate all sources,
      // including entries shadowed by an explicit key or an earlier source.
      for (const source of Array.isArray(merge) ? merge : [merge]) {
        if (!isYamlMapping(source)) invalid()
        for (const [key, value] of Object.entries(source)) {
          spend(depth + 1, key)
          if (!Object.hasOwn(result, key)) result[key] = value
        }
      }
    }
    return result
  }

  function expand(node: unknown, depth: number): YamlValue {
    if (isAlias(node)) {
      const target = anchors.get(node.source)?.value
      // Only completed preceding anchors resolve. Forward and recursive aliases cannot expand.
      if (target === undefined) invalid()
      return copyAlias(target, depth)
    }
    if (node === null) { spend(depth); return null }
    if ((!isScalar(node) && !isMap(node) && !isSeq(node)) || (node.tag !== undefined && !safeTags.has(node.tag))) invalid()
    const anchor: { value?: YamlValue } | undefined = node.anchor === undefined ? undefined : {}
    if (anchor && node.anchor !== undefined) anchors.set(node.anchor, anchor)
    let value: YamlValue
    if (isScalar(node)) {
      const scalar = node.value
      if (scalar !== null && typeof scalar !== 'string' && typeof scalar !== 'boolean' &&
        !(typeof scalar === 'number' && Number.isFinite(scalar))) invalid()
      spend(depth, scalar)
      value = scalar
    } else {
      spend(depth)
      value = isMap(node) ? expandMap(node, depth) : node.items.map((item) => expand(item, depth + 1))
    }
    if (anchor) anchor.value = value
    return value
  }

  // The AST is bounded and projected without invoking YAML's recursive toJS conversion.
  const result = expand(root, 0)
  if (!isYamlMapping(result)) invalid()
  return result
}

export function parseYamlMapping(text: string, checkpoint: () => void): YamlMapping {
  const root = composeMapping(checkedSubscriptionText(text, checkpoint), checkpoint)
  checkpoint()
  return expandMapping(root, checkpoint)
}
