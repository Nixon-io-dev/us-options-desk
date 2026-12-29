import { useState } from 'react'
import { payoff } from './engine'
import type { Position } from './engine'

import { money, strike } from './format'
export function Chart({ p, alt, spot, qty }: { p: Position; alt?: Position; spot: number; qty: number }) {
  const [cursor, move] = useState<number>()
  const k = p.short.strike
  const other = alt ?? p
  const left = Math.max(
    0,
    Math.min((p.long ?? other.long)?.strike ?? k, p.breakEven, other.breakEven) -
      Math.max(k * 0.025, p.credit / 140),
  )
  const right = Math.max(spot * 1.015, k + (k - left) * 0.48)
  const top = Math.max(p.credit, other.credit) * 1.45
  const bottom = Math.min(payoff(p, left), payoff(other, left)) * 1.12
  const X = (v: number) => 66 + (450 * (v - left)) / (right - left)
  const Y = (v: number) => 24 + (151 * (top - v)) / (top - bottom)
  const line = (r: Position) =>
    [left, r.long?.strike, k, right]
      .filter((n): n is number => n != null)
      .map((v) => X(v) + ',' + Y(payoff(r, v)))
      .join(' ')
  const y0 = Y(0)
  const value = cursor == null ? null : left + cursor * (right - left)
  const pointer = value == null ? 0 : X(value)
  const peak = Math.max(p.credit, other.credit)
  const ticks = [peak, 0, bottom * 0.44, bottom * 0.88].filter(
    (v, i, all) => i === 1 || (Math.abs(Y(v) - y0) > 16 && (i !== 3 || Math.abs(Y(all[i - 1]) - Y(v)) > 16)),
  )
  return (
    <div className="chart">
      <svg
        viewBox="0 0 530 210"
        role="img"
        aria-label="到期损益曲线，横轴为到期股价，纵轴为美元损益"
        onPointerMove={(e) => {
          const b = e.currentTarget.getBoundingClientRect()
          move(Math.max(0, Math.min(1, (((e.clientX - b.left) / b.width) * 530 - 66) / 450)))
        }}
        onPointerLeave={() => move(undefined)}
      >
        <defs>
          {['profit', 'loss'].map((name, i) => (
            <linearGradient key={name} id={name} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={'var(--o-' + name + ')'} stopOpacity={i ? 0.04 : 0.23} />
              <stop offset="100%" stopColor={'var(--o-' + name + ')'} stopOpacity={i ? 0.23 : 0.04} />
            </linearGradient>
          ))}
          <clipPath id="positive">
            <rect x="60" width="470" height={y0} />
          </clipPath>
          <clipPath id="negative">
            <rect x="60" y={y0} width="470" height={185 - y0} />
          </clipPath>
        </defs>
        {ticks.map((v, i) => (
          <g key={i}>
            <line x1="66" x2="516" y1={Y(v)} y2={Y(v)} className={v === 0 ? 'zero' : 'grid'} />
            <text x="57" y={Y(v) + 4} textAnchor="end">
              {v === 0 ? '0' : Math.abs(v * qty) > 99999 ? money((v * qty) / 1000) + 'k' : money(v * qty)}
            </text>
          </g>
        ))}
        {Array.from({ length: 5 }, (_, i) => left + (i * (right - left)) / 4).map((v, i) => (
          <g key={i}>
            <line x1={X(v)} x2={X(v)} y1="24" y2="175" className="grid" />
            <text x={X(v)} y="198" textAnchor={i === 4 ? 'end' : 'middle'}>
              {money(v, v < 100 ? 1 : 0)}
            </text>
          </g>
        ))}
        {['profit', 'loss'].map((name, i) => (
          <g key={name} clipPath={i ? 'url(#negative)' : 'url(#positive)'}>
            <polygon points={'66,' + y0 + ' ' + line(p) + ' 516,' + y0} fill={'url(#' + name + ')'} />
            <polyline
              points={line(p)}
              stroke={'var(--o-' + name + ')'}
              fill="none"
              strokeWidth="3"
              strokeLinejoin="round"
            />
          </g>
        ))}
        {alt && (
          <polyline
            points={line(alt)}
            fill="none"
            className="comparison"
            strokeDasharray="6 5"
            strokeWidth="2.2"
          />
        )}
        <line x1={X(spot)} x2={X(spot)} y1="20" y2="175" className="marker" />
        <text x={X(spot)} y="13" textAnchor="end">
          标的 {money(spot, 2)}
        </text>
        <circle cx={X(p.breakEven)} cy={y0} r="4" className="pivot" />
        <text x={Math.min(412, X(p.breakEven) + 7)} y={y0 + 19} className="be">
          平衡点 {strike(p.breakEven)}
        </text>
        {value != null && (
          <g>
            <line x1={pointer} x2={pointer} y1="20" y2="175" className="zero" />
            <circle cx={pointer} cy={Y(payoff(p, value))} r="4" className="pivot" />
          </g>
        )}
      </svg>
      {value != null && (
        <div className="tip" style={{ left: pointer > 300 ? '14%' : '59%' }}>
          到期价 {money(value, 2)}
          <br />
          当前 {money(payoff(p, value) * qty, 2)}
          <br />
          {alt && '对照 ' + money(payoff(alt, value) * qty, 2)}
        </div>
      )}
    </div>
  )
}
