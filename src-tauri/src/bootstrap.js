/* global window:readonly, document:readonly, requestAnimationFrame:readonly, innerWidth:readonly, innerHeight:readonly, devicePixelRatio:readonly, MutationObserver:readonly, setTimeout:readonly, clearTimeout:readonly, m1Smoke:readonly */
(() => {
    const { Channel, invoke } = window.__TAURI__.core
    const port = () => document.querySelector('tr[data-port="10808"] .port-number .mono')?.textContent
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
    const twoFrames = async () => { await frame(); await frame() }
    const probe = () => ({
        port: port() === '10808' ? 10808 : 0,
        width: innerWidth,
        height: innerHeight,
        ratio: devicePixelRatio,
        has_manager_api: 'managerApi' in window,
    })
    const failed = () => invoke('preview_ready', { probe: null })

    function waitForPort() {
        return new Promise(resolve => {
            const observer = new MutationObserver(check)
            observer.observe(document, { subtree: true, childList: true, characterData: true })
            check()

            function check() {
                if (port() === '10808') {
                    observer.disconnect()
                    resolve()
                }
            }
        })
    }

    async function bridge() {
        const snapshot = await invoke('synthetic_snapshot')
        if (snapshot.port !== 10808 || snapshot.source !== 'synthetic') throw Error('snapshot')

        const stream = new Channel()
        const samples = []
        const delivered = new Promise((resolve, reject) => {
            stream.onmessage = sample => {
                if (sample.port !== 10808 || sample.sequence !== samples.length + 1) {
                    reject(Error('stream-order'))
                    return
                }
                samples.push(sample)
                // The host waits for the first callback before sending the rest.
                if (sample.sequence === 1) invoke('stream_ack').catch(reject)
                if (sample.sequence === 3) resolve()
            }
        })
        const [count] = await Promise.all([invoke('synthetic_stream', { stream }), delivered])
        if (count !== 3 || samples.length !== count) throw Error('stream-count')
    }

    async function ready() {
        await waitForPort()
        await twoFrames()
        if (m1Smoke) {
            const unscaled = devicePixelRatio
            window.addEventListener('m1-scale', async () => {
                while (devicePixelRatio === unscaled) await frame()
                await twoFrames()
                await invoke('preview_ready', { probe: probe() })
            }, { once: true })
            await bridge()
        }
        await invoke('preview_ready', { probe: probe() })
        if (!m1Smoke) clearTimeout(deadline)
    }

    const deadline = setTimeout(failed, 20_000)
    ready().catch(failed)
})()
