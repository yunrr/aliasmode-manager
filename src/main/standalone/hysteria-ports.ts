/** Validate the whole canonical Mihomo hopping list without expanding any range. */
export function firstHysteriaPort(value: unknown): number | undefined {
  if (typeof value !== 'string' || value.length > 8_192) return undefined
  let first: number | undefined
  for (const segment of value.split(',')) {
    const match = /^([1-9][0-9]{0,4})(?:-([1-9][0-9]{0,4}))?$/.exec(segment)
    if (!match) return undefined
    const start = Number(match[1])
    const end = Number(match[2] ?? match[1])
    if (start > end || end > 65_535) return undefined
    first ??= start
  }
  return first
}
