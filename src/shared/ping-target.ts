import { z } from 'zod'

export const DEFAULT_PING_URL = 'https://www.gstatic.com/generate_204'
export const PING_PRESETS: readonly { label: string; url: string }[] = [
  { label: 'Google', url: DEFAULT_PING_URL },
  { label: 'Cloudflare', url: 'https://cp.cloudflare.com/generate_204' },
]

function isPublicHost(host: string, rawHost: string): boolean {
  if (host.startsWith('[')) {
    // URL has already normalized the literal, including its leading hextets.
    if (!/^\[[23][\da-f]{3}:/i.test(host)) return false
    const [first, second, third] = host.slice(1, -1).split(':').map((part) => parseInt(part || '0', 16))
    return !((first === 0x2001 && (second < 0x200 || second === 0xdb8)) ||
      first === 0x2002 || (first === 0x2620 && second === 0x4f && third === 0x8000) ||
      (first === 0x3fff && second < 0x1000))
  }

  if (/^\d+(?:\.\d+){3}$/.test(host)) {
    // URL canonicalizes shortened, decimal, octal and hexadecimal forms.
    if (host !== rawHost) return false
    const [first, second, third] = host.split('.').map(Number)
    return !(first === 0 || first === 10 || first === 127 || first >= 224 ||
      (first === 100 && second >= 64 && second <= 127) ||
      (first === 169 && second === 254) ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && (second === 168 ||
        (second === 0 && (third === 0 || third === 2)) ||
        (second === 31 && third === 196) || (second === 52 && third === 193) ||
        (second === 88 && third === 99) || (second === 175 && third === 48))) ||
      (first === 198 && (second === 18 || second === 19 || (second === 51 && third === 100))) ||
      (first === 203 && second === 0 && third === 113))
  }

  const domain = host.replace(/\.$/, '')
  return domain.length <= 253 && domain.includes('.') &&
    !/(?:^|\.)(?:localhost|local|localdomain|internal|onion|test|invalid|example|home\.arpa)$/i.test(domain) &&
    domain.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
}

// This check is safe in the renderer. Main also validates resolved addresses and pins the connection.
export const PingUrlSchema = z.string().max(2048).refine((value) => {
  const rawHost = /^https:\/\/(\[[^\]]+\]|[^:/?#]+)(?::\d+)?(?:\/|$)/i.exec(value)?.[1]
  if (!rawHost || /[@%]/.test(rawHost) || /[\\?#\s\p{Cc}\p{Cf}]/u.test(value)) return false

  try {
    if (/[\p{Cc}\p{Cf}]/u.test(decodeURI(value))) return false
    const url = new URL(value)
    return url.port === '' && !url.username && !url.password && isPublicHost(url.hostname, rawHost)
  } catch {
    return false
  }
})
