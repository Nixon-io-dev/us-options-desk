import assert from 'node:assert/strict'
import {
  DEFAULT_ACCOUNT,
  carryOdds,
  evaluateOpenPosition,
  evaluateRegime,
  recommendCandidates,
  simulateBoxxBacktest,
} from '../src/features/options/boxxDesk.ts'

const baseSnapshot = {
  updated: '2026-12-31T15:55:00-05:00',
  day: '2026-12-31',
  source: 'iexTrade',
  prices: {
    SPY: 720,
    QQQ: 660,
    QQQM: 273,
    BOXX: 112.5,
  },
  puts: [
    // SPY 30D bull put spread (15Δ short, 5 / 10 / 20 wide)
    { symbol: 'SPY', code: 'SPY270130P00685000', expiry: '2027-01-30', dte: 30, strike: 685, time: '15:55:00', timestamp: '2026-12-31T15:55:00-05:00', bid: 2.8, ask: 2.9, delta: -0.16, iv: 0.19 },
    { symbol: 'SPY', code: 'SPY270130P00680000', expiry: '2027-01-30', dte: 30, strike: 680, time: '15:55:00', timestamp: '2026-12-31T15:55:00-05:00', bid: 2.2, ask: 2.3, delta: -0.13, iv: 0.195 },
    { symbol: 'SPY', code: 'SPY270130P00675000', expiry: '2027-01-30', dte: 30, strike: 675, time: '15:55:00', timestamp: '2026-12-31T15:55:00-05:00', bid: 1.75, ask: 1.85, delta: -0.1, iv: 0.2 },
    // QQQ 30D bull put spread
    { symbol: 'QQQ', code: 'QQQ270130P00620000', expiry: '2027-01-30', dte: 30, strike: 620, time: '15:55:00', timestamp: '2026-12-31T15:55:00-05:00', bid: 3.1, ask: 3.2, delta: -0.15, iv: 0.21 },
    { symbol: 'QQQ', code: 'QQQ270130P00615000', expiry: '2027-01-30', dte: 30, strike: 615, time: '15:55:00', timestamp: '2026-12-31T15:55:00-05:00', bid: 2.5, ask: 2.6, delta: -0.12, iv: 0.215 },
    // QQQM 30D CSP candidate
    { symbol: 'QQQM', code: 'QQQM270130P00255000', expiry: '2027-01-30', dte: 30, strike: 255, time: '15:55:00', timestamp: '2026-12-31T15:55:00-05:00', bid: 1.4, ask: 1.48, delta: -0.18, iv: 0.22 },
  ],
}

// 1. Carry-adjusted probability increases monotonically with positive drift (r - q).
const pZero = carryOdds(720, 685, 684.5, 30, 0.19, 0)
const pPos = carryOdds(720, 685, 684.5, 30, 0.19, 0.032)
assert.ok(pZero && pPos && pPos.profitPct > pZero.profitPct && pPos.fullPct > pZero.fullPct)

// 2. Regime evaluation detects favorable drawdown + CSPX T+2 dip-DCA banner.
const regime = evaluateRegime(
  {
    boxxPrice: 112.5,
    boxxAnnualYieldPct: 4.5,
    symbols: {
      SPY: { iv: 19.2, ivRank: 45, drawdown20dPct: -5.2, drawdown60dPct: -5.2 },
      QQQ: { iv: 12.5, ivRank: 15, drawdown20dPct: -0.5, drawdown60dPct: -0.5 },
    },
  },
  baseSnapshot,
  DEFAULT_ACCOUNT,
)
assert.equal(regime.overallTone, 'favorable')
assert.match(regime.indices[0].dcaHint, /CSPX/)
assert.equal(regime.indices[1].tone, 'hibernation')

// 3. $26k BOXX pool blocks naked SPY/QQQ and locks QQQM CSP (>85% = $22.1k), recommends SPY/QQQ spreads.
const smallRec = recommendCandidates(baseSnapshot, DEFAULT_ACCOUNT, 4.5, 112.5)
assert.equal(smallRec.qqqmCandidates.length, 0)
assert.match(smallRec.qqqmLockedReason, /85%/)
assert.ok(smallRec.spreads.some((s) => s.symbol === 'SPY' && s.xspRefStrike === 68.5))
assert.ok(smallRec.spreads.some((s) => s.symbol === 'QQQ'))
assert.ok(smallRec.spreads.every((s) => s.totalMaxLoss <= smallRec.maxSpreadBudget))
assert.ok(smallRec.spreads.every((s) => s.accountBoostAnnualPct > 0))
// Ensure SPYM is never pushed as assignment recommendation (CSPX purity).
assert.ok(smallRec.qqqmCandidates.every((c) => c.quote.symbol === 'QQQM'))

