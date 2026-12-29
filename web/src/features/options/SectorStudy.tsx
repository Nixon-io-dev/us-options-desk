import { Column } from './Explain'
import { useEffect, useMemo, useState } from 'react'
import type { Snapshot } from './engine'
import { money, pct, rate } from './format'
import { terms, deltas } from './replay'
import { period, rolls, takes, type Rule } from './putGrid'
import { liquid, spreadPct, studySector, sectorRun, frictions, type Universe } from './sector'

const asset: Record<string, string> = {
  XLF: '美国金融 · 银行、保险等，受信用周期影响',
  XLE: '能源 · 油气集中，盈利随商品周期波动',
  XLP: '必需消费 · 防御行业，仍有估值与成本压力',
  XLB: '材料',
  XLI: '工业',
  XLK: '科技',
  XLRE: '房地产',
  XLU: '公用事业',
  XLV: '医疗',
  XLC: '通信服务 · 大型平台集中',
  XLY: '可选消费 · 依赖消费景气',
  TLT: '美国长期国债 · 适合愿意承担长久期波动的配置，利率上升会压低价格',
  EFA: '海外发达市场股票 · 分散美国股票敞口，承担汇率风险',
  EEM: '新兴市场股票 · 地区、政策与汇率风险',
  HYG: '高收益公司债 · 经济下行时违约风险上升',
  GDX: '金矿股 · 经营及金价双重风险，行业集中',
  KRE: '区域银行 · 融资、存款与信用风险集中',
}
const label = (c: Rule) =>
  [
    c.symbol,
    c.term + '天',
    'Δ ' + c.delta / 100,
    c.take ? c.take + '%止盈' : '不止盈',
    c.roll ? c.roll + '天滚' : '不滚',
  ].join(' / ')
