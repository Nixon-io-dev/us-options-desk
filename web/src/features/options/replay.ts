import { cents } from './engine'

export interface PickQuote {
  bids?: (number | null)[]
  wings?: Record<number, { strike: number; ask: number; bids: (number | null)[] }>
  wing?: { strike: number; ask: number; bids: (number | null)[] }
  settle?: string
  expiry: string
  strike: number
  delta: number
  bid: number
  asks: (number | null)[]
}
export type Day = {
  dividend?: number
  calls?: Record<string, PickQuote>
  date: string
  spot: number
  picks: Record<string, PickQuote>
}
export type Settings = { term: number; delta: number; take: number; roll: number; cash: number; fee: number }
export const base: Settings = { term: 30, delta: 20, take: 50, roll: 0, cash: 100000, fee: 0.65 }
export const terms = [7, 14, 30, 45, 60]
export const deltas = [10, 20, 30]
type Leg = {
  start: string
  end: string
  strike: number
  expiry: string
  delta: number
  bid: number
  exit: number
  reason: string
  pnl: number
}
type Cycle = { legs: Leg[]; pnl: number }
export type Prices = Record<string, Record<string, number>>
export function annual(start: string, end: string, multiple: number) {
  const span = (Date.parse(end) - Date.parse(start)) / 86400000
  return span > 0 && multiple >= 0 ? 100 * (multiple ** (365.25 / span) - 1) : null
}
export function replay(days: Day[], s: Settings, park?: Prices) {
  let reserve = 0,
    invested = 0,
    occupied = 0,
    interest = 0,
    lastEntry = ''
  const cycles: Cycle[] = []
  const curve: number[] = []
  let cash = s.cash,
    peak = cash,
    drawdown = 0,
    trough = '',
    gaps = 0,
    waiting = 0,
    blocked = 0
  let live: { quote: PickQuote; at: number; last: number } | undefined
  let legs: Leg[] = []
  let pending: 'take' | 'roll' | undefined
  const open = (q: PickQuote, i: number) => {
    lastEntry = days[i].date
    live = { quote: q, at: i, last: q.bid }
    cash = cents(cash + q.bid * 100 - s.fee)
  }
  const close = (i: number, exit: number, reason: string, expiry = false) => {
    const { quote: q, at } = live!
    const cost = cents(exit * 100 + (expiry ? 0 : s.fee))
    cash = cents(cash - cost)
    legs.push({
      start: days[at].date,
      end: days[i].date,
      strike: q.strike,
      expiry: q.expiry,
      delta: q.delta,
      bid: q.bid,
      exit,
      reason,
      pnl: cents(q.bid * 100 - s.fee - cost),
    })
    live = undefined
    if (reason !== '滚仓') {
      cycles.push({ legs, pnl: cents(legs.reduce((v, l) => v + l.pnl, 0)) })
      legs = []
    }
  }
  for (let i = 0; i < days.length; i++) {
    const d = days[i]
    if (park && i) {
      const gain = cents(invested * (park[d.date].BOXX / park[days[i - 1].date].BOXX - 1))
      if (!Number.isFinite(gain)) throw new Error('缺少同期 BOXX 价格')
      cash = cents(cash + gain)
      interest = cents(interest + gain)
    }
    const next = days[i - 1]?.picks[s.term + '/' + s.delta]
    if (!live && i > 0) {
      if (!next) waiting++
      else if (cash < next.strike * 100 + s.fee) blocked++
      else open(next, i)
    }
    if (live) {
      const { quote: q, at } = live
      const ask = q.asks[i - at]
      if (d.date >= (q.settle ?? q.expiry)) close(i, Math.max(0, q.strike - d.spot), '到期', true)
      else if (ask == null) gaps++
      else {
        live.last = ask
        if (pending === 'take') close(i, ask, '止盈信号')
        else if (
          pending === 'roll' &&
          next &&
          next.expiry > q.expiry &&
          cash - ask * 100 - 2 * s.fee >= next.strike * 100
        ) {
          close(i, ask, '滚仓')
          open(next, i)
          live.last = next.asks[0] ?? next.bid
        }
      }
    }
    pending = undefined
    if (live) {
      const { quote: q, at } = live
      const ask = q.asks[i - at]
      if (ask != null) {
        if (s.take && ask <= q.bid * (1 - s.take / 100)) pending = 'take'
        else if (
          s.roll &&
          !legs.length &&
          d.spot < q.strike &&
          Date.parse(q.expiry) - Date.parse(d.date) <= s.roll * 86400000
        )
          pending = 'roll'
      }
    }
    const equity = cents(cash - (live ? live.last * 100 + s.fee : 0))
    const collateral = live ? live.quote.strike * 100 : 0
    invested = Math.max(0, equity - collateral)
    reserve += collateral
    if (live) occupied++
    curve.push(cents(equity - s.cash))
    peak = Math.max(peak, equity)
    const dd = ((peak - equity) / peak) * 100
    if (dd > drawdown) {
      drawdown = dd
      trough = d.date
    }
  }
  const wins = cycles.filter((c) => c.pnl > 0).length
  const pnl = curve.at(-1) ?? 0
  return {
    cagr: days.length > 1 ? annual(days[0].date, days.at(-1)!.date, 1 + pnl / s.cash) : null,
    average: reserve / (days.length || 1),
    occupied,
    interest,
    lastEntry,
    cycles,
    curve,
    wins,
    pnl,
    realized: cents(cycles.reduce((sum, c) => sum + c.pnl, 0)),
    drawdown,
    trough,
    gaps,
    waiting,
    blocked,
    open: !!live,
    rate: cycles.length ? (wins * 100) / cycles.length : null,
    returnPct: (pnl / s.cash) * 100,
    rolls: cycles.filter((c) => c.legs.length > 1).length + Number(legs.length > 0),
    worst: cycles.length ? Math.min(...cycles.map((c) => c.pnl)) : null,
  }
}
