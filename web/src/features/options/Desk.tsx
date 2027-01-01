import { BoxxDesk } from './BoxxDesk'
import { BoxxBacktest } from './BoxxBacktest'
import {
  ACCOUNT_STORAGE_KEY,
  DEFAULT_ACCOUNT,
  accountPool,
  type BoxxAccount,
  type MarketRegimeMeta,
} from './boxxDesk'
import { Column, Help } from './Explain'
import { Universe } from './Universe'
import { History } from './History'
import { themeKey, themes, isTheme, savedTheme, applyTheme } from '../../shared/theme'
import { writeStorage } from '../../shared/storage'
import { useInsertionEffect, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { cents, defaults, inventory, paired, payoff, restorePlan, screen, spread, totals } from './engine'
import type { Filters, Plan, Position, Put, Snapshot, Strategy } from './engine'
import { Chain, Verdict } from './Chain'
import { ladder, initialRules, type Rules } from './rent'
import { Chart } from './Chart'
import { age, money, pct, strike } from './format'
import '../../styles/tokens.css'
import './desk.css'

const icons = {
  scan: 'M3 9V4h5m8 0h5v5m0 6v5h-5m-8 0H3v-5M6 14l4-5 4 4 4-5',
  bag: 'M3 7h18v14H3zM8 7V3h8v4M3 12q9 4 18 0M12 13v3',
  clock: 'M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0',
  help: 'M9 9a3 3 0 1 1 4 2.8q-1 .5-1 2M12 17h.01M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0',
  tune: 'M3 6h5m4 0h9M3 12h11m4 0h3M3 18h3m4 0h11M8 4v4h4V4zM14 10v4h4v-4zM6 16v4h4v-4z',
  wallet: 'M20 9V6H5a2 2 0 0 1 0-4h12v4M3 4v15a2 2 0 0 0 2 2h15v-5M21 10h-6a3 3 0 1 0 0 6h6zM16 13h.1',
  pie: 'M10 3a9 9 0 1 0 11 11H10zM14 2v8h8a9 9 0 0 0-8-8Z',
  layers: 'M2 7l10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5',
  shield: 'M12 2L4 5v6q0 7 8 11 8-4 8-11V5zM9 12l2 2 4-5',
  plus: 'M12 5v14M5 12h14',
  close: 'M6 6l12 12M18 6L6 18',
  left: 'M15 6l-6 6 6 6',
  right: 'M9 6l6 6-6 6',
  edit: 'M4 16L17 3l4 4L8 20l-5 1zM14 6l4 4',
  reset: 'M4 10a8 8 0 1 1 1 7M4 4v6h6',
  down: 'M6 9l6 6 6-6',
  check: 'M4 12l5 5L20 6',
  chart: 'M4 4v16h16M8 15l4-5 3 3 6-8',
  trash: 'M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
}
function I({ name, size = 17 }: { name: keyof typeof icons; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d={icons[name]} />
    </svg>
  )
}
function Fund({ symbol }: { symbol: string }) {
  return (
    <span className={'fund ' + symbol}>
      {symbol === 'QQQM' ? 'Qᴍ' : symbol.startsWith('XL') ? symbol.slice(1) : symbol[0]}
    </span>
  )
}
const nameOf = (p: Position) => (p.long ? 'Bull Put Spread' : 'Sell Put')
const legs = (p: Position) => strike(p.short.strike) + (p.long ? ' / ' + strike(p.long.strike) : '') + ' P'
const profit = (v: number) => money(v, Number.isInteger(v) ? 0 : 2)
const clampQty = (n: number) => Math.max(1, Math.min(999, Math.round(n) || 1))
const widths = [1, 2, 2.5, 3, 5, 10, 15, 20, 25, 30, 50]
const pageSize = 8
type Sort = 'yieldPct' | 'credit' | 'spread' | 'cash' | 'dte' | 'delta' | 'loss' | 'default'
const labels: [Sort, string][] = [
  ['dte', '到期日'],
  ['delta', '|Δ|'],
  ['credit', '净收入'],
  ['yieldPct', '收益率'],
  ['spread', '价差'],
  ['cash', '接货资金'],
]
function read<T>(key: string, fallback: T): T {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null') ?? fallback
  } catch {
    return fallback
  }
}
function Dialog({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [close])
  return (
    <div
      className="shade"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close()
      }}
    >
      <section role="dialog" aria-modal="true" aria-label={title} className="dialog card">
        <div className="between">
          <h2>{title}</h2>
          <button aria-label="关闭" onClick={close}>
            <I name="close" />
          </button>
        </div>
        {children}
      </section>
    </div>
  )
}
function Quote({ q, buy = false }: { q: Put; buy?: boolean }) {
  return (
    <div className="quote">
      <b>
        {buy ? '买入' : '卖出'} {strike(q.strike)} P
      </b>
      <span>
        {q.bid.toFixed(2)} / {q.ask.toFixed(2)}
      </span>
      <span>{pct(spread(q), 1)}</span>
      <span>{q.iv == null ? '—' : pct(q.iv * 100, 1)}</span>
      <span>{q.delta?.toFixed(3) ?? '—'}</span>
    </div>
  )
}
function Liquidity({ p }: { p: Position }) {
  const q = p.short
  return (
    <>
      <div className="quote dim">
        <span>合约腿</span>
        <span>Bid / Ask</span>
        <span>相对价差</span>
        <span>IV</span>
        <span>Delta</span>
      </div>
      <Quote q={q} />
      {p.long && <Quote q={p.long} buy />}
      <p>
        美东卖腿 {q.time}（距今 {age(q.timestamp)}）
        {p.long && ' / 买腿 ' + p.long.time + '（距今 ' + age(p.long.timestamp) + '）'}
        。每组按买卖报价立即往返的价差成本 {profit(p.friction)}，占净收入{' '}
        {pct((p.friction / p.credit) * 100, 1)}。
      </p>
      <p>
        相对价差为买卖差额除以中间价。组合按较宽的一腿筛选。没有单合约成交量、未平仓量与深度，双腿报价也可能不同步，无法保证成交。
      </p>
      <p className="code">
        {q.code} {p.long?.code}
      </p>
    </>
  )
}
export function Desk({
  data,
  regime,
  monitor,
}: {
  data: Snapshot
  regime?: MarketRegimeMeta
  monitor: (symbol: string) => ReactNode
}) {
  const book = useMemo(() => inventory(data.puts), [data])
  const [strategy, setStrategy] = useState<Strategy>('sell')
  const [filter, setFilter] = useState(defaults)
  const [draft, setDraft] = useState(defaults)
  const [sort, setSort] = useState<Sort>('default')
  const [asc, setAsc] = useState(false)
  const [selected, select] = useState('')
  const [page, setPage] = useState(0)
  const [qty, quantity] = useState(1)
  const [modal, open] = useState('')
  const [persistError, warn] = useState(false)
  const [tab, navigate] = useState(() => {
    if (location.hash === '#history' || document.getElementById('offline')) return 'history'
    if (location.hash === '#backtest') return 'backtest'
    if (location.hash === '#chain') return 'chain'
    return 'boxx'
  })
  const [theme, setTheme] = useState(savedTheme)
  useInsertionEffect(() => applyTheme(theme), [theme])
  const chainMode = tab === 'chain'
  const isMore = ['history', 'chain', 'scan', 'plan'].includes(tab)
  const [ticker, setTicker] = useState(() => read<string>('desk:ticker', 'SPY'))
  const symbol = Object.hasOwn(data.prices, ticker) ? ticker : Object.keys(data.prices)[0]
  const [date, setDate] = useState('')
  const [profiles, setProfiles] = useState(() => read<Record<string, Rules>>('desk:rules', {}))
  const rules = profiles[symbol] ?? initialRules
  const [contract, setContract] = useState('')
  const [account, setAccountState] = useState<BoxxAccount>(() => {
    const saved = read<Partial<BoxxAccount>>(ACCOUNT_STORAGE_KEY, {})
    return { ...DEFAULT_ACCOUNT, ...saved }
  })
  const setAccount = (next: BoxxAccount) => {
    setAccountState(next)
    setBudget(accountPool(next))
  }
  const [budget, setBudget] = useState<number>(() => {
    const saved = read<Partial<BoxxAccount>>(ACCOUNT_STORAGE_KEY, {})
    return accountPool({ ...DEFAULT_ACCOUNT, ...saved })
  })
  const [amount, setAmount] = useState('')
  const planKey = 'desk:plan:' + data.day
  const [plan, setPlan] = useState<Plan>(() => restorePlan(book, read(planKey, {})))
  const [message, setMessage] = useState('')
  useEffect(() => {
    try {
      localStorage.setItem(ACCOUNT_STORAGE_KEY, JSON.stringify(account))
      localStorage.setItem('desk:rules', JSON.stringify(profiles))
      localStorage.setItem('desk:ticker', JSON.stringify(symbol))
      localStorage.setItem(planKey, JSON.stringify(plan))
    } catch {
      const t = setTimeout(() => warn(true), 0)
      return () => clearTimeout(t)
    }
  }, [account, planKey, plan, profiles, symbol])
  useEffect(() => {
    if (message) {
      const t = setTimeout(() => setMessage(''), 2400)
      return () => clearTimeout(t)
    }
  }, [message])
  const items = Object.values(plan)
  const total = totals(items)
  const available = cents(budget - total.cash)
  const count = items.reduce((v, i) => v + i.n, 0)
  const symbols = useMemo(() => Object.keys(data.prices), [data.prices])
  const rows = useMemo(() => {
    const value = (p: Position) =>
      sort === 'dte'
        ? p.short.dte
        : sort === 'delta'
          ? Math.abs(p.short.delta!)
          : sort === 'default'
            ? 0
            : p[sort]
    const list = screen(book, strategy, filter, available)
    if (sort !== 'default') return list.sort((a, b) => (value(a) - value(b)) * (asc ? 1 : -1))
    const perSymbol = symbols.map((s) =>
      list
        .filter((p) => p.short.symbol === s)
        .sort((a, b) => a.short.dte - b.short.dte || a.spread - b.spread),
    )
    const ordered: Position[] = []
    const limit = Math.max(0, ...perSymbol.map((g) => g.length))
    for (let i = 0; i < limit; i++) for (const group of perSymbol) if (group[i]) ordered.push(group[i])
    return ordered
  }, [strategy, filter, sort, asc, available, book, symbols])
  const pages = Math.max(1, Math.ceil(rows.length / pageSize))
  const selectedIndex = rows.findIndex((r) => r.short.code === selected)
  const current = selectedIndex >= 0 ? Math.floor(selectedIndex / pageSize) : Math.min(page, pages - 1)
  const section = rows.slice(current * pageSize, (current + 1) * pageSize)
  const chain = useMemo(
    () => ladder(book, symbol, date, data.prices[symbol], strategy, filter.width, rules, available),
    [book, symbol, date, data.prices, strategy, filter.width, rules, available],
  )
  const active = contract
    ? chain.rows.find((a) => a.q.code === contract)
    : (chain.rows.find((a) => a.check?.reasons.length === 0 && Math.abs(a.q.delta ?? 1) <= 0.3) ??
      chain.rows.find((a) => a.check?.reasons.length === 0) ??
      chain.rows.find((a) => a.p))
  const p = chainMode ? active?.p : (section.find((r) => r.short.code === selected) ?? section[0])
  const q = p?.short
  const single = q && book.byId.get(q.code)
  const hedge = single && paired(book, single, filter.width)
  const alt = p?.long ? single : hedge
  const spot = q ? data.prices[q.symbol] : 0
  const change = (update: Partial<Filters>) => {
    setFilter({ ...filter, ...update })
    setPage(0)
    select('')
    quantity(1)
  }
  const reset = () => {
    setFilter(defaults)
    setPage(0)
    select('')
    setSort('default')
    quantity(1)
  }
  const edit = () => {
    setAmount(String(budget))
    open('budget')
  }
  const close = () => open('')
  const update = (entry: Position, n: number) =>
    setPlan((old) => {
      const next = { ...old }
      if (n > 0) next[entry.id] = { p: old[entry.id]?.p ?? entry, n: clampQty(n) }
      else delete next[entry.id]
      return next
    })
  const percent = budget ? (total.cash / budget) * 100 : total.cash ? Infinity : 0
  const widthSelect = (
    <select
      aria-label="价差策略行权价宽度"
      value={filter.width}
      onChange={(e) => {
        setFilter({ ...filter, width: +e.target.value })
        if (chainMode) setContract(active?.q.code ?? '')
        else select(q?.code ?? '')
        setPage(0)
      }}
    >
      {widths.map((w) => (
        <option key={w} value={w}>
          宽度 ${w}
        </option>
      ))}
    </select>
  )
  const sortBy = (key: Sort) => {
    setAsc(sort === key ? !asc : ['spread', 'cash', 'dte', 'loss'].includes(key))
    setSort(key)
    setPage(0)
    select('')
    quantity(1)
  }
  const currentPage = (n: number) => {
    setPage(n)
    select('')
    quantity(1)
  }
  const counter = (n: number, fn: (v: number) => void) => (
    <div className="counter">
      <button aria-label="减少组数" onClick={() => fn(clampQty(n - 1))} disabled={n <= 1}>
        −
      </button>
      <b>{n} 组</b>
      <button aria-label="增加组数" disabled={n >= 999} onClick={() => fn(clampQty(n + 1))}>
        +
      </button>
    </div>
  )
  const jump = (target: string) => document.getElementById(target)?.scrollIntoView({ block: 'start' })
  const pick = (id: string) => {
    select(id)
    quantity(1)
    if (window.matchMedia('(max-width:1050px)').matches) jump('details')
  }
  const planTab = (value: string) => {
    quantity(1)
    navigate(value)
    window.scrollTo({ top: 0 })
  }
  return (
    <>
      <header>
        <div className="wrap head">
          <div className="brand">BOXX · 宽基收租</div>
          <nav>
            <button className={tab === 'boxx' ? 'active' : ''} onClick={() => planTab('boxx')}>
              <I name="shield" />
              BOXX 收租台
            </button>
            <button className={tab === 'backtest' ? 'active' : ''} onClick={() => planTab('backtest')}>
              <I name="chart" />
              宽基回测
            </button>
            <button className={isMore ? 'active' : ''} onClick={() => planTab('chain')}>
              <I name="layers" />
              更多工具 {count > 0 && <em>{count}</em>}
            </button>
          </nav>
          <div className="inline tools">
            <select
              aria-label="显示主题"
              value={theme}
              onChange={(e) => {
                const next = e.target.value
                if (isTheme(next)) {
                  writeStorage(themeKey, next)
                  setTheme(next)
                }
              }}
            >
              {themes.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label}
                </option>
              ))}
            </select>
            {isMore && tab !== 'history' && (
              <button className="help" aria-label="数据与计算说明" onClick={() => open('help')}>
                <I name="help" size={20} />
              </button>
            )}
          </div>
        </div>
      </header>
      <main className="wrap">
        {tab === 'boxx' ? (
          <BoxxDesk
            snapshot={data}
            regime={regime}
            account={account}
            setAccount={setAccount}
            monitor={monitor('全部')}
          />
        ) : tab === 'backtest' ? (
          <BoxxBacktest account={account} />
        ) : (
          <>
            <div className="switch more-subnav" aria-label="更多工具">
              <button className={chainMode ? 'chosen' : ''} onClick={() => planTab('chain')}>
                期权链
              </button>
              <button className={tab === 'scan' ? 'chosen' : ''} onClick={() => planTab('scan')}>
                行情筛选
              </button>
              <button className={tab === 'plan' ? 'chosen' : ''} onClick={() => planTab('plan')}>
                资金计划 {count > 0 ? `(${count})` : ''}
              </button>
              <button className={tab === 'history' ? 'chosen' : ''} onClick={() => planTab('history')}>
                策略实验室（行业 / Wheel / PMCC）
              </button>
            </div>
            {tab === 'history' ? (
              <History ticker={symbol} cash={budget} snapshot={data} monitor={monitor('全部')} />
            ) : (
              <>
                <div className="title between">
                  <div className="inline">
                    <h1>{chainMode ? 'Put 收租工作台' : tab === 'scan' ? '行情筛选' : '资金计划'}</h1>
                    <span className="stamp">
                      <I name="clock" size={14} />
                      美东交易日 · {data.day}
                    </span>
                  </div>
                  <button className="outline" onClick={edit}>
                    <I name="edit" size={15} />
                    {chainMode ? '可用 ' + profit(available) : '设置资金'}
                  </button>
                </div>
                {monitor(chainMode ? symbol : tab === 'scan' ? filter.symbol : '全部')}
                {persistError && <p>浏览器存储不可用，本次修改仅在当前页面有效。</p>}
            {chainMode ? (
              <Universe
                book={book}
                prices={data.prices}
                cash={available}
                symbol={symbol}
                choose={(t, q) => {
                  setTicker(t)
                  setDate(q?.expiry ?? '')
                  setContract(q?.code ?? '')
                  if (q) setStrategy('sell')
                  quantity(1)
                }}
              />
            ) : (
              <div className="stats card">
                <div>
                  <label>
                    <I name="wallet" />
                    模拟预算
                  </label>
                  <strong>{profit(budget)}</strong>
                </div>
                <div>
                  <label>
                    <I name="layers" />
                    计划接货资金
                  </label>
                  <strong>{profit(total.cash)}</strong>
                </div>
                <div>
                  <label>
                    <I name="shield" />
                    {available < 0 ? '接货资金缺口' : '剩余模拟预算'}
                  </label>
                  <strong className={available < 0 ? 'red' : 'green'}>{profit(Math.abs(available))}</strong>
                </div>
                <div>
                  <label>
                    <I name="pie" />
                    接货资金占用{' '}
                    <b className={percent > 100 ? 'red' : ''}>
                      {Number.isFinite(percent) ? pct(percent, 1) : '超预算'}
                    </b>
                  </label>
                  <div className="track">
                    <div
                      className={percent > 100 ? 'danger' : ''}
                      style={{ width: Math.min(percent, 100) + '%' }}
                    />
                  </div>
                  <div className="sub">
                    预算仅本次页面有效
                  </div>
                </div>
              </div>
            )}
            {tab !== 'plan' ? (
              <div className={chainMode ? 'layout rent' : 'layout'}>
                {chainMode ? (
                  <Chain
                    chain={chain}
                    rules={rules}
                    save={(r) => setProfiles({ ...profiles, [symbol]: r })}
                    choose={(d) => {
                      setDate(d)
                      setContract('')
                      quantity(1)
                    }}
                    selected={active?.q.code ?? ''}
                    pick={(id) => {
                      setContract(id)
                      quantity(1)
                      if (window.matchMedia('(max-width:1050px)').matches) jump('details')
                    }}
                    strategy={strategy}
                    setStrategy={(s) => {
                      setStrategy(s)
                      setContract(active?.q.code ?? '')
                      quantity(1)
                    }}
                    widthSelect={widthSelect}
                  />
                ) : (
                  <section className="card opportunities" id="list">
                    <div className="between cardHead">
                      <div className="switch">
                        {(['sell', 'spread'] as const).map((s) => (
                          <button
                            key={s}
                            className={strategy === s ? 'chosen' : ''}
                            onClick={() => {
                              if (strategy !== s) {
                                setStrategy(s)
                                setPage(0)
                                select(q?.code ?? '')
                                setSort('default')
                                quantity(1)
                              }
                            }}
                          >
                            {s === 'sell' ? 'Sell Put' : 'Bull Put Spread'}
                          </button>
                        ))}
                      </div>
                      <div className="inline">
                        <button onClick={reset} title="重置筛选" aria-label="重置筛选">
                          <I name="reset" />
                        </button>
                        <button
                          className="outline"
                          onClick={() => {
                            setDraft(filter)
                            open('filter')
                          }}
                        >
                          <I name="tune" size={15} />
                          筛选
                        </button>
                      </div>
                    </div>
                    <div className="chips">
                      {['全部', ...symbols].map((s) => (
                        <button
                          key={s}
                          className={s === filter.symbol ? 'on' : ''}
                          onClick={() => change({ symbol: s })}
                        >
                          {s}
                        </button>
                      ))}
                    </div>
                    <div className="filters">
                      <button
                        onClick={() => {
                          setDraft(filter)
                          open('filter')
                        }}
                      >
                        {filter.minDays}–{filter.maxDays} 天 <I name="down" size={14} />
                      </button>
                      <button
                        onClick={() => {
                          setDraft(filter)
                          open('filter')
                        }}
                      >
                        |Δ| {filter.minDelta}–{filter.maxDelta} <I name="down" size={14} />
                      </button>
                      <button
                        onClick={() => {
                          setDraft(filter)
                          open('filter')
                        }}
                      >
                        价差 ≤ {filter.maxSpread}% <I name="down" size={14} />
                      </button>
                      {strategy === 'spread' && widthSelect}
                      {filter.cashOnly && <span>现金可覆盖</span>}
                      {filter.minYield > 0 && <span>收益 ≥ {filter.minYield}%</span>}
                      <b>{rows.length} 个机会</b>
                    </div>
                    {p && q && (
                      <button className="jump" onClick={() => jump('details')}>
                        查看 {q.symbol} {legs(p)} 收益风险对比 <I name="down" size={14} />
                      </button>
                    )}
                    <div className="scroll">
                      <table>
                        <thead>
                          <tr>
                            <Column>标的 / 行权价</Column>
                            {labels.map(([key, text]) => {
                              const field = key === 'cash' && strategy === 'spread' ? 'loss' : key
                              return (
                                <Column key={key} label={field === 'loss' ? '最大亏损' : text}>
                                  <button onClick={() => sortBy(field)}>
                                    {field === 'loss' ? '最大亏损' : text}
                                    <span>{sort === field ? (asc ? '↑' : '↓') : '↕'}</span>
                                  </button>
                                </Column>
                              )
                            })}
                          </tr>
                        </thead>
                        <tbody>
                          {section.map((r) => {
                            const s = r.short
                            return (
                              <tr
                                key={r.id}
                                className={r === p ? 'selected' : ''}
                                onClick={() => pick(r.short.code)}
                              >
                                <td>
                                  <button
                                    aria-label={s.symbol + ' ' + s.expiry + ' ' + legs(r) + ' 查看对比'}
                                  >
                                    <Fund symbol={s.symbol} />
                                    <span>
                                      <b>{s.symbol}</b>
                                      <small>{legs(r)}</small>
                                    </span>
                                  </button>
                                </td>
                                <td>
                                  {s.expiry.slice(5).replace('-', '/')}
                                  <small>{s.dte} 天</small>
                                </td>
                                <td>{Math.abs(s.delta!).toFixed(2)}</td>
                                <td>{profit(r.credit)}</td>
                                <td className="green">
                                  <b>{pct(r.yieldPct)}</b>
                                </td>
                                <td className="liquid">
                                  {pct(r.spread, 1)}
                                  <div className="meter" title="相对买卖价差越小越好">
                                    <div
                                      style={{ width: Math.min(100, Math.max(4, r.spread * 5)) + '%' }}
                                      className={r.spread > 10 ? 'wide' : r.spread > 5 ? 'medium' : ''}
                                    />
                                  </div>
                                </td>
                                <td className={!r.long && r.cash > available ? 'red' : ''}>
                                  {profit(r.long ? r.loss : r.cash)}
                                </td>
                              </tr>
                            )
                          })}
                        </tbody>
                      </table>
                    </div>
                    {!rows.length && (
                      <div className="empty">
                        <I name="scan" size={32} />
                        <h3>没有匹配的合约</h3>
                        <p>试试放宽价差、期限或调整行权价宽度。</p>
                        <button className="outline" onClick={reset}>
                          重置筛选
                        </button>
                      </div>
                    )}
                    <div className="pager between">
                      <span>每组 100 股 · 美元 · 到期收益率</span>
                      <div className="inline">
                        <button
                          aria-label="上一页"
                          disabled={!current}
                          onClick={() => {
                            currentPage(current - 1)
                          }}
                        >
                          <I name="left" />
                        </button>
                        {current + 1} / {pages}
                        <button
                          aria-label="下一页"
                          disabled={current + 1 >= pages}
                          onClick={() => {
                            currentPage(current + 1)
                          }}
                        >
                          <I name="right" />
                        </button>
                      </div>
                    </div>
                  </section>
                )}
                {p && q && single ? (
                  <aside className="card detail" id="details">
                    <button className="back" onClick={() => jump('list')}>
                      <I name="left" />
                      {chainMode ? '返回期权链' : '返回机会列表'}
                    </button>
                    <div className="between">
                      <div className="inline">
                        <Fund symbol={q.symbol} />
                        <h2>
                          {q.symbol} <span>{legs(p)}</span>
                        </h2>
                      </div>
                      <button className="link" onClick={() => open('liquidity')}>
                        流动性分析 <I name="right" size={14} />
                      </button>
                    </div>
                    <div className="desc">
                      {q.expiry} 到期 · 剩余 {q.dte} 天 <span>标的 {money(spot, 2)}</span>
                    </div>
                    <div className="sync-note">
                      卖腿报价距今 {age(q.timestamp)}
                      {p.long && ' · 买腿 ' + age(p.long.timestamp)}
                      {data.priceTimes[q.symbol] && ' · 标的成交 ' + age(data.priceTimes[q.symbol]) + '前'}
                    </div>
                    {chainMode && <Verdict p={p} spot={spot} rules={rules} cash={available} qty={qty} />}
                    <div className="pair">
                      <div>
                        <label>最大盈利</label>
                        <strong className="green">+{profit(p.credit * qty)}</strong>
                      </div>
                      <div>
                        <label>最大亏损</label>
                        <strong className="red">{profit(-p.loss * qty)}</strong>
                      </div>
                      <div>
                        <label>下跌缓冲</label>
                        <strong>{pct(100 * (1 - p.breakEven / spot))}</strong>
                      </div>
                    </div>
                    <div className="between chartTitle">
                      <b>
                        <Help
                          label="到期损益"
                          note="横轴为假设到期股价，纵轴为美元损益。移动鼠标查看不同结算价格的结果。"
                        />
                      </b>
                      <div className="legend">
                        <i />
                        {nameOf(p)}
                        {alt && (
                          <>
                            <i className="dash" />
                            {nameOf(alt)}
                          </>
                        )}
                      </div>
                    </div>
                    <Chart key={p.id} p={p} alt={alt} spot={spot} qty={qty} />
                    <div className="between">
                      <b>同卖腿对比</b>
                      {widthSelect}
                    </div>
                    <div className="compare">
                      <div className="dim">
                        <span>指标 / {qty} 组</span>
                        <span className={!p.long ? 'accent' : ''}>Sell Put</span>
                        <span className={p.long ? 'accent' : ''}>Bull Put Spread</span>
                      </div>
                      {(
                        [
                          ['净权利金', (v: Position) => profit(v.credit * qty)],
                          ['最大亏损', (v: Position) => profit(v.loss * qty)],
                          ['盈亏平衡点', (v: Position) => money(v.breakEven, 2)],
                          ['到期收益率', (v: Position) => pct(v.yieldPct)],
                          ['到期跌 10%', (v: Position) => profit(cents(qty * payoff(v, spot * 0.9)))],
                        ] as [string, (v: Position) => string][]
                      ).map(([key, fn]) => (
                        <div key={key}>
                          <span>{key}</span>
                          <span>{fn(single)}</span>
                          <span>{hedge ? fn(hedge) : '—'}</span>
                        </div>
                      ))}
                    </div>
                    <div className="basis">
                      收益率分母 <span>全额接货现金</span>
                      <span>组合最大亏损</span>
                    </div>
                    {!hedge ? (
                      <p className="warn">该宽度没有有效净收款组合，可更换宽度。</p>
                    ) : (
                      <div className="hint">
                        保护腿 {strike(hedge.long!.strike)} P · 少收{' '}
                        {profit((single.credit - hedge.credit) * qty)}
                        {!chainMode && hedge.spread > filter.maxSpread ? ' · 超出价差筛选上限' : ''}
                      </div>
                    )}
                    <div className="between action">
                      {counter(qty, quantity)}
                      <button
                        className="primary"
                        disabled={(plan[p.id]?.n || 0) + qty > 999}
                        onClick={() => {
                          if (chainMode) setContract(q.code)
                          update(p, (plan[p.id]?.n || 0) + qty)
                          setMessage(q.symbol + ' ' + legs(p) + ' 已加入资金计划')
                        }}
                      >
                        <I name="plus" />
                        加入资金计划
                      </button>
                    </div>
                    <div className={qty * p.cash > available ? 'foot red' : 'foot'}>
                      短腿接货需 {profit(p.cash * qty)} ·{' '}
                      {qty * p.cash > available ? '缺口 ' + profit(qty * p.cash - available) : '现金可覆盖'} ·
                      仅模拟
                    </div>
                  </aside>
                ) : (
                  <aside className="card empty" id="details">
                    {chainMode ? (
                      <>
                        <button className="link" onClick={() => jump('list')}>
                          返回期权链
                        </button>
                        <h3>{active ? '该档无有效组合' : '当前快照缺少所选合约'}</h3>
                        <p>请重选行权价、切换策略或调整保护腿宽度。</p>
                      </>
                    ) : (
                      <>
                        <I name="chart" size={35} />
                        <h3>等待选择合约</h3>
                        <p>有符合条件的机会后，此处显示两种策略的收益与风险。</p>
                      </>
                    )}
                  </aside>
                )}
              </div>
            ) : (
              <section className="card plans">
                <div className="between">
                  <h2>模拟接货清单 · {count} 组</h2>
                  <button className="outline" onClick={() => planTab('chain')}>
                    <I name="plus" />
                    选择合约
                  </button>
                </div>
                {!items.length ? (
                  <div className="empty">
                    <I name="bag" size={36} />
                    <h3>暂无计划</h3>
                    <p>在期权链中选择合约，加入后可模拟多笔同时被指派。</p>
                    <button className="primary" onClick={() => planTab('chain')}>
                      前往期权链
                    </button>
                  </div>
                ) : (
                  <>
                    <div className="scroll">
                      <table>
                        <thead>
                          <tr>
                            {['合约 / 到期日', '策略', '组数', '净收入', '最大亏损', '接货现金', '操作'].map(
                              (t) => (
                                <Column key={t}>{t}</Column>
                              ),
                            )}
                          </tr>
                        </thead>
                        <tbody>
                          {items.map(({ p: r, n }) => (
                            <tr key={r.id}>
                              <td>
                                <b>
                                  {r.short.symbol} {legs(r)}
                                </b>
                                <small>{r.short.expiry}</small>
                              </td>
                              <td>{nameOf(r)}</td>
                              <td>{counter(n, (v) => update(r, v))}</td>
                              <td className="green">{profit(r.credit * n)}</td>
                              <td>{profit(r.loss * n)}</td>
                              <td>{profit(r.cash * n)}</td>
                              <td>
                                <button aria-label="移除合约" onClick={() => update(r, 0)}>
                                  <I name="trash" />
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <div className="scenario">
                      {[
                        ['合计净收入', total.credit],
                        ['最大亏损合计', -total.loss],
                        ...[0.1, 0.2, 0.3].map((v) => [
                          '各标的跌 ' + pct(v * 100, 0),
                          cents(
                            items.reduce(
                              (a, i) => a + i.n * payoff(i.p, data.prices[i.p.short.symbol] * (1 - v)),
                              0,
                            ),
                          ),
                        ]),
                      ].map(([t, v]) => (
                        <div key={t}>
                          <label>{t}</label>
                          <strong className={+v < 0 ? 'red' : 'green'}>{profit(+v)}</strong>
                        </div>
                      ))}
                    </div>
                    <p>
                      计划沿用首次加入时的报价，按各自到期日相对最新快照的标的价同步下跌测算，假设双腿均有效结算。接货现金按所有卖腿全额同时指派计算，不抵扣权利金或保护腿。
                    </p>
                    {available < 0 && (
                      <p className="warn">
                        超出模拟预算 {profit(-available)}，未考虑交收与费用。
                      </p>
                    )}
                  </>
                )}
              </section>
            )}
            <footer>
              Alpaca Indicative · 美东交易日快照 · 仅供研究，交易前请核实券商实时报价{' '}
              <button className="link" onClick={() => open('help')}>
                查看口径
              </button>
            </footer>
              </>
            )}
          </>
        )}
      </main>
      {modal === 'filter' && (
        <Dialog title="筛选条件" close={close}>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              change(draft)
              close()
            }}
          >
            <div className="fields">
              {(
                [
                  ['minDays', '最短期限（天）'],
                  ['maxDays', '最长期限（天）'],
                  ['minDelta', '最小 |Delta|'],
                  ['maxDelta', '最大 |Delta|'],
                  ['maxSpread', '单腿价差上限（%）'],
                  ['minYield', '最低到期收益率（%）'],
                ] as const
              ).map(([key, title]) => (
                <label key={key}>
                  {title}
                  <input
                    type="number"
                    min="0"
                    max={key.endsWith('Delta') ? 1 : 2000}
                    step={key.endsWith('Days') ? 1 : 'any'}
                    required
                    value={Number.isNaN(draft[key]) ? '' : draft[key]}
                    onChange={(e) => setDraft({ ...draft, [key]: e.target.valueAsNumber })}
                  />
                </label>
              ))}
            </div>
            <label className="check">
              <input
                type="checkbox"
                checked={draft.cashOnly}
                onChange={(e) => setDraft({ ...draft, cashOnly: e.target.checked })}
              />
              仅看剩余现金可覆盖 1 组接货的合约
            </label>
            <p>只筛选价外 Put。组合要求同到期日和指定宽度，双腿都需满足价差上限。Delta 取卖腿绝对值。</p>
            {draft.minDays > draft.maxDays || draft.minDelta > draft.maxDelta ? (
              <p className="red">下限不能高于上限</p>
            ) : (
              <button className="primary">应用筛选</button>
            )}
          </form>
        </Dialog>
      )}
      {modal === 'budget' && (
        <Dialog title="设置模拟资金" close={close}>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              setBudget(+amount)
              close()
            }}
          >
            <label>
              模拟接货预算（USD）
              <input
                type="number"
                min="0"
                max="1000000000"
                step="0.01"
                required
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
            </label>
            <p>仅用于「更多工具」中的模拟测算；主力 BOXX 闲钱池与风控红线请在「BOXX 收租台」中统一设置并自动保存。</p>
            <button className="primary">应用模拟预算</button>
          </form>
        </Dialog>
      )}
      {modal === 'liquidity' && p && q && (
        <Dialog title={q.symbol + ' · 流动性分析'} close={close}>
          <p>
            {nameOf(p)} · {q.expiry} 到期 · 每股美元报价
          </p>
          <Liquidity p={p} />
          {!p.long && hedge && (
            <>
              <h3>相同卖腿的价差组合</h3>
              <Liquidity p={hedge} />
            </>
          )}
        </Dialog>
      )}
      {modal === 'help' && (
        <Dialog title="数据与计算口径" close={close}>
          <p>
            免费 Alpaca 指示报价经过处理。标的使用同一美东交易日的 IEX
            单市场成交或日线，历史归档使用原始日线。云端在常规交易时段以每 5 分钟采集一次为目标，发布有延迟。静态页同步仅读取已发布快照。
            盘中采集按成功的 5 分钟时段去重，归档按 30 分钟时段统计，分母为全天计划数，盘外快照不计入。所有时间均为美东时间。距今按报价时间戳计算，包含休市时间，不代表供应商固定延迟。各合约更新时间可能不同。
          </p>
          <p>
            {data.puts.length.toLocaleString()} 条价外 Put 具备正数且未倒挂的双边指示价。缺 Delta
            的合约不作为卖腿。默认轮流展示各标的，每个标的先按期限再按价差升序，点击列名可以切换排序。
          </p>
          <p>
            每组按 100 股。卖出取 Bid，买保护腿取 Ask。净收入是理论最大盈利。盈亏平衡点 = 卖腿行权价 −
            每股净权利金。下跌缓冲从标的参考价算到平衡点。
          </p>
          <p>
            Sell Put 最大亏损为接货金额减净收入，收益率以全额接货现金为分母。Bull Put Spread
            最大亏损为行权价差 × 100 减净收入，收益率以该最大亏损为分母。两者均为持有到期、未年化，分母不同。
          </p>
          <p>
            组合假设双腿均正确结算，提前指派仍可能需要全额现金。图表只展示局部股价区间。模拟计划按快照日期保存在此浏览器，不会下单。
          </p>
        </Dialog>
      )}
      {message && (
        <button
          className="toast"
          onClick={() => {
            setMessage('')
            planTab('plan')
          }}
        >
          <I name="check" />
          {message} · 查看 <I name="right" />
        </button>
      )}
    </>
  )
}
