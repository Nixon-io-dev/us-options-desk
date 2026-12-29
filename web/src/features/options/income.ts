import { cents } from './engine'
import { annual, type Day, type PickQuote, type Prices } from './replay'

export const methods = {
  covered: ['备兑 Call', '买入 100 股并卖 Call，期末卖股。上涨收益封顶，仍承担正股下跌。'],
  wheel: [
    'Wheel 轮动',
    '卖 Put 被指派后按行权价接货，持有 100 股反复卖 Call，直到被行权。新 Call 可能低于接货成本。',
  ],
  collar: ['领口保护', '买 100 股、卖 Call、买同到期 Put。限制两端损益，保护费可能超过权利金。'],
  put: ['现金担保 Put', '预留全额接货现金，卖出 Put。到期按内在价值结算，不继续持股。'],
  bull: ['牛市 Put 价差', '卖 Put 并买低 5 美元的 Put。适合研究横盘或温和看涨情景。'],
  bear: ['熊市 Call 价差', '卖 Call 并买高 5 美元的 Call。上涨突破卖腿后可能亏损。'],
  iron: ['铁鹰', '同到期叠加两侧 5 美元宽信用价差。需要价格留在区间内，四腿摩擦较高。'],
} as const
export type Method = keyof typeof methods
export const ids = Object.keys(methods) as Method[]
type Leg = { call: boolean; buy: boolean; k: number; price: number; marks: (number | null)[] }
export function ticket(id: Method, p?: PickQuote, c?: PickQuote, stock = false, width = 5) {
  const cc = id === 'covered' || id === 'collar' || (id === 'wheel' && stock)
  const put = id === 'put' || id === 'bull' || id === 'iron' || (id === 'wheel' && !stock)
  const call = cc || id === 'bear' || id === 'iron'
  const spread = id === 'bull' || id === 'bear' || id === 'iron'
  const q = call ? c : p
  if (
    !q ||
    (put && !p) ||
    ((id === 'iron' || id === 'collar') && (!p || p.expiry !== q.expiry || p.strike >= q.strike))
  )
    return
  const legs: Leg[] = []
  for (const isCall of [false, true]) {
    if (isCall ? !call : !put) continue
    const short = (isCall ? c : p)!
    legs.push({ call: isCall, buy: false, k: short.strike, price: short.bid, marks: short.asks })
    if (spread) {
      const w = width === 5 ? short.wing : short.wings?.[width]
      if (
        !w ||
        cents(w.strike - short.strike) !== (isCall ? width : -width) ||
        w.ask <= 0 ||
        w.ask >= short.bid
      )
        return
      legs.push({ call: isCall, buy: true, k: w.strike, price: w.ask, marks: w.bids })
    }
  }
  if (id === 'collar') {
    const price = p?.asks[0]
    if (!price || !p?.bids) return
    legs.push({ call: false, buy: true, k: p.strike, price, marks: p.bids })
  }
  const credit = cents(legs.reduce((a, l) => a + (l.buy ? -1 : 1) * l.price * 100, 0))
  if (spread && (credit <= 0 || credit >= width * 100)) return
  return { legs, cc, spread, credit, expiry: q.expiry, settle: q.settle ?? q.expiry }
}
type Ticket = NonNullable<ReturnType<typeof ticket>>
export const legName = (t: Ticket) =>
  t.legs.map((l) => (l.buy ? '买' : '卖') + l.k + (l.call ? 'C' : 'P')).join(' / ')
