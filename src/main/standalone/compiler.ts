import type { AppState } from '../../shared/state.js'
import { canonicalJson, fingerprint } from '../catalog/identity.js'
import { createFixedChains, portNumber, type FixedProxy } from './fixed-chain.js'

/** Contains credentials; main process and owned core stdin only. */
export type StandalonePlan = { config: string; ports: number[]; fingerprint: string }
type Result = { ok: true; plan: StandalonePlan } | { ok: false; issue: 'empty' | 'invalid' | 'notFixed' }

/** Reuse for all node checks against the same draft snapshot. */
export function createNodeSupport(state: AppState): (nodeId: string) => boolean {
  const resolve = createFixedChains(state)
  return nodeId => typeof resolve(nodeId) !== 'string'
}

export function compileStandalone(state: AppState): Result {
  const bindings = state.portBindings.flatMap(({ id, port, nodeId }) => nodeId === null ? [] : [{ id, port, nodeId }])
    .sort((a, b) => a.port - b.port)
  if (!bindings.length) return { ok: false, issue: 'empty' }
  const ports = bindings.map(binding => binding.port)
  if (bindings.length > 512 || !ports.every(portNumber) || new Set(ports).size !== bindings.length ||
    new Set(bindings.map(binding => binding.id)).size !== bindings.length) return { ok: false, issue: 'invalid' }

  const resolve = createFixedChains(state)
  const proxies = new Map<string, Record<string, unknown>>()
  function emit(fixed: FixedProxy): string {
    const name = `am_node_${fixed.node.id}`
    if (proxies.has(name)) return name
    const outbound = { ...fixed.node.rawMapping, name } as Record<string, unknown>
    if (fixed.dialer) outbound['dialer-proxy'] = emit(fixed.dialer)
    proxies.set(name, outbound)
    return name
  }
  const listeners = []
  for (const binding of bindings) {
    const fixed = resolve(binding.nodeId)
    if (typeof fixed === 'string') return { ok: false, issue: fixed }
    listeners.push({ name: `am_port_${binding.id}`, type: 'mixed', listen: '127.0.0.1', port: binding.port, proxy: emit(fixed.proxy), udp: false })
  }

  // Named inbound targets take priority over the core's mode/rules. If an
  // inbound ever lacks its target, the only rule is REJECT.
  const config = canonicalJson({
    mode: 'rule', 'log-level': 'silent', 'allow-lan': false, 'geo-auto-update': false, 'find-process-mode': 'off',
    profile: { 'store-selected': false, 'store-fake-ip': false },
    dns: { enable: false }, sniffer: { enable: false }, tun: { enable: false },
    rules: ['MATCH,REJECT'], proxies: [...proxies.values()], listeners,
  })
  return { ok: true, plan: { config, ports, fingerprint: fingerprint(config) } }
}
