import { Column } from './Explain'
import type { ReactNode } from 'react'
import type { Position, Strategy } from './engine'
import { spread } from './engine'
import { money, pct, strike } from './format'
import { odds, initialRules, evaluate } from './rent'
import type { Ladder, Rules } from './rent'

const fields = [
  ['strike', '接货价上限 $'],
  ['credit', '最低净收入 $'],
  ['probability', '盈利概率 ≥ %'],
  ['loss', '跌 10% 最多亏 $'],
  ['spread', '价差上限 %'],
] as const
const chance = (v?: number) => (v == null ? '—' : v >= 99.95 ? '>99.9%' : pct(v, 1))

export function Chain({
  chain,
  rules,
  save,
  choose,
  selected,
  pick,
  strategy,
  setStrategy,
  widthSelect,
}: {
  chain: Ladder
  rules: Rules
  save: (r: Rules) => void
  choose: (date: string) => void
  selected: string
  pick: (code: string) => void
  strategy: Strategy
  setStrategy: (s: Strategy) => void
  widthSelect: ReactNode
}) {
  const { dates, expiry, rows } = chain
  return (
    <section id="list" className="chain card opportunities">
      <div className="between cardHead">
        <div className="switch">
          {(['sell', 'spread'] as const).map((s) => (
            <button key={s} className={strategy === s ? 'chosen' : ''} onClick={() => setStrategy(s)}>
              {s === 'sell' ? '现金担保 Put' : '牛市 Put 价差'}
            </button>
          ))}
        </div>
        {strategy === 'spread' && widthSelect}
        <select aria-label="到期日" value={expiry} onChange={(e) => choose(e.target.value)}>
          {dates.map((q) => (
            <option key={q.expiry} value={q.expiry}>
              {q.expiry} · {q.dte} 天
            </option>
          ))}
        </select>
      </div>
      <div className="limits">
        {fields.map(([key, label]) => (
          <label key={key}>
            {label}
            <input
              type="number"
              min="0"
              step="any"
              placeholder="不限"
              value={rules[key]}
              onChange={(e) =>
                save({
                  ...rules,
                  [key]:
                    e.target.value === ''
                      ? ''
                      : String(
                          Math.max(0, Math.min(key === 'probability' ? 100 : Infinity, +e.target.value)),
                        ),
                })
              }
            />
          </label>
        ))}
      </div>
      <div className="between summary">
        <span>
          每组 100 股 · {rows.length} 档价外 Put ·{' '}
          <b className="green">{rows.filter((a) => a.check?.reasons.length === 0).length} 档符合</b>
        </span>
        <button onClick={() => save(initialRules)}>重置条件</button>
      </div>
      <div className="scroll ladder">
        <table>
          <thead>
            <tr>
              {[
                '卖出行权价',
                'Bid / Ask',
                '价差',
                'Delta / IV',
                '净收入',
                '保本价',
                '模型盈利率',
                '跌 10%',
                '条件',
              ].map((t) => (
                <Column key={t}>{t}</Column>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(({ q, p, check }) => (
              <tr key={q.code} className={selected === q.code ? 'selected' : ''} onClick={() => pick(q.code)}>
                <td>
                  <button>
                    <b>{strike(q.strike)}</b>
                  </button>
                  {p?.long && <small>买 {strike(p.long.strike)}</small>}
                </td>
                <td>
                  <b>{q.bid.toFixed(2)}</b> / {q.ask.toFixed(2)}
                  <small>{q.time} ET</small>
                </td>
                <td>{pct(p?.spread ?? spread(q), 1)}</td>
                <td>
                  {q.delta?.toFixed(3) ?? '—'}
                  <small>{q.iv && q.iv > 0 ? pct(q.iv * 100, 1) : '—'}</small>
                </td>
                <td>
                  {p && check ? (
                    <>
                      {money(p.credit, 2)}
                      <small>{pct(p.yieldPct)}</small>
                    </>
                  ) : (
                    '—'
                  )}
                </td>
                <td>{p?.breakEven.toFixed(2) ?? '—'}</td>
                <td>{chance(check?.model?.profit)}</td>
                <td className={check && check.stress < 0 ? 'red' : ''}>
                  {check ? money(check.stress, 2) : '—'}
                </td>
                <td>
                  {!check ? (
                    '无有效组合'
                  ) : check.reasons.length ? (
                    <small>{check.reasons[0]}</small>
                  ) : (
                    <b className="green">符合</b>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="summary">
        仅双边指示价 · 报价与希腊值取卖腿，组合价差取较宽腿。净收入下方为到期收益率。模型概率非历史胜率。
      </p>
    </section>
  )
}

export function Verdict({
  p,
  spot,
  rules,
  cash,
  qty,
}: {
  p: Position
  spot: number
  rules: Rules
  cash: number
  qty: number
}) {
  const { model, stress, reasons } = evaluate(p, spot, rules, cash)
  const loss = -stress * qty
  return (
    <div className="verdict">
      <div className="between">
        <b>{reasons.length ? '未通过 · ' + reasons.join('、') : '符合单组条件'}</b>
        <span>
          {qty} 组需 {money(p.cash * qty, 2)}
        </span>
      </div>
      <div className="odds">
        <div>
          到期盈利<strong>{chance(model?.profit)}</strong>高于 {money(p.breakEven, 2)}
        </div>
        <div>
          收满权利金<strong>{chance(model?.full)}</strong>至少 {money(p.short.strike, 2)}
        </div>
        <div>
          IV 放大 1.5 倍<strong>{chance(odds(p, spot, 1.5)?.profit)}</strong>到期盈利概率
        </div>
      </div>
      <p>
        到期跌 10% 至 {money(spot * 0.9, 2)}，{qty} 组损益{' '}
        <b className={loss > 0 ? 'red' : 'green'}>{money(-loss, 2)}</b>
        {loss > 0 && '，相当于亏掉 ' + (loss / (qty * p.credit)).toFixed(1) + ' 次满收'}。
      </p>
      {qty * p.cash > cash && <b className="red">现金缺口 {money(qty * p.cash - cash, 2)}</b>}
      <details>
        <summary>模型假设 · 无历史胜率</summary>假设价格服从对数正态分布，预期价格不变，波动率取卖腿年化
        IV，期限按快照剩余天数 ÷
        365。压力列仅放大波动率。未计跳空、提前指派、费用和滑点。盈利可能伴随接货，实际成交前需核价。
      </details>
    </div>
  )
}
