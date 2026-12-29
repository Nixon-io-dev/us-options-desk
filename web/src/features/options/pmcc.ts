import { cents } from './engine'
import { annual, type Day, type PickQuote, type Prices } from './replay'

type Long = { offset: number; expiry: string; strike: number; bids: (number | null)[] }
export interface FarChain {
  dates: string[]
  paths: Long[]
  signals: Record<string, [number, number, number]>[]
}
export type Config = {
  term: number
  delta: number
  short: number
  target: number
  take: number
  roll: number
}
export const axes = {
  term: [180, 365, 540],
  delta: [70, 80, 90],
  short: [7, 14, 30, 45],
  target: [10, 20, 30],
  take: [0, 50, 75],
  roll: [0, 3, 7],
}
export const grid: Config[] = []
for (const term of axes.term)
  for (const delta of axes.delta)
    for (const short of axes.short)
      for (const target of axes.target)
        for (const take of axes.take)
          for (const roll of axes.roll) grid.push({ term, delta, short, target, take, roll })
export const capital = 20000
export const fee = 0.65
const ordinal = (s: string) => Date.parse(s) / 86400000
export function prepare(days: Day[], far: FarChain) {
  if (days.length !== far.dates.length || days.some((d, i) => d.date !== far.dates[i]))
    throw Error('远近期权日期不一致')
  return {
    days,
    far,
    dayNums: days.map((d) => ordinal(d.date)),
    expiries: far.paths.map((p) => ordinal(p.expiry)),
  }
}
type Data = ReturnType<typeof prepare>
type Trade = { date: string; reason: string; strike: number; expiry: string; amount: number; delta?: number }
type Near = { q: PickQuote; at: number; last: number; exp: number }
type Holding = { path: Long; expiry: number; last: number; basis: number }
export function pmcc(
  data: Data,
  c: Config,
  start: number,
  end: number,
  park?: Prices,
  detail = false,
  retireDays = 60,
) {
  const { days, far, dayNums, expiries } = data
  const longKey = c.term + '/' + c.delta,
    shortKey = c.short + '/' + c.target
  let cash: number = capital,
    peak: number = capital,
    balance: number = capital,
    dd = 0,
    trough = '',
    fees = 0,
    interest = 0,
    idle = 0
  let blocked = 0,
    gaps = 0,
    exposure = 0,
    paired = 0,
    cycles = 0,
    wins = 0,
    rolls = 0,
    shorts = 0,
    takes = 0
  let long: Holding | undefined,
    near: Near | undefined,
    pending = '',
    longFlow = 0,
    shortFlow = 0
  const longSeries: { cash: number; equity: number }[] = []
  const trades: Trade[] = [],
    curve: number[] = []
  const record = (
    i: number,
    reason: string,
    q: { strike: number; expiry: string },
    gross: number,
    side: 'long' | 'short',
    cost = fee,
    delta?: number,
  ) => {
    const amount = cents(gross - cost)
    cash = cents(cash + amount)
    if (side === 'long') longFlow += amount
    else shortFlow += amount
    fees += cost
    if (detail) trades.push({ date: days[i].date, reason, strike: q.strike, expiry: q.expiry, amount, delta })
  }
  const sell = (q: PickQuote, i: number) => {
    near = { q, at: i, last: q.asks[0]!, exp: ordinal(q.settle ?? q.expiry) }
    shorts++
    record(i, '卖短腿', q, q.bid * 100, 'short', fee, q.delta)
  }
  for (let i = start; i <= end; i++) {
    const d = days[i],
      now = dayNums[i]
    if (park && i > start) {
      const gain = cents(idle * (park[d.date].BOXX / park[days[i - 1].date].BOXX - 1))
      if (!Number.isFinite(gain)) throw Error('BOXX 未覆盖')
      cash = cents(cash + gain)
      interest += gain
      if (long) long.basis += gain
    }
    const next = i > start ? days[i - 1].calls?.[shortKey] : undefined
    if (!long && next && next.asks[0] != null) {
      const pick = far.signals[i - 1][longKey]
      if (pick) {
        const [idx, ask, delta] = pick,
          path = far.paths[idx],
          bid = path.bids[i - path.offset]
        const debit = cents(100 * (ask - next.bid) + 2 * fee)
        if (bid != null && bid > 0 && path.strike < next.strike && path.expiry > next.expiry && debit > 0) {
          if (debit > cash) blocked++
          else {
            long = { path, last: bid, expiry: expiries[idx], basis: cash }
            record(i, '买长腿', path, -ask * 100, 'long', fee, delta)
            sell(next, i)
          }
        }
      }
    }
    if (long) {
      const path = long.path
      const bid = path.bids[i - path.offset]
      const retiring = long.expiry - now <= retireDays
      let missed = bid == null,
        exit = false
      if (bid != null) long.last = bid
      if (near) {
        const { q, at, exp } = near
        const ask = q.asks[i - at]
        if (now >= exp) {
          const intrinsic = Math.max(0, d.spot - q.strike)
          record(i, intrinsic ? '到期价内结清' : '短腿作废', q, -100 * intrinsic, 'short', 0)
          near = undefined
          // Do not carry an assigned short stock position or finance it on margin.
          if (intrinsic > 0) exit = true
        } else if (ask == null) {
          missed = true
        } else {
          near.last = ask
          const canRoll =
            pending === 'roll' &&
            next &&
            next.asks[0] != null &&
            next.expiry > q.expiry &&
            next.expiry < path.expiry &&
            next.strike > path.strike &&
            cash + 100 * (next.bid - ask) >= 2 * fee
          if ((retiring && bid != null) || (pending === 'take' && cash >= ask * 100 + fee) || canRoll) {
            record(i, retiring ? '同步平短腿' : canRoll ? '滚出短腿' : '止盈信号买回', q, -ask * 100, 'short')
            near = undefined
            if (!retiring && canRoll && next) {
              rolls++
              sell(next, i)
            } else if (!retiring) takes++
          }
        }
      } else if (
        !retiring &&
        next &&
        next.asks[0] != null &&
        next.strike > path.strike &&
        next.expiry < path.expiry &&
        bid != null
      ) {
        sell(next, i)
      }
      if (missed) gaps++
      if (!near && (exit || (retiring && bid != null) || now >= long.expiry)) {
        // If the short expires ITM and no liquidation bid exists, exercise the long.
        const exercise = bid == null || now >= long.expiry
        const value = exercise ? Math.max(0, d.spot - path.strike) : bid
        record(
          i,
          exercise ? '长腿内在价值结算' : exit ? '指派同步卖长腿' : '剩余 ≤' + retireDays + ' 天换出',
          path,
          value * 100,
          'long',
          exercise ? 0 : fee,
        )
        cycles++
        if (cash - long.basis > 0.005) wins++
        long = undefined
      }
    }
    pending = ''
    if (near) {
      const q = near.q,
        ask = q.asks[i - near.at]
      if (ask != null) {
        if (c.take && ask <= q.bid * (1 - c.take / 100)) pending = 'take'
        else if (c.roll && near.exp - now <= c.roll && d.spot > q.strike) pending = 'roll'
      }
    }
    if (long) exposure++
    if (near) paired++
    balance = cents(cash + (long ? 100 * long.last - fee : 0) - (near ? 100 * near.last + fee : 0))
    idle = Math.max(0, cash - (near ? 100 * near.last + fee : 0))
    if (detail) {
      curve.push(cents(balance - capital))
      longSeries.push({
        cash: cents(capital + longFlow),
        equity: cents(capital + longFlow + (long ? 100 * long.last - fee : 0)),
      })
    }
    peak = Math.max(peak, balance)
    if (100 * (1 - balance / peak) > dd) {
      dd = 100 * (1 - balance / peak)
      trough = d.date
    }
  }
  const pnl = cents(balance - capital)
  return {
    pnl,
    reliable: gaps <= exposure * 0.02,
    cagr: annual(days[start].date, days[end].date, balance / capital) ?? -100,
    dd,
    trough,
    cycles,
    wins,
    rate: cycles ? (100 * wins) / cycles : null,
    blocked,
    gaps,
    exposure,
    paired,
    shorts,
    rolls,
    takes,
    interest: cents(interest),
    fees: cents(fees),
    longPnl: cents(longFlow + (long ? 100 * long.last - fee : 0)),
    shortPnl: cents(shortFlow - (near ? 100 * near.last + fee : 0)),
    longSeries,
    trades,
    curve,
    long: long?.path,
    near: near?.q,
  }
}

export const firstTest = '2023-01-03'
export const lastDate = '2025-12-12'
export function periods(data: Data) {
  const split = data.days.findIndex((d) => d.date >= firstTest),
    end = data.days.findIndex((d) => d.date === lastDate)
  if (split < 2 || end <= split) throw Error('回测区间不完整')
  return { split, end }
}
export function sweep(data: Data) {
  const { split, end } = periods(data)
  return grid
    .map((config) => {
      const train = pmcc(data, config, 0, split - 1)
      const test = pmcc(data, config, split, end)
      const full = pmcc(data, config, 0, end)
      const eligible =
        train.cycles >= 3 &&
        train.exposure >= split * 0.6 &&
        train.gaps <= train.exposure * 0.02 &&
        train.dd > 0
      return { config, train, test, full, score: eligible ? train.cagr / train.dd : -Infinity }
    })
    .sort((a, b) => b.score - a.score || b.train.cagr - a.train.cagr)
}
