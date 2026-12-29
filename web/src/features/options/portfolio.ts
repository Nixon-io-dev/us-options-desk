import { cents, type Snapshot } from './engine'
import { amount as defaultCapital, spreadPct, type Universe } from './sector'
import {
  createWheel,
  metrics,
  wheelDays,
  wheelPeriod,
  type WheelFile,
  type WheelRule,
  type Window,
} from './wheel'
export const sectors = {
  XLF: '金融',
  XLE: '能源',
  XLP: '必需消费',
  XLC: '通信',
  XLY: '可选消费',
  XLB: '材料',
  XLI: '工业',
  XLK: '科技',
  XLRE: '房地产',
  XLU: '公用事业',
  XLV: '医疗',
}
export type Fund = keyof typeof sectors
export const allFunds = Object.keys(sectors) as Fund[]
export const funds: Fund[] = ['XLF', 'XLE', 'XLP']

export const gaps = [0, 7, 14, 21],
  delays = [0, 5, 10],
  buffers = [0, 1500, 3000, 5000]
export type Plan = { lots?: number[]; order: Fund[]; gap: number; delay: number; buffer: number }
export function combinations(ids: Fund[]) {
  const orders: Fund[][] = []
  function permutations(prefix: Fund[], left: Fund[]) {
    if (prefix.length) orders.push(prefix)
    if (prefix.length === 3) return
    for (const id of left)
      permutations(
        [...prefix, id],
        left.filter((x) => x !== id),
      )
  }
  permutations([], ids)
  return orders
}
export const orders = combinations(funds)
export const key = (p: Plan) =>
  [p.order.map((t, i) => t + 'x' + (p.lots?.[i] ?? 1)).join('/'), p.gap, p.delay, p.buffer].join('-')
