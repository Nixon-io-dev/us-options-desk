import { Column, Help } from './Explain'
import { useMemo, useState } from 'react'
import { capital, periods, sweep } from './pmcc'
import { knobs, scan, compareLong, funding, type Chain, type Rule } from './leaps'
import { money, pct, rate } from './format'
import { benchmark } from './compare'
import type { Prices } from './replay'

const fields = Object.keys(knobs) as (keyof Rule)[]
const labels = ['目标到期', '目标 Δ', '净收益止盈', '剩余天数换出']
const option = (k: keyof Rule, v: number) =>
  k === 'delta' ? (v / 100).toFixed(2) : k === 'take' ? (v ? v + '%' : '不止盈') : v + ' 天'
const describe = (c: Rule) => fields.map((k) => option(k, c[k])).join(' / ')
const windows = { train: '2019–22 选参', test: '2023–25 复验', full: '全期连续' }
type Window = keyof typeof windows

export function LeapsStudy({ data, symbol, prices }: { data: Chain; symbol: string; prices: Prices }) {
  if (!data.far.signals.some((day) => day['730/70']))
    return <p className="warn">远期文件缺少两年期合约，请重新运行 make options-history。</p>
  if (
    data.days.some(
      ({ date }) =>
        date <= '2025-12-12' &&
        (!(prices[date]?.SPY > 0) ||
          !(prices[date]?.QQQ > 0) ||
          (date >= '2022-12-28' && !(prices[date]?.BOXX > 0))),
    )
  )
    return <p className="warn">基准行情不完整，无法对比。</p>
  return <Study data={data} prices={prices} symbol={symbol} />
}
function Study({ data, symbol, prices }: { data: Chain; symbol: string; prices: Prices }) {
  const [period, show] = useState<Window>('test')
  const [order, sort] = useState('前段收益回撤比')
  const [term, filter] = useState(0)
  const p = useMemo(() => funding(data, prices), [data, prices])
  const rows = useMemo(() => scan(data, p), [data, p])
  const baseline = useMemo(() => sweep(data)[0].config, [data])
  const [c, select] = useState(rows[0].config)
  const { split, end } = periods(data)
  const a = period === 'test' ? split : 0,
    b = period === 'train' ? split - 1 : end
  const days = data.days.slice(a, b + 1)
  const { paired, mirror, half } = compareLong(data, p, baseline, a, b)
  const chosen = rows.find((x) => fields.every((k) => x.config[k] === c[k]))!
  const r = chosen[period]
  const eligible = (x: typeof chosen) =>
    Number.isFinite(x.score) && x[period].reliable && x[period].exposure > 0
  const value = (x: typeof chosen) =>
    order === '年化' ? x[period].cagr : order === '低回撤' ? -x[period].dd : x.score
  const sorted = rows
    .filter((x) => eligible(x) && (!term || x.config.term === term))
    .sort((l, h) => value(h) - value(l))
  const comparisons: { name: string; pnl: number; cagr: number | null; dd: number }[] = []
  function add(name: string, v: { pnl: number; cagr: number | null; dd: number }) {
    comparisons.push({ name, pnl: v.pnl, cagr: v.cagr, dd: v.dd })
  }
  add(symbol + ' Call + BOXX', r)
  add('PMCC + BOXX', paired)
  if (mirror) add('同日同约去短腿', mirror)
  for (const ticker of ['SPY', 'QQQ', 'BOXX']) {
    const v = benchmark(days, p, ticker, capital)!
    add(ticker === 'BOXX' && period !== 'test' ? '现金转 BOXX' : '持有 ' + ticker, { ...v, dd: v.drawdown })
  }
  add('QQQ / BOXX 各半', half)
  const series = [
    { label: 'Call + BOXX', values: r.curve, color: 'var(--accent)' },
    { label: 'PMCC + BOXX', values: paired.curve.map((x) => capital + x), color: 'var(--o-navy)' },
    {
      label: symbol,
      values: days.map((d) => (capital * p[d.date][symbol]) / p[days[0].date][symbol]),
      color: 'var(--o-dim)',
    },
  ]
  const all = series.flatMap((s) => s.values),
    lo = Math.min(...all),
    hi = Math.max(...all)
  const y = (x: number) => 8 + (145 * (hi - x)) / (hi - lo || 1)
  const diff = mirror ? mirror.pnl - paired.pnl : 0
  return (
    <div className="pmcc leaps">
      <div className="between presets">
        <div className="switch">
          {(Object.keys(windows) as Window[]).map((k) => (
            <button key={k} className={period === k ? 'chosen' : ''} onClick={() => show(k)}>
              {windows[k]}
            </button>
          ))}
        </div>
        <p>
          {days[0].date} 至 {days.at(-1)!.date} · 独立起跑{period !== 'test' && ' · 2022-12-28 前闲钱零收益'}
        </p>
      </div>
      <div className="card controls">
        {fields.map((k, i) => (
          <label key={k}>
            {labels[i]}
            <select value={c[k]} onChange={(e) => select({ ...c, [k]: +e.target.value })}>
              {knobs[k].map((v) => (
                <option key={v} value={v}>
                  {option(k, v)}
                </option>
              ))}
            </select>
          </label>
        ))}
        <button
          className="primary"
          onClick={() => {
            select(rows[0].config)
            filter(0)
          }}
        >
          恢复前段首选
        </button>
        <button className="outline" onClick={() => document.getElementById('long-trades')?.scrollIntoView()}>
          看换仓记录 ↓
        </button>
      </div>
      {!eligible(chosen) && (
        <p className="warn">
          此组未入榜，样本或报价不足。持仓 {r.exposure} 天，缺价 {r.gaps} 天，沿用旧价可能低估回撤。
        </p>
      )}
      <div className="stats card">
        <div>
          <label>账户年化</label>
          <strong>{pct(r.cagr)}</strong>
          <p>期末 {money(capital + r.pnl, 2)}</p>
        </div>
        <div>
          <label>最大回撤</label>
          <strong className="red">{pct(r.dd)}</strong>
          <p>谷底 {r.trough}</p>
        </div>
        <div>
          <label>Call 净损益</label>
          <strong>{money(r.pnl - r.interest, 2)}</strong>
          <p>
            {r.wins} 胜 / {r.cycles} 轮 · {r.open ? '期末持仓' : '期末空仓'}
          </p>
        </div>
        <div>
          <label>BOXX 贡献</label>
          <strong>{money(r.interest, 2)}</strong>
          <p>合计损益 {money(r.pnl, 2)}</p>
        </div>
      </div>
      <div className="duel">
        <section className="card">
          <div className="between">
            <h2>同本金对照</h2>
            <p>各半为初始各 $10,000，不再平衡</p>
          </div>
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  {['方式', '净损益', '年化', '最大回撤'].map((t) => (
                    <Column key={t}>{t}</Column>
                  ))}
                </tr>
              </thead>
              <tbody>
                {comparisons.map((x, i) => (
                  <tr key={x.name} className={i === 0 ? 'picked' : ''}>
                    <td>{x.name}</td>
                    <td>{money(x.pnl)}</td>
                    <td>
                      <b>{rate(x.cagr)}</b>
                    </td>
                    <td>{pct(x.dd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p>
            固定 PMCC 长腿的合约和进出日期，仅去掉短腿并重算闲钱收益，
            {mirror
              ? '期末' + (diff >= 0 ? '多' : '少') + money(Math.abs(diff), 2) + '。'
              : '资金不足，无法复制。'}
            独立选参的 Call 另行换仓。
          </p>
        </section>
        <section className="card">
          <div className="between">
            <h2>
              <Help label="账户权益" />
            </h2>
            <p>
              {money(lo)} 至 {money(hi)}
            </p>
          </div>
          <svg viewBox="0 0 520 165" width="100%" role="img" aria-label="账户权益对照">
            <line
              x1="0"
              x2="520"
              y1={y(capital)}
              y2={y(capital)}
              stroke="var(--o-dim)"
              strokeDasharray="4 4"
            />
            {series
              .slice()
              .reverse()
              .map((s, i) => (
                <polyline
                  key={s.label}
                  fill="none"
                  stroke={s.color}
                  strokeWidth={i === 2 ? 2.5 : 1.6}
                  strokeDasharray={i === 1 ? '5 3' : undefined}
                  points={s.values.map((v, j) => (j * 520) / (days.length - 1) + ',' + y(v)).join(' ')}
                />
              ))}
          </svg>
          <div className="between">
            {series.map((s, i) => (
              <span key={s.label}>
                <b style={{ color: s.color }}>{i === 1 ? '┅ ' : '━ '}</b>
                {s.label}
              </span>
            ))}
          </div>
          <p>
            持仓 {r.exposure} 天 · 缺价 {r.gaps} 天 · 超预算跳过 {r.blocked} 天。
            {r.cycles < 5 && '平仓不足 5 轮，样本有限。'}
          </p>
          <p>
            PMCC 固定前段首选，长 {baseline.term} 天 Δ {baseline.delta / 100}，短 {baseline.short} 天 Δ{' '}
            {baseline.target / 100}，止盈 {baseline.take}%，价内剩 {baseline.roll} 天滚仓。
          </p>
        </section>
      </div>
      <section className="card pm-list">
        <div className="between">
          <h2>
            {symbol} · {rows.length} 组参数
          </h2>
          <select aria-label="期限筛选" value={term} onChange={(e) => filter(+e.target.value)}>
            <option value={0}>全部期限</option>
            {knobs.term.map((n) => (
              <option key={n} value={n}>
                {n} 天
              </option>
            ))}
          </select>
          <select aria-label="LEAPS 排序" value={order} onChange={(e) => sort(e.target.value)}>
            {['前段收益回撤比', '年化', '低回撤'].map((x) => (
              <option key={x}>{x}</option>
            ))}
          </select>
        </div>
        <p>
          显示 {sorted.length} 组 · 前段首选 {describe(rows[0].config)}
          。点击行套用，按复验表现挑参数属于事后筛选。
        </p>
        <div className="scroll ladder">
          <table>
            <thead>
              <tr>
                {[
                  '目标天数',
                  'Δ',
                  '止盈',
                  '换出',
                  '前段年化',
                  '前段回撤',
                  '本段年化',
                  '本段回撤',
                  '净损益',
                  '缺价天数',
                ].map((t) => (
                  <Column key={t}>{t}</Column>
                ))}
              </tr>
            </thead>
            <tbody>
              {sorted.map((x) => (
                <tr
                  key={describe(x.config)}
                  className={chosen === x ? 'picked' : ''}
                  onClick={() => select(x.config)}
                >
                  <td>
                    <button className="link" aria-label={'套用 ' + describe(x.config)}>
                      {x.config.term}
                    </button>
                  </td>
                  {fields.slice(1).map((k) => (
                    <td key={k}>{option(k, x.config[k])}</td>
                  ))}
                  <td>{pct(x.train.cagr)}</td>
                  <td>{pct(x.train.dd)}</td>
                  <td>
                    <b>{pct(x[period].cagr)}</b>
                  </td>
                  <td>{pct(x[period].dd)}</td>
                  <td>{money(x[period].pnl)}</td>
                  <td>{x[period].gaps}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      <section id="long-trades" className="card pm-list">
        <h2>{symbol} · 换仓记录</h2>
        <p>信号日 Δ · 成交日现金流含费用 · 期末按卖出估值</p>
        <div className="scroll ladder">
          <table>
            <thead>
              <tr>
                {['日期', '操作', '到期', '行权价', 'Δ', '净现金流'].map((x) => (
                  <Column key={x}>{x}</Column>
                ))}
              </tr>
            </thead>
            <tbody>
              {r.trades.map((t) => (
                <tr key={t.date}>
                  <td>{t.date}</td>
                  <td>{t.action}</td>
                  <td>{t.expiry}</td>
                  <td>{money(t.strike, 2)}</td>
                  <td>{t.delta?.toFixed(3) ?? '—'}</td>
                  <td>{money(t.amount, 2)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      <details className="card assumptions">
        <summary>选参、成交与风险口径</summary>
        <p>
          前段完成至少两轮，持仓 ≥60%，回撤大于零，按年化除以最大回撤排名。前段或本段缺价超过持仓日 2%
          不入榜。180 天为短期限对照。四档天数分别允许偏差 45、75、90、90 天，实值 Call 的 Δ 容差 0.05，价差
          ≤10%，优先期限再看 Δ。
        </p>
        <p>
          次日 Ask 买入，Bid
          扣费估值，净盈利达到投入的目标比例后下一有报价日卖出。剩余天数达标当日卖，最早下一交易日重开。缺价沿用旧估值，到期按内在价值结算。每轮胜负只计期权。单张权利金可能全部损失。
        </p>
        <p>
          ETF 按复权价格、可买碎股。PMCC 预留短腿买回成本，其他闲钱按 BOXX 日收益计入。忽略税、ETF
          摩擦、提前指派与额外滑点。日终回撤不含盘中波动。
        </p>
      </details>
    </div>
  )
}
