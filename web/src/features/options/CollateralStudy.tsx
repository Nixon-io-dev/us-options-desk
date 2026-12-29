import { Column } from './Explain'
import { PutStudy } from './PutStudy'
import type { Snapshot } from './engine'
import { useState } from 'react'
import { benchmark, type Books } from './compare'
import { collateral, overlays, type Overlay } from './collateral'
import { terms, deltas, type Prices } from './replay'
import { capital, firstTest, lastDate } from './pmcc'
import { money, pct, rate } from './format'

export function CollateralStudy(props: { books: Books; prices: Prices; snapshot: Snapshot }) {
  const [grid, show] = useState(true)
  return (
    <>
      <div className="switch">
        <button className={grid ? 'chosen' : ''} onClick={() => show(true)}>
          Put 参数与接货
        </button>
        <button className={grid ? '' : 'chosen'} onClick={() => show(false)}>
          四策略基础对照
        </button>
      </div>
      {grid ? <PutStudy {...props} /> : <Basic {...props} />}
    </>
  )
}
function Basic({ books, prices }: { books: Books; prices: Prices }) {
  const [symbol, switchTo] = useState('QQQ')
  const [id, choose] = useState<Overlay>('bull')
  const [term, maturity] = useState(30),
    [delta, target] = useState(20)
  const [advance, adjust] = useState(50),
    [putRate, stress] = useState(20)
  const days = books[symbol]?.filter((d) => d.date >= firstTest && d.date <= lastDate)
  const base = days && benchmark(days, prices, 'BOXX', capital)
  if (!base || days[0].date !== firstTest || days.at(-1)?.date !== lastDate)
    return <p>等待 {symbol} 历史链及同期 BOXX 行情，数据不全时暂停测算。</p>
  const run = (key: Overlay) => collateral(days, prices, key, term + '/' + delta, advance, putRate)
  const rows = (Object.keys(overlays) as Overlay[]).map(run)
  const r = rows.find((x) => x.id === id)!
  const controls = [
    { name: '目标天数', items: terms, value: term, set: maturity },
    { name: '绝对 Δ', items: deltas, value: delta, set: target },
    { name: 'BOXX 可用比例假设', items: [0, 25, 50, 75, 100], value: advance, set: adjust },
    { name: '单卖 Put 占名义本金', items: [15, 20, 25, 30, 50, 100], value: putRate, set: stress },
  ]
  return (
    <div className="pmcc leaps collateral">
      <div className="title between">
        <div>
          <h1>BOXX 底仓 + 卖期权</h1>
          <p>
            $20,000 全额持有 BOXX · {firstTest} 至 {lastDate} · 每次一组 · 期权盈亏结清后增减底仓
          </p>
        </div>
        <div className="switch">
          {['SPY', 'QQQ', 'IWM'].map((t) => (
            <button key={t} className={symbol === t ? 'chosen' : ''} onClick={() => switchTo(t)}>
              {t}
            </button>
          ))}
        </div>
      </div>
      <div className="card controls">
        {controls.map((f, i) => (
          <label key={f.name}>
            {f.name}
            <select value={f.value} onChange={(e) => f.set(+e.target.value)}>
              {f.items.map((v) => (
                <option key={v} value={v}>
                  {i === 1 ? (v / 100).toFixed(2) : v + (i ? '%' : ' 天')}
                </option>
              ))}
            </select>
          </label>
        ))}
      </div>
      <p className="warn">
        情景测算 · 起始可用额度 {money((capital * advance) / 100)}。未核实券商对 BOXX
        的折算、账户权限及实际保证金。持仓市值无法直接支付交割款。
      </p>
      <div className="stats card">
        <div>
          <label>{overlays[id]} · 比纯 BOXX</label>
          <strong className={r.pnl >= base.pnl ? 'green' : 'red'}>{money(r.pnl - base.pnl, 2)}</strong>
          <p>期末 {money(capital + r.pnl, 2)}</p>
        </div>
        <div>
          <label>BOXX 净值收益</label>
          <strong>{money(r.carry, 2)}</strong>
          <p>纯持有 {money(base.pnl, 2)}</p>
        </div>
        <div>
          <label>期权净损益</label>
          <strong>{money(r.net, 2)}</strong>
          <p>累计开仓净权利金 {money(r.credit, 2)}</p>
        </div>
        <div>
          <label>账户年化 / 最大回撤</label>
          <strong>
            {rate(r.annual)} / {pct(r.dd)}
          </strong>
          <p>期末浮盈亏 {money(r.unsettled, 2)}</p>
        </div>
      </div>
      <section className="card pm-list">
        <h2>同一笔本金 · 点击查看结算</h2>
        <div className="scroll ladder">
          <table>
            <thead>
              <tr>
                {[
                  '策略',
                  '比纯 BOXX',
                  '年化',
                  '最大回撤',
                  '已结轮数',
                  '胜率',
                  '最差一轮',
                  '额度平仓',
                  '缺价天数',
                ].map((t) => (
                  <Column key={t}>{t}</Column>
                ))}
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>纯 BOXX</td>
                <td>—</td>
                <td>{rate(base.cagr)}</td>
                <td>{pct(base.drawdown)}</td>
                <td colSpan={5} />
              </tr>
              {rows.map((x) => (
                <tr key={x.id} className={x.id === id ? 'picked' : ''} onClick={() => choose(x.id)}>
                  <td>
                    <button className="link">
                      {overlays[x.id]}
                      {!x.held ? ' · 未开仓' : !x.reliable ? ' · 慎用' : ''}
                    </button>
                  </td>
                  <td>{money(x.pnl - base.pnl, 2)}</td>
                  <td>{rate(x.annual)}</td>
                  <td>{pct(x.dd)}</td>
                  <td>{x.trades.length}</td>
                  <td>
                    {x.trades.length
                      ? pct((100 * x.trades.filter((t) => t.net > 0).length) / x.trades.length)
                      : '—'}
                  </td>
                  <td>{x.trades.length ? money(Math.min(...x.trades.map((t) => t.net)), 2) : '—'}</td>
                  <td>{x.forced}</td>
                  <td>{x.gaps}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p>
          {overlays[id]} · 持仓 {r.held} 天 · 跳过 {r.blocked} 次 · 最低模拟余量{' '}
          {r.held ? money(r.minRoom) : '—'} · {r.open ? '期末仍持仓' : '期末已结清'}
        </p>
        <p className="warn">
          {id === 'put'
            ? '单卖 Put 没有保护腿，标的跌至零时可能损失超过本金。'
            : '价差宽 $5，完整组合到期价差损失上限 $500，另计权利金及费用。'}
          {r.maxDelivery > 0 && '历史最大单张 Put 接货款 ' + money(r.maxDelivery) + '。'}
          提前指派或单腿交割可能产生临时融资、空头或强平。
        </p>
      </section>
      <details className="card assumptions">
        <summary>担保额度和收益怎么算</summary>
        <p>
          BOXX 按复权价模拟碎股持有，担保期间持续跟随净值。权利金暂留现金，不计息。平仓或到期后净赚买入
          BOXX，净亏卖出 BOXX。相对纯持有的差额包括再投资影响。
        </p>
        <p>
          沿用多策略选约，次日卖 Bid、买 Ask，每腿单边 $0.65。价差和铁鹰占 $500，单卖 Put 按行权价 × 100 ×
          自设比例占用。额度不足或扣费后无收入时跳过。每日余量为 BOXX 市值 ×
          可用比例，减占用和期权组合浮亏。负值按当日反向报价模拟平仓，缺价沿用旧估值并等到可成交，缺价超过持仓日
          2% 标慎用。
        </p>
        <p>
          到期按内在价值结清，胜率只算已结期权净盈利轮次。忽略盘中追保、实物交割、提前指派、税、融资利息和额外滑点。实际交易前核对
          IBKR 订单预览及剩余流动性。
        </p>
      </details>
      <section className="card pm-list">
        <h2>
          {symbol} · {overlays[id]}结算记录
        </h2>
        <div className="scroll ladder">
          <table>
            <thead>
              <tr>
                {['开仓', '合约', '结清', '原因', '期权净损益'].map((x) => (
                  <Column key={x}>{x}</Column>
                ))}
              </tr>
            </thead>
            <tbody>
              {r.trades.map((t) => (
                <tr key={t.date}>
                  <td>{t.date}</td>
                  <td>{t.name}</td>
                  <td>{t.close}</td>
                  <td>{t.reason}</td>
                  <td>{money(t.net, 2)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  )
}
