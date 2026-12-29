import { Portfolio } from './PortfolioPanel'
import type { Snapshot } from './engine'
import { Column, Help } from './Explain'
import { useEffect, useMemo, useState } from 'react'
import { money, pct, rate } from './format'
import { terms, deltas } from './replay'
import { rolls, takes } from './putGrid'
import { type Universe } from './sector'
import {
  wheelSymbols,
  wheelStudy,
  callTerms,
  callDeltas,
  callTakes,
  comparison,
  wheelPeriod,
  wheelDays,
  wheel,
  type WheelFile,
  type WheelRule,
} from './wheel'

type Study = ReturnType<typeof wheelStudy>
type Source = { data: Universe; meta: WheelFile }
const title = (fields: string) => (
  <thead>
    <tr>
      {fields.split('|').map((h) => (
        <Column key={h}>{h}</Column>
      ))}
    </tr>
  </thead>
)
const config = (c: WheelRule) =>
  [c.term, c.delta, c.take, c.roll].join('/') +
  ' · ' +
  [c.ct, c.cd, c.profit].join('/') +
  (c.floor ? ' 守价' : ' 随市')
const money2 = (v: number) => money(v, 2)
const periods = { full: '全期连续', train: '2024–25 选参', test: '2026 复验' }
type Period = keyof typeof periods
const previous: Record<string, number[]> = {
  TLT: [45, 20, 0, 3],
  GDX: [30, 20, 75, 0],
  XLP: [60, 20, 25, 0],
  XLF: [60, 30, 75, 0],
  XLE: [60, 10, 50, 0],
}
const names = ['Wheel', '纯 Sell Put', '直接持有', '纯 BOXX']
const colors = ['var(--accent)', 'var(--o-navy)', 'var(--o-dim)', 'var(--o-teal)']
async function load(id: string, path: string) {
  const el = document.getElementById(id)
  return el ? JSON.parse(el.textContent!) : fetch(path).then((r) => r.json())
}
export function WheelStudy({
  portfolio,
  principal,
  setPrincipal,
}: {
  portfolio?: Snapshot
  principal: number
  setPrincipal: (v: number) => void
}) {
  const [source, set] = useState<Source>(),
    [error, fail] = useState(false)
  useEffect(() => {
    let stop = false
    void Promise.all([load('sector-data', './sector.json'), load('wheel-data', './wheel.json')])
      .then(([data, meta]: [Universe, WheelFile]) => {
        for (const s of wheelSymbols) {
          if (
            !data.books[s]?.length ||
            data.books[s].some(
              (d) =>
                !meta[s]?.[d.date]?.calls ||
                !(meta[s][d.date].adjusted > 0) ||
                !(data.prices[d.date]?.BOXX > 0),
            )
          )
            throw Error()
        }
        if (!stop) set({ data, meta })
      })
      .catch(() => {
        if (!stop) fail(true)
      })
    return () => {
      stop = true
    }
  }, [])
  if (error)
    return (
      <p className="warn">Wheel 行情缺失或交易日不齐。请运行 make options-wheel DOWNLOAD=1 并重建离线版。</p>
    )
  return source ? (
    portfolio ? (
      <Portfolio principal={principal} setPrincipal={setPrincipal} {...source} snapshot={portfolio} />
    ) : (
      <Panel key={principal} amount={principal} {...source} />
    )
  ) : (
    <p>核对 Put、Call、分红和拆股日历…</p>
  )
}
function Panel({ data, meta, amount }: Source & { amount: number }) {
  const [symbol, pick] = useState('XLF')
  const [slip, cost] = useState(5)
  const [studies, update] = useState<Record<string, Study>>({})
  useEffect(() => {
    let stop = false
    const queue = ['XLF', ...wheelSymbols.filter((s) => s !== 'XLF')]
    function next() {
      const s = queue.shift()
      if (stop || !s) return
      const result = wheelStudy(data, meta, s, 5, amount)
      update((old) => ({ ...old, [s]: result }))
      setTimeout(next, 20)
    }
    const timer = setTimeout(next, 0)
    return () => {
      stop = true
      clearTimeout(timer)
    }
  }, [data, meta, amount])
  return (
    <div className="pmcc leaps sector wheel">
      <div className="title between">
        <div>
          <h1>Wheel · 接货后卖 Call</h1>
          <p>每只独立模拟 {money(amount)} BOXX · 2024-03-01 至 2026-12-24 · 每只 4,320 组</p>
        </div>
        <div className="switch">
          {wheelSymbols.map((s) => (
            <button key={s} className={symbol === s ? 'chosen' : ''} onClick={() => pick(s)}>
              {s}
            </button>
          ))}
        </div>
      </div>
      <section className="card pm-list">
        <h2>{wheelSymbols.length} 只 ETF · 各自前段首选的全期结果</h2>
        <p>
          每轮从卖 Put 开始，接货后直到股票被卖出才算结束。未平仓计入净值，不计胜负。选参只用 2024–25，2026
          重新从 BOXX 起跑。
        </p>
        <div className="scroll">
          <table>
            {title(
              '标的|年化|胜率|回撤|接货 / 卖出|最长被套|期末持股|同参纯卖年化|直接持有年化|2026 Wheel 年化',
            )}
            <tbody>
              {wheelSymbols.map((s) => {
                const study = studies[s]
                if (!study)
                  return (
                    <tr key={s}>
                      <td>{s}</td>
                      <td colSpan={9}>计算中…</td>
                    </tr>
                  )
                const { r, b, c, put, ok } = study.rows[0]
                return (
                  <tr key={s} className={symbol === s ? 'picked' : ''} onClick={() => pick(s)}>
                    <td>
                      <button className="link">{s}</button>
                    </td>
                    {ok ? (
                      <>
                        <td>{pct(r.cagr)}</td>
                        <td>{rate(r.win)}</td>
                        <td>{pct(r.dd)}</td>
                        <td>
                          {r.assigned} / {r.sold}
                        </td>
                        <td>{r.longest} 天</td>
                        <td>{r.shares} 股</td>
                        <td>{rate(put.cagr)}</td>
                        <td>{pct(comparison(study.full, c, amount).values[2].cagr)}</td>
                        <td>{pct(b.cagr)}</td>
                      </>
                    ) : (
                      <td colSpan={9}>无合格前段组合</td>
                    )}
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </section>
      {studies[symbol] && (
        <Detail
          key={symbol}
          amount={amount}
          study={studies[symbol]}
          symbol={symbol}
          data={data}
          meta={meta}
          slip={slip}
          cost={cost}
        />
      )}
    </div>
  )
}
function Detail({
  data,
  meta,
  study,
  amount,
  symbol,
  slip,
  cost,
}: Source & { amount: number; study: Study; symbol: string; slip: number; cost: (n: number) => void }) {
  const [c, choose] = useState(study.rows[0].c)
  const [p, show] = useState<Period>('full'),
    [order, sort] = useState('前段评分'),
    [scope, filter] = useState('前段合格')
  const b = study[p]
  const { w, risk, pure, curves, values } = useMemo(() => {
    const { w, p: pure, curves, values } = comparison(b, c, amount)
    const risk =
      slip === 5
        ? w
        : wheel(
            wheelPeriod(
              wheelDays(data, meta, symbol, 10).filter(
                (d) => d.date >= b.days[0].date && d.date <= b.days.at(-1)!.date,
              ),
              data,
            ),
            c,
            false,
            amount,
          )
    return { w, risk, pure, curves, values }
  }, [b, c, data, meta, symbol, slip, amount])
  const hi = Math.max(...curves.flat()),
    lo = Math.min(...curves.flat())
  const row = study.rows.find((x) => config(x.c) === config(c))!
  const field = p === 'train' ? 'a' : p === 'test' ? 'b' : 'r'
  const rank = (x: typeof row) =>
    order === '年化'
      ? x[field].cagr
      : order === '低回撤'
        ? -x[field].dd
        : order === '短被套'
          ? -x[field].longest
          : order === '胜率'
            ? (x[field].win ?? -1)
            : x.score
  const sorted = study.rows
    .filter((x) => scope === '全部组合' || (scope === '实际接货并卖 Call' ? x[field].covered > 0 : x.ok))
    .sort((x, y) => rank(y) - rank(x))
  const fields = [
    ['Put 天数', 'term', terms],
    ['Put |Δ|', 'delta', deltas],
    ['Put 止盈', 'take', takes],
    ['Put 价内滚仓', 'roll', rolls],
    ['Call 天数', 'ct', callTerms],
    ['Call Δ', 'cd', callDeltas],
    ['Call 止盈', 'profit', callTakes],
  ] as const
  return (
    <>
      <div className="between presets">
        <div className="switch">
          {(Object.keys(periods) as Period[]).map((k) => (
            <button key={k} className={k === p ? 'chosen' : ''} onClick={() => show(k)}>
              {periods[k]}
            </button>
          ))}
        </div>
        {previous[symbol] && (
          <button
            className="outline"
            onClick={() => {
              const [term, delta, take, roll] = previous[symbol]
              choose({ ...c, term, delta, take, roll })
            }}
          >
            沿用上轮 Put · 保留 Call
          </button>
        )}
        <button className="outline" onClick={() => choose(study.rows[0].c)}>
          恢复 {symbol} 前段首选
        </button>
      </div>
      <div className="card controls">
        {fields.map(([label, k, items]) => (
          <label key={k}>
            {label}
            <select value={c[k]} onChange={(e) => choose({ ...c, [k]: +e.target.value })}>
              {items.map((v) => (
                <option key={v} value={v}>
                  {!v
                    ? '关闭'
                    : k === 'delta' || k === 'cd'
                      ? v / 100
                      : k === 'take' || k === 'profit'
                        ? v + '%'
                        : v + ' 天'}
                </option>
              ))}
            </select>
          </label>
        ))}
        <label>
          Call 行权价
          <select value={+c.floor} onChange={(e) => choose({ ...c, floor: !!+e.target.value })}>
            <option value="1">不低于接货价</option>
            <option value="0">允许低于接货价</option>
          </select>
        </label>
      </div>
      <p className="warn">
        {symbol} · {row.ok ? '前段评分 ' + row.score.toFixed(1) : '未通过前段门槛'} ·{' '}
        {w.assigned
          ? '接货 ' + w.assigned + ' 次，卖出备兑 Call ' + w.covered + ' 次'
          : '本段未接货，无法评价备兑效果'}{' '}
        · 期权缺价 {w.gaps} / {w.held} 天。{w.gaps > w.held * 0.1 ? '缺价超过 10%，结果慎用。' : ''}
        按成交日线估算 Delta 和交易摩擦，不含提前指派。
      </p>
      <div className="stats card">
        <div>
          <label>账户年化</label>
          <strong>{pct(w.cagr)}</strong>
          <p>净损益 {money2(w.pnl)}</p>
        </div>
        <div>
          <label>完整轮次胜率</label>
          <strong>{rate(w.win)}</strong>
          <p>
            {w.wins} 胜 / {w.rounds} 轮 · 接货后 {w.assignedWins} 胜 / {w.sold} 轮
          </p>
        </div>
        <div>
          <label>最长连续被套</label>
          <strong>{w.longest} 天</strong>
          <p>{w.longest ? w.lossStart + ' 至 ' + w.lossEnd : '无接货浮亏'}</p>
        </div>
        <div>
          <label>期末持股 · {w.shares} 股</label>
          <strong>{w.shares ? money2(w.open) : '—'}</strong>
          <p>本轮含权利金 · 仍套 {w.still} 天</p>
        </div>
      </div>
      <section className="card pm-list">
        <h2>
          <Help label="账户权益">同本金对照 · {periods[p]}</Help>
        </h2>
        <div className="scroll">
          <table>
            {title('方式|年化|最大回撤|账户最长未回峰|完整轮胜率|净损益|期末权益')}
            <tbody>
              {values.map((v, i) => (
                <tr key={names[i]} className={i === 0 ? 'picked' : ''}>
                  <td>
                    <b style={{ color: colors[i] }}>━ </b>
                    {names[i]}
                  </td>
                  <td>{pct(v.cagr)}</td>
                  <td>{pct(v.dd)}</td>
                  <td>{v.longest} 天</td>
                  <td>{rate(i === 0 ? w.win : i === 1 && pure.rounds ? pure.win : null)}</td>
                  <td>{money2(v.pnl)}</td>
                  <td>{money2(amount + v.pnl)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="between">
          <p>
            权益范围 {money(lo)} 至 {money(hi)} · 直接持有按复权价全额买入碎股
          </p>
          <p>Wheel 较纯卖 Put {money2(w.pnl - pure.pnl)}</p>
        </div>
        <svg viewBox="0 0 1000 145" width="100%" role="img" aria-label="四种方式账户权益">
          {curves.map((curve, i) => (
            <polyline
              key={i}
              points={curve
                .map(
                  (v, j) => (j * 1000) / (curve.length - 1) + ',' + (5 + (135 * (hi - v)) / (hi - lo || 1)),
                )
                .join(' ')}
              stroke={colors[i]}
              strokeWidth={i === 0 ? 2.6 : 1.6}
              fill="none"
              strokeDasharray={i === 1 ? '5 3' : undefined}
            />
          ))}
        </svg>
        <p>
          BOXX 收益 {money2(w.carry)} · Put {money2(w.putNet)} · 持股 {money2(w.stockNet)} · 分红{' '}
          {money2(w.dividend)} · Call {money2(w.callNet)}
        </p>
        <p>
          最高接货款 {money(w.delivery)} · 期末 BOXX {money2(w.box)} · 最长持股 {w.longHold} 天 · 亏损卖出{' '}
          {w.lossSales} 轮 · Put 滚仓 {w.rolled} 次
        </p>
        <div className="between">
          <button className="outline" onClick={() => cost(slip === 5 ? 10 : 5)}>
            {slip === 5 ? '检查摩擦加倍' : '收起压力测试'}
          </button>
          {slip === 10 && (
            <p>
              单边 10% 摩擦下 Wheel 年化 {pct(risk.cagr)}，回撤 {pct(risk.dd)}，最长被套 {risk.longest} 天
            </p>
          )}
        </div>
        <details>
          <summary>逐笔核账 · 权利金结清、接货、分红与 BOXX 余额</summary>
          <div className="scroll ladder">
            <table>
              {title('日期|动作|转入或转出|持股|BOXX 余额')}
              <tbody>
                {w.events.map((e, i) => (
                  <tr key={i}>
                    <td>{e.date}</td>
                    <td>{e.action}</td>
                    <td>{money2(e.flow)}</td>
                    <td>{e.shares}</td>
                    <td>{money2(e.box)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      </section>
      <section className="card pm-list">
        <div className="between">
          <h2>
            {symbol} 参数 · {sorted.length} 组
          </h2>
          <select aria-label="Wheel 样本" value={scope} onChange={(e) => filter(e.target.value)}>
            {['前段合格', '实际接货并卖 Call', '全部组合'].map((x) => (
              <option key={x}>{x}</option>
            ))}
          </select>
          <select aria-label="Wheel 排序" value={order} onChange={(e) => sort(e.target.value)}>
            {['前段评分', '年化', '胜率', '低回撤', '短被套'].map((x) => (
              <option key={x}>{x}</option>
            ))}
          </select>
        </div>
        <p>
          点击前 100 行之一套用。参数按天数 / Δ×100 / 止盈% / Put 滚仓天数排列，0
          表示关闭。同分先取前段年化较高者，再按参数枚举顺序，相同持仓路径可能对应多组参数。按复验结果筛选有事后偏差。
        </p>
        <div className="scroll ladder">
          <table>
            {title('Put · Call|前段分|年化|胜率|回撤|最长被套|接货|期末股数|纯卖年化')}
            <tbody>
              {sorted.slice(0, 100).map((x) => {
                const v = x[field]
                return (
                  <tr key={config(x.c)} className={row === x ? 'picked' : ''} onClick={() => choose(x.c)}>
                    <td>
                      <button className="link">{config(x.c)}</button>
                    </td>
                    <td>{x.ok ? x.score.toFixed(1) : '—'}</td>
                    <td>{pct(v.cagr)}</td>
                    <td>{rate(v.win)}</td>
                    <td>{pct(v.dd)}</td>
                    <td>{v.longest} 天</td>
                    <td>{v.assigned}</td>
                    <td>{v.shares}</td>
                    <td>{rate(x.plain[field])}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </section>
      <details className="card assumptions">
        <summary>被套、胜率和选参规则</summary>
        <p>
          接货后按本轮
          Put、Call、分红与股票的合计净损益判断，负值连续自然日计为被套，回本、卖出或样本截止时停止。亏损卖出不算解套。账户未回峰比较每日总权益与此前峰值，和持股被套分开。
        </p>
        <p>
          单张 Put 到期价内卖 BOXX 按行权价接 100 股，次日起卖备兑，守价模式跳过低于接货价的合约。Call
          到期价内按行权价交股，卖股款转回 BOXX。发生拆股时
          按拆股比例调整股数与接货价。除息日确认应收，派息日再投入。开仓权利金留现金，期权结清后净额转入或转出
          BOXX。
        </p>
        <p>
          次日按末笔成交价加减 5%（至少 1 美分，向上取整），另扣每张单边
          $0.65。缺价沿用旧估值并考虑内在价值。止盈信号次日有价退出，优先于 Put
          价内滚仓。到期优先结算，出入金假设无摩擦。无税、融资、提前指派或交割延迟。纯卖 Put
          按同参数到期内在价值净结算。
        </p>
        <p>
          前段完成至少 10 轮、持仓日 ≥40%、期权缺价 ≤10%、无额度平仓、跑赢 BOXX，且实际接过货并卖过
          Call。按胜率、年化增益、低回撤、短被套的标的内百分位等权排序。样本少时胜率不稳定。
        </p>
      </details>
    </>
  )
}
