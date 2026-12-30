import assert from 'node:assert/strict'
import { marketState, staleQuote } from '../src/features/options/market.ts'

const status = { mode: 'static', active: false, sessions: [
  ['2026-12-24T09:30:00-05:00','2026-12-24T13:00:00-05:00'],
  ['2026-12-28T09:30:00-05:00','2026-12-28T16:00:00-05:00'],
  ['2026-12-29T09:30:00-05:00','2026-12-29T16:00:00-05:00'],
  ['2026-12-30T09:30:00-05:00','2026-12-30T16:00:00-05:00'],
], archiveSlots: {'2026-12-29':['15:30']}, collectionDay:'2026-12-29', collectionSlots:['15:35'] }
const at = t => marketState(status, Date.parse(t))
assert.equal(at('2026-12-25T15:00Z').active, false)
assert.equal(at('2026-12-24T18:00Z').active, false)
assert.match(at('2026-12-24T17:59Z').summary, /0\/42/)
assert.equal(at('2026-12-29T22:29:59+08:00').active, false)
assert.equal(at('2026-12-29T22:30:00+08:00').active, true)
assert.match(at('2026-12-29T20:59Z').summary, /1\/78.*1\/13 \(8%\)/)
status.active = true
assert.equal(at('2026-12-29T21:00Z').active, false)
assert.equal(at('2027-01-03T14:30Z').active, null)
const now = Date.parse('2026-12-29T14:30Z')
const fresh = new Date(now).toISOString()
assert.equal(staleQuote(true, now, fresh, ['2026-12-28T21:00Z']), true)
assert.equal(staleQuote(true, now, fresh, [fresh]), false)
assert.equal(staleQuote(false, now, fresh, ['2026-12-28T21:00Z']), false)
