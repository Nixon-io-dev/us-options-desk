import { cents } from './engine'
import { intrinsic, legName, ticket } from './income'
import { capital, fee } from './pmcc'
import { annual, type Day, type Prices } from './replay'

export const overlays = { bull: '牛市 Put 价差', bear: '熊市 Call 价差', iron: '铁鹰', put: '单卖 Put' }
export type Overlay = keyof typeof overlays
type Ticket = NonNullable<ReturnType<typeof ticket>>

// Separate the BOXX shares from unsettled premium. Only net realized P&L changes the shares.
export function collateral(
  days: Day[],
  prices: Prices,
  id: Overlay,
  key: string,
  advance: number,
  putRate: number,
) {
  let box: number = capital,
    peak: number = capital,
    dd = 0,
    blocked = 0,
    gaps = 0,
    held = 0,
    forced = 0,
    realized = 0,
    credit = 0,
    maxDelivery = 0,
    minRoom = Infinity,
    unsettled = 0
  let live: { t: Ticket; at: number; entry: number; mark: number; reserve: number; exit: boolean } | undefined
  const trades: { date: string; close: string; name: string; net: number; reason: string }[] = []
  for (let i = 0; i < days.length; i++) {
    const d = days[i]
    if (!(prices[d.date]?.BOXX > 0)) throw Error('BOXX 行情缺失')
    if (i) box *= prices[d.date].BOXX / prices[days[i - 1].date].BOXX
    if (!live && i && box > 0) {
      const s = days[i - 1],
        t = ticket(id, s.picks[key], s.calls?.[key])
      if (t) {
        const entry = cents(t.credit - fee * t.legs.length)
        const reserve = t.spread ? 500 : t.legs[0].k * putRate
        if (reserve > (box * advance) / 100 || entry <= 0) blocked++
        else {
          live = { t, entry, at: i, mark: -t.credit, reserve, exit: false }
          credit += t.credit
          for (const l of t.legs) if (!l.buy && !l.call) maxDelivery = Math.max(maxDelivery, l.k * 100)
        }
      }
    }
    if (live) {
      held++
      const { t, at, entry, reserve } = live
      const expiry = d.date >= t.settle
      const marks = t.legs.map((l) => l.marks[i - at])
      const missing = !expiry && marks.some((m) => m == null)
      if (expiry) live.mark = intrinsic(t, d.spot)
      else if (missing) gaps++
      else
        live.mark = cents(
          t.legs.reduce((v, l, j) => v + (l.buy ? 100 : -100) * marks[j]!, 0) - fee * t.legs.length,
        )
      unsettled = cents(entry + live.mark)
      const room = (box * advance) / 100 + Math.min(0, unsettled) - reserve
      minRoom = Math.min(room, minRoom)
      if (room < 0) live.exit = true
      if (expiry || (live.exit && !missing)) {
        if (!expiry) forced++
        trades.push({
          date: days[at].date,
          close: d.date,
          name: legName(t),
          net: unsettled,
          reason: expiry ? '到期' : '额度不足模拟平仓',
        })
        realized += unsettled
        box += unsettled
        unsettled = 0
        live = undefined
      }
    }
    const equity = box + unsettled
    peak = Math.max(peak, equity)
    dd = Math.max(dd, 100 * (1 - equity / peak))
    if (box <= 0) break
  }
  const end = box + unsettled
  const net = cents(realized + unsettled)
  return {
    id,
    net,
    credit: cents(credit),
    carry: cents(box - capital - realized),
    pnl: cents(end - capital),
    dd,
    annual: box > 0 ? annual(days[0].date, days.at(-1)!.date, end / capital) : null,
    trades,
    blocked,
    held,
    forced,
    gaps,
    maxDelivery,
    minRoom,
    unsettled,
    open: !!live,
    reliable: held > 0 && gaps <= held * 0.02 && box > 0,
  }
}