const pp = (v: number) => (Number.isFinite(v) ? (v > 0 ? '+' : '') + v.toFixed(2) : '—')
const header = (cols: string) => (
  <thead>
    <tr>
      {cols.split('|').map((t) => (
        <Column key={t}>{t}</Column>
      ))}
    </tr>
  </thead>
)
export function SectorStudy({ snapshot, amount }: { snapshot: Snapshot; amount: number }) {
  const [data, save] = useState<Universe>(),
    [error, fail] = useState(false)
  useEffect(() => {
    let stopped = false
    async function load() {
      const el = document.getElementById('sector-data')
      const v: Universe = el ? JSON.parse(el.textContent!) : await fetch('./sector.json').then((r) => r.json())
      if (
        !v.books ||
        !v.holding ||
        !Object.keys(v.books).length ||
        Object.values(v.books).some(
          (days) => days.length !== Object.keys(v.prices).length || days.some((d) => !v.prices[d.date]?.BOXX),
        )
      )
        throw Error()
      if (!stopped) save(v)
    }
    void load().catch(() => {
      if (!stopped) fail(true)
    })
    return () => {
      stopped = true
    }
  }, [])
  if (error)
    return (
      <p className="warn">
        ETF 历史文件缺失或不完整，请运行 make options-sectors DOWNLOAD=1 并重建离线版。其他页仍可使用。
      </p>
    )
  return data ? (
    <Study amount={amount} data={data} snapshot={snapshot} />
  ) : (
    <p>核对 ETF 成交日线与 BOXX 日历…</p>
  )
}
function Study({ data, snapshot, amount }: { data: Universe; snapshot: Snapshot; amount: number }) {
  const rows = useMemo(() => studySector(data, 5, amount), [data, amount])
  const stressed = useMemo(
    () => new Map(studySector(data, 10, amount).map((x) => [label(x.c), x.all.extra])),
    [data, amount],
  )
  const [c, select] = useState<Rule>(
    () =>
      rows.find(
        (x) => x.c.symbol === 'TLT' && x.c.term === 45 && x.c.delta === 20 && !x.c.take && x.c.roll === 3,
      )?.c ?? rows[0].c,
  )
  const [scope, filter] = useState('综合候选'),
    [order, sort] = useState('前段评分')
  const [cap, limit] = useState(100),
    [maxSpread, spread] = useState(10)
  const picked = rows.find((x) => label(x.c) === label(c))!
  const { all } = picked,
    s = c.symbol
  const days = data.books[s],
    base = period(days, data.prices).base
  const ledger = sectorRun(frictions(days, 5), data.prices, c, true, amount)
  const stress = sectorRun(frictions(days, 10), data.prices, c, false, amount)
  const quotes = liquid(snapshot, s)
  const match = quotes.filter(
    (q) => Math.abs(q.dte - c.term) <= 3 && Math.abs(Math.abs(q.delta!) * 100 - c.delta) <= 5,
  )
  const hold = data.holding[s]
  const candidates = rows.filter(
    (x) =>
      x.ok &&
      x.check &&
      x.all.extra > 0 &&
      x.b.extra > 0 &&
      stressed.get(label(x.c))! > 0 &&
      x.all.maxDelivery <= (amount * cap) / 100 &&
      snapshot.prices[x.c.symbol] >= 50 &&
      snapshot.prices[x.c.symbol] <= 150 &&
      liquid(snapshot, x.c.symbol).some(
        (q) =>
          spreadPct(q) <= maxSpread &&
          q.strike * 100 <= (amount * cap) / 100 &&
          Math.abs(q.dte - x.c.term) <= 3 &&
          Math.abs(Math.abs(q.delta!) * 100 - x.c.delta) <= 5,
      ),
  )
  const shortlist = candidates.filter((x, i) => candidates.findIndex((y) => y.c.symbol === x.c.symbol) === i)
  const scans = Object.keys(data.books)
    .map((id) => {
      const book = liquid(snapshot, id)
      const tight = book.filter((q) => spreadPct(q) <= maxSpread && 100 * q.strike <= (amount * cap) / 100)
      const best = rows.find((x) => x.c.symbol === id && x.ok && x.a.maxDelivery <= (amount * cap) / 100)
      return { id, book, tight, best }
    })
    .sort((a, b) => b.tight.length - a.tight.length || (b.best?.score ?? 0) - (a.best?.score ?? 0))
  const outside = Object.entries(snapshot.prices).filter(
    ([id, p]) => id.startsWith('XL') && (p < 50 || p > 150),
  )
  const score = (x: typeof picked) =>
    order === '前段评分'
      ? x.score
      : order === '低接货款'
        ? -x.all.maxDelivery
        : order === '低回撤'
          ? -x.all.dd
          : order === '胜率'
            ? x.all.win
            : x.all.extra
  const filtered = rows
    .filter(
      (x) =>
        x.all.maxDelivery <= (amount * cap) / 100 &&
        (scope === '综合候选'
          ? candidates.includes(x)
          : scope === '本标的全部'
            ? x.c.symbol === s
            : scope === '前段合格'
              ? x.ok
              : scope === '复验仍增收'
                ? x.ok && x.check && x.b.extra > 0 && x.all.extra > 0
                : x.ok &&
                  x.check &&
                  liquid(snapshot, x.c.symbol).some(
                    (q) =>
                      spreadPct(q) <= maxSpread &&
                      q.strike * 100 <= (amount * cap) / 100 &&
                      Math.abs(q.dte - x.c.term) <= 3 &&
                      Math.abs(Math.abs(q.delta!) * 100 - x.c.delta) <= 5,
                  )),
    )
    .sort((x, y) => score(y) - score(x))
  return (
    <div className="pmcc leaps sector">
      <div className="title between">
        <div>
          <h1>ETF 接货筛选 · 单卖 Put</h1>
          <p>
            模拟本金 {money(amount)} BOXX · 一张 · {days[0].date} 至 {days.at(-1)!.date} · 纯 BOXX 年化{' '}
            {pct(base)} · {rows.length} 组
          </p>
        </div>
      </div>
      <p className="warn">
        历史采用 Alpaca 实际成交日线，Delta 与买卖成本为估算。{snapshot.day}{' '}
        指示报价仅用于成交筛选。年化差为组合年化减纯 BOXX 年化，单位为百分点。
      </p>
      <section className="card pm-list">
        <h2>综合候选 · {candidates.length} 组，按标的展示前段最高分</h2>
        <p>
          事后筛选，已使用复验结果。要求全期与复验均增收、全期单边摩擦升至 10%
          仍增收，且有匹配快照。报价与接货限制可在下方调整。
        </p>
        {shortlist.length ? (
          <div className="scroll">
            <table>
              {header('点击查看|胜率|年化|年化差|账户回撤|最高接货|2026 年化差|ETF 长期回撤')}
              <tbody>
                {shortlist.map((x) => (
                  <tr
                    key={x.c.symbol}
                    className={label(x.c) === label(c) ? 'picked' : ''}
                    onClick={() => select(x.c)}
                  >
                    <td>
                      <button className="link">{label(x.c)}</button>
                    </td>
                    <td>{pct(x.all.win)}</td>
                    <td>{rate(x.all.cagr)}</td>
                    <td>{pp(x.all.extra)}</td>
                    <td>{pct(x.all.dd)}</td>
                    <td>{money(x.all.maxDelivery)}</td>
                    <td>{pp(x.b.extra)}</td>
                    <td>{pct(data.holding[x.c.symbol].dd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="warn">没有同时满足报价、收益和接货要求的组合。</p>
        )}
      </section>
      <section className="card pm-list">
        <div className="between">
          <h2>全部 ETF · 点击查看前段首选</h2>
          <select aria-label="价差上限" value={maxSpread} onChange={(e) => spread(+e.target.value)}>
            {[5, 10, 15, 20].map((n) => (
              <option key={n} value={n}>
                相对价差 ≤{n}%
              </option>
            ))}
          </select>
          <select aria-label="接货上限" value={cap} onChange={(e) => limit(+e.target.value)}>
            {[40, 50, 60, 80, 100].map((n) => (
              <option key={n} value={n}>
                接货 ≤{money((amount * n) / 100)}
              </option>
            ))}
          </select>
        </div>
        <p>
          可选报价取 7–63 天、|Δ| 0.05–0.35，数量按价差与接货上限过滤。前段首选只按 2024–25
          数据和前段接货上限选出，未必有对应的窄价差合约。
        </p>
        <div className="scroll ladder">
          <table>
            {header('ETF|价格|可选 / 双边|最窄价差|前段分|全期胜率|年化差|回撤|最高接货|2026 年化差')}
            <tbody>
              {scans.map(({ id, book, tight, best: x }) => (
                <tr
                  key={id}
                  className={s === id ? 'picked' : ''}
                  onClick={() => select(x?.c ?? { ...c, symbol: id })}
                >
                  <td>
                    <button className="link">{id}</button>
                  </td>
                  <td>{snapshot.prices[id] ? money(snapshot.prices[id], 2) : '缺价'}</td>
                  <td>
                    {tight.length} / {book.length}
                  </td>
                  <td>{book.length ? pct(spreadPct(book[0])) : '—'}</td>
                  {x ? (
                    <>
                      <td>{x.score.toFixed(1)}</td>
                      <td>{pct(x.all.win)}</td>
                      <td>{pp(x.all.extra)}</td>
                      <td>{pct(x.all.dd)}</td>
                      <td>{money(x.all.maxDelivery)}</td>
                      <td>
                        {pp(x.b.extra)}
                        {!x.check ? ' *' : ''}
                      </td>
                    </>
                  ) : (
                    <td colSpan={6}>无合格参数 · 仍可查报价</td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p>
          * 复验样本或报价不足，或触发模拟额度平仓。价格范围外{' '}
          {outside.map(([id, p]) => id + ' ' + money(p, 2)).join(' · ')}
        </p>
      </section>
      <section className="card pm-list">
        <h2>
          {s} · {asset[s]}
        </h2>
        <p>
          直接持有 {s} · {hold.start} 至 {hold.end} 复权年化 {pct(hold.cagr)}，最大回撤 {pct(hold.dd)}
          。下面的期权回测按到期净结算，未包含接货后持股风险。
        </p>
        <div className="controls">
          {(
            [
              ['目标天数', 'term', terms],
              ['绝对 Δ', 'delta', deltas],
              ['止盈 %', 'take', takes],
              ['价内滚仓天数', 'roll', rolls],
            ] as const
          ).map(([title, k, items]) => (
            <label key={k}>
              {title}
              <select value={c[k]} onChange={(e) => select({ ...c, [k]: +e.target.value })}>
                {items.map((v) => (
                  <option key={v} value={v}>
                    {v ? (k === 'delta' ? v / 100 : v) : '关闭'}
                  </option>
                ))}
              </select>
            </label>
          ))}
        </div>
        <p>
          {label(c)} · {picked.ok ? '前段合格' : '前段未通过'} ·{' '}
          {picked.check ? '复验样本合格' : '样本或缺价、额度不达标，慎用'} ·{' '}
          {all.maxDelivery > (amount * cap) / 100
            ? '超所选接货上限'
            : '最高接货后按本金剩 ' + money(amount - all.maxDelivery)}
        </p>
        <div className="scroll">
          <table>
            {header('独立起跑|胜率|轮数|年化|年化差|回撤|最高接货|价内到期|滚仓|最差轮|缺价 / 持仓|期权净额')}
            <tbody>
              {[picked.a, picked.b, all, stress].map((r, i) => (
                <tr key={i} className={i === 2 ? 'picked' : ''}>
                  <td>{['2024–25 选参', '2026 复验', '全期连续', '全期 10% 摩擦'][i]}</td>
                  <td>{r.rounds ? pct(r.win) : '—'}</td>
                  <td>{r.rounds}</td>
                  <td>{rate(r.cagr)}</td>
                  <td>{pp(r.extra)}</td>
                  <td>{pct(r.dd)}</td>
                  <td>{money(r.maxDelivery)}</td>
                  <td>{r.expiredITM}</td>
                  <td>{r.rolled}</td>
                  <td>{r.rounds ? money(r.worst, 2) : '—'}</td>
                  <td>
                    {r.gaps} / {r.held}
                  </td>
                  <td>{money(r.net, 2)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="warn">
          {match.some((q) => spreadPct(q) <= maxSpread && q.strike * 100 <= (amount * cap) / 100)
            ? '快照有符合当前限制的合约，仍需券商核价。'
            : '当前参数没有同时满足价差与接货上限的合约。'}{' '}
          优先展示参数匹配项，再按价差展示最多 6 份报价，含超限项。
        </p>
        <div className="scroll">
          <table>
            {header('到期|天数|行权价|Δ|Bid|Ask|价差|接货款|占底仓|匹配当前参数及限制')}
            <tbody>
              {[...new Set([...match.slice(0, 1), ...quotes])].slice(0, 6).map((q) => (
                <tr key={q.code}>
                  <td>{q.expiry}</td>
                  <td>{q.dte}</td>
                  <td>{q.strike}</td>
                  <td>{q.delta?.toFixed(3)}</td>
                  <td>{money(q.bid, 2)}</td>
                  <td>{money(q.ask, 2)}</td>
                  <td>{pct(spreadPct(q))}</td>
                  <td>{money(q.strike * 100)}</td>
                  <td>{pct((q.strike * 10000) / amount)}</td>
                  <td>
                    {match.includes(q) && spreadPct(q) <= maxSpread && q.strike * 100 <= (amount * cap) / 100
                      ? '是'
                      : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <details>
          <summary>
            全期流水 · {ledger.open ? '期末持仓' : '期末空仓'} · 额度跳过 {all.blocked} 次
          </summary>
          <div className="scroll ladder">
            <table>
              {header('开仓|合约|到期|结清|原因|单笔净额')}
              <tbody>
                {ledger.trades.map((t) => (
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
          <h2>参数比较 · {filtered.length} 组</h2>
          <select aria-label="样本筛选" value={scope} onChange={(e) => filter(e.target.value)}>
            {['综合候选', '本标的全部', '前段合格', '复验仍增收', '当前窄价差'].map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
          <select aria-label="排序" value={order} onChange={(e) => sort(e.target.value)}>
            {['前段评分', '胜率', '额外年化', '低回撤', '低接货款'].map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </div>
        <p>接货上限按全期筛选。复验、全期排序与快照过滤均含事后信息，不能作为独立验证。</p>
        <div className="scroll ladder">
          <table>
            {header('点击套用|前段分|胜率|年化差|回撤|最高接货|价内到期|2026 年化差')}
            <tbody>
              {filtered.map((x) => (
                <tr key={label(x.c)} className={x === picked ? 'picked' : ''} onClick={() => select(x.c)}>
                  <td>
                    <button className="link">{label(x.c)}</button>
                  </td>
                  <td>{x.ok ? x.score.toFixed(1) : '—'}</td>
                  <td>{x.all.rounds ? pct(x.all.win) : '—'}</td>
                  <td>{pp(x.all.extra)}</td>
                  <td>{pct(x.all.dd)}</td>
                  <td>{money(x.all.maxDelivery)}</td>
                  <td>{x.all.expiredITM}</td>
                  <td>
                    {pp(x.b.extra)}
                    {!x.check ? ' *' : ''}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      <details className="card assumptions">
        <summary>模拟口径与限制</summary>
        <p>
          期限偏差 ≤3 天、估算 |Δ| 偏差 ≤0.05。用当日虚值 Put 末笔价反推零利率零分红欧式
          Delta，信号和次日开仓均需 ≥10 张、≥2 笔。跳过跨拆股合约。每腿末笔价单边扣 5% 向上取整至分、最低 1
          美分，另收 $0.65。缺价沿用旧估值并考虑内在价值下限。成交不同步，回撤可能低估。
        </p>
        <p>
          BOXX 复权计收益，接货额不超过本金与当日底仓较小值，模拟可用 50%、占名义
          20%，非券商承诺。止盈按含费净收入，止盈优先于价内滚仓，下一有价日执行，无更远合约则退出。滚仓合并胜负，到期按内在价值净结清，不模拟接股后的持有、提前指派、税或融资。
        </p>
        <p>
          前段至少 12 轮、持仓 ≥40%、缺价 ≤10%、未触发额度平仓且跑赢
          BOXX。胜率、额外年化、低回撤、低最高接货额按百分位等权。复验至少 5 轮、持仓
          ≥40%，复验和全期均要求缺价 ≤10% 且无额度平仓。
        </p>
      </details>
    </div>
  )
}
