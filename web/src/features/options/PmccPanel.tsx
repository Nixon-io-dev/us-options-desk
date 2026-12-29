import { Column, Help } from './Explain'
import { LeapsStudy } from './LeapsStudy'
import { useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { capital, axes, periods, prepare, pmcc, sweep, type FarChain, type Config } from './pmcc'
import { benchmark, type Books } from './compare'
import { simulate } from './income'
import { spread, type Snapshot, type Put } from './engine'
import { annual, type Prices } from './replay'
import { money, pct, rate } from './format'

type Period = 'full' | 'train' | 'test'
const fields = Object.keys(axes) as (keyof Config)[]
const labels = ['长腿天数', '长腿 Δ', '短腿天数', '短腿 Δ', '短腿止盈', '价内滚仓']
const name = (k: keyof Config, v: number) =>
  k === 'delta' || k === 'target' ? (v / 100).toFixed(2) : v ? v + (k === 'take' ? '%' : ' 天') : '关闭'
const fmt = (v: number) => money(v, 2)
const tone = (v: number) => (v > 0 ? 'green' : v < 0 ? 'red' : '')
const describe = (c: Config) => fields.map((k) => name(k, c[k])).join(' / ')

export function PmccPanel({
  leaps,
  books,
  prices,
  snapshot,
  monitor,
}: {
  leaps: boolean
  books: Books
  prices: Prices
  snapshot: Snapshot
  monitor: ReactNode
}) {
  const [symbol, setSymbol] = useState('SPY')
  const [far, load] = useState<Record<string, FarChain>>({})
  const [error, fail] = useState('')
  useEffect(() => {
    let stop = false
    async function fetchChain(t: string) {
      const el = document.getElementById('long-' + t)
      const value = el
        ? JSON.parse(el.textContent!)
        : await fetch('./long-' + t.toLowerCase() + '.json').then((r) => r.json())
      if (!stop) load((old) => ({ ...old, [t]: value }))
    }
    for (const t of ['SPY', 'QQQ'])
      void fetchChain(t).catch(() => {
        if (!stop) fail('远期文件缺失，请运行 make options-history。')
      })
    return () => {
      stop = true
    }
  }, [])
  const days = books[symbol],
    chain = far[symbol]
  const prepared = useMemo(
    () =>
      days && chain && days.length === chain.dates.length && days.every((d, i) => d.date === chain.dates[i])
        ? prepare(days, chain)
        : null,
    [days, chain],
  )
  return (
    <>
      <div className="title between">
        <div>
          <h1>{leaps ? 'LEAPS · 只买远期 Call' : 'PMCC · 长短 Call 对比'}</h1>
          <p>本金 $20,000 · {leaps ? '一张 Call，余款买 BOXX' : '一组对角价差'} · 每张单边 $0.65 · 不融资</p>
        </div>
        <div className="switch">
          {['SPY', 'QQQ'].map((t) => (
            <button key={t} className={symbol === t ? 'chosen' : ''} onClick={() => setSymbol(t)}>
              {t}
            </button>
          ))}
        </div>
      </div>
      {error && <p className="warn">{error}</p>}
      {days && chain && prices['2023-01-03'] ? (
        prepared ? (
          leaps ? (
            <LeapsStudy key={symbol} data={prepared} symbol={symbol} prices={prices} />
          ) : (
            <Study
              key={symbol}
              data={prepared}
              symbol={symbol}
              prices={prices}
              snapshot={snapshot}
              monitor={monitor}
            />
          )
        ) : (
          <p>历史日期不匹配，请重新构建。</p>
        )
      ) : (
        <p>读取远期报价并核对交易日…</p>
      )}
    </>
  )
}

function Study({
  data,
  symbol,
  prices,
  snapshot,
  monitor,
}: {
  data: ReturnType<typeof prepare>
  symbol: string
  prices: Prices
  snapshot: Snapshot
  monitor: ReactNode
}) {
  const rows = useMemo(() => sweep(data), [data])
  const [c, select] = useState(rows[0].config)
  const [period, show] = useState<Period>('test')
  const [order, sort] = useState('前段收益回撤比')
  const [expanded, more] = useState(false)
  const { split, end } = periods(data)
  const a = period === 'test' ? split : 0,
    b = period === 'train' ? split - 1 : end
  const days = data.days.slice(a, b + 1),
    last = days.at(-1)!
  const test = period === 'test'
  const r = pmcc(data, c, a, b, undefined, true)
  const hold = benchmark(days, prices, symbol, capital)!
  const box = benchmark(days, prices, 'BOXX', capital)
  const combined = box ? pmcc(data, c, a, b, prices) : null
  const sorted = rows.filter((row) => row[period].reliable && Number.isFinite(row.score))
  const value = (row: (typeof rows)[number]) =>
    order === '年化'
      ? row[period].cagr
      : order === '低回撤'
        ? -row[period].dd
        : order === '短腿净损益'
          ? row[period].shortPnl
          : row.score
  sorted.sort((l, h) => value(h) - value(l))
  const config = rows.find((x) => fields.every((k) => x.config[k] === c[k]))!
  const comparisons: { label: string; pnl: number; cagr: number | null; dd: number; note: string }[] = []
  for (const [label, v] of [
    ['PMCC', r],
    ['PMCC + BOXX', combined],
  ] as const) {
    if (v)
      comparisons.push({
        label,
        pnl: v.pnl,
        cagr: v.cagr,
        dd: v.dd,
        note: v.reliable ? v.exposure + ' 天持仓' : '缺价过多',
      })
  }
  for (const id of ['wheel', 'covered'] as const) {
    const v = simulate(days, id, '30/20', capital, 0.65)
    comparisons.push({
      label: id === 'wheel' ? 'Wheel' : '备兑 Call',
      pnl: v.pnl,
      cagr: v.exposure ? v.annual : null,
      dd: v.dd,
      note: v.exposure ? v.rounds.length + ' 轮 · ' + v.blocked + ' 天受限' : '未开仓',
    })
  }
  comparisons.push({
    label: '直接持有 ' + symbol,
    pnl: hold.pnl,
    cagr: hold.cagr,
    dd: hold.drawdown,
    note: '分红再投',
  })
  if (box) {
    comparisons.push({ label: '持有 BOXX', pnl: box.pnl, cagr: box.cagr, dd: box.drawdown, note: '分红再投' })
    let peak = 1,
      dd = 0,
      v = 1
    for (const day of days) {
      v =
        (prices[day.date][symbol] / prices[days[0].date][symbol] +
          prices[day.date].BOXX / prices[days[0].date].BOXX) /
        2
      peak = Math.max(peak, v)
      dd = Math.max(dd, 100 * (1 - v / peak))
    }
    comparisons.push({
      label: symbol + ' / BOXX 各半',
      pnl: (v - 1) * capital,
      cagr: annual(days[0].date, last.date, v),
      dd,
      note: '初始各 1 万',
    })
  }
  const top = Math.max(0, ...r.curve),
    bottom = Math.min(0, ...r.curve)
  const y = (x: number) => 8 + (118 * (top - x)) / (top - bottom || 1)
  return (
    <div className="pmcc">
      <div className="between presets">
        <div className="switch">
          {(
            [
              ['train', '2019–22 选参'],
              ['test', '2023–25 复验'],
              ['full', '全期连续'],
            ] as const
          ).map(([k, v]) => (
            <button key={k} className={period === k ? 'chosen' : ''} onClick={() => show(k)}>
              {v}
            </button>
          ))}
        </div>
        <p>
          {days[0].date} 至 {last.date} · 每段从现金独立起跑 · {test ? '可比较 BOXX' : 'BOXX 无全段数据'}
        </p>
      </div>
      <div className="card controls">
        {fields.map((k, i) => (
          <label key={k}>
            {labels[i]}
            <select value={c[k]} onChange={(e) => select({ ...c, [k]: +e.target.value })}>
              {axes[k].map((v) => (
                <option key={v} value={v}>
                  {name(k, v)}
                </option>
              ))}
            </select>
          </label>
        ))}
        <button className="primary" onClick={() => select(rows[0].config)}>
          前段首选
        </button>
        <button className="outline" onClick={() => document.getElementById('far-chain')?.scrollIntoView()}>
          查双腿报价 ↓
        </button>
      </div>
      {(!r.reliable || !Number.isFinite(config.score)) && (
        <p className="warn">这组未进入本段榜单。缺价或样本不足，收益与回撤仅供排查。</p>
      )}
      <div className="stats card">
        <div>
          <label>年化收益</label>
          <strong className={tone(r.pnl)}>{pct(r.cagr)}</strong>
          <p>净额 {fmt(r.pnl)}</p>
        </div>
        <div>
          <label>最大回撤</label>
          <strong className="red">{pct(r.dd)}</strong>
          <p>{r.trough}</p>
        </div>
        <div>
          <label>长腿净损益</label>
          <strong className={tone(r.longPnl)}>{fmt(r.longPnl)}</strong>
          <p>
            {r.wins} 胜 / {r.cycles} 轮 · {rate(r.rate)}
          </p>
        </div>
        <div>
          <label>短腿净损益</label>
          <strong className={tone(r.shortPnl)}>{fmt(r.shortPnl)}</strong>
          <p>
            卖 {r.shorts} 次 · 止盈信号 {r.takes} 次 · 滚 {r.rolls} 次
          </p>
        </div>
      </div>
      <div className="duel">
        <section className="card">
          <div className="between">
            <h2>同本金比较</h2>
            <p>年化按账户总权益计算</p>
          </div>
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  {['方式', '净损益', '累计', '年化', '最大回撤', '说明'].map((t) => (
                    <Column key={t}>{t}</Column>
                  ))}
                </tr>
              </thead>
              <tbody>
                {comparisons.map((x) => (
                  <tr key={x.label} className={x.label === 'PMCC' ? 'picked' : ''}>
                    <td>{x.label}</td>
                    <td>{money(x.pnl)}</td>
                    <td>{pct(x.pnl / 200)}</td>
                    <td>
                      <b>{rate(x.cagr)}</b>
                    </td>
                    <td>{x.cagr == null ? '—' : pct(x.dd)}</td>
                    <td>{x.note}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p>
            Wheel 与备兑按 30 天、|Δ| 0.20、100 股、持有至到期。无力开仓时现金不计息。直接持有允许碎股。
            {combined && '组合中闲钱 BOXX 贡献 ' + fmt(combined.interest) + '。'}
          </p>
        </section>
        <section className="card">
          <div className="between">
            <h2>
              <Help label="PMCC 累计损益" />
            </h2>
            <p>含期末双腿平仓估值</p>
          </div>
          <p className="between">
            <span>{money(top)}</span>
            <b>{fmt(r.pnl)}</b>
          </p>
          <svg viewBox="0 0 520 135" width="100%" role="img" aria-label="PMCC 累计损益">
            <line x1="0" x2="520" y1={y(0)} y2={y(0)} stroke="var(--border-strong)" strokeDasharray="4 4" />
            <polyline
              points={r.curve.map((v, i) => (i * 520) / (days.length - 1) + ',' + y(v)).join(' ')}
              fill="none"
              stroke="var(--accent)"
              strokeWidth="2"
            />
          </svg>
          <p>
            {money(bottom)} · 费用 {fmt(r.fees)} · 缺价 {r.gaps} 天 · 资金不足 {r.blocked} 天
          </p>
          <p>
            {r.exposure} 天持有长腿，其中 {r.paired} 天同时卖 Call。
            {r.cycles < 5 && '完整轮次少于 5，胜率样本有限。'}
          </p>
        </section>
      </div>
      <section className="card pm-list">
        <div className="between">
          <h2>
            {symbol} · {rows.length} 组参数
          </h2>
          <select aria-label="PMCC 排序" value={order} onChange={(e) => sort(e.target.value)}>
            {['前段收益回撤比', '年化', '低回撤', '短腿净损益'].map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </div>
        <p>
          默认按前段年化 ÷ 最大回撤排序，点击行应用。{sorted.length} 组满足样本和报价条件，其中{' '}
          {sorted.filter((x) => x[period].cagr > hold.cagr!).length} 组在所选区间跑赢直接持有。
        </p>
        <div className="scroll ladder" key={order + period}>
          <table>
            <thead>
              <tr>
                {[
                  '长腿 / Δ',
                  '短腿 / Δ',
                  '止盈',
                  '价内滚仓',
                  '前段年化',
                  '复验年化',
                  '本段回撤',
                  '本段短腿净额',
                  '胜 / 轮',
                  '缺价日',
                ].map((v) => (
                  <Column key={v}>{v}</Column>
                ))}
              </tr>
            </thead>
            <tbody>
              {sorted.slice(0, expanded ? undefined : 6).map((row) => {
                const x = row.config,
                  v = row[period]
                return (
                  <tr key={describe(x)} className={row === config ? 'picked' : ''} onClick={() => select(x)}>
                    <td>
                      <button>
                        {x.term} 天 / {x.delta / 100}
                      </button>
                    </td>
                    <td>
                      {x.short} 天 / {x.target / 100}
                    </td>
                    <td>{name('take', x.take)}</td>
                    <td>{name('roll', x.roll)}</td>
                    <td>{pct(row.train.cagr)}</td>
                    <td>{row.test.reliable ? pct(row.test.cagr) : '缺价过多'}</td>
                    <td>{pct(v.dd)}</td>
                    <td>{money(v.shortPnl)}</td>
                    <td>
                      {v.wins} / {v.cycles}
                    </td>
                    <td>{v.gaps}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        <button className="link" onClick={() => more(!expanded)}>
          {expanded ? '收起' : '展开合格参数'}
        </button>
      </section>
      <details className="card assumptions">
        <summary>长腿换仓敏感性 · 保持其余参数不变</summary>
        <p>只重跑当前区间。主榜固定剩余 60 天换出，此处不参与选参。</p>
        <div className="scroll">
          <table>
            <thead>
              <tr>
                {['剩余期限', '净收益', '年化', '回撤', '完整轮次', '缺价日'].map((x) => (
                  <Column key={x}>{x}</Column>
                ))}
              </tr>
            </thead>
            <tbody>
              {[30, 60, 90].map((n) => {
                const v = pmcc(data, c, a, b, undefined, false, n)
                return (
                  <tr key={n}>
                    <td>{n} 天</td>
                    <td>{fmt(v.pnl)}</td>
                    <td>{v.reliable ? pct(v.cagr) : '缺价过多'}</td>
                    <td>{pct(v.dd)}</td>
                    <td>{v.cycles}</td>
                    <td>{v.gaps}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </details>
      <details className="card assumptions">
        <summary>换个入场年份 · 每年用 $20,000 独立重跑</summary>
        <p>各年首个交易日从现金开始，年末按反向报价估值。2025 年截至 12 月 12 日，各行不可直接累乘。</p>
        <div className="scroll">
          <table>
            <thead>
              <tr>
                {['年份', 'PMCC 收益', '最大回撤', '长腿净额', '短腿净额', '直接持有', '缺价日'].map((v) => (
                  <Column key={v}>{v}</Column>
                ))}
              </tr>
            </thead>
            <tbody>
              {[2019, 2020, 2021, 2022, 2023, 2024, 2025].map((year) => {
                const first = data.days.findIndex((d) => d.date.startsWith(String(year)))
                const last = Math.min(
                  end,
                  data.days.findLastIndex((d) => d.date.startsWith(String(year))),
                )
                const x = pmcc(data, c, first, last)
                const ref = benchmark(data.days.slice(first, last + 1), prices, symbol, capital)
                return (
                  <tr key={year}>
                    <td>{year}</td>
                    <td>{x.reliable ? pct(x.pnl / 200) : '缺价过多'}</td>
                    <td>{pct(x.dd)}</td>
                    <td>{money(x.longPnl)}</td>
                    <td>{money(x.shortPnl)}</td>
                    <td>{rate(ref?.returnPct ?? null)}</td>
                    <td>{x.gaps}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </details>
      <details className="card assumptions">
        <summary>成交假设与复验限制</summary>
        <p>
          180 / 365 / 540 天长腿容差分别为 45 / 75 / 90 天，短腿 ±3 天，两腿 Δ ±0.05，先选期限最近再选 Delta
          最近。相对价差上限 10% / 20%。信号次日长腿按 Ask 买、短腿按 Bid
          卖，退出用反向报价。每组一张对一张。期末权益计入清仓成本。
        </p>
        <p>
          短腿止盈按本次权利金的回收比例触发，价内且剩余天数进入窗口则尝试滚至更远到期，均次日执行。止盈优先，可重复滚仓，允许净付出。到期价内按内在价值扣款并卖长腿，其他到期继续持长腿找下一张。长腿剩
          60 天以内退出组合，之后重新选腿。未模拟提前指派、盘后跳空、融资、税费和额外滑点。持有长 Call
          不收分红。
        </p>
        <p>
          以完整长腿周期净收益计胜负，前段至少 3 轮且持仓 ≥60%。缺价延续上次估值，前段或所选段缺价超过持仓日
          2% 时不入榜。复验只针对按前段选定的参数，按复验表现重新挑选会引入偏差。闲钱扣除短腿买回准备后按 BOXX
          次日复权收益计息，假设无摩擦变现。
        </p>
      </details>
      <details className="card assumptions">
        <summary>
          双腿流水 · {r.trades.length} 笔 · {r.long ? '期末有长腿' : '期末空仓'}
          {r.near ? '及短腿' : ''}
        </summary>
        <div className="ledger">
          {[...r.trades].reverse().map((t, i) => (
            <p key={i} className="between">
              <span>
                {t.date}　{t.reason}　{t.expiry} {t.strike} C{' '}
                {t.delta != null ? '· Δ ' + t.delta.toFixed(3) : ''}
              </span>
              <b className={tone(t.amount)}>{fmt(t.amount)}</b>
            </p>
          ))}
        </div>
      </details>
      <div id="far-chain">
        {monitor}
        <Quotes symbol={symbol} c={c} snapshot={snapshot} />
      </div>
    </div>
  )
}

function Quotes({ symbol, c, snapshot }: { symbol: string; c: Config; snapshot: Snapshot }) {
  function matches(book: Put[] | undefined, term: number, target: number, tolerance: number, max: number) {
    return (book ?? [])
      .filter(
        (q) =>
          q.symbol === symbol &&
          q.delta != null &&
          Math.abs(q.dte - term) <= tolerance &&
          Math.abs(q.delta * 100 - target) <= 5 &&
          spread(q) <= max,
      )
      .sort(
        (x, y) =>
          Math.abs(x.dte - term) - Math.abs(y.dte - term) ||
          Math.abs(x.delta! * 100 - target) - Math.abs(y.delta! * 100 - target) ||
          x.strike - y.strike,
      )
  }
  const longs = matches(
    snapshot.farCalls,
    c.term,
    c.delta,
    c.term === 180 ? 45 : c.term === 365 ? 75 : 90,
    10,
  )
  const shorts = matches(snapshot.calls, c.short, c.target, 3, 20)
  const long = longs[0],
    short = shorts[0]
  const debit = long && short ? (long.ask - short.bid) * 100 + 1.3 : 0
  return (
    <section className="card pm-list">
      <div className="between">
        <h2>{symbol} · 双腿指示报价</h2>
        <p>
          {snapshot.day} · 参考价 {fmt(snapshot.prices[symbol])} · 首行配对
        </p>
      </div>
      {long && short ? (
        <p className={debit > capital ? 'warn' : ''}>
          买 {long.expiry} {long.strike} C / 卖 {short.expiry} {short.strike} C，单组净付 {fmt(debit)}，占本金{' '}
          {pct((100 * debit) / capital, 1)}。{debit > capital ? '现金不足。' : ''}
          两腿时间可能不同步，提前指派可能需要额外交割资金。
        </p>
      ) : (
        <p>快照缺少符合参数的{!long ? '远期实值' : '近期价外'} Call，不用其他合约替代。</p>
      )}
      {[longs, shorts].map((list, i) => (
        <details key={i} open>
          <summary>
            {i ? '短腿 · 卖 Bid' : '长腿 · 买 Ask'} · {list.length} 档
          </summary>
          <div className="scroll ladder">
            <table>
              <thead>
                <tr>
                  {['到期', '天数', '行权价', 'Bid', 'Ask', 'Δ', '价差', '美东'].map((v) => (
                    <Column key={v}>{v}</Column>
                  ))}
                </tr>
              </thead>
              <tbody>
                {list.map((q) => (
                  <tr key={q.code}>
                    <td>{q.expiry}</td>
                    <td>{q.dte}</td>
                    <td>{q.strike}</td>
                    <td>{q.bid}</td>
                    <td>{q.ask}</td>
                    <td>{q.delta?.toFixed(3)}</td>
                    <td>{pct(spread(q), 1)}</td>
                    <td>{q.time}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      ))}
    </section>
  )
}
