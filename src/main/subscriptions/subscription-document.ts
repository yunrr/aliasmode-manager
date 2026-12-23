import { SubscriptionFailure } from './failure.js'

const MAX_DOCUMENT_BYTES = 4 * 1024 * 1024

export function checkedSubscriptionText(text: string, checkpoint: () => void): string {
  checkpoint()
  if (text.length > MAX_DOCUMENT_BYTES || Buffer.byteLength(text, 'utf8') > MAX_DOCUMENT_BYTES) {
    throw new SubscriptionFailure('SUBSCRIPTION_LIMIT')
  }
  if (/(?![\t\n\r])\p{Cc}/u.test(text)) throw new SubscriptionFailure('SUBSCRIPTION_FORMAT')
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}
