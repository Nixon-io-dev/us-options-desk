// Self-contained pure quant & risk engine for CSPX + QQQM + BOXX accounts.
// Kept dependency-free so both Vite and Node 22 (--experimental-strip-types) can run it directly.

export interface PutQuote {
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

export interface DeskSnapshot {
  updated: string
  day: string
  source: 'archive' | 'iexTrade' | 'iexDaily'
  prices: Record<string, number>
  puts: PutQuote[]
}

export interface SymbolRegime {
  iv: number | null
  ivRank: number | null
  drawdown20dPct: number | null
  drawdown60dPct: number | null
}

export interface MarketRegimeMeta {
  boxxPrice?: number | null
  boxxAnnualYieldPct?: number
  symbols?: Record<string, SymbolRegime>
}

export interface BoxxAccount {
  // Only idle BOXX + USD cash. Never include CSPX / QQQM long-term holdings here.
  boxxValue: number
  cashValue: number
  dcaBatchUsd: number
  maxSpreadRiskPct: number
  maxNotionalRatio: number
  feePerLeg: number
  marginRatePct: number
}

export const DEFAULT_ACCOUNT: BoxxAccount = {
  boxxValue: 25000,
  cashValue: 1000,
  dcaBatchUsd: 2000,
  maxSpreadRiskPct: 5,
  maxNotionalRatio: 0.85,
  feePerLeg: 0.65,
  marginRatePct: 6.2,
}

export const ACCOUNT_STORAGE_KEY = 'desk:boxx-account:v1'
export const POSITIONS_STORAGE_KEY = 'desk:open-positions:v1'

export const BROAD_DIV_YIELDS: Record<string, number> = {
  SPY: 0.012,
  QQQ: 0.006,
  QQQM: 0.006,
  IWM: 0.013,
}

export const roundCents = (v: number) => (Math.round(v * 100) + 0) / 100
export const relSpreadPct = (q: PutQuote) =>
  q.ask + q.bid > 0 ? (200 * (q.ask - q.bid)) / (q.ask + q.bid) : Infinity

// Standard normal CDF (Abramowitz & Stegun 26.2.17).
function normCdf(z: number) {
  const t = 1 / (1 + 0.2316419 * Math.abs(z))
  const tail =
    (Math.exp((-z * z) / 2) / Math.sqrt(2 * Math.PI)) *
    t *
    (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))))
  return z < 0 ? tail : 1 - tail
}

export function carryOdds(
  spot: number,
  strike: number,
  breakEven: number,
  dte: number,
  iv: number | null,
  carryAnnual: number,
) {
  if (!iv || iv <= 0 || !Number.isFinite(iv) || dte <= 0 || spot <= 0) return null
  const t = dte / 365
  const vol = iv * Math.sqrt(t)
  const drift = carryAnnual * t
  const probAbove = (price: number) => 100 * normCdf((Math.log(spot / price) + drift) / vol - vol / 2)
  return {
    profitPct: probAbove(breakEven),
    fullPct: probAbove(strike),
  }
}

export function shiftDaysIso(isoDate: string, deltaDays: number) {
  const ms = Date.parse(isoDate + 'T00:00:00Z')
  if (!Number.isFinite(ms)) return isoDate
  return new Date(ms + deltaDays * 86400000).toISOString().slice(0, 10)
}

export function accountPool(a: BoxxAccount) {
  return roundCents(Math.max(0, a.boxxValue) + Math.max(0, a.cashValue))
}

export type RegimeTone = 'favorable' | 'neutral' | 'hibernation'

export interface IndexRegimeView {
  symbol: string
  targetHolding: string
  label: string
  spot: number | null
  iv: number | null
  ivRank: number | null
  drawdown20dPct: number | null
  drawdown60dPct: number | null
  tone: RegimeTone
  headline: string
  actionHint: string
  dcaHint: string | null
}

