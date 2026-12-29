import { cents } from './engine'
import { capital, fee, periods, type prepare, pmcc, type Config } from './pmcc'
import { annual, type Prices } from './replay'

export const knobs = {
  term: [180, 365, 540, 730],
  delta: [70, 80, 90],
  take: [0, 25, 50, 75, 100],
  retire: [30, 60, 90],
}
export type Rule = Record<keyof typeof knobs, number>
export type Chain = ReturnType<typeof prepare>

// Before the first BOXX close, leave the allocation in non-interest-bearing cash.
export function funding(data: Chain, prices: Prices) {
  const { end } = periods(data)
  const first = data.days.slice(0, end + 1).find((d) => prices[d.date]?.BOXX > 0)?.date
  if (!first) throw Error('缺少 BOXX 行情')
  const out: Prices = {}
  for (const { date } of data.days.slice(0, end + 1)) {
    const BOXX = prices[date < first ? first : date]?.BOXX
    if (!(BOXX > 0)) throw Error('BOXX 行情中断')
    out[date] = { ...prices[date], BOXX }
  }
  return out
}
function gain(data: Chain, prices: Prices, i: number, cash: number) {
  return cents(cash * (prices[data.days[i].date].BOXX / prices[data.days[i - 1].date].BOXX - 1))
}
function stats(data: Chain, start: number, end: number, curve: number[]) {
  let peak: number = capital,
    dd = 0,
    trough = ''
  curve.forEach((v, i) => {
    peak = Math.max(peak, v)
    const drop = 100 * (1 - v / peak)
    if (drop > dd) {
      dd = drop
      trough = data.days[start + i].date
    }
  })
  const balance = curve.at(-1)!
  return {
    pnl: cents(balance - capital),
    cagr: annual(data.days[start].date, data.days[end].date, balance / capital)!,
    dd,
    trough,
  }
}
export function leaps(data: Chain, c: Rule, start: number, end: number, prices: Prices) {
  const { days, far, dayNums, expiries } = data
  const key = c.term + '/' + c.delta
  const curve: number[] = []
  const trades: {
    date: string
    action: string
    expiry: string
    strike: number
    amount: number
    delta?: number
  }[] = []
  let cash: number = capital,
    interest = 0,
    idx = -1,
    last = 0,
    cost = 0,
    pending = false,
    blocked = 0,
    gaps = 0,
    exposure = 0,
    cycles = 0,
    wins = 0
  for (let i = start; i <= end; i++) {
    const { date, spot } = days[i]
    if (i > start) {
      const earned = gain(data, prices, i, cash)
      interest += earned
      cash = cents(cash + earned)
    }
    if (idx < 0 && i > start) {
      const pick = far.signals[i - 1][key]
      if (pick) {
        const [id, ask, delta] = pick,
          path = far.paths[id],
          bid = path.bids[i - path.offset]
        const debit = cents(ask * 100 + fee)
        if (debit > cash) blocked++
        else if (bid != null && bid > 0 && expiries[id] - dayNums[i] > c.retire) {
          idx = id
          cost = debit
          cash = cents(cash - cost)
          trades.push({
            date,
            action: '买入',
            expiry: path.expiry,
            strike: path.strike,
            amount: -cost,
            delta,
          })
        }
      }
    }
    if (idx >= 0) {
      const path = far.paths[idx],
        bid = path.bids[i - path.offset],
        left = expiries[idx] - dayNums[i]
      if (left <= 0 || (bid != null && (pending || left <= c.retire))) {
        const amount = cents(left <= 0 ? 100 * Math.max(0, spot - path.strike) : 100 * bid! - fee)
        trades.push({
          date,
          action: left <= 0 ? '到期结算' : pending ? '止盈信号卖出' : '换仓卖出',
          expiry: path.expiry,
          strike: path.strike,
          amount,
        })
        cash = cents(cash + amount)
        cycles++
        if (amount > cost) wins++
        idx = -1
        pending = false
      } else {
        exposure++
        if (bid == null) gaps++
        else {
          last = cents(100 * bid - fee)
          pending = c.take > 0 && last >= cost * (1 + c.take / 100)
        }
      }
    }
    curve.push(cents(cash + (idx >= 0 ? last : 0)))
  }
  return {
    curve,
    ...stats(data, start, end, curve),
    interest: cents(interest),
    blocked,
    gaps,
    exposure,
    cycles,
    wins,
    trades,
    reliable: gaps <= exposure * 0.02,
    open: idx >= 0,
  }
}
export function scan(data: Chain, prices: Prices) {
  const { split, end } = periods(data)
  const rows = []
  for (const term of knobs.term)
    for (const delta of knobs.delta)
      for (const take of knobs.take)
        for (const retire of knobs.retire) {
          const config = { term, delta, take, retire }
          const train = leaps(data, config, 0, split - 1, prices)
          const eligible =
            train.reliable && train.cycles >= 2 && train.exposure >= split * 0.6 && train.dd > 0
          rows.push({
            config,
            train,
            test: leaps(data, config, split, end, prices),
            full: leaps(data, config, 0, end, prices),
            score: eligible ? train.cagr / train.dd : -Infinity,
          })
        }
  return rows.sort((a, b) => b.score - a.score || b.train.cagr - a.train.cagr)
}
export function compareLong(data: Chain, prices: Prices, c: Config, start: number, end: number) {
  const paired = pmcc(data, c, start, end, prices, true)
  let interest = 0,
    idle = 0,
    feasible = true
  const mirror = paired.longSeries.map(({ cash, equity }, j) => {
    if (j) interest = cents(interest + gain(data, prices, start + j, idle))
    idle = cents(cash + interest)
    if (idle < 0) feasible = false
    return cents(equity + interest)
  })
  const half = data.days.slice(start, end + 1).map(({ date }) => {
    const first = prices[data.days[start].date]
    return (capital / 2) * (prices[date].QQQ / first.QQQ + prices[date].BOXX / first.BOXX)
  })
  return {
    paired,
    mirror: feasible ? stats(data, start, end, mirror) : null,
    half: stats(data, start, end, half),
  }
}
