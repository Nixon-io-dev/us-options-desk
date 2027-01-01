export interface Put {
  symbol: string
  code: string
  expiry: string
  dte: number
  strike: number
  time: string
  timestamp: string
  bid: number
  bidSize?: number | null
  volume?: number | null
  trades?: number | null
  ask: number
  delta: number | null
  iv: number | null
}
export interface Snapshot {
  updated: string
  latest: Record<string, string>
  priceTimes: Record<string, string>
  source: 'archive' | 'iexTrade' | 'iexDaily'
  day: string
  prices: Record<string, number>
  puts: Put[]
  calls?: Put[]
  farCalls?: Put[]
}
export type Strategy = 'sell' | 'spread'
export type Plan = Record<string, { p: Position; n: number }>
// Upgrade quantity-only plans before the first intraday replacement of the book.
export function restorePlan(book: Inventory, saved: Record<string, number | Plan[string]>) {
  const plan: Plan = {}
  for (const [id, item] of Object.entries(saved)) {
    const n = typeof item === 'number' ? item : item.n
    const p = typeof item === 'number' ? resolve(book, id) : item.p
    if (p && p.id === id && n > 0) plan[id] = { p, n }
  }
  return plan
}
export interface Filters {
  symbol: string
  minDays: number
  maxDays: number
  minDelta: number
  maxDelta: number
  maxSpread: number
  width: number
  cashOnly: boolean
  minYield: number
}
export const defaults: Filters = {
  symbol: '全部',
  minDays: 21,
  maxDays: 60,
  minDelta: 0.1,
  maxDelta: 0.3,
  maxSpread: 20,
  width: 10,
  cashOnly: false,
  minYield: 0,
}
export const cents = (v: number) => (Math.round(v * 100) + 0) / 100
export const spread = (q: Put) => (200 * (q.ask - q.bid)) / (q.ask + q.bid)
export function position(short: Put, long?: Put, feePerLeg = 0.65) {
  if (long && (short.symbol !== long.symbol || short.expiry !== long.expiry || long.strike >= short.strike)) {
    throw new Error('两腿必须同标的、同期限，保护腿行权价须更低')
  }
  const legs = long ? 2 : 1
  const credit = cents((short.bid - (long?.ask ?? 0)) * 100)
  const openFee = cents(feePerLeg * legs)
  const netCredit = cents(credit - openFee)
  // Estimated net profit when closing at 50% of gross credit (subtracting round-trip fees).
  const tp50NetCredit = cents(credit * 0.5 - openFee * 2)
  const cash = cents(short.strike * 100)
  const loss = cents(cash - (long?.strike ?? 0) * 100 - credit)
  const capital = long ? loss : cash
  const dte = Math.max(1, short.dte)
  const yieldPct = (100 * credit) / capital
  const annualYieldPct = (100 * netCredit * 365) / (capital * dte)
  const notionalAnnualPct = (100 * netCredit * 365) / (cash * dte)
  const paybackCycles = netCredit > 0 ? loss / netCredit : Infinity
  const friction = cents(100 * (short.ask - short.bid + (long ? long.ask - long.bid : 0)))
  return {
    short,
    long,
    id: short.code + (long ? '/' + long.code : ''),
    credit,
    grossCredit: credit,
    openFee,
    netCredit,
    tp50NetCredit,
    cash,
    loss,
    capital,
    yieldPct,
    annualYieldPct,
    notionalAnnualPct,
    paybackCycles,
    breakEven: cents(short.strike - credit / 100),
    width: long ? cents(short.strike - long.strike) : 0,
    spread: Math.max(spread(short), long ? spread(long) : 0),
    friction,
  }
}
export type Position = ReturnType<typeof position>
export const payoff = (p: Position, price: number) =>
  cents(
    p.credit - 100 * Math.max(p.short.strike - price, 0) + 100 * Math.max((p.long?.strike ?? 0) - price, 0),
  )

export function inventory(puts: Put[]) {
  const chains = new Map<string, Put[]>()
  const byId = new Map<string, Position>()
  for (const q of puts) {
    if (!(q.ask >= q.bid && q.bid > 0)) continue
    const key = q.symbol + q.expiry
    if (!chains.has(key)) chains.set(key, [])
    chains.get(key)!.push(q)
  }
  for (const quotes of chains.values()) quotes.sort((a, b) => a.strike - b.strike)
  for (const q of puts) {
    if (!(q.ask >= q.bid && q.bid > 0)) continue
    const single = position(q)
    if (single.loss > 0) byId.set(single.id, single)
  }
  return { chains, byId }
}
export type Inventory = ReturnType<typeof inventory>
export function paired(book: Inventory, single: Position, width: number) {
  const s = single.short
  const list = book.chains.get(s.symbol + s.expiry) ?? []
  const leg = list.find((q) => cents(s.strike - q.strike) === width)
  if (!leg) return undefined
  const p = position(s, leg)
  return p.credit > 0 && p.loss > 0 ? p : undefined
}
export function screen(book: Inventory, strategy: Strategy, f: Filters, available: number) {
  const rows: Position[] = []
  for (const p of book.byId.values()) {
    const q = p.short
    if (f.symbol !== '全部' && q.symbol !== f.symbol) continue
    if (
      q.dte < f.minDays ||
      q.dte > f.maxDays ||
      q.delta == null ||
      q.delta > 0 ||
      -q.delta < f.minDelta ||
      -q.delta > f.maxDelta ||
      p.spread > f.maxSpread
    )
      continue
    if (f.cashOnly && p.cash > available) continue
    const r = strategy === 'sell' ? p : paired(book, p, f.width)
    if (r && r.spread <= f.maxSpread && r.yieldPct >= f.minYield) rows.push(r)
  }
  return rows
}
export function resolve(book: Inventory, id: string) {
  const [s, l] = id.split('/')
  const single = book.byId.get(s)
  if (!single || !l) return single
  const leg = book.chains.get(single.short.symbol + single.short.expiry)?.find((q) => q.code === l)
  if (!leg || leg.strike >= single.short.strike) return undefined
  const p = position(single.short, leg)
  return p.credit > 0 && p.loss > 0 ? p : undefined
}
export function totals(items: { p: Position; n: number }[]) {
  const sum = (field: 'cash' | 'credit' | 'loss' | 'capital') =>
    cents(items.reduce((a, { p, n }) => a + p[field] * n, 0))
  return { cash: sum('cash'), credit: sum('credit'), loss: sum('loss'), capital: sum('capital') }
}