function representativeIv(snapshot: DeskSnapshot, symbol: string): number | null {
  const list = snapshot.puts
    .filter(
      (q) =>
        q.symbol === symbol &&
        q.iv != null &&
        q.iv > 0 &&
        q.delta != null &&
        q.delta < 0 &&
        q.dte >= 20 &&
        q.dte <= 50 &&
        Math.abs(q.delta) >= 0.12 &&
        Math.abs(q.delta) <= 0.28 &&
        q.bid > 0 &&
        q.ask >= q.bid,
    )
    .sort((a, b) => Math.abs(a.dte - 30) + 100 * Math.abs(Math.abs(a.delta!) - 0.2) - (Math.abs(b.dte - 30) + 100 * Math.abs(Math.abs(b.delta!) - 0.2)))
  return list[0] ? Math.round(list[0].iv! * 10000) / 100 : null
}

export function evaluateRegime(
  regime: MarketRegimeMeta | undefined,
  snapshot: DeskSnapshot,
  account: BoxxAccount,
) {
  const boxxYieldPct = regime?.boxxAnnualYieldPct ?? 4.4
  const pairs: [string, string, string][] = [
    ['SPY', 'CSPX', '标普 500 线'],
    ['QQQ', 'QQQM', '纳指 100 线'],
  ]
  const indices: IndexRegimeView[] = pairs.map(([symbol, targetHolding, label]) => {
    const meta = regime?.symbols?.[symbol]
    const iv = meta?.iv ?? representativeIv(snapshot, symbol)
    const ivRank = meta?.ivRank ?? null
    const dd20 = meta?.drawdown20dPct ?? null
    const dd60 = meta?.drawdown60dPct ?? null
    const worstDd = Math.min(dd20 ?? 0, dd60 ?? 0)
    const spot = snapshot.prices[symbol] ?? null

    let tone: RegimeTone = 'neutral'
    let headline = '常规温和'
    let actionHint = '可半仓严选低 Δ（0.10–0.15）、价差 ≤8% 的牛市 Put 价差'
    if (worstDd <= -3 || (ivRank != null && ivRank >= 35) || (iv != null && iv >= 18)) {
      tone = 'favorable'
      headline = '黄金窗口'
      actionHint = `波动率与回撤均具赔率优势，可按单轮风险上限（${account.maxSpreadRiskPct}%）开仓 ${symbol} 牛市 Put 价差`
    } else if ((iv != null && iv < 14) && worstDd > -1.5 && (ivRank == null || ivRank < 25)) {
      tone = 'hibernation'
      headline = '建议躺平吃息'
      actionHint = `隐含波动率偏低且贴近高点，卖期权赔率较薄，建议继续持有 BOXX 稳吃 ~${boxxYieldPct.toFixed(2)}% 年化`
    }

    let dcaHint: string | null = null
    if (worstDd <= -5) {
      dcaHint =
        symbol === 'SPY'
          ? `标普回撤 ${worstDd.toFixed(1)}% · 触发折价加仓：卖 $${account.dcaBatchUsd.toLocaleString()} BOXX（美股 T+1）买 LSE CSPX（T+2 美元交收，天然零融资利息）`
          : `纳指回撤 ${worstDd.toFixed(1)}% · 触发折价加仓：卖 $${account.dcaBatchUsd.toLocaleString()} BOXX（T+1）直接加仓 QQQM`
    } else if (worstDd <= -3 && symbol === 'SPY') {
      dcaHint = `标普距高点回撤 ${worstDd.toFixed(1)}%，接近折价定投观察区（可准备 BOXX T+1 → CSPX T+2 换仓）`
    }

    return {
      symbol,
      targetHolding,
      label,
      spot,
      iv,
      ivRank,
      drawdown20dPct: dd20,
      drawdown60dPct: dd60,
      tone,
      headline,
      actionHint,
      dcaHint,
    }
  })

  const overallTone: RegimeTone = indices.some((x) => x.tone === 'favorable')
    ? 'favorable'
    : indices.every((x) => x.tone === 'hibernation')
      ? 'hibernation'
      : 'neutral'

  return {
    boxxYieldPct,
    overallTone,
    indices,
  }
}

