import { cents } from './engine'
import { amount as defaultCapital, frictions, type Universe } from './sector'
import { annual, deltas, terms, type Day, type PickQuote } from './replay'
import { fee } from './pmcc'
import { period, rolls, runGrid, takes, type Rule } from './putGrid'

export const wheelSymbols = [
  'TLT',
  'GDX',
  'XLP',
  'XLF',
  'XLE',
  'XLC',
  'XLY',
  'XLB',
  'XLI',
  'XLK',
  'XLRE',
  'XLU',
  'XLV',
]
export const callTerms = [14, 30, 45],
  callDeltas = [20, 30],
  callTakes = [0, 50]
export type WheelRule = Rule & { ct: number; cd: number; profit: number; floor: boolean }
type Meta = {
  calls: Record<string, PickQuote>
  adjusted: number
  split?: number
  pay?: string
  dividend?: number
}
export type WheelFile = Record<string, Record<string, Meta>>
export type WheelDay = Day & Meta & { ordinal: number }
const ordinal = (d: string) => Date.parse(d) / 86400000
export function wheelDays(data: Universe, meta: WheelFile, symbol: string, slip = 5): WheelDay[] {
  const raw = data.books[symbol]
  const puts = frictions(raw, slip)
  const calls = frictions(
    raw.map((d) => ({ ...d, picks: meta[symbol][d.date].calls })),
    slip,
  )
  return puts.map((d, i) => ({
    ...d,
    ...meta[symbol][d.date],
    calls: calls[i].picks,
    ordinal: ordinal(d.date),
  }))
}
export function wheelPeriod(days: WheelDay[], data: Universe) {
  const b = period(days, data.prices)
  return {
    ...b,
    days,
    expiry: new Map(
      [...new Set(days.flatMap((d) => Object.values(d.picks).map((q) => q.settle ?? q.expiry)))].map(
        (date) => [date, ordinal(date)],
      ),
    ),
  }
}
export type Window = ReturnType<typeof wheelPeriod>
type Live = { call: boolean; q: PickQuote; at: number; entry: number; qty: number; pending: string }
export function wheel(b: Window, c: WheelRule, detail = false, amount: number = defaultCapital) {
  const leg = createWheel(b, c, detail, undefined, amount)
  for (let i = 0; i < b.days.length; i++) leg.step(i)
  return leg.finish()
}

