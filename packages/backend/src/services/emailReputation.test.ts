import { describe, it, expect } from 'vitest'
import { warmupCapForAgeDays, evaluateReputation } from './emailReputationService.js'

describe('warmupCapForAgeDays', () => {
  it('no verified domain (null age) → unlimited', () => {
    expect(warmupCapForAgeDays(null)).toBe(-1)
  })
  it('day 0 starts the ramp low', () => {
    expect(warmupCapForAgeDays(0)).toBe(100)
  })
  it('ramps up by domain age', () => {
    expect(warmupCapForAgeDays(2)).toBe(500)
    expect(warmupCapForAgeDays(13)).toBe(200000) // last ramp step
  })
  it('beyond the ramp → unlimited (warm)', () => {
    expect(warmupCapForAgeDays(14)).toBe(-1)
    expect(warmupCapForAgeDays(365)).toBe(-1)
  })
})

describe('evaluateReputation', () => {
  it('small sample is always healthy (below the min-sample guard)', () => {
    const r = evaluateReputation(100, 50, 50) // tiny sample, high rates
    expect(r.healthy).toBe(true)
  })
  it('complaint rate over 0.3% trips the breaker', () => {
    const r = evaluateReputation(1000, 4, 0) // 0.4%
    expect(r.healthy).toBe(false)
    expect(r.reason).toBe('high_complaint_rate')
  })
  it('complaint rate at/under 0.3% stays healthy', () => {
    expect(evaluateReputation(1000, 3, 0).healthy).toBe(true) // exactly 0.3% (not > threshold)
    expect(evaluateReputation(1000, 2, 0).healthy).toBe(true) // 0.2%
  })
  it('hard-bounce rate over 5% trips the breaker', () => {
    const r = evaluateReputation(1000, 0, 60) // 6%
    expect(r.healthy).toBe(false)
    expect(r.reason).toBe('high_bounce_rate')
  })
  it('bounce rate at/under 5% stays healthy', () => {
    expect(evaluateReputation(1000, 0, 50).healthy).toBe(true) // exactly 5%
    expect(evaluateReputation(1000, 0, 40).healthy).toBe(true) // 4%
  })
  it('complaint reason takes priority when both exceed', () => {
    expect(evaluateReputation(1000, 10, 100).reason).toBe('high_complaint_rate')
  })
  it('reports the computed rates and sample', () => {
    const r = evaluateReputation(1000, 5, 20)
    expect(r.sample).toBe(1000)
    expect(r.complaintRate).toBeCloseTo(0.005)
    expect(r.bounceRate).toBeCloseTo(0.02)
  })
})
