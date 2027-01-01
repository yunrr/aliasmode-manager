/* global window, document, requestAnimationFrame, innerWidth, innerHeight, devicePixelRatio, MutationObserver, setTimeout, clearTimeout, isSmoke, isTrayStart, firstWindow */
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

  const control = label => document.querySelector(`.topbar button[aria-label="${label}"]`)

  function hitAtCenter(element) {
    const { left, top, width, height } = element.getBoundingClientRect()
    check(width > 0 && height > 0)
    return document.elementFromPoint(left + width / 2, top + height / 2)
  }

  function clickable(button) {
    check(button && !button.disabled && button.contains(hitAtCenter(button)))
    return button
  }

  function visibleControl(label) {
    return clickable(control(label))
  }

  function checkWindowControls(maximizeLabel = '最大化') {
    visibleControl('最小化')
    visibleControl(maximizeLabel)
    visibleControl('关闭窗口')
  }

  function isMaximized() {
    const ipc = window.__TAURI_INTERNALS__
    return ipc.invoke('plugin:window|is_maximized', { label: ipc.metadata.currentWindow.label })
  }

  async function toggleMaximize(label, maximized) {
    visibleControl(label).click()
    const nextLabel = maximized ? '还原' : '最大化'
    // Wait for both the native state and the button's accessible label to update.
    while ((await isMaximized()) !== maximized || !control(nextLabel)?.matches(':enabled')) await frame()
    await twoFrames()
    visibleControl(nextLabel)
  }

  async function exerciseModalWindowControls() {
    const opener = clickable([...document.querySelectorAll('#main-content .page-heading button')]
      .find(button => button.textContent.trim() === '添加端口'))
    opener.focus({ preventScroll: true })
    // Even an inactive WebView may track DOM focus. Never activate the test window.
    const tracksFocus = document.activeElement === opener
    check(tracksFocus || !document.hasFocus())
    opener.click()
    await twoFrames()

    const dialog = document.querySelector('[role="dialog"][data-state="open"]')
    const overlay = document.querySelector('.dialog-overlay[data-state="open"]')
    check(dialog?.querySelector('h2')?.textContent === '添加一个端口' && overlay)
    check(overlay.contains(hitAtCenter(opener)))
    if (tracksFocus) check(dialog.contains(document.activeElement))

    const dialogClose = () => clickable(dialog.querySelector('button[aria-label="关闭对话框"]'))
    dialogClose()
    checkWindowControls()
    await toggleMaximize('最大化', true)
    dialogClose()
    checkWindowControls('还原')
    await toggleMaximize('还原', false)
    dialogClose().click()

    while (dialog.isConnected || overlay.isConnected) await frame()
    await twoFrames()
    clickable(opener)
    if (tracksFocus) check(document.activeElement === opener)
  }

  function onSmokeEvent(name, action) {
    window.addEventListener(`manager-smoke-${name}`, () => {
      void Promise.resolve().then(action).catch(() => report('controls-failed'))
    }, { once: true })
  }

  async function ready() {
    await waitForPort()
    await twoFrames()
    if (isSmoke) {
      checkWindowControls()
      await bridge()
      onSmokeEvent('close', async () => {
        await twoFrames()
        visibleControl('关闭窗口').click()
      })
      if (firstWindow) {
        const initial = devicePixelRatio
        onSmokeEvent('scale', async () => {
          while (devicePixelRatio === initial) await frame()
          check(Math.abs(devicePixelRatio / initial - 1.25) < 0.03)
          await twoFrames()
          checkWindowControls()
          check((await isMaximized()) === false)
          await exerciseModalWindowControls()
          report('scaled')
        })
      } else {
        onSmokeEvent('minimize', () => visibleControl('最小化').click())
      }
    } else {
      if (isTrayStart) {
        const runtime = await window.__TAURI_INTERNALS__.invoke('get_standalone', { request: {} })
        check(runtime.ok && runtime.value.startHidden === true && runtime.value.closeToTray === false)
        check(!runtime.value.configured && runtime.value.ports.length === 0)
      }
      clearTimeout(deadline)
    }
    report(`ready:${innerWidth}:${innerHeight}`)
  }

  const deadline = setTimeout(() => report('timeout'), 20_000)
  void ready().catch(() => report('failed'))
})()