export function rule(symbol: Fund): WheelRule {
  const presets: Partial<Record<Fund, number[]>> = {
    XLF: [14, 20, 75, 20, 0],
    XLE: [30, 20, 75, 30, 0],
    XLP: [30, 30, 0, 30, 50],
  }
  const [term, delta, take, cd, profit] = presets[symbol] ?? [30, 20, 75, 30, 0]
  return { symbol, term, delta, take, width: 0, roll: 0, ct: 14, cd, profit, floor: true }
}
export function reference(s: Snapshot, id: Fund) {
  const c = rule(id)
  return s.puts
    .filter(
      (q) =>
        q.symbol === id &&
        q.strike < s.prices[id] &&
        q.bid > 0 &&
        q.ask >= q.bid &&
        q.delta != null &&
        Math.abs(q.dte - c.term) <= 3 &&
        Math.abs(100 * Math.abs(q.delta) - c.delta) <= 5,
    )
    .sort(
      (a, b) =>
        Math.abs(a.dte - c.term) - Math.abs(b.dte - c.term) ||
        Math.abs(100 * Math.abs(a.delta!) - c.delta) - Math.abs(100 * Math.abs(b.delta!) - c.delta) ||
        spreadPct(a) - spreadPct(b),
    )[0]
}
type Book = Record<Fund, Window>
export function jointBooks(data: Universe, meta: WheelFile, slip = 5, funds: Fund[] = allFunds) {
  const raw = funds.map((id) => wheelDays(data, meta, id, slip))
  if (raw.some((ds) => ds.length !== raw[0].length || ds.some((d, i) => d.date !== raw[0][i].date)))
    throw Error('组合日历不一致')
  const build = (p: string) =>
    Object.fromEntries(
      funds.map((id, i) => [
        id,
        wheelPeriod(
          raw[i].filter((d) => p === 'all' || (p === 'a' ? d.date < '2026' : d.date >= '2026')),
          data,
        ),
      ]),
    ) as Book
  return { a: build('a'), b: build('b'), all: build('all') }
}
export function portfolio(book: Book, p: Plan, detail = false, amount: number = defaultCapital) {
  if (!Number.isFinite(amount) || amount <= 0) throw Error('无效本金')
  if (p.lots && (p.lots.length !== p.order.length || p.lots.some((n) => !Number.isSafeInteger(n) || n < 1)))
    throw Error('无效张数')
  const { days, returns, base } = book[p.order[0]]
  let box: number = amount,
    carry = 0,
    lastOpen = -Infinity,
    skipped = 0,
    spaced = 0,
    opened = 0,
    reduced = 0,
    contracts = 0,
    room = 0
  let peakUse = 0,
    peakDay = '',
    minFree: number = amount,
    minDay = '',
    peakPuts = 0,
    peakShares = 0,
    multi = 0,
    simultaneous = 0,
    unsafe = 0
  const curve: number[] = [],
    free: number[] = [],
    usage: number[] = [],
    ledger: { date: string; symbol: Fund; action: string; box: number; flow: number; shares: number }[] = []
  const lanes: ReturnType<typeof createWheel>[] = []
  const maturity: number[] = []
  for (const [j, id] of p.order.entries()) {
    lanes.push(
      createWheel(
        book[id],
        rule(id),
        detail,
        (strike, exp, i) => {
          const cost = 100 * strike
          const target = p.lots?.[j] ?? 1
          const qty = Math.min(target, Math.floor((room + 0.00001) / cost))
          if (qty < 1) {
            skipped++
            return 0
          }
          const due = book[id].expiry.get(exp)!
          if (i - lastOpen < p.delay || maturity.some((v, k) => j !== k && Math.abs(v - due) < p.gap)) {
            spaced++
            return 0
          }
          lastOpen = i
          room -= cost * qty
          if (qty < target) reduced++
          contracts += qty
          maturity[j] = due
          opened++
          return qty
        },
        amount,
      ),
    )
  }
  const counts = lanes.map(() => 0)
  for (let i = 0; i < days.length; i++) {
    const earned = box * (returns[i] - 1)
    carry += earned
    box += earned
    // Reserve yesterday's commitments until next session even if shares are sold today.
    let locked = 0,
      invested = 0
    for (let j = 0; j < lanes.length; j++) {
      const leg = lanes[j]
      locked += leg.reserve
      invested += leg.invested
      maturity[j] = leg.expiration ? book[p.order[j]].expiry.get(leg.expiration)! : Infinity
    }
    room = Math.min(box - locked, amount - locked - invested) - p.buffer
    let other = 0,
      puts = 0,
      paid = 0,
      n = 0
    for (let j = 0; j < lanes.length; j++) {
      const leg = lanes[j],
        before = leg.assigned
      const v = leg.step(i, box)!
      box = v.box
      other += v.other
      puts += leg.reserve
      paid += leg.invested
      n += leg.assigned - before
      if (detail) {
        const events = leg.summary().events
        while (counts[j] < events.length) ledger.push({ ...events[counts[j]++], symbol: p.order[j] })
      }
    }
    if (n > 1) simultaneous++
    if (lanes.filter((l) => l.invested > 0).length >= 2) multi++
    const available = box - puts
    if (available < -0.005) unsafe++
    if (available < minFree) {
      minFree = available
      minDay = days[i].date
    }
    if (paid + puts > peakUse) {
      peakUse = paid + puts
      peakDay = days[i].date
      peakPuts = puts
      peakShares = paid
    }
    curve.push(cents(box + other))
    if (detail) {
      free.push(cents(available))
      usage.push(paid + puts)
    }
  }
  const legs = lanes.map((l, i) => ({ ...l.summary(), symbol: p.order[i] }))
  const sum = (k: 'assigned' | 'wins' | 'rounds' | 'sold' | 'gaps' | 'held' | 'forced') =>
    legs.reduce((n, x) => n + x[k], 0)
  const rounds = sum('rounds'),
    wins = sum('wins')
  const m = metrics(days, curve, amount)
  const longest = Math.max(...legs.map((l) => l.longest))
  const residual = m.pnl - carry - legs.reduce((s, l) => s + l.net, 0)
  if (Math.abs(residual) > 0.04) throw Error('组合现金流不平')
  return {
    ...m,
    extra: m.cagr - base,
    legs,
    rounds,
    wins,
    win: rounds ? (100 * wins) / rounds : null,
    trapped: longest,
    assigned: sum('assigned'),
    sold: sum('sold'),
    held: sum('held'),
    missing: sum('gaps'),
    forced: sum('forced'),
    peakUse,
    peakDay,
    peakPuts,
    peakShares,
    minFree: cents(minFree),
    minDay,
    unsafe,
    multi,
    simultaneous,
    opened,
    reduced,
    contracts,
    skipped,
    spaced,
    box: cents(box),
    carry: cents(carry),
    curve: detail ? curve : [],
    free,
    usage,
    ledger,
  }
}
type Result = ReturnType<typeof portfolio>
function eligible(a: Result) {
  return (
    a.rounds >= 10 &&
    a.assigned > 0 &&
    a.extra > 0 &&
    !a.unsafe &&
    !a.forced &&
    a.missing <= a.held * 0.1 &&
    a.legs.every((l) => l.held > 0)
  )
}
export function shortlist(book: Book, amount: number, ids: Fund[] = allFunds) {
  const rows = combinations(ids).map((order) => {
    const p = { order, gap: 0, delay: 0, buffer: 0 }
    const a = portfolio(book, p, false, amount)
    return { p, a, ok: eligible(a), score: 0 }
  })
  const ranked = rank(rows).filter((x) => x.ok)
  return [...new Set([...ranked.flatMap((x) => x.p.order), ...ids])].slice(0, 3)
}
export function study(
  book: ReturnType<typeof jointBooks>,
  amount: number = defaultCapital,
  ids: Fund[] = funds,
) {
  const rows = []
  for (const order of combinations(ids))
    for (const gap of order.length === 1 ? [0] : gaps)
      for (const delay of order.length === 1 ? [0] : delays)
        for (const buffer of buffers) {
          const p = { order, gap, delay, buffer }
          const a = portfolio(book.a, p, false, amount),
            b = portfolio(book.b, p, false, amount),
            all = portfolio(book.all, p, false, amount)
          rows.push({ p, a, b, all, ok: eligible(a), score: 0 })
        }
  return rank(rows)
}
function rank<T extends { p: Plan; a: Result; ok: boolean; score: number }>(rows: T[]) {
  const good = rows.filter((x) => x.ok)
  type Row = (typeof good)[number]
  for (const f of [
    (x: Row) => x.a.win!,
    (x: Row) => x.a.extra,
    (x: Row) => -x.a.dd,
    (x: Row) => -x.a.trapped,
  ]) {
    const sorted = good.slice().sort((x, y) => f(x) - f(y))
    for (let i = 0, j = 0; i < sorted.length; i = j) {
      j = i + 1
      while (j < sorted.length && f(sorted[j]) === f(sorted[i])) j++
      for (let k = i; k < j; k++) sorted[k].score += (100 * (i + j)) / (8 * sorted.length)
    }
  }
  return rows.sort(
    (x, y) =>
      y.score - x.score || y.a.minFree - x.a.minFree || y.a.cagr - x.a.cagr || y.p.buffer - x.p.buffer,
  )
}

