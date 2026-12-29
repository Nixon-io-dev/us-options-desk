import { Column } from './Explain'
import { useMemo, useState } from 'react'
import type { Books } from './compare'
import type { Snapshot } from './engine'
import { money, pct, rate } from './format'
import { capital, firstTest, lastDate } from './pmcc'
import { period, runGrid, searchGrid, widths, takes, rolls, type Rule } from './putGrid'
import { terms, deltas, type Prices } from './replay'

const name = (c: Rule) =>
  [
    c.symbol,
    c.width ? '$' + c.width + ' 价差' : '单卖',
    c.term + '天',
    'Δ ' + c.delta / 100,
    c.take ? c.take + '%止盈' : '不止盈',
    c.roll ? c.roll + '天滚' : '不滚',
  ].join(' · ')
const ids = ['SPY', 'QQQ', 'IWM']
type Props = { books: Books; prices: Prices; snapshot: Snapshot }
export function PutStudy(props: Props) {
  for (const id of ids) {
    const days = props.books[id]?.filter((d) => d.date >= firstTest && d.date <= lastDate)
    if (
      !days ||
      days[0]?.date !== firstTest ||
      days.at(-1)?.date !== lastDate ||
      days.some((d) => !(props.prices[d.date]?.BOXX > 0))
    )
      return <p>等待三只 ETF 与 BOXX 同期数据，缺失时暂停排名。</p>
    if (!days.some((d) => Object.values(d.picks).some((p) => p.wings)))
      return <p>缺少多宽度保护腿，请重新运行 make options-history。</p>
  }
  return <Study {...props} />
}
function Study({ books, prices, snapshot }: Props) {
  const initial = capital
  const [advance, adjust] = useState(50),
    [putRate, stress] = useState(20)
  const rows = useMemo(
    () => searchGrid(books, prices, advance, putRate, initial),
    [books, prices, advance, putRate, initial],
  )
  const [symbol, setSymbol] = useState('全部'),
    [method, methodSet] = useState('全部方式'),
    [mode, setMode] = useState('前段合格'),
    [order, sort] = useState('前段评分')
  const [c, choose] = useState<Rule>({ symbol: 'QQQ', term: 30, delta: 20, width: 5, take: 50, roll: 3 })
  const [limit, expand] = useState(30)
  const chosen = rows.find((x) => name(x.c) === name(c))!
  const filtered = rows.filter(
    (x) =>
      (symbol === '全部' || symbol === x.c.symbol) &&
      (method === '全部方式' || (method === '单卖 Put') === !x.c.width) &&
      (mode === '全部参数' ||
        (x.ok &&
          (mode === '前段合格' ||
            (mode === '本金可接货'
              ? x.all.held && x.all.maxDelivery <= initial
              : [x.a, x.b, x.all].every(
                  (r) => r.reliable && r.extra > 0 && !r.expiredITM && !r.forced && r.rounds >= 6,
                ))))),
  )
  const val = (x: typeof chosen) =>
    order === '前段评分'
      ? x.score
      : order === '全期胜率'
        ? x.all.win
        : order === '全期额外年化'
          ? x.all.extra
          : -x.all.dd
  filtered.sort((x, y) => val(y) - val(x))
  const full = period(
    books[c.symbol].filter((d) => d.date >= firstTest && d.date <= lastDate),
    prices,
  )
  const result = runGrid(full, c, advance, putRate, true, initial)
  const quotes = snapshot.puts.filter(
    (q) =>
      q.symbol === c.symbol &&
      q.delta != null &&
      q.bid > 0 &&
      q.ask >= q.bid &&
      Math.abs(q.dte - c.term) <= 3 &&
      Math.abs(Math.abs(q.delta) * 100 - c.delta) <= 5 &&
      q.strike < snapshot.prices[c.symbol] &&
      (200 * (q.ask - q.bid)) / (q.ask + q.bid) <= 20,
  )
  const distance = (q: (typeof quotes)[number]) =>
    Math.abs(q.dte - c.term) + Math.abs(Math.abs(q.delta!) - c.delta / 100)
  const q = quotes.sort((x, y) => distance(x) - distance(y))[0]
  const obligation = q?.strike * 100
  const wing =
    q && c.width
      ? snapshot.puts.find(
          (w) =>
            w.symbol === c.symbol &&
            w.expiry === q.expiry &&
            w.strike === q.strike - c.width &&
            w.ask > 0 &&
            w.ask >= w.bid,
        )
      : null
  const controls = [
    ['目标天数', 'term', terms],
    ['绝对 Δ', 'delta', deltas],
    ['价差宽度', 'width', widths],
    ['止盈 %', 'take', takes],
    ['价内滚仓天数', 'roll', rolls],
  ] as const
  return (
    <div className="pmcc leaps collateral">
      <div className="title between">
        <div>
          <h1>BOXX 收租 · 接货压力</h1>
          <p>
            {firstTest} 至 {lastDate} · {rows.length.toLocaleString()} 组 · 纯 BOXX 年化 {pct(full.base)} ·
            一次一组
          </p>
        </div>
        <div className="switch">
          {ids.map((t) => (
            <button
              key={t}
              className={c.symbol === t ? 'chosen' : ''}
              onClick={() => choose({ ...c, symbol: t })}
            >
              {t}
            </button>
          ))}
        </div>
      </div>
      <section className="card pm-list">
        <div className="between">
          <h2>如果今晚被指派</h2>
          <p>{snapshot.day} 指示快照 · 示例本金 {money(initial)} · 不含融资</p>
        </div>
        <div className="controls">
          <label>
            底仓可用比例假设
            <select value={advance} onChange={(e) => adjust(+e.target.value)}>
              {[0, 25, 50, 75, 100].map((v) => (
                <option key={v} value={v}>
                  {v}%
                </option>
              ))}
            </select>
          </label>
          <label>
            单卖占名义本金
            <select value={putRate} onChange={(e) => stress(+e.target.value)}>
              {[15, 20, 25, 30, 50, 100].map((v) => (
                <option key={v} value={v}>
                  {v}%
                </option>
              ))}
            </select>
          </label>
        </div>
        {q ? (
          <>
            <div className="stats card">
              <div>
                <label>
                  {c.symbol} {q.expiry} · {q.strike}P
                </label>
                <strong>{money(obligation)}</strong>
                <p>100 股接货款 · Δ {q.delta?.toFixed(3)}</p>
              </div>
              <div>
                <label>全卖 BOXX 后仍需</label>
                <strong className="red">
                  {money(Math.max(0, obligation - initial))}
                </strong>
                <p>仅按示例本金，未计权利金及费用</p>
              </div>
              <div>
                <label>较行权价再跌 20%</label>
                <strong>{money(-obligation * 0.2)}</strong>
                <p>仅看接到的股票，不含保护腿</p>
              </div>
              <div>
                <label>组合到期理论最大亏损</label>
                <strong>
                  {!c.width
                    ? money(obligation - q.bid * 100 + 0.65, 2)
                    : wing && q.bid > wing.ask && q.bid - wing.ask < c.width
                      ? money((c.width - q.bid + wing.ask) * 100 + 1.3, 2)
                      : '缺有效报价'}
                </strong>
                <p>含开仓费 · {c.width ? '两腿完整结清' : '标的跌至零'}</p>
              </div>
            </div>
            <p>
              卖 {q.strike}P Bid {money(q.bid, 2)}
              {c.width
                ? wing
                  ? ' · 买 ' + wing.strike + 'P Ask ' + money(wing.ask, 2)
                  : ' · 保护腿缺报价'
                : ''}
              。接货款按短腿行权价 × 100 计算。
            </p>
            {wing && q.bid > wing.ask && q.bid - wing.ask < c.width && (
              <details>
                <summary>看懂 Put Spread · 到期盈亏与接货</summary>
                <p>
                  同到期卖高行权价 Put、买低行权价 Put。开仓扣两腿费用后净收{' '}
                  {money((q.bid - wing.ask) * 100 - 1.3, 2)}，到期盈亏平衡价{' '}
                  {money(q.strike - q.bid + wing.ask + 0.013, 3)}。假设两腿按内在价值结清，未计交割摩擦。
                </p>
                <div className="scroll">
                  <table>
                    <thead>
                      <tr>
                        <Column>到期股价</Column>
                        <Column>组合净损益</Column>
                        <Column>通常的交割情景</Column>
                      </tr>
                    </thead>
                    <tbody>
                      {[q.strike + 1, (q.strike + wing.strike) / 2, wing.strike - 1].map((spot, i) => (
                        <tr key={spot}>
                          <td>{money(spot, 2)}</td>
                          <td>
                            {money(
                              100 *
                                (q.bid -
                                  wing.ask -
                                  Math.max(0, q.strike - spot) +
                                  Math.max(0, wing.strike - spot)) -
                                1.3,
                              2,
                            )}
                          </td>
                          <td>
                            {['两腿作废', '仅短腿价内，可能接 100 股', '两腿均价内，需确保保护腿执行'][i]}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </details>
            )}
          </>
        ) : (
          <p>当前参数无匹配快照，历史回测仍可查看。</p>
        )}
        <p className="warn">
          实际能否隔夜持股取决于剩余流动性、美元现金与指派后保证金。短腿提前指派或到期落在两行权价之间，仍可能接到
          100 股。模拟结果不替代券商预览。
        </p>
      </section>
      <div className="card controls">
        {controls.map(([label, k, items]) => (
          <label key={k}>
            {label}
            <select value={c[k]} onChange={(e) => choose({ ...c, [k]: +e.target.value })}>
              {items.map((v) => (
                <option key={v} value={v}>
                  {!v ? (k === 'width' ? '单卖 Put' : '关闭') : k === 'delta' ? v / 100 : v}
                </option>
              ))}
            </select>
          </label>
        ))}
      </div>
      <section className="card pm-list">
        <h2>{name(c)}</h2>
        <p>
          本金 {money(initial)} · {chosen.ok ? '前段评分 ' + chosen.score.toFixed(2) : '未通过前段门槛'} ·
          全期滚仓 {result.rolled} 次 · 额度不足跳过 {result.blocked} 次 · 最高接货款{' '}
          {money(result.maxDelivery)}
        </p>
        <div className="scroll">
          <table>
            <thead>
              <tr>
                {[
                  '独立起跑',
                  '胜率',
                  '轮数',
                  '组合年化',
                  '额外年化',
                  '最大回撤',
                  '最差轮',
                  '价内到期',
                  '额度平仓',
                  '缺价天数',
                  '账户净损益',
                ].map((t) => (
                  <Column key={t}>{t}</Column>
                ))}
              </tr>
            </thead>
            <tbody>
              {[chosen.a, chosen.b, result].map((r, i) => (
                <tr key={i}>
                  <td>
                    {['2023–24 选参', '2025 复验', '全期连续'][i]}
                    {!r.reliable ? ' · 慎用' : ''}
                  </td>
                  <td>{r.rounds ? pct(r.win) : '—'}</td>
                  <td>{r.rounds}</td>
                  <td>{rate(r.cagr)}</td>
                  <td>{r.cagr == null ? '—' : r.extra.toFixed(2) + ' pp'}</td>
                  <td>{pct(r.dd)}</td>
                  <td>{r.rounds ? money(r.worst, 2) : '—'}</td>
                  <td>{r.expiredITM}</td>
                  <td>{r.forced}</td>
                  <td>{r.gaps}</td>
                  <td>{money(r.pnl, 2)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <details>
          <summary>核对全期平仓与滚仓流水 · 期末{result.open ? '仍持仓' : '空仓'}</summary>
          <div className="scroll ladder">
            <table>
              <thead>
                <tr>
                  {['开仓', '合约', '到期日', '结算日', '动作', '本笔净损益'].map((t) => (
                    <Column key={t}>{t}</Column>
                  ))}
                </tr>
              </thead>
              <tbody>
                {result.trades.map((t) => (
                  <tr key={t.date}>
                    <td>{t.date}</td>
                    <td>{t.name}</td>
                    <td>{t.expiry}</td>
                    <td>{t.close}</td>
                    <td>{t.reason}</td>
                    <td>{money(t.pnl, 2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      </section>
      <section className="card pm-list">
        <div className="between">
          <h2>参数榜 · {filtered.length} 组</h2>
          {(
            [
              [symbol, setSymbol, ['全部', ...ids]],
              [method, methodSet, ['全部方式', '单卖 Put', 'Put Spread']],
              [mode, setMode, ['前段合格', '本金可接货', '事后筛选', '全部参数']],
              [order, sort, ['前段评分', '全期胜率', '全期额外年化', '全期低回撤']],
            ] as const
          ).map(([v, set, items]) => (
            <select
              key={items[0]}
              aria-label={items[0]}
              value={v}
              onChange={(e) => {
                set(e.target.value)
                expand(30)
              }}
            >
              {items.map((t) => (
                <option key={t}>{t}</option>
              ))}
            </select>
          ))}
        </div>
        <p>点击套用 · pp 为较纯 BOXX 多出的年化百分点。下列胜率、回撤和接货款取全期，最后一列取独立复验。</p>
        {mode === '事后筛选' && (
          <p className="warn">
            三个区间均超越 BOXX、至少 6 轮、报价合格、无价内到期及额度平仓。已使用复验数据，存在事后偏差。
          </p>
        )}
        {!filtered.length ? (
          <p className="warn">无符合条件的组合。本金可接货要求全期最高短腿行权款不超过初始本金，含价差。</p>
        ) : (
          <div className="scroll ladder">
            <table>
              <thead>
                <tr>
                  {[
                    '参数',
                    '前段分',
                    '胜率',
                    '额外年化',
                    '最大回撤',
                    '最高接货',
                    '价内到期',
                    '2025 额外年化',
                  ].map((t) => (
                    <Column key={t}>{t}</Column>
                  ))}
                </tr>
              </thead>
              <tbody>
                {filtered.slice(0, limit).map((x) => (
                  <tr key={name(x.c)} className={x === chosen ? 'picked' : ''} onClick={() => choose(x.c)}>
                    <td>
                      <button className="link">{name(x.c)}</button>
                      {!x.all.reliable || !x.b.reliable ? ' · 慎用' : ''}
                    </td>
                    <td>{x.ok ? x.score.toFixed(2) : '—'}</td>
                    <td>{x.all.rounds ? pct(x.all.win) : '—'}</td>
                    <td>{x.all.extra.toFixed(2)}</td>
                    <td>{pct(x.all.dd)}</td>
                    <td>{money(x.all.maxDelivery)}</td>
                    <td>{x.all.expiredITM}</td>
                    <td>{x.b.extra.toFixed(2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {filtered.length > limit && (
          <button className="outline" onClick={() => expand(limit + 100)}>
            再看 100 组
          </button>
        )}
      </section>
      <details className="card assumptions">
        <summary>评分、换仓与假设</summary>
        <p>
          前段至少 12 轮、持仓日 ≥60%、缺价 ≤2%、无额度平仓且跑赢
          BOXX。胜率、额外年化、低回撤三项百分位等权。全期排序与事后筛选含未来信息。
        </p>
        <p>
          期限偏差 ≤3 天、绝对 Δ 偏差 ≤0.05、虚值短腿价差 ≤20%。次日卖 Bid 买 Ask，每腿单边
          $0.65。净浮盈达到开仓净收入指定比例，或价内且剩余天数达标，下一有报价日平仓，止盈优先。滚仓同日换更远到期同参数组合，无可用新仓则退出。连续滚仓合算胜负。到期优先按内在价值净结清。
        </p>
        <p>
          BOXX 按复权价持有，结清损益再投入。底仓可用金额减价差宽度 × 100
          或单卖名义占用，再扣浮亏，日终为负模拟退出。缺价沿用上次估值。未计实物交割、提前指派、税、额外滑点、盘中追保及融资。价内到期次数仅是指派风险提示。
        </p>
      </details>
    </div>
  )
}
