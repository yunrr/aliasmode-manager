/* global window, document, requestAnimationFrame, innerWidth, innerHeight, devicePixelRatio, MutationObserver, setTimeout, clearTimeout, isSmoke, firstWindow */
(() => {
  const prefix = 'ManagerDiagnostic:'
  const row = () => document.querySelector('tr[data-port="10808"]')
  const rendered = () => row()?.querySelector('.port-number .mono')?.textContent === '10808'
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
  const twoFrames = async () => { await frame(); await frame() }
  const report = (message) => { document.title = `${prefix}${message}` }
  const check = (condition) => { if (!condition) throw Error('desktop-smoke') }
  const updatedLabel = '烟测端口'

  function waitForPort() {
    return new Promise(resolve => {
      const observer = new MutationObserver(observe)
      observer.observe(document, { subtree: true, childList: true, characterData: true })
      observe()
      function observe() {
        if (rendered()) {
          observer.disconnect()
          resolve()
        }
      }
    })
  }

  // The diagnostic code is injected only by the test host. Use the same
  // serialization as @tauri-apps/api's Channel, without enabling the global API.
  function stream(ipc, nodeId) {
    let callback
    const message = new Promise((resolve, reject) => {
      callback = ipc.transformCallback((event) => {
        if ('end' in event) {
          ipc.unregisterCallback(callback)
          reject(Error('channel-ended'))
        } else if (event.index !== 0 || event.message?.nodeId !== nodeId) {
          reject(Error('channel-payload'))
        } else {
          resolve(event.message)
        }
      })
    })
    return { message, progress: `__CHANNEL__:${callback}` }
  }

  async function bridge() {
    const ipc = window.__TAURI_INTERNALS__
    const invoke = (name, request) => ipc.invoke(name, { request })
    const [state, runtime, extra, raw, channelError, blocked] = await Promise.all([
      invoke('get_state', {}),
      invoke('get_standalone', {}),
      ipc.invoke('get_state', { request: {}, extra: true }),
      invoke('get_state', null),
      ipc.invoke('ping_nodes', { request: {}, progress: 'invalid' }),
      ipc.invoke('unknown_smoke_command', { request: {} }).then(() => false, () => true),
    ])
    check(state.ok && state.value.nodes.length === 120 && state.value.portBindings.length === 1)
    check(runtime.ok && runtime.value.closeToTray && !runtime.value.configured && runtime.value.ports.length === 0)
    check([extra, raw, channelError].every(reply => !reply.ok && reply.error.code === 'INVALID_REQUEST') && blocked)
    check(!('__TAURI__' in window) && !('managerApi' in window))
    check(!JSON.stringify(state).includes('subscription.example.invalid') && !('rawMapping' in state.value.nodes[0]))
    const { revision, portBindings: [binding] } = state.value
    const draft = { id: binding.id, port: binding.port, nodeId: binding.nodeId, label: updatedLabel }
    const stale = await invoke('save_binding', { expectedRevision: revision + 1, binding: draft })
    check(!stale.ok && stale.error.code === 'REVISION_CONFLICT')
    if (firstWindow) {
      const saved = await invoke('save_binding', { expectedRevision: revision, binding: draft })
      check(saved.ok && saved.value.revision === revision + 1 && saved.value.portBindings[0].label === updatedLabel)
    } else {
      check(binding.label === updatedLabel && row().textContent.includes(updatedLabel))
    }
    const nodeId = state.value.nodes.find((node) => node.id.endsWith('000000000002')).id
    const expectedRevision = firstWindow ? revision + 1 : revision
    const { progress, message } = stream(ipc, nodeId)
    const [reply, sample] = await Promise.all([
      ipc.invoke('ping_nodes', { request: { expectedRevision, nodeIds: [nodeId] }, progress }),
      message,
    ])
    check(reply.ok && reply.value.results.length === 1 && reply.value.results[0].nodeId === nodeId)
    check(sample.status === 'ok' && sample.delayMs === 23 && sample.totalMs === 37)
    if (firstWindow) {
      const held = state.value.nodes.find((node) => node.id.endsWith('000000000079')).id
      const streamForClose = stream(ipc, held)
      void ipc.invoke('ping_nodes', { request: { expectedRevision, nodeIds: [held] }, progress: streamForClose.progress })
        .then(() => report('premature-ping-reply'), () => report('premature-ping-reply'))
      check((await streamForClose.message).status === 'unavailable')
    }
  }

  async function ready() {
    await waitForPort()
    await twoFrames()
    if (isSmoke) {
      await bridge()
      if (firstWindow) {
        const initial = devicePixelRatio
        window.addEventListener('manager-smoke-scale', () => {
          void (async () => {
            while (devicePixelRatio === initial) await frame()
            check(Math.abs(devicePixelRatio / initial - 1.25) < 0.03)
            await twoFrames()
            clearTimeout(deadline)
            report('scaled')
          })().catch(() => report('failed'))
        }, { once: true })
      }
    }
    if (!isSmoke || !firstWindow) clearTimeout(deadline)
    report(`ready:${innerWidth}:${innerHeight}`)
  }

  const deadline = setTimeout(() => report('timeout'), 20_000)
  void ready().catch(() => report('failed'))
})()
