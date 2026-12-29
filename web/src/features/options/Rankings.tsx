import { Column } from './Explain'
import { useMemo, useState } from 'react'
import { benchmark, inception, rank, type Books } from './compare'
import { replay, type Day, type Prices, type Settings } from './replay'
import { money, pct, rate } from './format'

type Row = ReturnType<typeof rank>[number]
function strategy(r: Row) {
  const { term, delta, take, roll } = r.config
  return (
    r.symbol +
    ' · ' +
    term +
    ' 天 · Δ ' +
    (delta / 100).toFixed(2) +
    ' · ' +
    (take ? take + '% 止盈' : '不止盈') +
    ' · ' +
    (roll ? roll + ' 天滚' : '不滚')
  )
}

export function Rankings({
  books,
  prices,
  days,
  symbol,
  s,
  include,
  choose,
}: {
  books: Books
  prices: Prices
  days: Day[]
  symbol: string
  s: Settings
  include: boolean
  choose: (symbol: string, c: Settings) => void
}) {
  const [sort, order] = useState('综合分')
  const [all, expand] = useState(false)
  const start = days[0].date,
    end = days.at(-1)!.date
  const rows = useMemo(
    () => rank(books, start, end, s.cash, s.fee, include),
    [books, start, end, s.cash, s.fee, include],
  )
  const value = (r: Row) =>
    sort === '年化'
      ? (r.cagr ?? -Infinity)
      : sort === '胜率'
        ? (r.rate ?? -Infinity)
        : sort === '回撤'
          ? -r.dd
          : r.score
  const ranked = [...rows].sort((a, b) => Number(!!a.reason) - Number(!!b.reason) || value(b) - value(a))
  const count = rows.filter((r) => !r.reason).length
  const [full, showFull] = useState(false)
  const window = days.filter((d) => full || d.date >= inception)
  const hasBox = window.length >= 2 && !!benchmark(window, prices, 'BOXX', s.cash)
  const results =
    window.length < 2
      ? []
      : ([
          [symbol + ' 收租', replay(window, s)],
          ...(hasBox ? [[symbol + ' 收租 + 闲钱 BOXX', replay(window, s, prices)] as const] : []),
          ...['SPY', 'QQQ', 'BOXX'].map((t) => ['持有 ' + t, benchmark(window, prices, t, s.cash)] as const),
        ] as const)
  return (
    <div className="duel">
      <section className="card">
        <div className="between">
          <h2>策略排名 · {rows.length} 组</h2>
          <select aria-label="排名依据" value={sort} onChange={(e) => order(e.target.value)}>
            {['综合分', '年化', '胜率', '回撤'].map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
        </div>
        <p>{count} 组入榜 · 年化 40% / 胜率 30% / 低回撤 30% · 点击行应用</p>
        {!count && <p className="warn">没有策略通过样本与现金条件。下表仅供排查。</p>}
        <div className="scroll" key={sort + start + end + include + s.cash}>
          <table>
            <thead>
              <tr>
                {['策略', '轮次', '胜率', '年化', '回撤', '缺价日', '分数 / 未入榜'].map((t) => (
                  <Column key={t}>{t}</Column>
                ))}
              </tr>
            </thead>
            <tbody>
              {ranked.slice(0, all ? undefined : 5).map((r) => (
                <tr
                  key={strategy(r)}
                  className={
                    r.symbol === symbol &&
                    r.config.term === s.term &&
                    r.config.delta === s.delta &&
                    r.config.take === s.take &&
                    r.config.roll === s.roll
                      ? 'picked'
                      : ''
                  }
                  onClick={() => choose(r.symbol, r.config)}
                >
                  <td>
                    <button>{strategy(r)}</button>
                  </td>
                  <td>{r.count}</td>
                  <td>{rate(r.rate)}</td>
                  <td>{rate(r.cagr)}</td>
                  <td>{pct(r.dd)}</td>
                  <td>{r.gaps}</td>
                  <td>{r.reason || r.score.toFixed(1)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="between">
          <button className="link" onClick={() => expand(!all)}>
            {all ? '收起' : '查看全部组合'}
          </button>
          <p>样本内排名 · 仅比较纯收租</p>
        </div>
        <details>
          <summary>评分与样本限制</summary>
          <p>
            至少 30 个完整轮次，现金不足错过的开仓日不超过交易日的
            25%。按各指标超过的入榜策略比例加权，同值各计半分。回撤越小越好。阈值和权重用于浏览，短样本与缺价可能高估排名。滚仓仅限价内、每轮一次。
          </p>
        </details>
      </section>
      <section className="card">
        <div className="between">
          <h2>同本金比较</h2>
          <div className="switch">
            {['BOXX 同期', '所选全期'].map((v, i) => (
              <button key={v} className={full === !!i ? 'chosen' : ''} onClick={() => showFull(!!i)}>
                {v}
              </button>
            ))}
          </div>
        </div>
        {window.length >= 2 ? (
          <>
            <p>
              {window[0].date} 至 {end} · {money(s.cash)} · 区间起点空仓重算
            </p>
            <div className="scroll">
              <table>
                <thead>
                  <tr>
                    {['方式', '净损益', '累计', '年化', '回撤'].map((t) => (
                      <Column key={t}>{t}</Column>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {results.map(([name, r]) => (
                    <tr key={name}>
                      <td>
                        {name}
                        {r && 'cycles' in r && (
                          <small>
                            {r.cycles.length} 轮 · 现金不足 {r.blocked} 天
                          </small>
                        )}
                      </td>
                      {r ? (
                        <>
                          <td>{money(r.pnl)}</td>
                          <td>{pct(r.returnPct)}</td>
                          <td>
                            <b>{rate(r.cagr)}</b>
                          </td>
                          <td>{pct(r.drawdown)}</td>
                        </>
                      ) : (
                        <td colSpan={4}>区间未覆盖</td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : (
          <p>BOXX 自 {inception} 起有数据，请切换至所选全期。</p>
        )}
        <p>
          持有按复权收盘价全额投入。闲钱仅用每日权益扣除接货预留后的余额，按 BOXX
          次日涨跌估值，收益计入资金，可能改变后续开仓。假设可即时变现，未扣 ETF 摩擦成本。BOXX 上市前不补值。
        </p>
      </section>
    </div>
  )
}
