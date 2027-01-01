import { capital } from './pmcc'
import { Column, Help } from './Explain'
import { WheelStudy } from './WheelStudy'
import { SectorStudy } from './SectorStudy'
import { CollateralStudy } from './CollateralStudy'
import { PmccPanel } from './PmccPanel'
import { Income } from './IncomePanel'
import type { Snapshot } from './engine'
import { Rankings } from './Rankings'
import { rank, type Books } from './compare'
import type { Prices } from './replay'
import { useEffect, useMemo, useState } from 'react'
import { base, deltas, replay, terms, type Day, type Settings } from './replay'
import { money, pct, rate } from './format'

const takes = [0, 50, 75],
  rolls = [0, 3, 7]
const takeName = (n: number) => (n ? n + '% 止盈' : '不止盈')
const rollName = (n: number) => (n ? '剩 ' + n + ' 天内价内滚仓' : '不滚仓')
const result = (v: number) => money(v, 2)
const tone = (n: number) => (n < 0 ? 'red' : n > 0 ? 'green' : '')

export function History({
  ticker,
  cash,
  snapshot,
  monitor,
}: {
  ticker: string
  cash: number
  snapshot: Snapshot
  monitor: React.ReactNode
}) {
  const [modeTab, switchMode] = useState('portfolio')
  const [principal, setPrincipal] = useState<number>(capital)
  const multi = modeTab === 'multi'
  const [settings, set] = useState(base)
  const [start, from] = useState('2019-01-02')
  const [end, to] = useState('2025-12-12')
  const [mode, change] = useState('期限与 Delta')
  const [include, extend] = useState(false)
  const [symbol, setSymbol] = useState(ticker === 'QQQ' ? 'QQQ' : 'SPY')
  const [data, setData] = useState<Books>({})
  const [prices, save] = useState<Prices>({})
  const [failure, fail] = useState('')
  const days = data[symbol]
  useEffect(() => {
    const needsReplay = ['collateral', 'multi', 'put', 'leaps', 'pmcc'].includes(modeTab)
    if (!needsReplay) return
    let stop = false
    async function load(id: string, file: string) {
      const local = document.getElementById(id)
      if (local) return JSON.parse(local.textContent!)
      const r = await fetch('./' + file + '.json')
      if (!r.ok) throw Error(file)
      return r.json()
    }
    if (!data.SPY || !data.QQQ) {
      Promise.all(['SPY', 'QQQ'].map(async (t) => [t, await load('history-' + t, 'replay-' + t.toLowerCase())]))
        .then((entries) => {
          if (!stop) setData((old) => ({ ...old, ...Object.fromEntries(entries) }))
        })
        .catch(() => {
          if (!stop) fail('历史文件缺失，请运行 make options-history')
        })
    }
    if (!data.IWM) {
      load('history-IWM', 'replay-iwm')
        .then((iwm) => {
          if (!stop) setData((old) => ({ ...old, IWM: iwm }))
        })
        .catch(() => {
          if (!stop) fail('缺少 IWM 历史链，可使用原 270 组。')
        })
    }
    if (!Object.keys(prices).length) {
      load('benchmarks', 'benchmarks')
        .then((p) => {
          if (!stop) save(p)
        })
        .catch(() => {
          if (!stop) fail('基准文件缺失，请运行 make options-history')
        })
    }
    return () => {
      stop = true
    }
  }, [modeTab, data.SPY, data.QQQ, data.IWM, prices])
  const choose = (t: string, c: Settings) => {
    setSymbol(t)
    set(c)
  }
  const preset = (wide: boolean) => {
    extend(wide)
    if (!wide) {
      choose('SPY', base)
      return
    }
    const top = rank(data, start, end, cash, settings.fee, true)[0]
    if (top && !top.reason) choose(top.symbol, top.config)
    else choose('IWM', { ...base, cash })
  }
  return (
    <section className="history">
      <div className="between research-modes">
        <div className="research-links">
          {[
            ['portfolio', '组合资金'],
            ['wheel', '单只 Wheel'],
            ['sector', 'ETF 接货筛选'],
            ['collateral', 'BOXX 担保收租'],
          ].map(([id, label]) => (
            <button key={id} className={modeTab === id ? 'chosen' : ''} onClick={() => switchMode(id)}>
              {label}
            </button>
          ))}
        </div>
        <select
          aria-label="其他策略研究"
          value={['multi', 'put', 'leaps', 'pmcc'].includes(modeTab) ? modeTab : ''}
          onChange={(e) => switchMode(e.target.value)}
        >
          <option value="" disabled>
            其他策略研究
          </option>
          <option value="multi">多策略对比</option>
          <option value="put">卖 Put 专项回测</option>
          <option value="leaps">LEAPS + BOXX</option>
          <option value="pmcc">PMCC 研究</option>
        </select>
        {multi && (
          <button className="link" onClick={() => document.querySelector('.calls')?.scrollIntoView()}>
            查看备兑 Call 链 ↓
          </button>
        )}
      </div>
      {['wheel', 'sector'].includes(modeTab) && (
        <button className="link" onClick={() => switchMode('portfolio')}>
          模拟本金 {money(principal)} · 去组合资金调整
        </button>
      )}
      {failure && <p className="warn">{failure}</p>}
      {modeTab === 'wheel' || modeTab === 'portfolio' ? (
        <WheelStudy
          principal={principal}
          setPrincipal={setPrincipal}
          portfolio={modeTab === 'portfolio' ? snapshot : undefined}
        />
      ) : modeTab === 'sector' ? (
        <SectorStudy amount={principal} snapshot={snapshot} />
      ) : modeTab === 'collateral' ? (
        <CollateralStudy snapshot={snapshot} books={data} prices={prices} />
      ) : modeTab === 'pmcc' || modeTab === 'leaps' ? (
        <PmccPanel
          leaps={modeTab === 'leaps'}
          books={data}
          prices={prices}
          snapshot={snapshot}
          monitor={monitor}
        />
      ) : multi ? (
        <Income books={data} prices={prices} snapshot={snapshot} cash={cash} monitor={monitor} />
      ) : (
        <>
          <div className="title between">
            <div>
              <h1>收租回测</h1>
              <p>现金担保卖 Put · 单次 1 张 · 历史报价模拟，非实盘成交</p>
            </div>
            <div className="switch">
              {(include ? ['SPY', 'QQQ', 'IWM'] : ['SPY', 'QQQ']).map((t) => (
                <button key={t} className={symbol === t ? 'chosen' : ''} onClick={() => setSymbol(t)}>
                  {t}
                </button>
              ))}
            </div>
          </div>
          <div className="between presets">
            <div className="switch">
              <button className={!include ? 'chosen' : ''} onClick={() => preset(false)}>
                原 270 组 · 重置至 10 万
              </button>
              <button
                className={include ? 'chosen' : ''}
                disabled={!data.IWM || !days || !cash}
                onClick={() => preset(true)}
              >
                加入 IWM · 按 {money(cash)} 选优
              </button>
            </div>
            <p>模拟本金可单独编辑。排名只反映历史样本，当前能否接货请看期权链。</p>
          </div>

          {days ? (
            days.length ? (
              <Research
                books={data}
                prices={prices}
                symbol={symbol}
                include={include}
                choose={choose}
                days={days}
                settings={settings}
                set={set}
                start={start}
                from={from}
                end={end}
                to={to}
                mode={mode}
                change={change}
              />
            ) : (
              <p className="card empty">{symbol} 历史文件未就绪，请按研究文档生成。</p>
            )
          ) : (
            <p>读取 {symbol} 历史链…</p>
          )}
        </>
      )}
    </section>
  )
}

