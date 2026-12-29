import { useEffect, useState } from 'react'
import { Desk } from './Desk'
import type { Snapshot } from './engine'
import { age, et } from './format'

interface Status {
  version: string
  active: boolean | null
  next: string | null
  running: boolean
  retryAfter: number
  error: string
  mode?: string
}

async function read<T>(url: string, manual = false): Promise<T> {
  const sep = url.includes('?') ? '&' : '?'
  const target = manual ? url : `${url}${sep}_=${Date.now()}`
  const res = await fetch(target, {
    cache: 'no-store',
    signal: AbortSignal.timeout(12000),
    ...(manual ? { method: 'POST', headers: { 'X-Desk-Refresh': '1' } } : {}),
  })
  if (!res.ok) throw new Error(String(res.status))
  return res.json()
}

export function App() {
  const [now, setNow] = useState(Date.now)
  const [data, setData] = useState<Snapshot>()
  const [status, setStatus] = useState<Status>()
  const [offline, setOffline] = useState(false)
  const [manual, request] = useState(false)
  useEffect(() => {
    let stop = false
    let timer: number
    async function poll(submit = false) {
      let delay = status?.mode === 'static' ? 30000 : 5000
      try {
        const usePost = submit && status?.mode !== 'static'
        const state = await read<Status>(usePost ? './refresh' : './status.json', usePost)
        if (stop) return
        if (state.mode === 'static') delay = 30000
        if (state.version && (state.version !== data?.updated || (submit && state.mode === 'static'))) {
          try {
            const fresh = await read<Snapshot>('./snapshot.json')
            if (stop) return
            setData(fresh)
          } catch {
            // Snapshot may not exist yet before the very first scheduled collection.
          }
        }
        setOffline(false)
        setStatus(state)
        if (state.running || state.retryAfter) delay = 1000
      } catch {
        if (!stop) setOffline(true)
      } finally {
        if (!stop) {
          setNow(Date.now())
          if (submit) request(false)
          else timer = window.setTimeout(poll, delay)
        }
      }
    }
    void poll(manual)
    return () => {
      stop = true
      window.clearTimeout(timer)
    }
  }, [data?.updated, manual, status?.mode])

  if (!data || !status) {
    const waitingMsg = offline
      ? '工作台连接中断，正在重试…'
      : status?.error || '正在读取云端期权快照…'
    return <main className="empty">{waitingMsg}</main>
  }
  const busy = manual || (status.running && !offline)
  const error = offline ? '服务连接中断，正在重试' : status.error
  const market = status.active == null ? '交易日历待确认' : status.active ? '交易中' : '休市'
  const source =
    data.source === 'iexTrade' ? 'IEX 成交' : data.source === 'iexDaily' ? 'IEX 日线' : '历史日线'
  const monitor = (symbol: string) => {
    const selected = data.latest[symbol]
    const times = selected ? [selected] : Object.values(data.latest)
    const latest = times.sort().at(-1)!
    const stale = times.some((t) => now - Date.parse(t) > 600000) && status.active
    return (
      <>
        <div className="monitor card">
          <div className="market">
            <b className={status.active ? 'green' : ''}>
              <i />
              {market}
            </b>
            <span>
              盘中每 5 分钟{status.next && !offline && !busy && ' · 下次 ' + et(status.next, false)}
            </span>
          </div>
          <div className="fresh">
            <b className={stale ? 'red' : ''}>
              {selected && symbol + ' '}最新指示报价 {et(latest)} · 距今 {age(latest, now)}
            </b>
            <span>
              美东采集完成 {et(data.updated)} · 标的 {source}
            </span>
          </div>
          <button
            className="outline"
            disabled={busy || (!offline && status.retryAfter > 0)}
            onClick={() => request(true)}
          >
            <svg
              className={busy ? 'turn' : ''}
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden
            >
              <path d="M3 10a9 9 0 0 1 15-4l3 3m0-6v6h-6M21 14a9 9 0 0 1-15 4l-3-3m0 6v-6h6" />
            </svg>
            {busy
              ? '刷新中…'
              : !offline && status.retryAfter
                ? status.retryAfter + ' 秒后可刷新'
                : status.mode === 'static'
                  ? '同步最新快照'
                  : '手动刷新'}
          </button>
        </div>
        <div role="status">
          {error && !busy ? (
            <p className="warn">{error}，保留上次可用快照。</p>
          ) : busy ? (
            <p className="sync-note">正在核对 ETF 报价，完成前继续显示上次快照。</p>
          ) : stale ? (
            <p className="warn">{selected ? symbol : '部分标的'} 最新指示报价已超过 10 分钟，请核实行情。</p>
          ) : null}
        </div>
      </>
    )
  }
  return <Desk key={data.day} data={data} monitor={monitor} />
}
