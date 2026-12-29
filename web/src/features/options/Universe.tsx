import { useMemo, useState } from 'react'
import { defaults, screen, type Inventory, type Put } from './engine'
import { money, pct } from './format'

const names: Record<string, string> = {
  XLK: '科技',
  XLE: '能源',
  XLF: '金融',
  XLB: '材料',
  XLC: '通信',
  XLI: '工业',
  XLP: '必需消费',
  XLRE: '地产',
  XLU: '公用事业',
  XLV: '医疗',
  XLY: '可选消费',
  TLT: '长期美债',
  SLV: '白银',
  GDX: '金矿股',
  EEM: '新兴市场',
  EFA: '发达市场',
  HYG: '高收益债',
  GLD: '黄金',
  KRE: '区域银行',
  XBI: '生物科技',
  SMH: '半导体',
  DIA: '道指',
  IWM: '小盘股',
  SPY: '标普 500',
  VOO: '标普 500',
  QQQ: '纳指 100',
  QQQM: '纳指 100',
}

export function Universe({
  book,
  prices,
  cash,
  symbol,
  choose,
}: {
  book: Inventory
  prices: Record<string, number>
  cash: number
  symbol: string
  choose: (s: string, q?: Put) => void
}) {
  const [sector, filter] = useState(false)
  const symbols = Object.keys(prices)
  const candidates = useMemo(() => {
    const rows = screen(
      book,
      'sell',
      { ...defaults, minDelta: 0.12, maxDelta: 0.25, maxSpread: sector ? 20 : 12, cashOnly: true },
      cash,
    )
      .filter((p) => !sector || p.short.symbol.startsWith('XL'))
      .sort((a, b) => a.spread - b.spread)
    return rows.filter((p, i) => rows.findIndex((r) => r.short.symbol === p.short.symbol) === i)
  }, [book, cash, sector])
  return (
    <section className="universe card">
      <div className="between">
        <div className="switch">
          <button className={!sector ? 'chosen' : ''} onClick={() => filter(false)}>
            现金可接货
          </button>
          <button className={sector ? 'chosen' : ''} onClick={() => filter(true)}>
            XL 行业
          </button>
        </div>
        <p>21–60 天 · |Δ| 0.12–0.25 · 价差 ≤ {sector ? 20 : 12}% · 每只取最窄一档</p>
        <select aria-label="全部标的" value={symbol} onChange={(e) => choose(e.target.value)}>
          {symbols.map((s) => (
            <option key={s} value={s}>
              {s} · {names[s]} · {money(prices[s], 2)}
            </option>
          ))}
        </select>
      </div>
      <div className="picks">
        {candidates.map((p) => (
          <button
            key={p.id}
            aria-pressed={p.short.symbol === symbol}
            onClick={() => choose(p.short.symbol, p.short)}
          >
            <b>
              {p.short.symbol} · {names[p.short.symbol]}{' '}
              <span>
                {p.short.expiry.slice(5)} / {p.short.strike} P
              </span>
            </b>
            <span>
              预留 {money(p.cash)} · 毛收 {money(p.credit)} · 价差 {pct(p.spread, 1)}
            </span>
          </button>
        ))}
      </div>
      <p>
        共 {symbols.length} 只标的 · {candidates.length} 只符合单张现金与报价条件 · 各档独立测算，点击查看卖
        Put。未用融资，未按历史胜率筛选。
      </p>
    </section>
  )
}
