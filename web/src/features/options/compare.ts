import { annual, replay, terms, deltas, type Settings, type Prices, type Day } from './replay'
export type Books = Record<string, Day[]>
export const inception = '2022-12-28'
export function benchmark(days: Day[], prices: Prices, ticker: string, cash: number) {
  if (days.length < 2) return null
  const values = days.map((d) => prices[d.date]?.[ticker])
  if (values.some((v) => !v || v <= 0)) return null
  let peak = values[0],
    drawdown = 0
  for (const v of values) {
    peak = Math.max(peak, v)
    drawdown = Math.max(drawdown, 100 * (1 - v / peak))
  }
  const ratio = values.at(-1)! / values[0]
  return {
    pnl: (ratio - 1) * cash,
    returnPct: (ratio - 1) * 100,
    cagr: annual(days[0].date, days.at(-1)!.date, ratio),
    drawdown,
  }
}

export function rank(
  books: Books,
  start: string,
  end: string,
  cash: number,
  fee: number,
  includeIwm: boolean,
) {
  const rows = []
  for (const symbol of includeIwm ? ['SPY', 'QQQ', 'IWM'] : ['SPY', 'QQQ']) {
    const days = books[symbol]?.filter((d) => d.date >= start && d.date <= end)
    if (!days || days.length < 2 || !cash) return []
    for (const term of terms)
      for (const delta of deltas)
        for (const take of [0, 50, 75])
          for (const roll of [0, 3, 7]) {
            const config: Settings = { cash, fee, term, delta, take, roll }
            const r = replay(days, config)
            const reason =
              r.cycles.length < 30
                ? '不足 30 轮'
                : r.blocked > days.length * 0.25
                  ? '现金受限'
                  : r.cagr == null
                    ? '无年化'
                    : ''
            rows.push({
              symbol,
              config,
              reason,
              score: 0,
              rate: r.rate,
              cagr: r.cagr,
              dd: r.drawdown,
              pnl: r.pnl,
              count: r.cycles.length,
              blocked: r.blocked,
              gaps: r.gaps,
            })
          }
  }
  const valid = rows.filter((r) => !r.reason)
  for (const row of valid) {
    // Share of eligible strategies beaten, with half credit for ties.
    for (const peer of valid) {
      const credit = (x: number, y: number) => (x === y ? 0.5 : Number(x > y))
      row.score +=
        (40 * credit(row.cagr!, peer.cagr!) +
          30 * credit(row.rate!, peer.rate!) +
          30 * credit(peer.dd, row.dd)) /
        valid.length
    }
  }
  return rows.sort((a, b) => Number(!!a.reason) - Number(!!b.reason) || b.score - a.score || b.pnl - a.pnl)
}