export function createWheel(
  b: Window,
  c: WheelRule,
  detail = false,
  permit?: (strike: number, expiry: string, i: number) => number,
  amount: number = defaultCapital,
) {
  const { days, returns } = b,
    putKey = c.term + '/' + c.delta,
    callKey = c.ct + '/' + c.cd
  let box: number = amount,
    carry = 0,
    peak: number = amount,
    dd = 0,
    shares = 0,
    basis = 0,
    cycle = 0,
    mark = 0,
    rounds = 0,
    wins = 0,
    assigned = 0,
    sold = 0,
    covered = 0,
    gaps = 0,
    held = 0,
    stockDays = 0,
    active = 0,
    rolled = 0,
    forced = 0,
    blocked = 0,
    delivery = 0,
    dividend = 0,
    callNet = 0,
    putNet = 0,
    stockNet = 0
  let since = -1,
    under = -1,
    longest = 0,
    longHold = 0,
    lossStart = '',
    lossEnd = '',
    lossSales = 0,
    assignedWins = 0
  let live: Live | undefined
  const due: { pay: string; value: number }[] = []
  const events: { date: string; action: string; flow: number; shares: number; box: number }[] = []
  const curve: number[] = []
  function post(i: number, action: string, flow: number) {
    box += flow
    cycle = cents(cycle + flow)
    if (detail) events.push({ date: days[i].date, action, flow, shares, box: cents(box) })
  }
  function enter(i: number, later = '') {
    const call = shares > 0
    const q = call ? days[i - 1].calls[callKey] : days[i - 1].picks[putKey]
    if (!q || q.expiry <= later || q.bid <= fee / 100) return false
    if (call && c.floor && q.strike < basis) return false
    const qty = call
      ? shares / 100
      : permit
        ? permit(q.strike, q.settle ?? q.expiry, i)
        : Number(q.strike * 100 <= Math.min(amount, box))
    if (!qty) {
      blocked++
      return false
    }
    if (!Number.isInteger(qty)) throw Error('非整张备兑')
    if (call) covered++
    else delivery = Math.max(delivery, q.strike * 100 * qty)
    if (permit && detail)
      post(i, '开仓 ' + (call ? 'Call ' : 'Put ') + q.strike + ' ×' + qty + ' · ' + q.expiry, 0)
    live = { call, q, qty, at: i, entry: cents((100 * q.bid - fee) * qty), pending: '' }
    mark = -2 * fee * qty
    return true
  }
  function step(i: number, shared?: number) {
    if (shared != null) box = shared
    const d = days[i]
    const gain = shared == null ? box * (returns[i] - 1) : 0
    carry += gain
    box += gain
    if (d.split && shares) {
      if (live) throw Error('合约跨拆股日')
      shares *= d.split
      basis /= d.split
      if (detail) post(i, '拆股调整', 0)
    }
    if (shares && d.dividend && d.pay) {
      const value = cents(shares * d.dividend)
      due.push({ pay: d.pay, value })
      cycle = cents(cycle + value)
      dividend += value
    }
    while (due.length && due[0].pay <= d.date) {
      const value = due.shift()!.value
      box += value
      if (detail)
        events.push({ date: d.date, action: '分红到账转 BOXX', flow: value, shares, box: cents(box) })
    }
    if (i && !live) enter(i)
    if (live || shares) active++
    if (live) held++
    let done = false,
      called = false
    for (let pass = 0; pass < 2 && live; pass++) {
      const { q, at, call, qty, entry, pending }: Live = live
      const exp = q.settle ?? q.expiry,
        expired = d.date >= exp
      const intrinsic = Math.max(0, call ? d.spot - q.strike : q.strike - d.spot)
      const ask = q.asks[i - at]
      if (!expired && ask == null) {
        gaps++
        mark = Math.min(mark, entry - (intrinsic * 100 + fee) * qty)
        break
      }
      mark = cents(entry - (expired ? 0 : (100 * ask! + fee) * qty))
      const margin = !call && box * 0.5 + Math.min(0, mark) < q.strike * 20 * qty
      if (expired || pending || margin) {
        if (margin && !expired) forced++
        const value = mark
        if (call) callNet += value
        else putNet += value
        post(
          i,
          detail
            ? (call ? 'Call ' : 'Put ') +
                q.strike +
                ' ×' +
                qty +
                ' · ' +
                (expired ? '到期' : margin ? '额度平仓' : pending === 'roll' ? '滚出' : '止盈信号') +
                '（净额）'
            : '',
          value,
        )
        mark = 0
        live = undefined
        if (expired && intrinsic > 0) {
          if (call) {
            const credit = shares * q.strike
            stockNet += credit
            shares = 0
            called = true
            sold++
            post(i, '被行权卖股 → BOXX', credit)
            done = true
          } else {
            shares = 100 * qty
            basis = q.strike
            since = i
            assigned++
            stockNet -= shares * basis
            post(i, '卖 BOXX → 接货', -shares * basis)
          }
        } else if (!call) {
          if (!expired && !margin && pending === 'roll' && enter(i, q.expiry)) {
            rolled++
            continue
          }
          done = true
        }
      } else {
        const take = call ? c.profit : c.take
        if (take && mark >= (entry * take) / 100) live.pending = 'take'
        else if (!call && c.roll && intrinsic > 0 && b.expiry.get(exp)! - d.ordinal <= c.roll)
          live.pending = 'roll'
      }
      break
    }
    if (shares) stockDays++
    if (shares || called) {
      longHold = Math.max(longHold, d.ordinal - days[since].ordinal + (called ? 0 : 1))
      const loss = cents(cycle + shares * d.spot + mark) < 0
      if (loss && under < 0) under = i
      if (under >= 0) {
        const elapsed = d.ordinal - days[under].ordinal + (loss ? 1 : 0)
        if (elapsed > longest) {
          longest = elapsed
          lossStart = days[under].date
          lossEnd = d.date
        }
        if (!loss || called) under = -1
      }
      if (called) {
        if (loss) lossSales++
        if (cycle > 0) assignedWins++
      }
    }
    if (done) {
      rounds++
      if (cycle > 0) wins++
      cycle = 0
    }
    const equity = box + shares * d.spot + mark + due.reduce((n, x) => n + x.value, 0)
    if (shared != null)
      return {
        box,
        other: shares * d.spot + mark + due.reduce((n, x) => n + x.value, 0),
        shares,
        under: under >= 0,
      }
    if (detail) curve.push(cents(equity))
    peak = Math.max(peak, equity)
    dd = Math.max(dd, 100 * (1 - equity / peak))
  }
  function finish() {
    const last = days.at(-1)!
    const end = box + shares * last.spot + mark + due.reduce((n, x) => n + x.value, 0)
    const cagr = annual(days[0].date, last.date, end / amount)!
    return {
      cagr,
      extra: cagr - b.base,
      pnl: cents(end - amount),
      dd,
      rounds,
      wins,
      win: rounds ? (100 * wins) / rounds : null,
      assigned,
      assignedWins,
      sold,
      lossSales,
      covered,
      stockDays,
      active,
      held,
      gaps,
      forced,
      rolled,
      blocked,
      delivery,
      shares,
      longest,
      lossStart,
      lossEnd,
      longHold,
      still: under < 0 ? 0 : last.ordinal - days[under].ordinal + 1,
      open: shares ? cents(cycle + shares * last.spot + mark) : 0,
      box: cents(box),
      carry: cents(carry),
      dividend: cents(dividend),
      putNet: cents(putNet + (!live?.call ? mark : 0)),
      callNet: cents(callNet + (live?.call ? mark : 0)),
      stockNet: cents(stockNet + shares * last.spot),
      events,
      curve,
    }
  }
  function summary() {
    return {
      assigned,
      sold,
      rounds,
      wins,
      longest,
      still: under < 0 ? 0 : days.at(-1)!.ordinal - days[under].ordinal + 1,
      shares,
      stockDays,
      held,
      gaps,
      forced,
      delivery,
      lossSales,
      lossStart,
      lossEnd,
      events,
      net: cents(dividend + stockNet + shares * days.at(-1)!.spot + callNet + putNet + mark),
    }
  }
  return {
    step,
    finish,
    summary,
    get expiration() {
      return live && !live.call ? (live.q.settle ?? live.q.expiry) : ''
    },
    get reserve() {
      return live && !live.call ? live.q.strike * 100 * live.qty : 0
    },
    get invested() {
      return shares * basis
    },
    get assigned() {
      return assigned
    },
  }
}
export function wheelStudy(
  data: Universe,
  meta: WheelFile,
  symbol: string,
  slip = 5,
  amount: number = defaultCapital,
) {
  const days = wheelDays(data, meta, symbol, slip)
  const [train, test, full] = [
    days.filter((d) => d.date < '2026'),
    days.filter((d) => d.date >= '2026'),
    days,
  ].map((ds) => wheelPeriod(ds, data))
  const rows = []
  for (const term of terms)
    for (const delta of deltas)
      for (const take of takes)
        for (const roll of rolls) {
          const rule = { symbol, term, delta, take, roll, width: 0 }
          const put = runGrid(full, rule, 50, 20, false, amount, true)
          const plain = {
            a: runGrid(train, rule, 50, 20, false, amount, true).cagr,
            b: runGrid(test, rule, 50, 20, false, amount, true).cagr,
            r: put.cagr,
          }
          for (const ct of callTerms)
            for (const cd of callDeltas)
              for (const profit of callTakes)
                for (const floor of [true, false]) {
                  const c = { ...rule, ct, cd, profit, floor }
                  const a = wheel(train, c, false, amount),
                    b = wheel(test, c, false, amount),
                    r = wheel(full, c, false, amount)
                  const ok =
                    a.assigned > 0 &&
                    a.covered > 0 &&
                    a.rounds >= 10 &&
                    a.active >= train.days.length * 0.4 &&
                    a.gaps <= a.held * 0.1 &&
                    !a.forced &&
                    a.extra > 0
                  rows.push({ c, a, b, r, put, plain, ok, score: 0 })
                }
        }
  const valid = rows.filter((x) => x.ok)
  type R = (typeof valid)[number]
  for (const f of [(x: R) => x.a.win!, (x: R) => x.a.extra, (x: R) => -x.a.dd, (x: R) => -x.a.longest]) {
    const sorted = valid.slice().sort((x, y) => f(x) - f(y))
    for (let i = 0, j = 0; i < sorted.length; i = j) {
      j = i + 1
      while (j < sorted.length && f(sorted[j]) === f(sorted[i])) j++
      for (let k = i; k < j; k++) sorted[k].score += (100 * (i + j)) / (8 * sorted.length)
    }
  }
  return { rows: rows.sort((x, y) => y.score - x.score || y.a.extra - x.a.extra), train, test, full }
}