// Overlay individual signals only for a fixed-principal commitment stress test.
export function ungated(
  book: Book,
  amount: number = defaultCapital,
  funds: Fund[] = allFunds,
  lots?: number[],
) {
  const legs = funds.map((id, i) =>
    portfolio(
      book,
      { order: [id], lots: [lots?.[i] ?? 1], buffer: 0, gap: 0, delay: 0 },
      true,
      Math.max(amount * 100, 1000000),
    ),
  )
  let peak = 0,
    date = '',
    over = 0
  book[funds[0]].days.forEach((d, i) => {
    const need = legs.reduce((v, x) => v + x.usage[i], 0)
    if (need > amount) over++
    if (need > peak) {
      peak = need
      date = d.date
    }
  })
  return { peak, date, over }
}

export type Costs = Partial<Record<Fund, number>>
export function demand(p: Plan, costs: Costs) {
  return p.order.reduce((sum, t, i) => sum + (costs[t] ?? Infinity) * (p.lots?.[i] ?? 1), 0)
}
// Use whole contracts. For large budgets sample the feasible range without capping size.
export function allocations(order: Fund[], costs: Costs, amount: number) {
  const prices = order.map((t) => costs[t] ?? Infinity)
  const minimum = prices.reduce((s, x) => s + x, 0)
  const lots: number[][] = []
  function visit(prefix: number[], left: number) {
    const i = prefix.length
    if (i === prices.length) {
      lots.push(prefix)
      return
    }
    const max = 1 + Math.floor((left + 1e-7) / prices[i])
    const steps = amount <= 30000 ? max : order.length === 1 ? 12 : order.length === 2 ? 5 : 3
    for (let k = 0; k < Math.min(max, steps); k++) {
      const n = max <= steps ? k + 1 : 1 + Math.round((k * (max - 1)) / (steps - 1))
      visit([...prefix, n], left - (n - 1) * prices[i])
    }
  }
  if (minimum <= amount) visit([], amount - minimum)
  return lots
}
export function optimize(books: ReturnType<typeof jointBooks>, amount: number, ids: Fund[], costs: Costs) {
  const samples = new Map<string, { p: Plan; a: Result; score: number; ok: boolean }>()
  const add = (p: Plan) => {
    const k = key(p)
    if (samples.has(k)) return
    const a = portfolio(books.a, p, false, amount)
    samples.set(k, { p, a, score: 0, ok: demand(p, costs) + p.buffer <= amount && eligible(a) })
  }
  for (const order of combinations(ids)) {
    const options = allocations(order, costs, amount)
    // Retain one historical control even when today's quote is missing or unaffordable.
    if (!options.length) options.push(order.map(() => 1))
    for (const lots of options) add({ order, lots, gap: 0, delay: 0, buffer: 0 })
  }
  const ranked = rank([...samples.values()])
  const refine = new Set(ranked.filter((x) => x.ok).slice(0, 24))
  for (const n of [1, 2, 3]) {
    for (const row of ranked.filter((x) => x.ok && x.p.order.length === n).slice(0, 6)) refine.add(row)
  }
  for (const { p } of refine) {
    for (const gap of p.order.length === 1 ? [0] : gaps)
      for (const delay of p.order.length === 1 ? [0] : delays)
        for (const buffer of buffers)
          if (demand(p, costs) + buffer <= amount) add({ ...p, gap, delay, buffer })
  }
  const ordered = rank([...samples.values()].map((x) => ({ ...x, score: 0 })))
  // Keep the highest ranked representative per set plus the leading variants.
  const seen = new Set<string>()
  const finalists = ordered.filter((x, i) => {
    const group = x.p.order.slice().sort().join('/')
    const keep = i < 250 || !seen.has(group) || ids.length <= 3
    seen.add(group)
    return keep
  })
  const rows = finalists.map((x) => {
    const b = portfolio(books.b, x.p, false, amount)
    const all = portfolio(books.all, x.p, false, amount)
    return { ...x, b, all, ok: x.ok && !b.unsafe && !all.unsafe }
  })
  rows.sort((a, b) => Number(b.ok) - Number(a.ok))
  return { rows, tested: samples.size }
}
