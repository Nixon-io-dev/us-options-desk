import { useEffect, useMemo, useState } from 'react'
import { simulateBoxxBacktest, type BroadDay, type BoxxAccount } from './boxxDesk'
import { money, pct } from './format'

interface BroadFile {
  prices: Record<string, Record<string, number>>
  books: Record<string, BroadDay[]>
  end?: string
  boxxYieldPct?: number
}

export function BoxxBacktest({ account }: { account: BoxxAccount }) {
  const [symbol, setSymbol] = useState<'SPY' | 'QQQ'>('SPY')
  const [width, setWidth] = useState<number>(5)
  const [minDd, setMinDd] = useState<number>(-2.5)
  const [minIv, setMinIv] = useState<number>(16)
  const [sourceNote, setSourceNote] = useState('')
  const [data, setData] = useState<BroadFile | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let stop = false
    async function load() {
      setError('')
      // Prefer compact daily-updated broad.json (~2-4MB); fall back to legacy replay files if not built yet.
      try {
        const res = await fetch('./broad.json')
        if (res.ok) {
          const json: BroadFile = await res.json()
          if (json.books?.SPY?.length && json.prices) {
            if (!stop) {
              setData(json)
              setSourceNote(`数据源：broad.json（日更宽基库，截至 ${json.end ?? json.books.SPY.at(-1)?.date}）`)
            }
            return
          }
        }
      } catch {
        // fall through to legacy replay fallback
      }
      try {
        const [bRes, sRes] = await Promise.all([
          fetch('./benchmarks.json'),
          fetch(`./replay-${symbol.toLowerCase()}.json`),
        ])
        if (!bRes.ok || !sRes.ok) throw new Error('missing')
        const prices = await bRes.json()
        const days: BroadDay[] = (await sRes.json()).filter((d: BroadDay) => prices[d.date]?.BOXX > 0)
        if (!stop) {
          setData({ prices, books: { [symbol]: days }, end: days.at(-1)?.date })
          setSourceNote(
            `当前线上尚未生成 broad.json，已按需回退加载 ${symbol} 历史回放（截至 ${days.at(-1)?.date}）；首次运行 post-close 后自动切换为日更宽基库`,
          )
        }
      } catch {
        if (!stop) setError('宽基历史回测数据暂未就绪，请等待首次 post-close 构建完成后重试。')
      }
    }
    void load()
    return () => {
      stop = true
    }
  }, [symbol])

  const results = useMemo(() => {
    const days = data?.books?.[symbol]
    if (!days || days.length < 10 || !data) return null
    const initial = Math.max(5000, account.boxxValue + account.cashValue)
    const pureBoxx = days.map((d) => (initial * (data.prices[d.date]?.BOXX ?? data.prices[days[0].date].BOXX)) / data.prices[days[0].date].BOXX)
    const baseEnd = pureBoxx.at(-1) ?? initial
    const span = (Date.parse(days.at(-1)!.date) - Date.parse(days[0].date)) / 86400000
    const baseCagr = span > 0 ? 100 * ((baseEnd / initial) ** (365.25 / span) - 1) : 0
    const continuous = simulateBoxxBacktest(days, data.prices, {
      key: '30/20',
      width,
      initial,
      feePerLeg: account.feePerLeg,
      gated: false,
      maxRiskPct: account.maxSpreadRiskPct,
      takeProfitPct: 50,
      closeDte: 5,
    })
    const gated = simulateBoxxBacktest(days, data.prices, {
      key: '30/20',
      width,
      initial,
      feePerLeg: account.feePerLeg,
      gated: true,
      minDrawdownPct: minDd,
      minIvPct: minIv,
      maxRiskPct: account.maxSpreadRiskPct,
      takeProfitPct: 50,
      closeDte: 5,
    })
    return { days, initial, pureBoxx, baseEnd, baseCagr, continuous, gated }
  }, [data, symbol, width, minDd, minIv, account])

  const chart = useMemo(() => {
    if (!results) return null
    const all = [...results.pureBoxx, ...results.continuous.curve, ...results.gated.curve]
    const hi = Math.max(...all)
    const lo = Math.min(...all)
    const span = Math.max(1, hi - lo)
    const pts = (arr: number[]) =>
      arr.map((v, i) => `${((i * 760) / Math.max(1, arr.length - 1)).toFixed(1)},${(12 + (176 * (hi - v)) / span).toFixed(1)}`).join(' ')
    return { hi, lo, boxx: pts(results.pureBoxx), cont: pts(results.continuous.curve), gate: pts(results.gated.curve) }
  }, [results])

  return (
    <div className="boxx-desk">
      <div className="title between">
        <div>
          <h1>宽基回测验证 · BOXX vs 牛市 Put 价差</h1>
          <p>按需懒加载验证：连续无脑卖 vs 值博率门控出手（均强制 DTE≤5 提前平仓防指派 + 50% 止盈）</p>
        </div>
        <div className="switch">
          {(['SPY', 'QQQ'] as const).map((s) => (
            <button key={s} className={symbol === s ? 'chosen' : ''} onClick={() => setSymbol(s)}>
              {s}（{s === 'SPY' ? 'CSPX线' : 'QQQM线'}）
            </button>
          ))}
        </div>
      </div>

      <section className="card boxx-inputs">
        <label>
          价差宽度 ($)
          <select value={width} onChange={(e) => setWidth(+e.target.value)}>
            {[5, 10, 15, 20].map((w) => (
              <option key={w} value={w}>
                ${w}
              </option>
            ))}
          </select>
        </label>
        <label>
          门控：20日回撤阈值 (%)
          <input type="number" step="0.5" max="0" min="-15" value={minDd} onChange={(e) => setMinDd(e.target.valueAsNumber)} />
        </label>
        <label>
          门控：最低 IV (%)
          <input type="number" step="1" max="50" min="5" value={minIv} onChange={(e) => setMinIv(e.target.valueAsNumber)} />
        </label>
        <div className="sub">
          起始本金 {money(account.boxxValue + account.cashValue)} · 单轮风险 ≤ {account.maxSpreadRiskPct}% · 每腿佣金 ${account.feePerLeg.toFixed(2)}
        </div>
      </section>

      {error && <p className="warn">{error}</p>}
      {!results && !error && <p className="sub">正在按需加载 {symbol} 宽基回测数据…</p>}

      {results && chart && (
        <>
          <section className="card">
            <div className="between">
              <h2>三策略净值曲线对照（{results.days[0].date} → {results.days.at(-1)!.date}）</h2>
              <span className="sub">{sourceNote}</span>
            </div>
            <div className="boxx-legend">
              <span className="leg-boxx">纯持有 BOXX</span>
              <span className="leg-cont">机械连续卖价差</span>
              <span className="leg-gate">值博率门控卖价差</span>
            </div>
            <svg viewBox="0 0 760 200" width="100%" role="img" aria-label="BOXX与宽基Put价差净值对照曲线">
              <polyline points={chart.boxx} fill="none" stroke="var(--faint)" strokeWidth="2" strokeDasharray="5 4" />
              <polyline points={chart.cont} fill="none" stroke="var(--warn)" strokeWidth="2" />
              <polyline points={chart.gate} fill="none" stroke="var(--down)" strokeWidth="2.5" />
            </svg>
            <div className="between sub">
              <span>{money(chart.lo, 0)}</span>
              <span>峰值 {money(chart.hi, 0)}</span>
            </div>
          </section>

          <section className="card scroll">
            <table>
              <thead>
                <tr>
                  <th>策略</th>
                  <th>期末净值</th>
                  <th>累计收益</th>
                  <th>年化收益率</th>
                  <th>较纯 BOXX</th>
                  <th>最大回撤</th>
                  <th>完成轮数 / 胜率</th>
                  <th>门控空仓等待</th>
                  <th>DTE≤5 强平</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>纯持有 BOXX（基准）</td>
                  <td>{money(results.baseEnd, 2)}</td>
                  <td>{money(results.baseEnd - results.initial, 2)}</td>
                  <td>{pct(results.baseCagr, 2)}</td>
                  <td>—</td>
                  <td>~0.0%</td>
                  <td>—</td>
                  <td>全程吃息</td>
                  <td>0</td>
                </tr>
                {[
                  ['机械连续卖价差', results.continuous],
                  ['值博率门控卖价差', results.gated],
                ].map(([label, r]) => {
                  const res = r as typeof results.continuous
                  const diff = res.cagr - results.baseCagr
                  return (
                    <tr key={label as string}>
                      <td>
                        <b>{label as string}</b>
                      </td>
                      <td>{money(res.end, 2)}</td>
                      <td className={res.pnl >= 0 ? 'green' : 'red'}>{money(res.pnl, 2)}</td>
                      <td>{pct(res.cagr, 2)}</td>
                      <td className={diff >= 0 ? 'green' : 'red'}>
                        {diff >= 0 ? '+' : ''}
                        {diff.toFixed(2)} pp
                      </td>
                      <td className="red">{pct(res.dd, 2)}</td>
                      <td>
                        {res.rounds} 轮 / {res.winRate != null ? pct(res.winRate, 1) : '—'}
                      </td>
                      <td>{res.skippedByGate} 天</td>
                      <td>{res.forcedEarlyClose} 次</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </section>
        </>
      )}
    </div>
  )
}
