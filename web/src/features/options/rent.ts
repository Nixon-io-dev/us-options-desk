import { paired, payoff } from './engine'
import type { Inventory, Position, Strategy } from './engine'

export const initialRules = { strike: '', credit: '', probability: '', loss: '', spread: '20' }
export type Rules = typeof initialRules

// Standard normal CDF, Abramowitz & Stegun 26.2.17.
function normal(z: number) {
  const t = 1 / (1 + 0.2316419 * Math.abs(z))
  const tail =
    (Math.exp((-z * z) / 2) / Math.sqrt(2 * Math.PI)) *
    t *
    (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))))
  return z < 0 ? tail : 1 - tail
}

const DEFAULT_DIV_YIELDS: Record<string, number> = {
  SPY: 0.012,
  VOO: 0.012,
  QQQ: 0.006,
  QQQM: 0.006,
  IWM: 0.013,
  DIA: 0.017,
}

export function symbolCarryRate(symbol: string, riskFreePct = 4.4) {
  const r = riskFreePct / 100
  const q = DEFAULT_DIV_YIELDS[symbol] ?? 0.015
  return r - q
}

export function odds(p: Position, spot: number, scale = 1, carryRate = 0.032) {
  const { iv, dte, strike } = p.short
  if (!iv || iv <= 0 || !Number.isFinite(iv) || dte <= 0 || spot <= 0) return null
  const t = dte / 365
  const vol = iv * scale * Math.sqrt(t)
  const drift = carryRate * t
  const above = (price: number) => 100 * normal((Math.log(spot / price) + drift) / vol - vol / 2)
  return { profit: above(p.breakEven), full: above(strike) }
}

export function evaluate(p: Position, spot: number, r: Rules, cash: number) {
  const model = odds(p, spot)
  const stress = payoff(p, spot * 0.9)
  const reasons: string[] = []
  if (p.cash > cash) reasons.push('现金不足')
  if (r.strike && p.short.strike > +r.strike) reasons.push('接货价过高')
  if (r.credit && p.credit < +r.credit) reasons.push('净收入不足')
  if (r.spread && p.spread > +r.spread) reasons.push('价差过宽')
  if (r.loss && stress < -Number(r.loss)) reasons.push('压力亏损超限')
  if (!model) reasons.push('缺有效 IV')
  else if (r.probability && model.profit < +r.probability) reasons.push('盈利概率偏低')
  return { model, stress, reasons }
}

export function ladder(
  book: Inventory,
  symbol: string,
  date: string,
  spot: number,
  strategy: Strategy,
  width: number,
  rules: Rules,
  cash: number,
) {
  const dates = [...book.chains.values()]
    .filter((group) => group[0].symbol === symbol)
    .sort((a, b) => a[0].dte - b[0].dte)
  const group = dates.find((g) => g[0].expiry === date) ?? dates.find((g) => g[0].dte >= 21) ?? dates[0]
  const rows = group
    .slice()
    .reverse()
    .map((q) => {
      const single = book.byId.get(q.code)
      const p = single && (strategy === 'sell' ? single : paired(book, single, width))
      return { q, p, check: p && evaluate(p, spot, rules, cash) }
    })
  return { dates: dates.map((g) => g[0]), expiry: group[0].expiry, rows }
}
export type Ladder = ReturnType<typeof ladder>
