import { Activity } from 'lucide-react'
import { useId, useState, type FormEvent } from 'react'
import { DEFAULT_PING_URL, PING_PRESETS, PingUrlSchema } from '../shared/ping-target'

export function PingSettings({ url = DEFAULT_PING_URL, disabled, pending, onSave }: {
  url?: string; disabled: boolean; pending: boolean; onSave: (url: string) => void
}) {
  return <PingSettingsForm key={url} savedUrl={url} disabled={disabled} pending={pending} onSave={onSave} />
}

function PingSettingsForm({ savedUrl, disabled, pending, onSave }: {
  savedUrl: string; disabled: boolean; pending: boolean; onSave: (url: string) => void
}) {
  const id = useId()
  const isPreset = PING_PRESETS.some(preset => preset.url === savedUrl)
  const [preset, setPreset] = useState(isPreset ? savedUrl : 'custom')
  const [custom, setCustom] = useState(isPreset ? '' : savedUrl)
  const [error, setError] = useState('')
  const draft = preset === 'custom' ? custom : preset

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (disabled || draft === savedUrl) return
    const parsed = PingUrlSchema.safeParse(draft)
    if (!parsed.success) { setError('请输入使用标准 HTTPS 端口的公网网址，且不含凭据、查询参数或片段。'); return }
    setError('')
    onSave(parsed.data)
  }

  return <section className="standalone-runtime ping-settings" aria-labelledby={id}>
    <div>
      <h2 id={id}><Activity size={17} aria-hidden="true" />测速站点</h2>
      <p>Ping 通过节点请求此站点。预设要求返回 204，自定义站点接受任意 2xx 成功响应。</p>
      <p>主数值是安全连接建立后，从发出请求到收到响应头的时间。全程包含从开始代理连接到收到响应头的时间。</p>
      <p>批量 Ping 复用 30 分钟内的有效成功结果，点击单个节点的 Ping 会重新测量。</p>
      <p>当前站点 <span className="mono">{savedUrl}</span></p>
    </div>
    <form onSubmit={submit} noValidate aria-busy={pending}>
      <label className="form-field">选择测速站点
        <select value={preset} disabled={disabled} onChange={event => { setPreset(event.target.value); setError('') }}>
          {PING_PRESETS.map(option => <option key={option.url} value={option.url}>{option.label}</option>)}
          <option value="custom">自定义 HTTPS 网址</option>
        </select>
      </label>
      {preset === 'custom' && <label className="form-field">自定义测速网址
        <input type="url" inputMode="url" maxLength={2048} value={custom} disabled={disabled} autoComplete="off" spellCheck={false}
          aria-invalid={!!error || undefined} aria-describedby={error ? `${id}-error` : undefined} onChange={event => { setCustom(event.target.value); setError('') }} />
      </label>}
      {error && <p id={`${id}-error`} className="inline-error" role="alert">{error}</p>}
      <div className="standalone-actions">
        <button type="button" className="button subtle" disabled={disabled || (savedUrl === DEFAULT_PING_URL && draft === savedUrl)}
          onClick={() => {
            setError('')
            if (savedUrl === DEFAULT_PING_URL) setPreset(DEFAULT_PING_URL)
            else onSave(DEFAULT_PING_URL)
          }}>恢复默认</button>
        <button type="submit" className="button primary" disabled={disabled || draft === savedUrl}>{pending ? '正在保存…' : '保存测速站点'}</button>
      </div>
    </form>
  </section>
}