export interface SpreadCandidate {
  id: string
  symbol: 'SPY' | 'QQQ'
  targetHolding: 'CSPX' | 'QQQM'
  short: PutQuote
  long: PutQuote
  width: number
  lots: number
  grossCreditPerLot: number
  openFeePerLot: number
  netCreditPerLot: number
  totalNetCredit: number
  maxLossPerLot: number
  totalMaxLoss: number
  maxSpreadPct: number
  breakEven: number
  mustCloseByDate: string
  annualOnRiskPct: number
  accountBoostAnnualPct: number
  profitProbPct: number | null
  fullProbPct: number | null
  paybackCycles: number
  xspRefStrike: number | null
}

export interface QqqmCspCandidate {
  id: string
  quote: PutQuote
  lots: number
  grossCredit: number
  openFee: number
  netCredit: number
  assignmentUsd: number
  annualYieldPct: number
  relSpreadPct: number
  breakEven: number
  profitProbPct: number | null
  needSellBoxxUsd: number
  needSellBoxxShares: number | null
  dailyMarginDragUsd: number
}

export interface BlockedNotice {
  symbol: string
  reason: string
  requiredUsd: number
  maxAllowedUsd: number
}

export function recommendCandidates(
  snapshot: DeskSnapshot,
  account: BoxxAccount,
  boxxYieldPct: number,
  boxxPrice?: number | null,
) {
  const pool = accountPool(account)
  const riskRatio = Math.max(0.01, Math.min(0.25, account.maxSpreadRiskPct / 100))
  const notionalRatio = Math.max(0.1, Math.min(0.85, account.maxNotionalRatio))
  const maxSpreadBudget = pool * riskRatio
  const maxNotionalUsd = pool * notionalRatio
  const spreads: SpreadCandidate[] = []
  const blocked: BlockedNotice[] = []

  const widths = [5, 10, 15, 20]
  for (const symbol of ['SPY', 'QQQ'] as const) {
    const spot = snapshot.prices[symbol]
    if (!spot || spot <= 0) continue
    const carry = boxxYieldPct / 100 - (BROAD_DIV_YIELDS[symbol] ?? 0.012)
    const puts = snapshot.puts.filter(
      (q) =>
        q.symbol === symbol &&
        q.bid > 0 &&
        q.ask >= q.bid &&
        q.strike > 0 &&
        q.strike < spot &&
        q.dte >= 21 &&
        q.dte <= 45,
    )
    const byExpiry = new Map<string, PutQuote[]>()
    for (const q of puts) {
      if (!byExpiry.has(q.expiry)) byExpiry.set(q.expiry, [])
      byExpiry.get(q.expiry)!.push(q)
    }

    const bestForSymbol: SpreadCandidate[] = []
    for (const chain of byExpiry.values()) {
      const byStrike = new Map<number, PutQuote>()
      for (const q of chain) byStrike.set(roundCents(q.strike), q)
      for (const shortQ of chain) {
        if (shortQ.delta == null || shortQ.delta >= 0) continue
        const absD = Math.abs(shortQ.delta)
        if (absD < 0.1 || absD > 0.2) continue
        const shortSpread = relSpreadPct(shortQ)
        if (shortSpread > 12) continue
        for (const width of widths) {
          const longQ = byStrike.get(roundCents(shortQ.strike - width))
          if (!longQ) continue
          const longSpread = relSpreadPct(longQ)
          const maxSpd = Math.max(shortSpread, longSpread)
          if (maxSpd > 12) continue
          const grossCreditPerLot = roundCents((shortQ.bid - longQ.ask) * 100)
          const openFeePerLot = roundCents(account.feePerLeg * 2)
          const netCreditPerLot = roundCents(grossCreditPerLot - openFeePerLot)
          const maxLossPerLot = roundCents(width * 100 - grossCreditPerLot)
          if (netCreditPerLot <= 0 || maxLossPerLot <= 0) continue
          const lots = Math.floor((maxSpreadBudget + 0.001) / maxLossPerLot)
          if (lots < 1) continue
          const totalNetCredit = roundCents(netCreditPerLot * lots)
          const totalMaxLoss = roundCents(maxLossPerLot * lots)
          const breakEven = roundCents(shortQ.strike - grossCreditPerLot / 100)
          const dte = Math.max(1, shortQ.dte)
          const annualOnRiskPct = (100 * netCreditPerLot * 365) / (maxLossPerLot * dte)
          const accountBoostAnnualPct = pool > 0 ? (100 * totalNetCredit * 365) / (pool * dte) : 0
          const probs = carryOdds(spot, shortQ.strike, breakEven, shortQ.dte, shortQ.iv, carry)
          bestForSymbol.push({
            id: `${shortQ.code}/${longQ.code}`,
            symbol,
            targetHolding: symbol === 'SPY' ? 'CSPX' : 'QQQM',
            short: shortQ,
            long: longQ,
            width,
            lots,
            grossCreditPerLot,
            openFeePerLot,
            netCreditPerLot,
            totalNetCredit,
            maxLossPerLot,
            totalMaxLoss,
            maxSpreadPct: maxSpd,
            breakEven,
            mustCloseByDate: shiftDaysIso(shortQ.expiry, -5),
            annualOnRiskPct,
            accountBoostAnnualPct,
            profitProbPct: probs?.profitPct ?? null,
            fullProbPct: probs?.fullPct ?? null,
            paybackCycles: maxLossPerLot / netCreditPerLot,
            xspRefStrike: symbol === 'SPY' ? Math.round(shortQ.strike) / 10 : null,
          })
        }
      }
    }
    bestForSymbol.sort((a, b) => b.accountBoostAnnualPct - a.accountBoostAnnualPct || a.maxSpreadPct - b.maxSpreadPct)
    // Keep top 4 distinct (expiry, shortStrike) combinations per broad index.
    const seen = new Set<string>()
    for (const item of bestForSymbol) {
      const k = `${item.short.expiry}:${item.short.strike}`
      if (seen.has(k)) continue
      seen.add(k)
      spreads.push(item)
      if (seen.size >= 4) break
    }

    // Record why naked SPY/QQQ assignment puts are blocked for this pool.
    blocked.push({
      symbol,
      requiredUsd: roundCents(spot * 0.9 * 100),
      maxAllowedUsd: roundCents(maxNotionalUsd),
      reason:
        symbol === 'SPY'
          ? '禁止单腿接货 SPY：单张名义过大且会混入美股本土 ETF，破坏 CSPX 爱尔兰 UCITS 税务结构。'
          : '禁止裸卖 QQQ 大票 Put：请使用上方 QQQ 牛市 Put 价差锁死尾部风险。',
    })
  }

  // Optional QQQM 1x cash-secured put channel (matches actual QQQM holding).
  const qqqmSpot = snapshot.prices['QQQM']
  const qqqmCandidates: QqqmCspCandidate[] = []
  let qqqmLockedReason: string | null = null
  if (qqqmSpot && qqqmSpot > 0) {
    const estAssignment = roundCents(qqqmSpot * 0.92 * 100)
    const carry = boxxYieldPct / 100 - (BROAD_DIV_YIELDS.QQQM ?? 0.006)
    if (estAssignment > maxNotionalUsd) {
      qqqmLockedReason = `单张 QQQM 接货约 $${Math.round(estAssignment).toLocaleString()}，超过当前 BOXX 闲钱池 85% 零杠杆红线（$${Math.round(maxNotionalUsd).toLocaleString()}）。需闲钱池 ≥ $${Math.ceil(estAssignment / notionalRatio).toLocaleString()} 才解锁。`
    } else {
      const eligible = snapshot.puts
        .filter(
          (q) =>
            q.symbol === 'QQQM' &&
            q.bid > 0 &&
            q.ask >= q.bid &&
            q.strike < qqqmSpot &&
            q.strike * 100 <= maxNotionalUsd &&
            q.dte >= 21 &&
            q.dte <= 45 &&
            q.delta != null &&
            q.delta < 0 &&
            Math.abs(q.delta) >= 0.1 &&
            Math.abs(q.delta) <= 0.25 &&
            relSpreadPct(q) <= 8,
        )
        .map((q) => {
          const grossCredit = roundCents(q.bid * 100)
          const openFee = roundCents(account.feePerLeg)
          const netCredit = roundCents(grossCredit - openFee)
          const assignmentUsd = roundCents(q.strike * 100)
          const breakEven = roundCents(q.strike - grossCredit / 100)
          const annualYieldPct = (100 * netCredit * 365) / (assignmentUsd * Math.max(1, q.dte))
          const probs = carryOdds(qqqmSpot, q.strike, breakEven, q.dte, q.iv, carry)
          const needSellBoxxUsd = roundCents(Math.max(0, assignmentUsd - account.cashValue - netCredit))
          const needSellBoxxShares = boxxPrice && boxxPrice > 0 ? Math.ceil(needSellBoxxUsd / boxxPrice) : null
          const dailyMarginDragUsd = roundCents(
            needSellBoxxUsd * (Math.max(0, account.marginRatePct - boxxYieldPct) / 100 / 365),
          )
          return {
            id: q.code,
            quote: q,
            lots: 1,
            grossCredit,
            openFee,
            netCredit,
            assignmentUsd,
            annualYieldPct,
            relSpreadPct: relSpreadPct(q),
            breakEven,
            profitProbPct: probs?.profitPct ?? null,
            needSellBoxxUsd,
            needSellBoxxShares,
            dailyMarginDragUsd,
          }
        })
        .filter((x) => x.netCredit > 0)
        .sort((a, b) => b.annualYieldPct - a.annualYieldPct)
      qqqmCandidates.push(...eligible.slice(0, 4))
      if (!qqqmCandidates.length) {
        qqqmLockedReason = '当前 QQQM 在 21–45 天 / |Δ| 0.10–0.25 区间内无价差 ≤8% 的合格合约，请继续使用 QQQ 牛市 Put 价差。'
      }
    }
  } else {
    qqqmLockedReason = '当前快照缺少 QQQM 期权报价，请使用 QQQ 牛市 Put 价差。'
  }

  return {
    pool,
    maxSpreadBudget: roundCents(maxSpreadBudget),
    maxNotionalUsd: roundCents(maxNotionalUsd),
    spreads,
    qqqmCandidates,
    qqqmLockedReason,
    blocked,
  }
}

