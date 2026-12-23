export class SubscriptionFailure extends Error {
  constructor(readonly code:
    | 'SUBSCRIPTION_URL' | 'SUBSCRIPTION_FETCH' | 'SUBSCRIPTION_FORMAT' | 'SUBSCRIPTION_LIMIT' | 'SUBSCRIPTION_PROXY'
    | 'SUBSCRIPTION_EMPTY' | 'SUBSCRIPTION_HTML' | 'SUBSCRIPTION_PROVIDER' | 'SUBSCRIPTION_AUTH',
  ) {
    super(code)
  }
}
