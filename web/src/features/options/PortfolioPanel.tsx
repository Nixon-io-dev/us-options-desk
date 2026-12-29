import { ExecutionPanel } from './ExecutionPanel'
import Simulation from './portfolio.worker?worker&inline'
import { useEffect, useMemo, useState } from 'react'
import { type Snapshot } from './engine'
import { spreadPct, type Universe } from './sector'
import type { WheelFile } from './wheel'
import {
  ungated,
  buffers,
  delays,
  allFunds,
  sectors,
  type Fund,
  gaps,
  jointBooks,
  key,
  demand,
  type Costs,
  portfolio,
  reference,
  rule,
  optimize,
  type Plan,
} from './portfolio'
import { Column, Help } from './Explain'
import { money, pct, rate } from './format'

const head = (s: string) => (
  <thead>
    <tr>
      {s.split('|').map((t) => (
        <Column key={t}>{t}</Column>
      ))}
    </tr>
  </thead>
)
const label = (p: Plan) => p.order.map((t, i) => t + ' ×' + (p.lots?.[i] ?? 1)).join(' → ')
function snapshotCosts(s: Snapshot): Costs {
  return Object.fromEntries(allFunds.map((t) => [t, (reference(s, t)?.strike ?? Infinity) * 100]))
}
const periods = { all: '全期连续', a: '2024–25 选参', b: '2026 复验' }
const cash = (x: number) => money(x, 2)
const spacing = (n: number) => (n ? n + ' 天' : '不限')
const code = (p: Plan) => [...p.order].sort().join(' + ')
type Row = ReturnType<typeof optimize>['rows'][number]
type Result = ReturnType<typeof portfolio>
function Trend({ r, dates, base }: { r: Result; dates: string[]; base: number[] }) {
  const [cursor, point] = useState<number>()
  const i = cursor == null ? dates.length - 1 : Math.min(dates.length - 1, cursor)
  const lo = Math.min(...r.curve, ...base),
    hi = Math.max(...r.curve, ...base)
  const x = (j: number) => (j * 720) / (dates.length - 1),
    y = (v: number) => 140 - (126 * (v - lo)) / (hi - lo || 1)
  return (
    <section className="card joint-trend">
      <div className="between">
        <h2>
          <Help
            label="账户权益"
            note="横轴为交易日，纵轴为美元。实线包含 BOXX、持股、应收分红和期权浮盈亏，虚线是同本金只持有 BOXX。移动查看当日数据。"
          />
        </h2>
        <span>{dates[i]}</span>
      </div>
      <div className="between legend">
        <b>━ 组合 {money(r.curve[i])}</b>
        <span>┄ BOXX {money(base[i])}</span>
        <span>接货余量 {money(r.free[i])}</span>
      </div>
      <svg
        role="img"
        aria-label="组合账户与纯 BOXX 逐日权益"
        viewBox="0 0 720 154"
        width="100%"
        preserveAspectRatio="none"
        onPointerMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect()
          point(Math.max(0, Math.round(((e.clientX - rect.left) / rect.width) * (dates.length - 1))))
        }}
        onPointerLeave={() => point(undefined)}
      >
        {[0, 0.5, 1].map((k) => (
          <line key={k} x1="0" x2="720" y1={14 + 126 * k} y2={14 + 126 * k} stroke="var(--border)" />
        ))}
        {[r.curve, base].map((v, k) => (
          <polyline
            key={k}
            fill="none"
            stroke={k ? 'var(--muted)' : 'var(--accent)'}
            strokeWidth={k ? 1.6 : 2.4}
            strokeDasharray={k ? '5 4' : undefined}
            points={v.map((n, j) => x(j) + ',' + y(n)).join(' ')}
          />
        ))}
        <line x1={x(i)} x2={x(i)} y1={0} y2={150} stroke="var(--border-strong)" />
        <circle cx={x(i)} cy={y(r.curve[i])} r="4" fill="var(--accent)" />
      </svg>
      <div className="between">
        <p>{dates[0]}</p>
        <p>{dates.at(-1)}</p>
      </div>
    </section>
  )
}
function Stress({ snapshot, plan, amount }: { snapshot: Snapshot; plan: Plan; amount: number }) {
  const funds = plan.order
  const quotes = funds.map((t) => reference(snapshot, t))
  const total = quotes.every(Boolean) ? demand(plan, snapshotCosts(snapshot)) : null
  const required = total
  return (
    <section className="card joint-stress">
      <div className="between">
        <h2>
          <Help
            label="同时接货"
            note="假设短腿全部提前指派，按行权价 × 100 × 目标张数汇总。只看起始 BOXX，不叠加购买力、现金或权利金。"
          />
        </h2>
        <p>{snapshot.day} 指示快照</p>
      </div>
      <div className="between">
        <strong>
          {total == null
            ? '报价不全'
            : total > amount
              ? '接货缺口 ' + money(total - amount)
              : total + plan.buffer > amount
                ? '可接货，预留不足'
                : '接货及预留均可覆盖'}
        </strong>
        <span>模拟本金 {money(amount)}</span>
      </div>
      <div className="scroll">
        <table>
          {head('ETF|目标张数|行权价|接货资金|本金占比')}
          <tbody>
            {funds.map((t, i) => {
              const n = plan.lots?.[i] ?? 1,
                q = quotes[i]
              return (
                <tr key={t}>
                  <td>
                    {t} · {sectors[t]}
                  </td>
                  <td>{n} 张</td>
                  <td>{q ? money(q.strike, 2) : '—'}</td>
                  <td>{q ? money(q.strike * 100 * n) : '缺报价'}</td>
                  <td>{q ? pct((q.strike * 10000 * n) / amount, 1) : '—'}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <div className="allocation">
        {quotes.map((q, i) => (
          <span
            key={funds[i]}
            style={{
              width: (total ? (q.strike * 10000 * (plan.lots?.[i] ?? 1)) / total : 100 / funds.length) + '%',
            }}
          >
            {funds[i]} ×{plan.lots?.[i] ?? 1}
          </span>
        ))}
      </div>
      <p>
        {required == null
          ? '缺少目标合约'
          : label(plan) +
            ' 合计 ' +
            money(required) +
            '，' +
            (required > amount ? '超出 ' + money(required - amount) : '剩余 ' + money(amount - required)) +
            '。'}{' '}
        不含现金或融资。箭头表示开仓优先级，实际下单日还受间隔限制。
      </p>
      {quotes.some((q) => q && spreadPct(q) > 10) && (
        <p className="warn">有合约买卖价差超过 10%，接货可覆盖不代表能按模拟价成交。</p>
      )}
      <details>
        <summary>核对行权价和买卖价差</summary>
        <div className="scroll">
          <table>
            {head('ETF|到期|行权价|Δ|Bid / Ask|价差')}
            <tbody>
              {quotes.map((q, i) => (
                <tr key={funds[i]}>
                  <td>{funds[i]}</td>
                  {q ? (
                    <>
                      <td>{q.expiry}</td>
                      <td>{q.strike}</td>
                      <td>{q.delta?.toFixed(3)}</td>
                      <td>
                        {q.bid} / {q.ask}
                      </td>
                      <td>{pct(spreadPct(q))}</td>
                    </>
                  ) : (
                    <td colSpan={5}>无匹配</td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p>
          只测接货金额。选期限偏差 ≤3 天、绝对 Δ 偏差 ≤0.05 的虚值 Put，先看期限再看 Δ，不保证能按指示价成交。
        </p>
      </details>
    </section>
  )
}
type Props = { data: Universe; meta: WheelFile; snapshot: Snapshot }
type Run = { tested: number; ids: Fund[]; rows: Row[]; id: string }
type RecordRow = { id: string; amount: number; ids: Fund[]; first?: Row }
export function Portfolio({
  data,
  meta,
  snapshot,
  principal,
  setPrincipal,
}: Props & { principal: number; setPrincipal: (v: number) => void }) {
  const [input, edit] = useState(String(principal))
  const [pool, select] = useState<Fund[]>([])
  const [run, save] = useState<Run>()
  const [history, remember] = useState<RecordRow[]>([])
  const [failed, fail] = useState('')
  const amount = Number(input)
  const valid = Number.isSafeInteger(amount) && amount > 0 && amount <= 1_000_000_000
  const id = amount + '-' + pool.join() + '-' + snapshot.updated
  const costs = useMemo(() => snapshotCosts(snapshot), [snapshot])
  useEffect(() => {
    if (!valid) return
    let worker: Worker | undefined
    const timer = setTimeout(() => {
      setPrincipal(amount)
      try {
        worker = new Simulation()
      } catch {
        fail(id)
        return
      }
      fail('')
      worker.onmessage = ({ data: result }: MessageEvent<Run>) => {
        if (!worker) return
        save({ ...result, id })
        remember((old) =>
          [
            { id, amount, ids: result.ids, first: result.rows.find((x) => x.ok) },
            ...old.filter((x) => x.id !== id && x.id.endsWith('-' + snapshot.updated)),
          ].slice(0, 6),
        )
        worker?.terminate()
      }
      worker.onerror = () => fail(id)
      const ids = pool.length ? pool : allFunds
      const subset = (source: Record<string, unknown>) => Object.fromEntries(ids.map((t) => [t, source[t]]))
      worker.postMessage({
        data: { prices: data.prices, books: subset(data.books) },
        meta: subset(meta),
        amount,
        costs,
        pool,
      })
    }, 350)
    return () => {
      clearTimeout(timer)
      worker?.terminate()
      worker = undefined
    }
  }, [id, amount, pool, data, meta, valid, setPrincipal, costs, snapshot.updated])
  const ready = valid && run?.id === id
  const quotes = useMemo(() => allFunds.map((t) => ({ t, q: reference(snapshot, t) })), [snapshot])
  const selected = pool
  const total = quotes
    .filter(({ t }) => selected.includes(t))
    .reduce((n, { q }) => n + 100 * (q?.strike ?? NaN), 0)
  return (
    <div className="joint">
      <section className="card joint-budget">
        <div className="between">
          <div>
            <h2>XL 组合 · 模拟本金</h2>
            <p>全额 BOXX · 与单只 Wheel、ETF 接货筛选共用 · 输入后自动重跑</p>
          </div>
          <div className="inline">
            <label>
              美元
              <input
                aria-label="组合回测本金"
                type="number"
                min={1}
                max={1000000000}
                step={1}
                value={input}
                onChange={(e) => edit(e.target.value)}
              />
            </label>
            {[5000, 10000, 15000, 20000, 30000].map((n) => (
              <button
                key={n}
                className={amount === n ? 'primary' : 'outline'}
                onClick={() => edit(String(n))}
              >
                {n / 1000}k
              </button>
            ))}
          </div>
        </div>
        <div className="inline sector-pool">
          <button className={!pool.length ? 'primary' : 'outline'} onClick={() => select([])}>
            自动选池
          </button>
          {allFunds.map((t) => (
            <button
              key={t}
              className={pool.includes(t) ? 'primary' : 'outline'}
              aria-pressed={pool.includes(t)}
              disabled={pool.length === 3 && !pool.includes(t)}
              onClick={() => select(pool.includes(t) ? pool.filter((x) => x !== t) : [...pool, t])}
            >
              {t} {sectors[t]}
            </button>
          ))}
        </div>
        <div hidden={!valid}>
          <ExecutionPanel snapshot={snapshot} amount={valid ? amount : 0} pool={pool} />
        </div>
        <h2>历史 Wheel 回测 · 独立对照</h2>
        <p>
          历史成交日线没有逐日买卖盘。上方核价筛选只作用于当前快照，下方回测沿用各策略自己的行业分配、预留和成交成本假设，不代表当前可成交。
        </p>
        <p>
          {!pool.length
            ? '11 个板块 · 1–3 只共 1,111 种开仓顺序，自动分配整数张。'
            : '自选 1–3 只，点击已选板块可取消。'}{' '}
          入选要求同时接货后仍留足缓冲。缺报价仅供历史对照。
        </p>
        <details>
          <summary>
            11 个板块单张接货款 · {snapshot.day}
            {valid &&
              selected.length > 0 &&
              (Number.isFinite(total)
                ? ' · 池内各一张 ' +
                  money(total) +
                  (total > amount ? '，缺 ' + money(total - amount) : '，余 ' + money(amount - total))
                : ' · 池内报价不全')}
          </summary>
          <div className="scroll">
            <table>
              {head('ETF|到期|行权价|Δ|Bid / Ask|价差|接货资金')}
              <tbody>
                {quotes.map(({ t, q }) => (
                  <tr key={t}>
                    <td>
                      {t} {sectors[t]}
                    </td>
                    {q ? (
                      <>
                        <td>{q.expiry}</td>
                        <td>{q.strike}</td>
                        <td>{q.delta?.toFixed(3)}</td>
                        <td>
                          {q.bid} / {q.ask}
                        </td>
                        <td className={spreadPct(q) > 10 ? 'red' : ''}>{pct(spreadPct(q))}</td>
                        <td>{money(q.strike * 100)}</td>
                      </>
                    ) : (
                      <td colSpan={6}>无匹配报价</td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p>这里显示单张成本。组合按目标张数分别预留资金。</p>
        </details>
        <div aria-live="polite">
          {!valid ? (
            <p className="warn">请输入 1 至 10 亿的整数美元。</p>
          ) : failed === id ? (
            <p className="warn">计算失败，请核对行情或重新加载。</p>
          ) : !ready ? (
            <p>回测中…</p>
          ) : (
            <p>
              已测 {run.tested.toLocaleString()} 组 · 复验 {run.rows.length} 组 ·{' '}
              {run.rows.filter((x) => x.ok).length} 组通过筛选
            </p>
          )}
        </div>
        {history.length > 0 && (
          <div className="scroll">
            <table>
              {head(
                '模拟本金|标的池|历史组合与张数|到期间隔|开仓间隔|预留缓冲|全期年化|胜率|最大回撤|最长被套|同时接货',
              )}
              <tbody>
                {history.map((h) => {
                  const x = h.first
                  const free = x && Number.isFinite(demand(x.p, costs)) ? h.amount - demand(x.p, costs) : null
                  return (
                    <tr key={h.id}>
                      <td>{money(h.amount)}</td>
                      <td>{h.ids.length === 11 ? '全部 XL' : h.ids.join('/')}</td>
                      {x ? (
                        <>
                          <td>{label(x.p)}</td>
                          <td>{spacing(x.p.gap)}</td>
                          <td>{spacing(x.p.delay)}</td>
                          <td>{money(x.p.buffer)}</td>
                          <td>{pct(x.all.cagr)}</td>
                          <td>
                            {rate(x.all.win)} ({x.all.rounds}轮)
                          </td>
                          <td>{pct(x.all.dd)}</td>
                          <td>{x.all.trapped} 天</td>
                          <td className={free != null && free < x.p.buffer ? 'red' : ''}>
                            {free == null
                              ? '缺报价'
                              : free < 0
                                ? '缺 ' + money(-free)
                                : '余 ' + money(free) + (free < x.p.buffer ? ' · 不足预留' : '')}
                          </td>
                        </>
                      ) : (
                        <td colSpan={9}>无合格方案 · 保留 BOXX 作为对照</td>
                      )}
                    </tr>
                  )
                })}
              </tbody>
            </table>
            <p>
              最近 6 次模拟 · 组合按前段四项等权评分，接货按 {snapshot.day} 匹配 Put
              的目标张数，未计融资。下方可单独调整规则。
            </p>
          </div>
        )}
      </section>
      {ready && (
        <Detail
          key={id}
          data={data}
          meta={meta}
          snapshot={snapshot}
          amount={amount}
          funds={run.ids}
          rows={run.rows}
        />
      )}
    </div>
  )
}
function Detail({
  data,
  meta,
  snapshot,
  amount,
  funds,
  rows,
}: Props & { amount: number; funds: Fund[]; rows: Row[] }) {
  const orders = useMemo(() => [...new Set(rows.map((x) => x.p.order.join()))], [rows])
  const books = useMemo(() => jointBooks(data, meta, 5, funds), [data, meta, funds])
  const initial = rows[0].p
  const [p, set] = useState(initial),
    [period, show] = useState<keyof typeof periods>('all')
  const [filter, limit] = useState(rows[0].ok ? '按组合精选' : '全部方案'),
    [order, sort] = useState('前段评分'),
    [page, more] = useState(0)
  const book = books[period],
    r = useMemo(() => portfolio(book, p, true, amount), [book, p, amount])
  const costs = useMemo(() => snapshotCosts(snapshot), [snapshot])
  const current = rows.find((row) => key(row.p) === key(p))
  const raw = useMemo(() => ungated(book, amount, p.order, p.lots), [book, amount, p.order, p.lots])
  const one = useMemo(
    () => (p.lots?.some((n) => n > 1) ? portfolio(book, { ...p, lots: undefined }, false, amount) : null),
    [book, p, amount],
  )
  const usd = book[funds[0]]
  const base = usd.days.map((d) => (amount * data.prices[d.date].BOXX) / data.prices[usd.days[0].date].BOXX)
  const [double, toggle] = useState(false)
  const stress = useMemo(
    () => (double ? portfolio(jointBooks(data, meta, 10, funds)[period], p, false, amount) : null),
    [data, meta, p, period, double, amount, funds],
  )
  const [events, view] = useState('交割与分红')
  const ledger = r.ledger.filter(
    (e) =>
      events === '全部记录' || (events === '交割与分红' ? !/开仓|净额/.test(e.action) : events === e.symbol),
  )
  const rank = (x: Row) =>
    order === '前段评分'
      ? x.score
      : order === '年化'
        ? x[period].cagr
        : order === '胜率'
          ? (x[period].win ?? -1)
          : order === '低回撤'
            ? -x[period].dd
            : order === '短被套'
              ? -x[period].trapped
              : x[period].minFree
  const groups = [...new Set(rows.map((x) => code(x.p)))].sort()
  const selected = rows
    .filter((x, i) =>
      filter === '按组合精选'
        ? x.ok && rows.findIndex((y) => y.ok && code(y.p) === code(x.p)) === i
        : filter === '全部方案' || code(x.p) === filter,
    )
    .sort((x, y) => rank(y) - rank(x))
  const pick = (plan: Plan) => {
    set(plan)
    document.getElementById('joint-settings')?.scrollIntoView({ block: 'start' })
  }
  const change = (id: string) => set(rows.find((x) => x.p.order.join() === id)!.p)
  return (
    <div className="joint">
      <div className="between joint-title">
        <div>
          <h1>{label(p)}</h1>
          <p>
            共享模拟 BOXX 底仓 · 按目标张数卖 Put，余款持有 BOXX · {usd.days[0].date} 至{' '}
            {usd.days.at(-1)!.date}
          </p>
        </div>
        <div className="switch">
          {(Object.keys(periods) as (keyof typeof periods)[]).map((k) => (
            <button key={k} className={k === period ? 'chosen' : ''} onClick={() => show(k)}>
              {periods[k]}
            </button>
          ))}
        </div>
      </div>
      <div className="joint-top">
        <Stress amount={amount} plan={p} snapshot={snapshot} />
        <section id="joint-settings" className="card joint-setup">
          <div className="between">
            <h2>资金与开仓规则</h2>
            <div className="inline">
              <button className="link" onClick={() => set(initial)}>
                {rows[0].ok ? '恢复历史首选' : '重置示例'}
              </button>
              {[2, 3].map((n) => {
                const hit = rows.find((x) => x.p.order.length === n && x.ok)
                return (
                  hit && (
                    <button key={n} className="link" onClick={() => set(hit.p)}>
                      {n} 只首选
                    </button>
                  )
                )
              })}
            </div>
          </div>
          {one && (
            <p>
              相同顺序与间隔下，每只一张年化 {pct(one.cagr)}、回撤 {pct(one.dd)}。当前张数年化 {pct(r.cagr)}
              、回撤 {pct(r.dd)}。
            </p>
          )}
          <div className="inline">
            {p.order.map((t, i) => {
              const n = p.lots?.[i] ?? 1
              const adjust = (delta: number) =>
                set({ ...p, lots: p.order.map((_, j) => (p.lots?.[j] ?? 1) + (j === i ? delta : 0)) })
              return (
                <div key={t} className="inline">
                  <button
                    className="outline"
                    aria-label={t + ' 减一张'}
                    disabled={n <= 1}
                    onClick={() => adjust(-1)}
                  >
                    −
                  </button>
                  <b>
                    {t} ×{n}
                  </b>
                  <button
                    className="outline"
                    aria-label={t + ' 加一张'}
                    disabled={demand(p, costs) + p.buffer + (costs[t] ?? Infinity) > amount}
                    onClick={() => adjust(1)}
                  >
                    +
                  </button>
                </div>
              )
            })}
          </div>
          <div className="joint-fields">
            <label>
              <Help label="开仓优先级" />
              <select value={p.order.join()} onChange={(e) => change(e.target.value)}>
                {orders.map((o) => (
                  <option key={o} value={o}>
                    {o.split(',').join(' → ')}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <Help label="预留缓冲" />
              <select value={p.buffer} onChange={(e) => set({ ...p, buffer: +e.target.value })}>
                {buffers.map((n) => (
                  <option key={n} value={n}>
                    {money(n)}
                  </option>
                ))}
              </select>
            </label>
            {(
              [
                ['到期间隔', 'gap', gaps],
                ['开仓间隔', 'delay', delays],
              ] as const
            ).map(([t, k, items]) => (
              <label key={k}>
                <Help label={t} />
                <select
                  disabled={p.order.length === 1}
                  value={p[k]}
                  onChange={(e) => set({ ...p, [k]: +e.target.value })}
                >
                  {items.map((n) => (
                    <option key={n} value={n}>
                      {spacing(n)}
                      {n && k === 'delay' ? '（交易日）' : ''}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          </div>
          <p>
            预算上限 {money(Math.max(0, amount - p.buffer))}。持股按接货成本占用，未到期 Put
            按全额接货款预留，不足时减张，少于一张则跳过。
          </p>
          <p>
            所选标的各自开仓、不共用限额时，本段有 {raw.over} 个交易日占用超过本金。{raw.date} 峰值{' '}
            {money(raw.peak)}，超出 {money(Math.max(0, raw.peak - amount))}。
          </p>
        </section>
      </div>
      <div className="joint-kpis card">
        {[
          [
            '年化收益',
            pct(r.cagr),
            '较纯 BOXX ' + (r.extra > 0 ? '+' : '') + r.extra.toFixed(2) + ' 个百分点',
          ],
          ['完整轮胜率', rate(r.win), r.wins + ' 胜 / ' + r.rounds + ' 轮 · 接货 ' + r.assigned + ' 次'],
          ['最大回撤', pct(r.dd), '账户最长未回峰 ' + r.longest + ' 天'],
          [
            '最长被套',
            r.trapped + ' 天',
            '已交股 ' + r.sold + ' 次 · 期末持股 ' + r.legs.reduce((a, l) => a + l.shares, 0) + ' 股',
          ],
          ['最低余量', money(r.minFree), r.minDay || '全期空仓'],
        ].map(([name, value, note]) => (
          <div key={name}>
            <Help label={name} />
            <strong>{value}</strong>
            <p>{note}</p>
          </div>
        ))}
      </div>
      {(!current?.ok || r.missing > r.held * 0.1 || r.unsafe > 0 || r.forced > 0) && (
        <p className="warn">
          {!current ? '手动测算，未参与本轮排名。' : '仅作对照，未通过接货、历史门槛或本段风险检查。'}
        </p>
      )}
      <div className="joint-mid">
        <Trend r={r} base={base} dates={usd.days.map((d) => d.date)} />
        <section className="card">
          <div className="between">
            <h2>资金压力</h2>
            <p>峰值日 {r.peakDay || '—'}</p>
          </div>
          <div className="joint-line">
            <Help label="峰值占用" />
            <b>
              {money(r.peakUse)} / {money(amount)}
            </b>
          </div>
          <div className="usage">
            <i style={{ width: pct((100 * r.peakShares) / amount) }} />
            <i style={{ width: pct((100 * r.peakPuts) / amount) }} />
          </div>
          <div className="between">
            <p>持股成本 {money(r.peakShares)}</p>
            <p>Put 预留 {money(r.peakPuts)}</p>
            <p>剩余预算 {money(amount - r.peakUse)}</p>
          </div>
          {(
            [
              ['同日指派', r.simultaneous + ' 次'],
              ['重叠持股', r.multi + ' 天'],
              ['卖 Put 张数', r.contracts + ' 张'],
              ['减张开仓', r.reduced + ' 次'],
              ['资金拦截', r.skipped + ' 次'],
              ['间隔拦截', r.spaced + ' 次'],
            ] as const
          ).map(([k, n]) => (
            <div key={k} className="joint-line">
              <Help label={k} />
              <b>{n}</b>
            </div>
          ))}
        </section>
      </div>
      <section className="card pm-list">
        <div className="between">
          <h2>组合对照 · {rows.length} 个方案</h2>
          <div className="inline">
            <select
              aria-label="组合范围"
              value={filter}
              onChange={(e) => {
                limit(e.target.value)
                more(0)
              }}
            >
              {['按组合精选', ...groups, '全部方案'].map((v) => (
                <option key={v}>{v}</option>
              ))}
            </select>
            <select
              aria-label="组合排序"
              value={order}
              onChange={(e) => {
                sort(e.target.value)
                more(0)
              }}
            >
              {['前段评分', '年化', '胜率', '低回撤', '短被套', '高余量'].map((v) => (
                <option key={v}>{v}</option>
              ))}
            </select>
          </div>
        </div>
        <p>
          精选仅显示能覆盖快照接货额和预留的合格组合，每个标的集合取一组。点击行套用。相同资金路径可能对应多个设置，事后排序含复验信息。
        </p>
        <div className="scroll ladder">
          <table>
            {head('开仓顺序与张数|到期间隔|开仓间隔|预留|前段分|年化|胜率|回撤|最长被套|最低余量|2026 年化')}
            <tbody>
              {selected.slice(page, page + 40).map((x) => {
                const v = x[period]
                return (
                  <tr key={key(x.p)} className={x === current ? 'picked' : ''} onClick={() => pick(x.p)}>
                    <td>
                      <button className="link">{label(x.p)}</button>
                    </td>
                    <td>{spacing(x.p.gap)}</td>
                    <td>{spacing(x.p.delay)}</td>
                    <td>{money(x.p.buffer)}</td>
                    <td>{x.ok ? x.score.toFixed(1) : '—'}</td>
                    <td>
                      <b>{pct(v.cagr)}</b>
                    </td>
                    <td>{rate(v.win)}</td>
                    <td>{pct(v.dd)}</td>
                    <td>{v.trapped} 天</td>
                    <td>{money(v.minFree)}</td>
                    <td>{pct(x.b.cagr)}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        {selected.length > 40 && (
          <div className="between">
            <button className="link" disabled={!page} onClick={() => more(page - 40)}>
              上一页
            </button>
            <p>
              {page + 1}–{Math.min(selected.length, page + 40)} / {selected.length}
            </p>
            <button className="link" disabled={page + 40 >= selected.length} onClick={() => more(page + 40)}>
              下一页
            </button>
          </div>
        )}
      </section>
      <section className="card pm-list">
        <div className="between">
          <h2>逐只核账 · {label(p)}</h2>
          <p>
            账户净损益 {cash(r.pnl)} · 其中 BOXX {cash(r.carry)}
          </p>
        </div>
        <div className="scroll">
          <table>
            {head('ETF|净贡献|胜 / 轮|接货 / 卖出|最高接货|最长被套|期末持股|缺价 / 持仓')}
            <tbody>
              {r.legs.map((l) => (
                <tr key={l.symbol}>
                  <td>{l.symbol}</td>
                  <td>{cash(l.net)}</td>
                  <td>
                    {l.wins} / {l.rounds}
                  </td>
                  <td>
                    {l.assigned} / {l.sold}
                  </td>
                  <td>{money(l.delivery)}</td>
                  <td>{l.longest} 天</td>
                  <td>{l.shares} 股</td>
                  <td>
                    {l.gaps} / {l.held}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <details>
          <summary>账户流水 · 期末 BOXX {cash(r.box)}</summary>
          <select aria-label="流水筛选" value={events} onChange={(e) => view(e.target.value)}>
            {['交割与分红', '全部记录', ...funds].map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
          <div className="scroll ladder">
            <table>
              {head('日期|ETF|动作|转入或转出|持股|BOXX 余额')}
              <tbody>
                {ledger.map((e, i) => (
                  <tr key={i}>
                    <td>{e.date}</td>
                    <td>{e.symbol}</td>
                    <td>{e.action}</td>
                    <td>{cash(e.flow)}</td>
                    <td>{e.shares}</td>
                    <td>{cash(e.box)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
        <details onToggle={(e) => toggle(e.currentTarget.open)}>
          <summary>成本压力与回测假设</summary>
          {stress && (
            <p>
              单边交易摩擦由 5% 提高至 10% 后，年化 {pct(stress.cagr)}，回撤 {pct(stress.dd)}，最长被套{' '}
              {stress.trapped} 天。
            </p>
          )}
          {funds.map((id) => {
            const c = rule(id)
            return (
              <p key={id}>
                {id} · Put {c.term} 天 |Δ| {c.delta / 100}，{c.take ? c.take + '% 止盈' : '不止盈'} · Call{' '}
                {c.ct} 天 Δ {c.cd / 100}，{c.profit ? c.profit + '% 止盈' : '不止盈'}
              </p>
            )
          })}
          <p>
            每次最多卖目标张数，按可用金额向下取整。同批多张算一轮，接货后按持股数备兑。使用各板块固定参数，Put
            不滚仓，Call 不低于接货价。成交日线估算 Delta，次日成交价单边调整 5%，每张
            $0.65。缺价延续旧估值并考虑内在价值。只按日终模拟，忽略提前指派、交收延迟、税与融资，BOXX
            可按复权价变现。
          </p>
          <p>
            首轮不预留、不限间隔。本金不超过 3 万美元枚举快照可覆盖的整张组合，更高本金按区间抽样。综合前 24
            及各规模前 6 再测间隔与缓冲。保留前 250 及每个标的集合首行复验，自选池全部复验。2024–25 至少完成
            10 轮，有接货、每只实际开过仓、缺价 ≤10%、无额度平仓或资金缺口且跑赢
            BOXX。年化增益、已结胜率、低回撤和短被套等权按百分位排名。2026 从空仓独立复验。
          </p>
        </details>
      </section>
    </div>
  )
}