// 4. $36k BOXX pool unlocks QQQM 1x CSP and computes BOXX share sale + daily margin drag.
const largerAccount = { ...DEFAULT_ACCOUNT, boxxValue: 35000, cashValue: 1000 }
const largeRec = recommendCandidates(baseSnapshot, largerAccount, 4.5, 112.5)
assert.equal(largeRec.qqqmLockedReason, null)
assert.equal(largeRec.qqqmCandidates.length, 1)
assert.ok(largeRec.qqqmCandidates[0].needSellBoxxShares > 0)
assert.ok(largeRec.qqqmCandidates[0].dailyMarginDragUsd > 0)

// 5. Open position tracking triggers DTE<=5 pin-risk danger and take-profit alert.
const spreadDte5 = evaluateOpenPosition(
  {
    id: 'test-dte5',
    symbol: 'SPY',
    kind: 'spread',
    shortCode: 'SPY270130P00685000',
    longCode: 'SPY270130P00680000',
    shortStrike: 685,
    longStrike: 680,
    expiry: '2027-01-04',
    lots: 1,
    entryDate: '2026-12-10',
    entryNetCredit: 50,
    feePerLeg: 0.65,
    tpTargetPct: 50,
  },
  baseSnapshot,
  4.5,
  '2026-12-31',
)
assert.equal(spreadDte5.level, 'danger')
assert.match(spreadDte5.badge, /防指派红线/)

const tpSnap = {
  ...baseSnapshot,
  puts: [
    { ...baseSnapshot.puts[0], bid: 0.25, ask: 0.3 },
    { ...baseSnapshot.puts[1], bid: 0.15, ask: 0.2 },
  ],
}
const tpPos = evaluateOpenPosition(
  {
    id: 'test-tp',
    symbol: 'SPY',
    kind: 'spread',
    shortCode: 'SPY270130P00685000',
    longCode: 'SPY270130P00680000',
    shortStrike: 685,
    longStrike: 680,
    expiry: '2027-01-30',
    lots: 1,
    entryDate: '2026-12-20',
    entryNetCredit: 55,
    feePerLeg: 0.65,
    tpTargetPct: 50,
  },
  tpSnap,
  4.5,
  '2026-12-31',
)
assert.equal(tpPos.level, 'take_profit')

// 6. Early assignment risk warning when short put is ITM with minimal extrinsic value.
const itmSnap = {
  ...baseSnapshot,
  prices: { ...baseSnapshot.prices, QQQM: 245 },
  puts: [{ ...baseSnapshot.puts[5], bid: 10.0, ask: 10.05 }],
}
const itmEval = evaluateOpenPosition(
  {
    id: 'test-itm',
    symbol: 'QQQM',
    kind: 'csp',
    shortCode: 'QQQM270130P00255000',
    shortStrike: 255,
    expiry: '2027-01-30',
    lots: 1,
    entryDate: '2026-12-20',
    entryNetCredit: 140,
    feePerLeg: 0.65,
    tpTargetPct: 50,
  },
  itmSnap,
  4.5,
  '2026-12-31',
)
assert.equal(itmEval.earlyAssignRisk, true)
assert.equal(itmEval.level, 'danger')

// 7. Backtest gate skips calm days and stays in BOXX.
const synthDays = Array.from({ length: 12 }, (_, i) => {
  const date = `2026-12-${String(i + 1).padStart(2, '0')}`
  return {
    date,
    spot: 600,
    dd20: -0.5,
    iv: 12,
    picks: {
      '30/20': {
        expiry: '2027-01-10',
        strike: 570,
        delta: -0.18,
        bid: 2.0,
        asks: Array(12).fill(0.8),
        wings: { 5: { strike: 565, ask: 1.4, bids: Array(12).fill(0.5) } },
      },
    },
  }
})
const synthPrices = Object.fromEntries(synthDays.map((d, i) => [d.date, { BOXX: 100 + i * 0.02 }]))
const gatedBt = simulateBoxxBacktest(synthDays, synthPrices, { key: '30/20', width: 5, initial: 26000, feePerLeg: 0.65, gated: true })
assert.equal(gatedBt.rounds, 0)
assert.ok(gatedBt.skippedByGate > 0)
assert.ok(gatedBt.pnl > 0)

console.log('boxx.test.mjs: all 7 assertions passed')
