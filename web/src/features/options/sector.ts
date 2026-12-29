import { capital } from './pmcc'
import { period, rolls, runGrid, takes, type Rule } from './putGrid'
import type { Books } from './compare'
import { deltas, terms, type Prices, type Day } from './replay'
import { cents, type Snapshot, type Put } from './engine'
export type Universe = {
  prices: Prices
  books: Books
  holding: Record<string, { start: string; end: string; cagr: number; dd: number }>
}
export const amount = capital
export const spreadPct = (q: Put) => (200 * (q.ask - q.bid)) / (q.ask + q.bid)
export function liquid(s: Snapshot, id: string) {
  return s.puts
    .filter(
      (q) =>
        q.symbol === id &&
        q.bid > 0 &&
        q.ask >= q.bid &&
        q.strike < s.prices[id] &&
        q.dte >= 7 &&
        q.dte <= 63 &&
        q.delta != null &&
        q.delta <= -0.05 &&
        q.delta >= -0.35,
    )
    .sort((x, y) => spreadPct(x) - spreadPct(y))
}
export function frictions(days: Day[], pct: number) {
  const cost = (p: number) => Math.max(0.01, Math.ceil(p * pct - 1e-8) / 100)
  return days.map((d) => ({
    ...d,
    picks: Object.fromEntries(
      Object.entries(d.picks).map(([k, q]) => [
        k,
        {
          ...q,
          bid: cents(q.bid - cost(q.bid)),
          asks: q.asks.map((p) => (p == null ? null : cents(p + cost(p)))),
        },
      ]),
    ),
  }))
}
export function sectorRun(days: Day[], prices: Prices, c: Rule, detail = false, amount: number = capital) {
  const b = period(days, prices)
  return runGrid(b, c, 50, 20, detail, amount, true)
}
export function studySector(data: Universe, slip = 5, amount: number = capital) {
  const rows = []
  for (const [symbol, raw] of Object.entries(data.books)) {
    const days = frictions(raw, slip)
    const periods = [days.filter((d) => d.date < '2026'), days.filter((d) => d.date >= '2026'), days].map(
      (x) => period(x, data.prices),
    )
    for (const term of terms)
      for (const delta of deltas)
        for (const take of takes)
          for (const roll of rolls) {
            const c = { symbol, term, delta, width: 0, take, roll }
            const [a, b, all] = periods.map((x) => runGrid(x, c, 50, 20, false, amount, true))
            const ok =
              a.rounds >= 12 &&
              a.held >= periods[0].days.length * 0.4 &&
              a.gaps <= a.held * 0.1 &&
              !a.forced &&
              a.extra > 0
            const check =
              b.rounds >= 5 &&
              b.held >= periods[1].days.length * 0.4 &&
              b.gaps <= b.held * 0.1 &&
              all.gaps <= all.held * 0.1 &&
              !b.forced &&
              !all.forced
            rows.push({ c, a, b, all, ok, check, score: 0 })
          }
  }
  const valid = rows.filter((r) => r.ok)
  type R = (typeof rows)[number]
  for (const f of [(r: R) => r.a.win, (r: R) => r.a.extra, (r: R) => -r.a.dd, (r: R) => -r.a.maxDelivery]) {
    const sorted = valid.slice().sort((x, y) => f(x) - f(y))
    for (let i = 0, j = 0; i < sorted.length; i = j) {
      j = i + 1
      while (j < sorted.length && f(sorted[j]) === f(sorted[i])) j++
      for (let k = i; k < j; k++) sorted[k].score += (100 * (i + j)) / (8 * sorted.length)
    }
  }
  return rows.sort((x, y) => y.score - x.score || y.a.extra - x.a.extra)
}