// Account-wide drawdown duration is distinct from the loss interval of an assigned lot.
export function metrics(days: WheelDay[], curve: number[], amount: number = defaultCapital) {
  let peak: number = amount,
    dd = 0,
    under = -1,
    longest = 0
  curve.forEach((v, i) => {
    if (v < peak) {
      if (under < 0) under = i
      longest = Math.max(longest, days[i].ordinal - days[under].ordinal + 1)
    } else {
      if (under >= 0) longest = Math.max(longest, days[i].ordinal - days[under].ordinal)
      peak = v
      under = -1
    }
    dd = Math.max(dd, 100 * (1 - v / peak))
  })
  return {
    longest,
    dd,
    cagr: annual(days[0].date, days.at(-1)!.date, curve.at(-1)! / amount)!,
    pnl: cents(curve.at(-1)! - amount),
  }
}
export function comparison(b: Window, c: WheelRule, amount: number = defaultCapital) {
  const w = wheel(b, c, true, amount),
    p = runGrid(b, c, 50, 20, true, amount, true)
  const days = b.days
  const stock = days.map((d) => (amount * d.adjusted) / days[0].adjusted)
  let cash: number = amount
  const box = b.returns.map((r) => (cash *= r))
  const curves = [w.curve, p.curve, stock, box]
  return { w, p, curves, values: curves.map((v) => metrics(days, v, amount)) }
}
