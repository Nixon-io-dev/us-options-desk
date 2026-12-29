import { Column, Help } from './Explain'
import { useMemo, useState } from 'react'
import { ids, methods, simulate, holding, type Method } from './income'
import { deltas, terms, type Prices } from './replay'
import { money, pct, rate } from './format'
import { benchmark } from './compare'
import type { Books } from './compare'
import { spread, type Snapshot } from './engine'

const tone = (n: number) => (n < 0 ? 'red' : n > 0 ? 'green' : '')
const usd = (n: number) => money(n, 2)

export function Income({
  books,
  cash,
  prices,
  snapshot,
  monitor,
}: {
  monitor: React.ReactNode
  books: Books
  cash: number
  prices: Prices
  snapshot: Snapshot
}) {
  const [symbol, select] = useState('IWM')
  const [method, choose] = useState<Method>('covered')
  const [capital, budget] = useState(cash)
  const [term, maturity] = useState(30)
  const [delta, target] = useState(20)
  const [start, from] = useState('2019-01-02')
  const [end, to] = useState('2025-12-12')
  const [fee, charge] = useState(0.65)
  const [losses, sort] = useState(false)
  const days = useMemo(
    () => books[symbol]?.filter((d) => d.date >= start && d.date <= end) ?? [],
    [books, symbol, start, end],
  )
  const [park, invest] = useState(false)
  const box = benchmark(days, prices, 'BOXX', capital)
  const useBox = park && !!box
  const hold = holding(days, capital)
  const runs = useMemo(
    () => ids.map((id) => simulate(days, id, term + '/' + delta, capital, fee, useBox ? prices : undefined)),
    [days, term, delta, capital, fee, useBox, prices],
  )
  const r = runs.find((row) => row.id === method)!
  const range = { min: '2019-01-02', max: '2025-12-12' }
  const valid = days.length >= 2 && start >= range.min && end <= range.max && capital > 0
  const rows = losses ? [...r.rounds].sort((a, b) => a.pnl - b.pnl) : [...r.rounds].reverse()
  const peak = Math.max(0, ...r.curve),
    low = Math.min(0, ...r.curve)
  const y = (v: number) => 8 + (124 * (peak - v)) / (peak - low || 1)
  const spot = snapshot.prices[symbol]
  return (
    <>
      <div className="title between">
        <div>
          <h1>收租策略对比</h1>
          <p>
            同一笔本金 · 每次一组 · 到期结算 · 含股票分红，{useBox ? '闲钱计 BOXX 收益' : '闲置资金不计息'}
          </p>
        </div>
        <div className="switch">
          {['SPY', 'QQQ', 'IWM'].map((t) => (
            <button key={t} className={t === symbol ? 'chosen' : ''} onClick={() => select(t)}>
              {t}
            </button>
          ))}
        </div>
      </div>
      <div className="controls card income-controls">
        <label>
          起始日期
          <input type="date" {...range} value={start} onChange={(e) => from(e.target.value)} />
        </label>
        <label>
          截止日期
          <input type="date" {...range} value={end} onChange={(e) => to(e.target.value)} />
        </label>
        <label>
          目标期限
          <select value={term} onChange={(e) => maturity(+e.target.value)}>
            {terms.map((t) => (
              <option key={t} value={t}>
                {t} 天
              </option>
            ))}
          </select>
        </label>
        <label>
          目标 |Delta|
          <select value={delta} onChange={(e) => target(+e.target.value)}>
            {deltas.map((t) => (
              <option key={t} value={t}>
                {(t / 100).toFixed(2)}
              </option>
            ))}
          </select>
        </label>
        <label>
          模拟本金 $
          <input
            type="number"
            min="1"
            value={capital || ''}
            onChange={(e) => budget(Math.max(0, +e.target.value))}
          />
        </label>
        <label>
          单边每张费 $
          <input
            type="number"
            min="0"
            step=".01"
            value={fee}
            onChange={(e) => charge(Math.max(0, +e.target.value))}
          />
        </label>
        <button
          className="outline"
          onClick={() => {
            from('2022-12-28')
            to(range.max)
            invest(false)
          }}
        >
          BOXX 同期
        </button>
        <button
          className="outline"
          onClick={() => {
            from(range.min)
            to(range.max)
            invest(false)
          }}
        >
          全部年份
        </button>
      </div>
      {!books[symbol] ? (
        <p>加载 {symbol} 历史链…</p>
      ) : !days.some((d) => d.calls) ? (
        <p>请运行 make options-history 更新至双向期权链。</p>
      ) : !valid ? (
        <p>
          请填写正数本金，并在 {range.min} 至 {range.max} 之间选择至少两个交易日。
        </p>
      ) : (
        <>
          {box && (
            <div className="between carry">
              <div className="switch">
                <button className={!useBox ? 'chosen' : ''} onClick={() => invest(false)}>
                  闲钱不计息
                </button>
                <button className={useBox ? 'chosen' : ''} onClick={() => invest(true)}>
                  闲钱买 BOXX
                </button>
              </div>
              <p>每日扣除持股和履约预留后计收益，假设无摩擦变现。收益影响下次开仓，不计入单轮胜负。</p>
            </div>
          )}
          <div className="research-grid income-grid">
            <section className="card">
              <div className="between">
                <h2>{symbol} · 七种策略</h2>
                <p>{days.length} 个交易日 · 点击行看账单</p>
              </div>
              <div className="scroll">
                <table>
                  <thead>
                    <tr>
                      {['策略', '轮次', '胜率', '净损益', '年化', '最大回撤', '资金不足日'].map((t) => (
                        <Column key={t}>{t}</Column>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {runs.map((a) => (
                      <tr key={a.id} onClick={() => choose(a.id)} className={method === a.id ? 'picked' : ''}>
                        <td>
                          <button>{methods[a.id][0]}</button>
                        </td>
                        <td>{a.rounds.length}</td>
                        <td>{rate(a.rate)}</td>
                        <td className={tone(a.pnl)}>{a.exposure || useBox ? money(a.pnl) : '—'}</td>
                        <td>{a.exposure || useBox ? rate(a.annual) : '—'}</td>
                        <td>{a.exposure || useBox ? pct(a.dd) : '—'}</td>
                        <td>{a.blocked}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p>
                {hold
                  ? '对照 · 起点持有 100 股至结束，含现金分红，年化 ' +
                    rate(hold.cagr) +
                    '，回撤 ' +
                    pct(hold.dd) +
                    '，余款不计息。'
                  : '起点资金不足以持有 100 股，未计算持股对照。'}
              </p>
              <p>
                完整轮次净盈利才算赢。Wheel 从卖 Put 到被接走或 Put 作废算一轮，持股期间的多次 Call
                不单独计胜。各策略轮次长度不同。
              </p>
              <p>
                {box
                  ? '同期全额持有 BOXX 年化 ' + rate(box.cagr) + '，最大回撤 ' + pct(box.drawdown) + '。'
                  : 'BOXX 从 2022-12-28 起有数据，可切换同期比较。'}
              </p>
            </section>
            <section className="card">
              <div className="between">
                <h2>
                  <Help label="累计损益">{methods[method][0]}</Help>
                </h2>
                <strong className={tone(r.pnl)}>{usd(r.pnl)}</strong>
              </div>
              <p>{methods[method][1]}</p>
              <svg viewBox="0 0 520 145" width="100%" role="img" aria-label="累计净损益">
                <line
                  x1="0"
                  x2="520"
                  y1={y(0)}
                  y2={y(0)}
                  stroke="var(--border-strong)"
                  strokeDasharray="4 4"
                />
                <polyline
                  fill="none"
                  stroke="var(--accent)"
                  strokeWidth="2"
                  points={r.curve.map((v, i) => (i * 520) / (days.length - 1) + ',' + y(v)).join(' ')}
                />
              </svg>
              <p className="between">
                <span>最低 {money(low)}</span>
                <span>最高 {money(peak)}</span>
              </p>
              <p>
                净权利金 {usd(r.premium)} · 分红 {usd(r.dividend)} · 费用 {usd(r.fees)}
                {useBox && ' · BOXX ' + usd(r.interest)}
                <br />
                持仓 {r.exposure} 天 · 缺价 {r.gaps} 天 · 等待 {r.waiting} 天{' '}
                {method === 'wheel' && ' · 接货 ' + r.assigned + ' 次'}
              </p>
              {r.rounds.length < 30 && <p className="warn">完整轮次不足 30，胜率参考有限。</p>}
              {spot && spot * 100 > capital && (
                <p className="warn">
                  {snapshot.day} 买入 100 股 {symbol} 需 {money(spot * 100)}
                  ，超出模拟本金。历史可开仓不代表现在也能。
                </p>
              )}
            </section>
          </div>
          <details className="card assumptions">
            <summary>信号、到期与缺价处理</summary>
            <p>
              信号日选价外合约，期限 ±3 天、|Delta| ±0.05、相对价差 ≤20%，优先匹配期限再匹配
              Delta。下一交易日按卖 Bid、买 Ask、股票收盘价建仓。领口和铁鹰要求同到期。保护翼固定 5
              美元宽，每侧须有净收入。组合按到期最大损失预留，未模拟券商保证金和提前指派的交割缺口。
            </p>
            <p>
              备兑和领口到期将股票与期权一起结清。Wheel 按行权价交收，未被行权的 Call
              到期继续持股。除息前已持股才计现金分红。逐日按反向报价扣退出费估值，缺腿沿用上次组合估值，可能低估回撤。期末未完成轮次计入净损益，不计胜率。未计税、额外滑点和股票交易费用。
            </p>
          </details>
          <details className="card assumptions">
            <summary>
              逐轮收支 · {methods[method][0]} · {r.rounds.length} 轮
            </summary>
            <button className="outline" onClick={() => sort(!losses)}>
              {losses ? '恢复时间顺序' : '亏损优先'}
            </button>
            <div className="ledger">
              {[
                ...(r.events.length
                  ? [{ start: '未结束', end: '按市价估值', pnl: null, events: r.events }]
                  : []),
                ...rows,
              ].map((row) => (
                <details key={row.start}>
                  <summary>
                    {row.start} → {row.end}{' '}
                    {row.pnl != null && <b className={tone(row.pnl)}>{usd(row.pnl)}</b>}
                  </summary>
                  {row.events.map((e, i) => (
                    <p className="between" key={i}>
                      <span>
                        {e.date}　{e.label}
                      </span>
                      <b>{usd(e.amount)}</b>
                    </p>
                  ))}
                </details>
              ))}
            </div>
          </details>
        </>
      )}
      <div className="calls">
        {monitor}
        <CallChain data={snapshot} cash={capital} fee={fee} />
      </div>
    </>
  )
}

function CallChain({ data, cash, fee }: { data: Snapshot; cash: number; fee: number }) {
  const [ticker, set] = useState('TLT')
  const [focus, highlight] = useState('')
  const shortList = useMemo(() => {
    const quotes = (data.calls ?? [])
      .filter(
        (q) =>
          data.prices[q.symbol] * 100 + fee <= cash &&
          q.dte >= 21 &&
          q.dte <= 60 &&
          q.delta != null &&
          q.delta >= 0.15 &&
          q.delta <= 0.3 &&
          spread(q) <= 12 &&
          q.bid * 100 > fee,
      )
      .sort((a, b) => spread(a) - spread(b))
    return quotes.filter((q, i) => quotes.findIndex((c) => c.symbol === q.symbol) === i)
  }, [data, cash, fee])
  const [date, expiry] = useState('')
  const [shares, hold] = useState(0)
  const [cost, basis] = useState('')
  const symbols = [...new Set(data.calls?.map((q) => q.symbol))]
  const symbol = symbols.includes(ticker) ? ticker : symbols[0]
  const spot = data.prices[symbol]
  const list =
    data.calls?.filter((q) => q.symbol === symbol).sort((a, b) => a.dte - b.dte || a.strike - b.strike) ?? []
  const dates = [...new Map(list.map((q) => [q.expiry, q.dte])).entries()]
  const active =
    (dates.some(([d]) => date === d) ? date : null) || list.find((q) => q.dte >= 21)?.expiry || dates[0]?.[0]
  const need = Math.max(0, 100 - shares) * spot
  const entry = (Math.min(100, shares) * (cost === '' ? spot : +cost) + need) / 100
  if (!symbol) return <p>当前快照无价外 Call，请刷新双向行情。</p>
  return (
    <section className="card call-sheet">
      <div className="between">
        <h2>备兑 Call · 单张试算</h2>
        <p>{data.day} 指示报价 · 与历史样本分开</p>
      </div>
      <p>按模拟本金新买 100 股 · 21–60 天 · Δ 0.15–0.30 · 价差 ≤12% · 各取最窄档，点击重置为新建仓</p>
      <div className="picks">
        {shortList.map((q) => (
          <button
            key={q.code}
            aria-pressed={focus === q.code}
            onClick={() => {
              set(q.symbol)
              expiry(q.expiry)
              highlight(q.code)
              hold(0)
              basis('')
            }}
          >
            <b>
              {q.symbol} · {q.expiry} · {q.strike} C
            </b>
            <span>
              买股 {usd(data.prices[q.symbol] * 100)} · 净收 {usd(q.bid * 100 - fee)} · 价差{' '}
              {pct(spread(q), 1)}
            </span>
          </button>
        ))}
      </div>
      {!shortList.length && <p>没有满足以上新建仓条件的合约，可按已有持股试算。</p>}
      <div className="controls">
        <label>
          标的
          <select
            value={symbol}
            onChange={(e) => {
              highlight('')
              set(e.target.value)
              expiry('')
              hold(0)
              basis('')
            }}
          >
            {symbols.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
        </label>
        <label>
          到期日
          <select
            value={active}
            onChange={(e) => {
              highlight('')
              expiry(e.target.value)
            }}
          >
            {dates.map(([d, n]) => (
              <option key={d} value={d}>
                {d} · {n} 天
              </option>
            ))}
          </select>
        </label>
        <label>
          可用股数
          <input
            type="number"
            min="0"
            value={shares || ''}
            placeholder="0"
            onChange={(e) => hold(Math.max(0, Math.floor(+e.target.value)))}
          />
        </label>
        <label>
          持股成本 $
          <input
            disabled={!shares}
            type="number"
            min="0"
            value={cost}
            placeholder={String(spot)}
            onChange={(e) => basis(+e.target.value >= 0 ? e.target.value : '')}
          />
        </label>
      </div>
      <p className={need + fee > cash ? 'warn' : ''}>
        参考价 {usd(spot)} · 现有股数可覆盖 {Math.floor(shares / 100)} 张 · 补足首张需 {usd(need)}
        {need + fee > cash ? '，现金不足' : ''} · 未填成本按参考价，收益按 100 股含单边费，不含未来分红。
      </p>
      <div className="scroll ladder">
        <table>
          <thead>
            <tr>
              {[
                '行权价',
                'Bid / Ask',
                '价差',
                'Δ',
                'IV',
                '净权利金',
                '保本价',
                '被行权总损益',
                '标的跌 10%',
                '美东报价',
              ].map((t) => (
                <Column key={t}>{t}</Column>
              ))}
            </tr>
          </thead>
          <tbody>
            {list
              .filter((q) => q.expiry === active)
              .map((q) => {
                const rent = q.bid * 100 - fee
                return (
                  <tr key={q.code} className={q.code === focus ? 'picked' : ''}>
                    <td>{q.strike}</td>
                    <td>
                      {q.bid} / {q.ask}
                    </td>
                    <td>{pct(spread(q), 1)}</td>
                    <td>{q.delta?.toFixed(3) ?? '—'}</td>
                    <td>{q.iv ? rate(q.iv * 100) : '—'}</td>
                    <td>{usd(rent)}</td>
                    <td>
                      {entry - rent / 100 > q.strike
                        ? '无法回本'
                        : entry - rent / 100 < 0
                          ? '无亏损区'
                          : usd(entry - rent / 100)}
                    </td>
                    <td>{usd((q.strike - entry) * 100 + rent)}</td>
                    <td className={tone((spot * 0.9 - entry) * 100 + rent)}>
                      {usd((spot * 0.9 - entry) * 100 + rent)}
                    </td>
                    <td>{q.time}</td>
                  </tr>
                )
              })}
          </tbody>
        </table>
      </div>
    </section>
  )
}
