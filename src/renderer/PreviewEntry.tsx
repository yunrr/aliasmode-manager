import { useMemo, useState } from 'react'
import { DesktopUnavailable, ManagerView } from './App'
import { createDemoAdapter, type DemoScenario } from './demo'

function ExplicitDemo({ requested }: { requested: string | null }) {
  const [scenario, setScenario] = useState<DemoScenario>(requested === 'empty' || requested === 'loading' || requested === 'error' || requested === 'large' ? requested : 'normal')
  const adapter = useMemo(() => createDemoAdapter(scenario), [scenario])
  return <ManagerView key={scenario} adapter={adapter} mode="synthetic" scenario={scenario} onScenarioChange={setScenario} />
}

export function PreviewEntry({ search = window.location.search }: { search?: string }) {
  const params = new URLSearchParams(search)
  // The isolated preview never reads or exposes the desktop preload bridge.
  return params.get('demo') === '1' ? <ExplicitDemo requested={params.get('scenario')} /> : <DesktopUnavailable />
}
