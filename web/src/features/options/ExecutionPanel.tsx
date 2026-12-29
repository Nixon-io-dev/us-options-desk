import { useMemo, useState } from 'react'
import { Column } from './Explain'
import { cashFlow, limits, screenOrders, type Limits } from './execution'
import { allFunds, sectors, type Fund } from './portfolio'
import { spreadPct } from './sector'
import type { Snapshot } from './engine'
import { money, pct } from './format'

const fields: [keyof Limits, string, number, number][] = [
  ['spread', '最大相对价差 %', 0, 200],
  ['volume', '最少当日成交张数', 0, 1e9],
  ['trades', '最少当日成交笔数', 0, 1e9],
  ['size', '最少买盘张数', 1, 1e9],
  ['cap', '单行业上限 %', 1, 100],
  ['reserve', '预留资金 USD', 0, 1e9],
  ['minDays', '最短到期天数', 1, 730],
  ['maxDays', '最长到期天数', 1, 730],
  ['minDelta', '最小 |Δ| %', 0, 100],
  ['maxDelta', '最大 |Δ| %', 0, 100],
]
const usd = (n: number) => money(n, 2)
const head = (text: string) => (
  <thead>
    <tr>
      {text.split('|').map((s) => (
        <Column key={s}>{s}</Column>
      ))}
    </tr>
  </thead>
)
export function ExecutionPanel({
  snapshot: s,
  amount,
  pool,
}: {
  snapshot: Snapshot
  amount: number
  pool: Fund[]
}) {
  const [f, set] = useState(limits)
  const [picks, pick] = useState<Partial<Record<Fund, string>>>({})
  const [index, choose] = useState(0)
  const valid =
    fields.every(([k, , min, max]) => Number.isSafeInteger(f[k]) && f[k] >= min && f[k] <= max) &&
    f.minDays <= f.maxDays &&
    f.minDelta <= f.maxDelta
  const result = useMemo(
    () => (valid ? screenOrders(s, amount, f, pool.length ? pool : allFunds, picks) : null),
    [s, amount, f, pool, valid, picks],
  )
  const controls = fields.map(([k, name, min, max]) => (
    <label key={k}>
      {name}
      <input
        type="number"
        min={min}
        max={max}
        step="1"
        value={Number.isNaN(f[k]) ? '' : f[k]}
        onChange={(e) => {
          set({ ...f, [k]: e.target.valueAsNumber })
          choose(0)
          pick({})
        }}
      />
    </label>
  ))
  const order = result?.orders[index] ?? result?.orders[0]
  return (
    <section className="execution">
      <div className="between">
        <h2>卖 Put · 下单前核价</h2>
        <button
          className="link"
          onClick={() => {
            set(limits)
            pick({})
            choose(0)
          }}
        >
          恢复筛选
        </button>
      </div>
      <p>
        {s.day} 美东 · Alpaca
        指示快照，成交延迟、报价经过调整。仅模拟空仓起步，成交前核对券商实时盘口、现有持仓和可用资金。
      </p>
      <div className="execution-fields">{controls.slice(0, 6)}</div>
      <details>
        <summary>
          期限与 Delta · {f.minDays}–{f.maxDays} 天 · |Δ| {f.minDelta}–{f.maxDelta}%
        </summary>
        <div className="execution-fields">{controls.slice(6)}</div>
      </details>
      {!result ? (
        <p className="warn">请输入有效整数，最小值不能超过最大值。</p>
      ) : (
        <>
          <div className="between">
            <h2>
              {result.eligible.length} 个合约通过 · {result.orders.length} 种搭配
            </h2>
            <p>
              单行业 ≤ {usd((amount * f.cap) / 100)} · 总接货 ≤ {usd(Math.max(0, amount - f.reserve))}
            </p>
          </div>
          {order ? (
            <>
              <div className="joint-kpis">
                {[
                  ['卖出 Put', order.legs.map((l) => l.t + ' ×' + l.n).join(' + ')],
                  ['按 Bid 毛权利金', usd(order.gross)],
                  ['扣开仓费后', usd(order.net)],
                  ['同时接货款', usd(order.delivery)],
                  ['接货后余量', usd(amount - order.delivery)],
                ].map(([k, v]) => (
                  <div key={k}>
                    <label>{k}</label>
                    <strong>{v}</strong>
                  </div>
                ))}
              </div>
              <div className="scroll">
                <table>
                  {head(
                    '合约代码|到期|行权价|卖出张数|Δ|Bid / Ask|中间价|价差|买盘张数|成交量 / 笔数|费后收入|到期保本价|接货资金|美东报价',
                  )}
                  <tbody>
                    {order.legs.map(({ t, q, n }) => (
                      <tr key={t}>
                        <td>{q.code}</td>
                        <td>{q.expiry}</td>
                        <td>{usd(q.strike)}</td>
                        <td>{n}</td>
                        <td>{q.delta?.toFixed(3)}</td>
                        <td>
                          {q.bid} / {q.ask}
                        </td>
                        <td>{((q.bid + q.ask) / 2).toFixed(3)}</td>
                        <td>{pct(spreadPct(q))}</td>
                        <td>{q.bidSize}</td>
                        <td>
                          {q.volume ?? '—'} / {q.trades ?? '—'}
                        </td>
                        <td>{usd(cashFlow(q, n).net)}</td>
                        <td>{(q.strike - cashFlow(q, n).net / (100 * n)).toFixed(4)}</td>
                        <td>{money(cashFlow(q, n).delivery)}</td>
                        <td>{q.time}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p>
                仅扣开仓费 {usd(order.gross - order.net)}，未扣平仓、税费及交割损益。预留之外还剩{' '}
                {usd(amount - order.delivery - f.reserve)}
                。权利金不等于收益。若实时价差仍合格，可从中间价附近核对卖出限价，不成交可跳过。
              </p>
              {result.orders.length > 1 && (
                <label>
                  切换搭配{' '}
                  <select
                    aria-label="切换核价组合"
                    value={result.orders.indexOf(order)}
                    onChange={(e) => choose(+e.target.value)}
                  >
                    {result.orders.slice(0, 100).map((o, i) => (
                      <option key={i} value={i}>
                        {o.legs.map((l) => l.t + ' ×' + l.n).join(' + ')} · 净收 {usd(o.net)} · 接货{' '}
                        {money(o.delivery)}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </>
          ) : (
            <p className="warn">
              没有通过全部门槛的方案 · 模拟卖出 0 张，权利金 $0。可展开下方逐行业检查原因。
            </p>
          )}
          {result.eligible.length > 0 && (
            <details open={result.eligible.length <= 5}>
              <summary>通过筛选的合约 · 点击替换板块合约</summary>
              <div className="scroll">
                <table>
                  {head('标的|到期|行权价|Δ|Bid / Ask|价差|买盘张数|成交量 / 笔数|单张费后|单张接货款|选择')}
                  <tbody>
                    {result.eligible.map((x) => {
                      const { t, q } = x
                      return (
                        <tr key={q.code}>
                          <td>{t}</td>
                          <td>{q.expiry}</td>
                          <td>{usd(q.strike)}</td>
                          <td>{q.delta?.toFixed(3)}</td>
                          <td>
                            {q.bid} / {q.ask}
                          </td>
                          <td>{pct(spreadPct(q))}</td>
                          <td>{q.bidSize}</td>
                          <td>
                            {q.volume ?? '—'} / {q.trades ?? '—'}
                          </td>
                          <td>{usd(x.net)}</td>
                          <td>{money(x.delivery)}</td>
                          <td>
                            <button
                              className="link"
                              onClick={() => {
                                pick({ ...picks, [t]: q.code })
                                choose(0)
                              }}
                            >
                              {result.leaders.includes(x) ? '当前代表' : '选用'}
                            </button>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </details>
          )}
          <details open={!order}>
            <summary>各板块为什么通过或被排除</summary>
            <div className="scroll">
              <table>
                {head(
                  '行业|期限与 Δ 匹配|代表合约|Bid / Ask|价差|买盘张数|成交量 / 笔数|单张接货款|检查结果',
                )}
                <tbody>
                  {result.checks.map(({ t, best: x, list }) => (
                    <tr key={t}>
                      <td>
                        {t} · {sectors[t]}
                      </td>
                      <td>{list.length}</td>
                      {x ? (
                        <>
                          <td>{x.q.code}</td>
                          <td>
                            {x.q.bid} / {x.q.ask}
                          </td>
                          <td>{pct(spreadPct(x.q))}</td>
                          <td>{x.q.bidSize ?? '—'}</td>
                          <td>
                            {x.q.volume ?? '—'} / {x.q.trades ?? '—'}
                          </td>
                          <td>{money(x.delivery)}</td>
                          <td>{x.reasons.join('、') || '通过'}</td>
                        </>
                      ) : (
                        <td colSpan={7}>缺少当日符合期限和 Δ 的双边报价</td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
          <p>
            新鲜度仅比较同标的报价，落后 10
            分钟以上排除。同板块先看未过项最少、价差最小、成交量最大的合约。每个行业选一档，优先行业更多、最宽价差更小、最大行业接货款更低、费后收入更高的组合。展示前
            100 种，按买盘张数限制卖出量。单行业可卖超过 8 张时取 1
            张、半数向上取整、上限。成交量或笔数缺失时仅阈值为 0 可通过。
          </p>
        </>
      )}
    </section>
  )
}
