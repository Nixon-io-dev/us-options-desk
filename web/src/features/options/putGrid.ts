import { benchmark, type Books } from './compare'
import { cents } from './engine'
import { capital, fee, firstTest, lastDate } from './pmcc'
import { annual, deltas, terms, type Day, type Prices } from './replay'
import { ticket, intrinsic, legName } from './income'

export const widths = [0, 2, 3, 5, 10],
  takes = [0, 25, 50, 75],
  rolls = [0, 3, 7]
export type Rule = { symbol: string; term: number; delta: number; width: number; take: number; roll: number }
type Order = NonNullable<ReturnType<typeof ticket>>
type Batch = { days: Day[]; returns: number[]; base: number }
export function period(days: Day[], prices: Prices): Batch {
  const base = benchmark(days, prices, 'BOXX', capital)?.cagr
  if (base == null) throw Error('BOXX 覆盖不足')
  return {
    days,
    base,
    returns: days.map((d, i) => (i ? prices[d.date].BOXX / prices[days[i - 1].date].BOXX : 1)),
  }
}
export function runGrid(
  b: Batch,
  c: Rule,
  advance: number,
  putRate: number,
  detail = false,
  initial: number = capital,
  requireDelivery = false,
) {
  const { days, returns, base } = b,
    key = c.term + '/' + c.delta
  let box = initial,
    peak = initial,
    dd = 0,
    held = 0,
    gaps = 0,
    forced = 0,
    blocked = 0,
    rolled = 0,
    maxDelivery = 0,
    expiredITM = 0,
    rounds = 0,
    wins = 0,
    worst = Infinity,
    net = 0,
    cycle = 0,
    mark = 0
  let pos: { order: Order; at: number; entry: number; reserve: number; pending: string } | undefined
  const curve: number[] = []
  const trades: { date: string; name: string; expiry: string; close: string; reason: string; pnl: number }[] =
    []
  function enter(i: number, laterThan = '') {
    const t = ticket(c.width ? 'bull' : 'put', days[i - 1].picks[key], undefined, false, c.width)
    if (!t || t.expiry <= laterThan) return false
    const reserve = c.width ? 100 * c.width : t.legs[0].k * putRate
    const entry = cents(t.credit - fee * t.legs.length)
    if (entry <= 0) return false
    if (reserve > (box * advance) / 100 || (requireDelivery && t.legs[0].k * 100 > Math.min(box, initial))) {
      blocked++
      return false
    }
    maxDelivery = Math.max(maxDelivery, t.legs[0].k * 100)
    pos = { order: t, at: i, entry, reserve, pending: '' }
    mark = -2 * fee * t.legs.length
    return true
  }
  for (let i = 1; i < days.length; i++) {
    box *= returns[i]
    const d = days[i]
    if (!pos) enter(i)
    if (pos) {
      held++
      for (let pass = 0; pass < 2 && pos; pass++) {
        const { order: t, at, entry, reserve, pending } = pos
        const expired = d.date >= t.settle
        let value = 0,
          missing = false
        if (expired) value = intrinsic(t, d.spot)
        else
          for (const l of t.legs) {
            const p = l.marks[i - at]
            if (p == null) {
              missing = true
              break
            }
            value += (l.buy ? 100 : -100) * p - fee
          }
        if (missing) {
          gaps++
          if (requireDelivery) mark = Math.min(mark, entry - 100 * Math.max(0, t.legs[0].k - d.spot) - fee)
          break
        }
        mark = cents(entry + value)
        const margin = (box * advance) / 100 + Math.min(mark, 0) < reserve
        const itm = d.spot < t.legs[0].k
        if (expired || margin || pending) {
          if (expired && itm) expiredITM++
          if (margin && !expired) forced++
          box += mark
          net += mark
          cycle = cents(cycle + mark)
          const pnl = mark
          mark = 0
          pos = undefined
          const roll = !expired && !margin && pending === 'roll' && box > 0 && enter(i, t.expiry)
          if (detail)
            trades.push({
              date: days[at].date,
              expiry: t.expiry,
              close: d.date,
              name: legName(t),
              pnl,
              reason: expired
                ? itm
                  ? '价内到期'
                  : '到期'
                : margin
                  ? '额度不足'
                  : pending === 'take'
                    ? '止盈信号'
                    : roll
                      ? '滚至远月'
                      : '无可滚合约，平仓',
            })
          if (roll) {
            rolled++
            continue
          }
          rounds++
          if (cycle > 0) wins++
          worst = Math.min(worst, cycle)
          cycle = 0
        } else if (c.take && mark >= (entry * c.take) / 100) pos.pending = 'take'
        else if (c.roll && itm && Date.parse(t.settle) - Date.parse(d.date) <= c.roll * 86400000)
          pos.pending = 'roll'
        break
      }
    }
    const equity = box + mark
    if (detail) curve.push(cents(equity))
    peak = Math.max(peak, equity)
    dd = Math.max(dd, 100 * (1 - equity / peak))
    if (equity <= 0) break
  }
  const pnl = cents(box + mark - initial),
    cagr = dd >= 100 ? null : annual(days[0].date, days.at(-1)!.date, (box + mark) / initial)
  return {
    pnl,
    cagr,
    extra: cagr == null ? -Infinity : cagr - base,
    dd,
    rounds,
    wins,
    win: rounds ? (100 * wins) / rounds : 0,
    worst: rounds ? worst : 0,
    held,
    gaps,
    blocked,
    forced,
    rolled,
    maxDelivery,
    expiredITM,
    net: cents(net + mark),
    trades,
    curve,
    open: !!pos,
    reliable: held > 0 && gaps <= held * 0.02 && cagr != null,
  }
}
export function searchGrid(
  books: Books,
  prices: Prices,
  advance: number,
  putRate: number,
  initial: number = capital,
) {
  const rows = []
  for (const symbol of ['SPY', 'QQQ', 'IWM']) {
    const days = books[symbol].filter((d) => d.date >= firstTest && d.date <= lastDate)
    const train = period(
        days.filter((d) => d.date < '2025-01-01'),
        prices,
      ),
      test = period(
        days.filter((d) => d.date >= '2025-01-01'),
        prices,
      ),
      full = period(days, prices)
    for (const term of terms)
      for (const delta of deltas)
        for (const width of widths)
          for (const take of takes)
            for (const roll of rolls) {
              const c = { symbol, term, delta, width, take, roll }
              const a = runGrid(train, c, advance, putRate, false, initial),
                b = runGrid(test, c, advance, putRate, false, initial),
                all = runGrid(full, c, advance, putRate, false, initial)
              const ok =
                a.reliable && a.rounds >= 12 && a.held >= train.days.length * 0.6 && !a.forced && a.extra > 0
              rows.push({ c, a, b, all, ok, score: 0 })
            }
  }
  const valid = rows.filter((x) => x.ok)
  for (const f of [
    (r: (typeof valid)[number]) => r.a.win,
    (r: (typeof valid)[number]) => r.a.extra,
    (r: (typeof valid)[number]) => -r.a.dd,
  ]) {
    const sorted = valid.slice().sort((x, y) => f(x) - f(y))
    for (let i = 0, j = 0; i < sorted.length; i = j) {
      j = i + 1
      while (j < sorted.length && f(sorted[j]) === f(sorted[i])) j++
      for (let k = i; k < j; k++) sorted[k].score += (100 * (i + j)) / (6 * sorted.length)
    }
  }
  return rows.sort((x, y) => y.score - x.score || y.a.extra - x.a.extra)
}
