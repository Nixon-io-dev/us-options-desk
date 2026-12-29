import { cents, type Snapshot, type Put } from './engine'
import { allFunds, type Fund } from './portfolio'
import { spreadPct } from './sector'
import { fee } from './pmcc'

export const limits = {
  spread: 10,
  volume: 100,
  trades: 5,
  size: 1,
  cap: 40,
  reserve: 1500,
  minDays: 7,
  maxDays: 60,
  minDelta: 10,
  maxDelta: 30,
}
export type Limits = typeof limits
export function cashFlow(q: Put, n: number) {
  const gross = cents(q.bid * 100 * n),
    cost = cents(fee * n)
  return { gross, cost, net: cents(gross - cost), delivery: cents(q.strike * 100 * n) }
}
export function screenOrders(
  s: Snapshot,
  amount: number,
  f: Limits,
  pool: Fund[] = allFunds,
  picks: Partial<Record<Fund, string>> = {},
) {
  const budget = amount - f.reserve,
    cap = (amount * f.cap) / 100
  const checks = pool.map((t) => {
    const list = s.puts
      .filter(
        (q) =>
          q.symbol === t &&
          q.bid > 0 &&
          q.ask >= q.bid &&
          q.strike > 0 &&
          q.strike < s.prices[t] &&
          q.dte >= f.minDays &&
          q.dte <= f.maxDays &&
          q.delta != null &&
          -q.delta * 100 >= f.minDelta - 1e-7 &&
          -q.delta * 100 <= f.maxDelta + 1e-7 &&
          q.timestamp.slice(0, 10) === s.day,
      )
      .map((q) => {
        const flow = cashFlow(q, 1)
        const reasons: string[] = []
        if (spreadPct(q) > f.spread + 1e-8) reasons.push('价差')
        if ((q.volume ?? 0) < f.volume) reasons.push('成交量')
        if ((q.trades ?? 0) < f.trades) reasons.push('成交笔数')
        if (!Number.isSafeInteger(q.bidSize) || (q.bidSize ?? 0) < Math.max(1, f.size)) reasons.push('买盘')
        if (flow.delivery > cap) reasons.push('行业上限')
        if (flow.delivery > budget) reasons.push('预留不足')
        if (flow.net <= 0) reasons.push('费后无收入')
        const age = Date.parse(s.latest[t]) - Date.parse(q.timestamp)
        if (!Number.isFinite(age) || age > 600000) reasons.push('报价落后')
        return { q, t, reasons, ...flow }
      })
      .sort(
        (a, b) =>
          a.reasons.length - b.reasons.length ||
          spreadPct(a.q) - spreadPct(b.q) ||
          (b.q.volume ?? 0) - (a.q.volume ?? 0) ||
          a.q.code.localeCompare(b.q.code),
      )
    return { t, list, best: list[0] }
  })
  const eligible = checks.flatMap((x) => x.list.filter((y) => !y.reasons.length))
  const leaders = checks
    .map((x) => x.list.find((y) => !y.reasons.length && y.q.code === picks[x.t]) ?? x.best)
    .filter((x) => x && !x.reasons.length)
  type Leg = { t: Fund; q: Put; n: number }
  const orders: {
    legs: Leg[]
    net: number
    gross: number
    delivery: number
    maxSpread: number
    peak: number
  }[] = []
  function visit(start: number, legs: Leg[], left: number) {
    if (legs.length) {
      const flows = legs.map((l) => cashFlow(l.q, l.n))
      orders.push({
        legs,
        net: cents(flows.reduce((a, b) => a + b.net, 0)),
        gross: cents(flows.reduce((a, b) => a + b.gross, 0)),
        delivery: cents(budget - left),
        maxSpread: Math.max(...legs.map((l) => spreadPct(l.q))),
        peak: Math.max(...flows.map((x) => x.delivery)),
      })
    }
    if (legs.length === 3) return
    for (let i = start; i < leaders.length; i++) {
      const { q, t, delivery } = leaders[i]
      const max = Math.min(Math.floor(Math.min(left, cap) / delivery), q.bidSize ?? 0)
      const counts = max > 8 ? [1, Math.ceil(max / 2), max] : Array.from({ length: max }, (_, j) => j + 1)
      for (const n of counts) visit(i + 1, [...legs, { q, t, n }], left - delivery * n)
    }
  }
  visit(0, [], budget)
  orders.sort(
    (a, b) => b.legs.length - a.legs.length || a.maxSpread - b.maxSpread || a.peak - b.peak || b.net - a.net,
  )
  return { checks, eligible, orders, leaders }
}