export interface OpenTrackedPosition {
  id: string
  symbol: string
  kind: 'spread' | 'csp'
  shortCode: string
  longCode?: string
  shortStrike: number
  longStrike?: number
  expiry: string
  lots: number
  entryDate: string
  entryNetCredit: number // total USD net of open fees
  feePerLeg: number
  tpTargetPct: number // e.g. 50
}

export type AlertLevel = 'danger' | 'take_profit' | 'ok' | 'missing'

export interface TrackedEvaluation {
  position: OpenTrackedPosition
  spot: number | null
  dte: number
  mustCloseByDate: string
  daysToMustClose: number
  closeDebitTotal: number | null
  unrealizedNet: number | null
  capturePct: number | null
  earlyAssignRisk: boolean
  level: AlertLevel
  badge: string
  message: string
}

export function evaluateOpenPosition(
  pos: OpenTrackedPosition,
  snapshot: DeskSnapshot,
  boxxYieldPct: number,
  todayIso = snapshot.day,
): TrackedEvaluation {
  const shortQ = snapshot.puts.find((q) => q.code === pos.shortCode)
  const longQ = pos.longCode ? snapshot.puts.find((q) => q.code === pos.longCode) : undefined
  const spot = snapshot.prices[pos.symbol] ?? null
  const msDiff = Date.parse(pos.expiry + 'T00:00:00Z') - Date.parse(todayIso + 'T00:00:00Z')
  const dte = Number.isFinite(msDiff) ? Math.max(0, Math.round(msDiff / 86400000)) : shortQ?.dte ?? 0
  const mustCloseByDate = shiftDaysIso(pos.expiry, -5)
  const daysToMustClose = Math.round(
    (Date.parse(mustCloseByDate + 'T00:00:00Z') - Date.parse(todayIso + 'T00:00:00Z')) / 86400000,
  )

  const legs = pos.longCode ? 2 : 1
  const closeFee = roundCents(pos.feePerLeg * legs * pos.lots)
  let closeDebitTotal: number | null = null
  let unrealizedNet: number | null = null
  let capturePct: number | null = null
  if (shortQ && (!pos.longCode || longQ)) {
    const debitPerLot = (shortQ.ask - (longQ?.bid ?? 0)) * 100
    closeDebitTotal = roundCents(debitPerLot * pos.lots + closeFee)
    unrealizedNet = roundCents(pos.entryNetCredit - closeDebitTotal)
    capturePct = pos.entryNetCredit > 0 ? (100 * unrealizedNet) / pos.entryNetCredit : null
  }

  let earlyAssignRisk = false
  if (shortQ && spot != null && spot < pos.shortStrike) {
    const intrinsic = Math.max(0, pos.shortStrike - spot)
    const extrinsic = Math.max(0, shortQ.ask - intrinsic)
    const carryValue = pos.shortStrike * (boxxYieldPct / 100) * (Math.max(1, dte) / 365)
    if (extrinsic <= carryValue * 1.1) earlyAssignRisk = true
  }

  let level: AlertLevel = 'ok'
  let badge = '安全持有中'
  let message = `距 DTE-5 最晚平仓线（${mustCloseByDate}）还有 ${Math.max(0, daysToMustClose)} 天`

  if (pos.kind === 'spread' && dte <= 5) {
    level = 'danger'
    badge = '防指派红线'
    message = `剩余 ${dte} 天（≤5 天）！请立即平仓或滚仓，严禁持价差过到期日，防止单腿被指派接货美股正股。`
  } else if ((spot != null && spot <= pos.shortStrike) || earlyAssignRisk) {
    level = 'danger'
    badge = earlyAssignRisk ? '提前指派高危' : '已触及价内'
    message =
      pos.kind === 'spread'
        ? '卖腿已进入价内或时间价值过薄，请立即评估平仓/滚仓，并准备应急流动性。'
        : '已进入价内/提前指派高危区：核对是否按计划卖 BOXX（T+1）接货 QQQM，或择机滚仓。'
  } else if (capturePct != null && capturePct >= pos.tpTargetPct) {
    level = 'take_profit'
    badge = `已达止盈线（${capturePct.toFixed(0)}%）`
    message = `当前净落袋约 $${unrealizedNet!.toFixed(2)}，达到 ${pos.tpTargetPct}% 止盈目标，建议挂限价单落袋回归 BOXX。`
  } else if (closeDebitTotal == null) {
    level = 'missing'
    badge = '快照缺报价'
    message = '当前快照未匹配到全部腿报价，请直接在券商客户端核对实时盘口。'
  }

  return {
    position: pos,
    spot,
    dte,
    mustCloseByDate,
    daysToMustClose,
    closeDebitTotal,
    unrealizedNet,
    capturePct,
    earlyAssignRisk,
    level,
    badge,
    message,
  }
}