export function intrinsic(t: Ticket, spot: number) {
  return cents(
    t.legs.reduce((v, l) => v + (l.buy ? 100 : -100) * Math.max(0, l.call ? spot - l.k : l.k - spot), 0),
  )
}
type Event = { date: string; label: string; amount: number }
type Round = { start: string; end: string; pnl: number; events: Event[] }
export function simulate(days: Day[], id: Method, key: string, initial: number, fee: number, park?: Prices) {
  let idle = 0,
    interest = 0
  let cash = initial,
    stock = false,
    peak = cash,
    dd = 0,
    gaps = 0,
    blocked = 0,
    waiting = 0,
    exposure = 0
  let live: { t: Ticket; at: number; mark: number } | undefined
  let start = '',
    before = cash,
    events: Event[] = []
  const rounds: Round[] = [],
    curve: number[] = []
  let dividend = 0,
    premium = 0,
    assigned = 0,
    fees = 0
  for (let i = 0; i < days.length; i++) {
    const d = days[i]
    const book = (label: string, amount: number) => {
      cash = cents(cash + cents(amount))
      events.push({ date: d.date, label, amount: cents(amount) })
    }
    if (park && i) {
      const gain = cents(idle * (park[d.date].BOXX / park[days[i - 1].date].BOXX - 1))
      if (!Number.isFinite(gain)) throw Error('缺少 BOXX 行情')
      interest = cents(interest + gain)
      cash = cents(cash + gain)
      // Keep carry separate from the win/loss of the option cycle.
      if (start) before = cents(before + gain)
    }
    if (stock && d.dividend) {
      const amount = cents(d.dividend * 100)
      book('分红', amount)
      dividend = cents(dividend + amount)
    }
    if (!live && i) {
      const signal = days[i - 1]
      const t = ticket(id, signal.picks[key], signal.calls?.[key], stock)
      if (!t) waiting++
      else {
        const cost = t.legs.length * fee
        const need = t.spread
          ? 500 - t.credit
          : t.cc
            ? (stock ? 0 : d.spot * 100) + Math.max(0, -t.credit)
            : t.legs[0].k * 100
        if (cash < need + cost && !(stock && t.credit >= cost)) blocked++
        else {
          if (!start) {
            start = d.date
            before = cash
          }
          if (t.cc && !stock) {
            book('买入 100 股', -d.spot * 100)
            stock = true
          }
          premium = cents(premium + t.credit)
          fees = cents(fees + cost)
          book(t.expiry + ' · ' + legName(t) + '（含费）', t.credit - cost)
          live = { t, at: i, mark: -t.credit }
        }
      }
    }
    if (live) {
      const { t, at } = live
      if (d.date >= t.settle) {
        if (id === 'wheel') {
          const l = t.legs[0]
          if (!stock && d.spot < l.k) {
            assigned++
            stock = true
            book('Put 接货 100 股', -100 * l.k)
          } else if (stock && d.spot > l.k) {
            stock = false
            book('Call 被行权，卖出 100 股', 100 * l.k)
          } else book('到期作废', 0)
        } else {
          book('到期内在价值', intrinsic(t, d.spot))
          if (stock) {
            book('按收盘价结清 100 股', 100 * d.spot)
            stock = false
          }
        }
        if (!stock) {
          rounds.push({ start, end: d.date, pnl: cents(cash - before), events })
          start = ''
          events = []
        }
        live = undefined
      } else {
        const marks = t.legs.map((l) => l.marks[i - at])
        if (marks.some((v) => v == null)) gaps++
        else live.mark = cents(t.legs.reduce((a, l, j) => a + (l.buy ? 100 : -100) * marks[j]!, 0))
      }
    }
    if (stock || live) exposure++
    const balance = cents(
      cash + (stock ? 100 * d.spot : 0) + (live ? live.mark - live.t.legs.length * fee : 0),
    )
    const reserve = live && !stock ? (live.t.spread ? 500 : live.t.legs[0].k * 100) : 0
    idle = Math.max(0, Math.min(cash - reserve, balance - (stock ? 100 * d.spot : 0)))
    peak = Math.max(peak, balance)
    dd = Math.max(dd, (100 * (peak - balance)) / peak)
    curve.push(cents(balance - initial))
  }
  const pnl = curve.at(-1) ?? 0
  const wins = rounds.filter((r) => r.pnl > 0).length
  return {
    id,
    interest,
    curve,
    pnl,
    dd,
    wins,
    rounds,
    events,
    stock,
    exposure,
    dividend,
    premium,
    fees,
    assigned,
    gaps,
    blocked,
    waiting,
    rate: rounds.length ? (100 * wins) / rounds.length : null,
    annual:
      days.length > 1 && initial > 0 ? annual(days[0].date, days.at(-1)!.date, 1 + pnl / initial) : null,
  }
}

// Hold the same 100 shares as a buy-write, without reinvesting dividends.
export function holding(days: Day[], initial: number) {
  if (days.length < 2 || initial < 100 * days[0].spot) return null
  let cash = initial - 100 * days[0].spot,
    peak = initial,
    dd = 0,
    balance = initial
  for (const day of days.slice(1)) {
    cash += cents(100 * (day.dividend || 0))
    balance = cents(cash + day.spot * 100)
    peak = Math.max(peak, balance)
    dd = Math.max(dd, ((peak - balance) / peak) * 100)
  }
  return {
    pnl: cents(balance - initial),
    dd,
    cagr: annual(days[0].date, days.at(-1)!.date, balance / initial),
  }
}