function Research({
  books,
  prices,
  symbol,
  include,
  choose,
  days,
  settings,
  set,
  start,
  from,
  end,
  to,
  mode,
  change,
}: {
  books: Books
  prices: Prices
  symbol: string
  include: boolean
  choose: (t: string, c: Settings) => void
  days: Day[]
  settings: Settings
  set: (s: Settings) => void
  start: string
  end: string
  mode: string
  from: (d: string) => void
  to: (d: string) => void
  change: (m: string) => void
}) {
  const sample = useMemo(() => days.filter((d) => d.date >= start && d.date <= end), [days, start, end])
  const [view, setView] = useState('最近')
  const s = settings
  const run = useMemo(() => replay(sample, s), [sample, s])
  const ledger = [...run.cycles].reverse()
  const visible =
    view === '亏损优先'
      ? ledger.sort((a, b) => a.pnl - b.pnl)
      : view === '仅滚仓'
        ? ledger.filter((c) => c.legs.length > 1)
        : ledger
  const comparisons = useMemo(() => {
    const choices =
      mode === '期限与 Delta'
        ? terms.flatMap((term) => deltas.map((delta) => ({ ...s, term, delta })))
        : takes.flatMap((take) => rolls.map((roll) => ({ ...s, take, roll })))
    return choices.map((config) => ({ config, r: replay(sample, config) }))
  }, [mode, s, sample])
  const select = (name: string, key: keyof Settings, values: number[], fmt: (v: number) => string) => (
    <label>
      {name}
      <select value={s[key]} onChange={(e) => set({ ...s, [key]: +e.target.value })}>
        {values.map((n) => (
          <option key={n} value={n}>
            {fmt(n)}
          </option>
        ))}
      </select>
    </label>
  )
  const range = { min: days[0].date, max: '2025-12-12' }
  const hi = Math.max(0, ...run.curve),
    lo = Math.min(0, ...run.curve)
  const y = (n: number) => 8 + (144 * (hi - n)) / (hi - lo || 1)
  const points = run.curve.map((v, i) => (i * 600) / (run.curve.length - 1) + ',' + y(v)).join(' ')
  const termMode = mode === '期限与 Delta'
  return (
    <>
      <div className="card controls">
        <label>
          开始日期
          <input type="date" {...range} value={start} onChange={(e) => from(e.target.value)} />
        </label>
        <label>
          结束日期
          <input type="date" {...range} value={end} onChange={(e) => to(e.target.value)} />
        </label>
        {select('目标剩余期限', 'term', terms, (n) => n + ' 天')}
        {select('目标 |Delta|', 'delta', deltas, (n) => (n / 100).toFixed(2))}
        {select('止盈条件', 'take', takes, takeName)}
        {select('滚仓条件', 'roll', rolls, rollName)}
        <label>
          本金 $
          <input
            type="number"
            min="1"
            value={s.cash || ''}
            onChange={(e) => set({ ...s, cash: Math.max(0, +e.target.value) })}
          />
        </label>
        <label>
          每张单边费 $
          <input
            type="number"
            min="0"
            step="0.01"
            value={s.fee}
            onChange={(e) => set({ ...s, fee: Math.max(0, +e.target.value) })}
          />
        </label>
      </div>
      {sample.length < 2 || !s.cash || start < range.min || end > range.max ? (
        <p className="warn">
          本金须大于零，日期须在 {range.min} 至 {range.max} 内，至少包含两个交易日。
        </p>
      ) : (
        <>
          <div className="stats card">
            <div>
              <label>已结束轮次胜率</label>
              <strong>{run.rate == null ? '—' : pct(run.rate, 1)}</strong>
              <p>
                {run.wins} 胜 / {run.cycles.length} 轮 · 滚仓 {run.rolls} 次
              </p>
            </div>
            <div>
              <label>净损益 · 含期末浮盈亏</label>
              <strong className={tone(run.pnl)}>{result(run.pnl)}</strong>
              <p>
                累计 {pct(run.returnPct)} · 年化 {rate(run.cagr)}
              </p>
            </div>
            <div>
              <label>逐日最大回撤</label>
              <strong className="red">{pct(run.drawdown)}</strong>
              <p>{run.trough || '无回撤'}</p>
            </div>
            <div>
              <label>最差已结束轮次</label>
              <strong>{run.worst == null ? '—' : result(run.worst)}</strong>
              <p>
                {sample.length} 个交易日 · {run.open ? '期末有持仓' : '期末空仓'}
              </p>
            </div>
          </div>
          <p className="overview">
            日均接货预留 {money(run.average)} · 持仓 {run.occupied} 天 · 现金不足 {run.blocked} 天 · 最近开仓{' '}
            {run.lastEntry || '—'} · 已结 {result(run.realized)}
          </p>
          <Rankings
            books={books}
            prices={prices}
            days={sample}
            symbol={symbol}
            s={s}
            include={include}
            choose={choose}
          />
          <div className="research-grid">
            <section className="card">
              <div className="between">
                <h2>策略对比</h2>
                <div className="switch">
                  {['期限与 Delta', '止盈与滚仓'].map((m) => (
                    <button key={m} className={mode === m ? 'chosen' : ''} onClick={() => change(m)}>
                      {m}
                    </button>
                  ))}
                </div>
              </div>
              <p>
                {termMode
                  ? takeName(s.take) + ' · ' + rollName(s.roll)
                  : s.term + ' 天 · |Δ| ' + (s.delta / 100).toFixed(2)}{' '}
                · 点击行查看明细
              </p>
              <div className="scroll">
                <table>
                  <thead>
                    <tr>
                      {[
                        termMode ? '期限' : '止盈',
                        termMode ? '|Δ|' : '滚仓',
                        '轮次',
                        '胜率',
                        '净损益',
                        '累计',
                        '年化',
                        '最大回撤',
                        '缺价日',
                      ].map((t) => (
                        <Column key={t}>{t}</Column>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {comparisons.map(({ config: c, r }) => {
                      const selected =
                        c.term === s.term && c.delta === s.delta && c.take === s.take && c.roll === s.roll
                      return (
                        <tr
                          key={[c.term, c.delta, c.take, c.roll].join('-')}
                          className={selected ? 'picked' : ''}
                          onClick={() => set(c)}
                        >
                          <td>
                            <button>{termMode ? c.term + ' 天' : takeName(c.take)}</button>
                          </td>
                          <td>{termMode ? (c.delta / 100).toFixed(2) : rollName(c.roll)}</td>
                          <td>{r.cycles.length}</td>
                          <td>{r.rate == null ? '—' : pct(r.rate, 1)}</td>
                          <td className={tone(r.pnl)}>{money(r.pnl)}</td>
                          <td>{pct(r.returnPct)}</td>
                          <td>{rate(r.cagr)}</td>
                          <td>{pct(r.drawdown)}</td>
                          <td>{r.gaps}</td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </section>
            <div>
              <section className="card">
                <h2>
                  <Help label="累计净损益 · 美元" />
                </h2>
                <div className="between">
                  <span>{result(hi)}</span>
                  <b className={tone(run.pnl)}>{result(run.pnl)}</b>
                </div>
                <svg viewBox="0 0 600 160" role="img" aria-label="逐日净损益曲线" width="100%">
                  <line
                    x1="0"
                    x2="600"
                    y1={y(0)}
                    y2={y(0)}
                    stroke="var(--border-strong)"
                    strokeDasharray="5 5"
                  />
                  <polyline
                    points={points}
                    fill="none"
                    stroke="var(--accent)"
                    strokeWidth="2"
                    vectorEffect="non-scaling-stroke"
                  />
                </svg>
                <span>{result(lo)}</span>
                <p className="between">
                  <span>{sample[0].date}</span>
                  {sample.at(-1)!.date}
                </p>
                <p>
                  空仓等待 {run.waiting} 天 · 现金不足 {run.blocked} 天
                </p>
                {run.gaps > 0 && (
                  <p className="warn">持仓缺价 {run.gaps} 天，沿用上次估值，不触发交易，回撤可能低估。</p>
                )}
                <details>
                  <summary>成交、滚仓与胜率口径</summary>
                  <p>
                    信号日选价外 Put，期限 ±3 天，|Δ| ±0.05，价差 ≤20%，先匹配期限再匹配 Delta。次交易日按 Bid
                    开仓，逐日按 Ask 估算平仓权益。无可用合约则等待。
                  </p>
                  <p>
                    达到单腿权利金止盈比例，次日按 Ask
                    买回。价内且进入滚仓窗口时，次日平旧开远期，同目标参数，每轮最多滚一次。无有效新腿则继续持有。到期按内在价值结算。
                  </p>
                  <p>
                    滚仓合并计胜负，扣费后大于零算赢。期末未平仓仅计权益。回撤按权益相对历史峰值计算。忽略提前指派、税、额外滑点、现金利息和接货后损益。
                  </p>
                </details>
              </section>
              <section className="card ledger">
                <div className="between">
                  <h2>逐轮明细</h2>
                  <div className="switch">
                    {['最近', '亏损优先', '仅滚仓'].map((v) => (
                      <button key={v} className={v === view ? 'chosen' : ''} onClick={() => setView(v)}>
                        {v}
                      </button>
                    ))}
                  </div>
                </div>
                {!visible.length && <p>没有匹配的完整轮次</p>}
                {visible.map((c) => (
                  <details key={c.legs[0].start}>
                    <summary>
                      {c.legs[0].start} → {c.legs.at(-1)!.end} {c.legs.length > 1 ? '· 滚仓' : ''}{' '}
                      <b className={tone(c.pnl)}>{result(c.pnl)}</b>
                    </summary>
                    {c.legs.map((l) => (
                      <p key={l.start}>
                        {l.start} 卖 {l.expiry} {l.strike} P · 信号 Δ {l.delta.toFixed(3)} · Bid {l.bid} →{' '}
                        {l.end} {l.reason} {l.exit.toFixed(2)} · 净额 {result(l.pnl)}
                      </p>
                    ))}
                  </details>
                ))}
              </section>
            </div>
          </div>
        </>
      )}
      <p>
        数据来自{' '}
        <a href="https://github.com/anahatsingh-ui/options-dataset-hist">Philipp D. Dubach 历史期权链镜像</a>{' '}
        · {range.min} 至 {range.max} · 样本内比较，历史表现不代表未来。
      </p>
    </>
  )
}
