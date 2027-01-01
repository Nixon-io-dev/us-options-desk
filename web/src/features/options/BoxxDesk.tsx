import { useMemo, useState, type ReactNode } from 'react'
import {
  POSITIONS_STORAGE_KEY,
  accountPool,
  evaluateOpenPosition,
  evaluateRegime,
  recommendCandidates,
  roundCents,
  type BoxxAccount,
  type DeskSnapshot,
  type MarketRegimeMeta,
  type OpenTrackedPosition,
  type QqqmCspCandidate,
  type SpreadCandidate,
} from './boxxDesk'
import { money, pct } from './format'

const toneLabel: Record<string, string> = {
  favorable: '绿灯 · 可出手',
  neutral: '黄灯 · 温和轻仓',
  hibernation: '灰灯 · 建议躺平 BOXX',
}

function readPositions(): OpenTrackedPosition[] {
  try {
    const raw = JSON.parse(localStorage.getItem(POSITIONS_STORAGE_KEY) ?? '[]')
    return Array.isArray(raw) ? raw : []
  } catch {
    return []
  }
}

export function BoxxDesk({
  snapshot,
  regime,
  account,
  setAccount,
  monitor,
}: {
  snapshot: DeskSnapshot
  regime?: MarketRegimeMeta
  account: BoxxAccount
  setAccount: (next: BoxxAccount) => void
  monitor: ReactNode
}) {
  const [positions, setPositions] = useState<OpenTrackedPosition[]>(readPositions)
  const [symbolFilter, setSymbolFilter] = useState<'ALL' | 'SPY' | 'QQQ'>('ALL')
  const [toast, setToast] = useState('')

  const savePositions = (next: OpenTrackedPosition[]) => {
    setPositions(next)
    try {
      localStorage.setItem(POSITIONS_STORAGE_KEY, JSON.stringify(next))
    } catch {
      // ignore storage quota errors
    }
  }

  const regimeView = useMemo(() => evaluateRegime(regime, snapshot, account), [regime, snapshot, account])
  const recs = useMemo(
    () => recommendCandidates(snapshot, account, regimeView.boxxYieldPct, regime?.boxxPrice),
    [snapshot, account, regimeView.boxxYieldPct, regime?.boxxPrice],
  )
  const tracked = useMemo(
    () => positions.map((p) => evaluateOpenPosition(p, snapshot, regimeView.boxxYieldPct, snapshot.day)),
    [positions, snapshot, regimeView.boxxYieldPct],
  )

  const visibleSpreads = recs.spreads.filter((s) => symbolFilter === 'ALL' || s.symbol === symbolFilter)

  const notify = (msg: string) => {
    setToast(msg)
    window.setTimeout(() => setToast(''), 2600)
  }

  const trackSpread = (c: SpreadCandidate) => {
    const entry: OpenTrackedPosition = {
      id: `${c.id}@${snapshot.day}`,
      symbol: c.symbol,
      kind: 'spread',
      shortCode: c.short.code,
      longCode: c.long.code,
      shortStrike: c.short.strike,
      longStrike: c.long.strike,
      expiry: c.short.expiry,
      lots: c.lots,
      entryDate: snapshot.day,
      entryNetCredit: c.totalNetCredit,
      feePerLeg: account.feePerLeg,
      tpTargetPct: 50,
    }
    if (positions.some((p) => p.id === entry.id)) {
      notify('该合约已在盯盘列表中')
      return
    }
    savePositions([entry, ...positions])
    notify(`已记入盯盘：${c.symbol} ${c.short.strike}/${c.long.strike}P ×${c.lots}`)
  }

  const trackQqqm = (c: QqqmCspCandidate) => {
    const entry: OpenTrackedPosition = {
      id: `${c.id}@${snapshot.day}`,
      symbol: 'QQQM',
      kind: 'csp',
      shortCode: c.quote.code,
      shortStrike: c.quote.strike,
      expiry: c.quote.expiry,
      lots: c.lots,
      entryDate: snapshot.day,
      entryNetCredit: c.netCredit,
      feePerLeg: account.feePerLeg,
      tpTargetPct: 50,
    }
    if (positions.some((p) => p.id === entry.id)) {
      notify('该合约已在盯盘列表中')
      return
    }
    savePositions([entry, ...positions])
    notify(`已记入盯盘：QQQM ${c.quote.strike}P ×1`)
  }

  const removePosition = (id: string) => {
    savePositions(positions.filter((p) => p.id !== id))
    notify('已从在途盯盘移除')
  }

  const updateNum = (key: keyof BoxxAccount, raw: number, min = 0, max = 1e8) => {
    if (!Number.isFinite(raw)) return
    const clamped = Math.max(min, Math.min(max, raw))
    setAccount({ ...account, [key]: key === 'feePerLeg' || key === 'marginRatePct' ? roundCents(clamped) : clamped })
  }

  const pool = accountPool(account)

  return (
    <div className="boxx-desk">
      <div className="title between">
        <div>
          <h1>BOXX 收租决策台 · CSPX + QQQM 专版</h1>
          <p>
            仅用 BOXX 闲钱与美元现金作为期权担保分母 · CSPX / QQQM 定投底仓完全隔离 · 美东交易日 {snapshot.day}
          </p>
        </div>
        <span className={`regime-pill tone-${regimeView.overallTone}`}>
          {toneLabel[regimeView.overallTone]}
        </span>
      </div>

      {monitor}
      {toast && <div className="boxx-toast card">{toast}</div>}

      <section className="card boxx-account">
        <div className="between">
          <h2>我的 BOXX 闲钱池与风控红线（自动保存本地浏览器）</h2>
          <span className="sub">请勿填入 CSPX / QQQM 股票底仓市值</span>
        </div>
        <div className="boxx-inputs">
          <label>
            BOXX 闲钱市值 ($)
            <input
              type="number"
              min="0"
              step="1000"
              value={account.boxxValue}
              onChange={(e) => updateNum('boxxValue', e.target.valueAsNumber)}
            />
          </label>
          <label>
            可用美元现金 ($)
            <input
              type="number"
              min="0"
              step="500"
              value={account.cashValue}
              onChange={(e) => updateNum('cashValue', e.target.valueAsNumber)}
            />
          </label>
          <label>
            单次回调加仓 ($)
            <input
              type="number"
              min="0"
              step="500"
              value={account.dcaBatchUsd}
              onChange={(e) => updateNum('dcaBatchUsd', e.target.valueAsNumber)}
            />
          </label>
          <label>
            单轮价差最大风险 (%)
            <input
              type="number"
              min="1"
              max="20"
              step="0.5"
              value={account.maxSpreadRiskPct}
              onChange={(e) => updateNum('maxSpreadRiskPct', e.target.valueAsNumber, 1, 20)}
            />
          </label>
          <label>
            每腿佣金 ($)
            <input
              type="number"
              min="0"
              max="10"
              step="0.05"
              value={account.feePerLeg}
              onChange={(e) => updateNum('feePerLeg', e.target.valueAsNumber, 0, 10)}
            />
          </label>
        </div>
        <div className="boxx-kpis">
          <div>
            <span>期权担保闲钱池</span>
            <strong>{money(pool)}</strong>
          </div>
          <div>
            <span>BOXX 参考年化</span>
            <strong>{pct(regimeView.boxxYieldPct, 2)}</strong>
          </div>
          <div>
            <span>单轮价差最大封顶亏损</span>
            <strong>{money(recs.maxSpreadBudget)}</strong>
          </div>
          <div>
            <span>QQQM 单腿 85% 安全红线</span>
            <strong>{money(recs.maxNotionalUsd)}</strong>
          </div>
        </div>
      </section>

      <section className="boxx-regime-grid">
        {regimeView.indices.map((idx) => (
          <article key={idx.symbol} className={`card boxx-regime-card tone-border-${idx.tone}`}>
            <div className="between">
              <h3>
                {idx.label} · {idx.targetHolding}（期权用 {idx.symbol}）
              </h3>
              <span className={`regime-pill tone-${idx.tone}`}>{idx.headline}</span>
            </div>
            <div className="boxx-regime-metrics">
              <div>
                <span>{idx.symbol} 现价</span>
                <b>{idx.spot != null ? money(idx.spot, 2) : '—'}</b>
              </div>
              <div>
                <span>30D 20Δ IV</span>
                <b>{idx.iv != null ? `${idx.iv.toFixed(1)}%` : '—'}</b>
              </div>
              <div>
                <span>IV 分位</span>
                <b>{idx.ivRank != null ? `${idx.ivRank.toFixed(0)}%` : '积累中'}</b>
              </div>
              <div>
                <span>20/60日回撤</span>
                <b>
                  {idx.drawdown20dPct != null ? `${idx.drawdown20dPct.toFixed(1)}%` : '—'} /{' '}
                  {idx.drawdown60dPct != null ? `${idx.drawdown60dPct.toFixed(1)}%` : '—'}
                </b>
              </div>
            </div>
            <p className="sub">{idx.actionHint}</p>
            {idx.dcaHint && <p className="boxx-dca-banner">{idx.dcaHint}</p>}
          </article>
        ))}
      </section>

      <section className="card">
        <div className="between">
          <div>
            <h2>主力推荐：宽基锁险牛市 Put 价差（永不接大票美股正股）</h2>
            <p className="sub">
              21–45 天 · 卖腿 |Δ| 0.10–0.20 · 双腿相对价差 ≤12% · 强制到期前 5 天平仓防夹板指派
            </p>
          </div>
          <div className="switch">
            {(['ALL', 'SPY', 'QQQ'] as const).map((s) => (
              <button key={s} className={symbolFilter === s ? 'chosen' : ''} onClick={() => setSymbolFilter(s)}>
                {s === 'ALL' ? '全部' : s}
              </button>
            ))}
          </div>
        </div>

        {visibleSpreads.length === 0 ? (
          <p className="warn">
            当前账户风险预算（{money(recs.maxSpreadBudget)}）或盘口条件下无合格价差组合。可继续持有 BOXX 吃息，或检查风险上限与宽基快照。
          </p>
        ) : (
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>标的 / 映射</th>
                  <th>组合（卖/买）</th>
                  <th>到期 / 最晚平仓</th>
                  <th>建议张数</th>
                  <th>最大封顶亏</th>
                  <th>费后净收</th>
                  <th>BOXX 年化增厚</th>
                  <th>风险占用年化</th>
                  <th>含漂移胜率</th>
                  <th>价差 / 回本轮</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {visibleSpreads.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <b>{c.symbol}</b>
                      <small className="sub block">对应 {c.targetHolding}</small>
                    </td>
                    <td>
                      <b>
                        {c.short.strike} / {c.long.strike}P
                      </b>
                      <small className="sub block">
                        宽 ${c.width} · Δ {c.short.delta?.toFixed(2)}
                        {c.xspRefStrike != null ? ` · XSP≈${c.xspRefStrike}P` : ''}
                      </small>
                    </td>
                    <td>
                      {c.short.expiry} ({c.short.dte}d)
                      <small className="warn-text block">≤ {c.mustCloseByDate} 平仓</small>
                    </td>
                    <td>
                      <b>{c.lots} 组</b>
                    </td>
                    <td className="red">{money(c.totalMaxLoss, 0)}</td>
                    <td className="green">
                      <b>{money(c.totalNetCredit, 2)}</b>
                      <small className="sub block">保本 {c.breakEven.toFixed(2)}</small>
                    </td>
                    <td className="green">
                      <b>+{c.accountBoostAnnualPct.toFixed(2)}%</b>
                    </td>
                    <td>{c.annualOnRiskPct.toFixed(1)}%</td>
                    <td>
                      {c.profitProbPct != null ? `${c.profitProbPct.toFixed(1)}%` : '—'}
                      <small className="sub block">
                        全收 {c.fullProbPct != null ? `${c.fullProbPct.toFixed(1)}%` : '—'}
                      </small>
                    </td>
                    <td>
                      {c.maxSpreadPct.toFixed(1)}%
                      <small className="sub block">{c.paybackCycles.toFixed(1)} 轮</small>
                    </td>
                    <td>
                      <button className="outline compact" onClick={() => trackSpread(c)}>
                        记入盯盘
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div className="boxx-blocked-list">
          {recs.blocked.map((b) => (
            <p key={b.symbol} className="sub">
              <b>🔒 {b.symbol} 单腿已锁定</b>（估算接货 {money(b.requiredUsd, 0)} &gt; 安全上限{' '}
              {money(b.maxAllowedUsd, 0)}）：{b.reason}
            </p>
          ))}
        </div>
      </section>

      <section className="card">
        <div className="between">
          <div>
            <h2>可选通道：QQQM 1x 真接货 Put（匹配现有 QQQM 底仓）</h2>
            <p className="sub">不推荐 SPY / SPYM 单腿接货，避免美股本土标普 ETF 破坏 CSPX 爱尔兰 UCITS 税务结构</p>
          </div>
        </div>
        {recs.qqqmLockedReason ? (
          <p className="warn">{recs.qqqmLockedReason}</p>
        ) : (
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>合约</th>
                  <th>到期</th>
                  <th>接货款</th>
                  <th>费后净收</th>
                  <th>年化收益</th>
                  <th>含漂移胜率</th>
                  <th>指派预演（需卖 BOXX）</th>
                  <th>忘记卖日息损耗</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {recs.qqqmCandidates.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <b>QQQM {c.quote.strike}P</b>
                      <small className="sub block">
                        Δ {c.quote.delta?.toFixed(2)} · 价差 {c.relSpreadPct.toFixed(1)}%
                      </small>
                    </td>
                    <td>
                      {c.quote.expiry} ({c.quote.dte}d)
                    </td>
                    <td>{money(c.assignmentUsd, 0)}</td>
                    <td className="green">{money(c.netCredit, 2)}</td>
                    <td className="green">{c.annualYieldPct.toFixed(2)}%</td>
                    <td>{c.profitProbPct != null ? `${c.profitProbPct.toFixed(1)}%` : '—'}</td>
                    <td>
                      {money(c.needSellBoxxUsd, 0)}
                      {c.needSellBoxxShares != null ? `（≈${c.needSellBoxxShares} 股）` : ''}
                    </td>
                    <td className="red">-{money(c.dailyMarginDragUsd, 2)}/天</td>
                    <td>
                      <button className="outline compact" onClick={() => trackQqqm(c)}>
                        记入盯盘
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card">
        <div className="between">
          <h2>我的在途持仓盯盘（{tracked.length} 笔）</h2>
          <span className="sub">自动检测 DTE≤5 防指派红线 · 价内提前指派风险 · 50% 止盈线</span>
        </div>
        {tracked.length === 0 ? (
          <p className="sub">暂无在途记录。点击上方任意推荐方案的「记入盯盘」，即可每日自动跟踪平仓损益与红线告警。</p>
        ) : (
          <div className="boxx-tracked-list">
            {tracked.map((t) => (
              <div key={t.position.id} className={`boxx-tracked-row level-${t.level}`}>
                <div className="between">
                  <div>
                    <b>
                      {t.position.symbol} {t.position.shortStrike}
                      {t.position.longStrike != null ? `/${t.position.longStrike}` : ''}P ×{t.position.lots}
                    </b>
                    <span className="sub">
                      {' '}
                      · 到期 {t.position.expiry}（剩 {t.dte} 天）· 开仓净收 {money(t.position.entryNetCredit, 2)}
                    </span>
                  </div>
                  <div className="inline">
                    <span className={`alert-badge badge-${t.level}`}>{t.badge}</span>
                    <button className="link" onClick={() => removePosition(t.position.id)}>
                      结清移除
                    </button>
                  </div>
                </div>
                <div className="between">
                  <span className="sub">{t.message}</span>
                  <span>
                    浮盈亏：
                    <b className={(t.unrealizedNet ?? 0) >= 0 ? 'green' : 'red'}>
                      {t.unrealizedNet != null ? money(t.unrealizedNet, 2) : '—'}
                    </b>
                    {t.capturePct != null ? `（已落袋 ${t.capturePct.toFixed(0)}%）` : ''}
                  </span>
                </div>
                {t.capturePct != null && (
                  <div className="track">
                    <div
                      className={t.capturePct < 0 ? 'danger' : ''}
                      style={{ width: `${Math.max(0, Math.min(100, (t.capturePct / t.position.tpTargetPct) * 100))}%` }}
                    />
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}