export interface BroadDay {
  date: string
  spot: number
  dd20?: number
  dd60?: number
  iv?: number
  picks: Record<
    string,
    {
      expiry: string
      settle?: string
      strike: number
      delta: number
      bid: number
      asks: (number | null)[]
      bids?: (number | null)[]
      wing?: { strike: number; ask: number; bids: (number | null)[] }
      wings?: Record<string, { strike: number; ask: number; bids: (number | null)[] }>
    }
  >
}

export interface BacktestOpts {
  key: string // e.g. '30/20'
  width: number // e.g. 5 or 10
  initial: number
  feePerLeg: number
  gated: boolean
  minDrawdownPct?: number // e.g. -2.5
  minIvPct?: number // e.g. 16
  maxRiskPct?: number // e.g. 5
  takeProfitPct?: number // e.g. 50
  closeDte?: number // e.g. 5
}

export function simulateBoxxBacktest(
  days: BroadDay[],
  prices: Record<string, Record<string, number>>,
  opts: BacktestOpts,
) {
  const {
    key,
    width,
    initial,
    feePerLeg,
    gated,
    minDrawdownPct = -2.5,
    minIvPct = 16,
    maxRiskPct = 5,
    takeProfitPct = 50,
    closeDte = 5,
  } = opts
  let box = initial
  let peak = initial
  let dd = 0
  let rounds = 0
  let wins = 0
  let skippedByGate = 0
  let forcedEarlyClose = 0
  let gaps = 0
  let mark = 0
  const curve: number[] = []
  let peakSpot = 0

  let pos:
    | {
        at: number
        expiry: string
        settle: string
        shortK: number
        longK: number
        lots: number
        entryNet: number
        shortAsks: (number | null)[]
        longBids: (number | null)[]
      }
    | undefined

  for (let i = 0; i < days.length; i++) {
    const d = days[i]
    peakSpot = Math.max(peakSpot, d.spot)
    const boxNow = prices[d.date]?.BOXX
    const boxPrev = i > 0 ? prices[days[i - 1].date]?.BOXX : boxNow
    if (i > 0 && boxNow && boxPrev && boxPrev > 0) {
      box *= boxNow / boxPrev
    }

    if (!pos && i > 0) {
      const sig = days[i - 1]
      const pick = sig.picks[key]
      const wing = pick && (width === 5 ? pick.wings?.['5'] ?? pick.wing : pick.wings?.[String(width)])
      const localDd = sig.dd20 ?? (peakSpot > 0 ? (100 * (sig.spot / peakSpot - 1)) : 0)
      const gatePass = !gated || localDd <= minDrawdownPct || (sig.iv != null && sig.iv >= minIvPct)
      if (!gatePass) {
        skippedByGate++
      } else if (pick && wing && Math.abs(pick.strike - wing.strike - width) < 0.01) {
        const grossPerLot = (pick.bid - wing.ask) * 100
        const openFee = feePerLeg * 2
        const netPerLot = grossPerLot - openFee
        const maxLossPerLot = width * 100 - grossPerLot
        const maxBudget = box * (maxRiskPct / 100)
        const lots = maxLossPerLot > 0 ? Math.floor(maxBudget / maxLossPerLot) : 0
        if (netPerLot > 0 && lots >= 1) {
          pos = {
            at: i,
            expiry: pick.expiry,
            settle: pick.settle ?? pick.expiry,
            shortK: pick.strike,
            longK: wing.strike,
            lots,
            entryNet: roundCents(netPerLot * lots),
            shortAsks: pick.asks,
            longBids: wing.bids,
          }
          mark = -roundCents(feePerLeg * 4 * lots)
        }
      }
    }

    if (pos) {
      const idx = i - pos.at
      const dteLeft = Math.round(
        (Date.parse(pos.expiry + 'T00:00:00Z') - Date.parse(d.date + 'T00:00:00Z')) / 86400000,
      )
      const expired = d.date >= pos.settle
      const sAsk = pos.shortAsks[idx]
      const lBid = pos.longBids[idx]
      let realizedPnl: number | null = null

      if (expired) {
        const intr = (Math.max(0, pos.shortK - d.spot) - Math.max(0, pos.longK - d.spot)) * 100 * pos.lots
        realizedPnl = roundCents(pos.entryNet - intr)
      } else if (sAsk != null && lBid != null) {
        const closeFee = feePerLeg * 2 * pos.lots
        const closeDebit = (sAsk - lBid) * 100 * pos.lots + closeFee
        const pnl = roundCents(pos.entryNet - closeDebit)
        mark = pnl
        if (dteLeft <= closeDte) {
          realizedPnl = pnl
          forcedEarlyClose++
        } else if (pnl >= pos.entryNet * (takeProfitPct / 100)) {
          realizedPnl = pnl
        }
      } else {
        gaps++
      }

      if (realizedPnl != null) {
        box += realizedPnl
        rounds++
        if (realizedPnl > 0) wins++
        pos = undefined
        mark = 0
      }
    }

    const equity = roundCents(box + mark)
    curve.push(equity)
    peak = Math.max(peak, equity)
    if (peak > 0) dd = Math.max(dd, (100 * (peak - equity)) / peak)
  }

  const end = curve.at(-1) ?? initial
  const spanDays =
    days.length > 1 ? (Date.parse(days.at(-1)!.date) - Date.parse(days[0].date)) / 86400000 : 0
  const cagr = spanDays > 0 && end > 0 ? 100 * ((end / initial) ** (365.25 / spanDays) - 1) : 0
  return {
    end,
    pnl: roundCents(end - initial),
    cagr,
    dd,
    rounds,
    wins,
    winRate: rounds > 0 ? (100 * wins) / rounds : null,
    skippedByGate,
    forcedEarlyClose,
    gaps,
    curve,
  }
}
