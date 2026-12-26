import { describe, it, expect } from 'vitest'
import { computeCredits, type EngineTouchpoint } from './adAttributionEngine.js'

const at = (daysAgoFromOrder: number): Date => new Date(Date.UTC(2026, 0, 31) - daysAgoFromOrder * 86_400_000)
const ORDER_AT = new Date(Date.UTC(2026, 0, 31))
const tps: EngineTouchpoint[] = [
  { id: 't1', occurredAt: at(20), campaignExternalId: 'c1' },
  { id: 't2', occurredAt: at(10), campaignExternalId: 'c2' },
  { id: 't3', occurredAt: at(1), campaignExternalId: 'c3' },
]

describe('computeCredits', () => {
  it('first_touch credits only the earliest', () => {
    const c = computeCredits({ touchpoints: tps, orderAt: ORDER_AT, orderRevenueMinor: 10000, model: 'first_touch' })
    expect(c.find(x => x.touchpointId === 't1')?.weight).toBe(1)
    expect(c.find(x => x.touchpointId === 't3')?.weight).toBe(0)
    expect(c.find(x => x.touchpointId === 't1')?.creditedRevenue).toBe(10000)
  })

  it('last_touch credits only the most recent', () => {
    const c = computeCredits({ touchpoints: tps, orderAt: ORDER_AT, orderRevenueMinor: 10000, model: 'last_touch' })
    expect(c.find(x => x.touchpointId === 't3')?.weight).toBe(1)
    expect(c.find(x => x.touchpointId === 't3')?.creditedRevenue).toBe(10000)
  })

  it('linear splits evenly', () => {
    const c = computeCredits({ touchpoints: tps, orderAt: ORDER_AT, orderRevenueMinor: 9000, model: 'linear' })
    for (const x of c) { expect(x.weight).toBeCloseTo(1 / 3); expect(x.creditedRevenue).toBe(3000) }
  })

  it('time_decay weights recent touchpoints more; weights sum to 1', () => {
    const c = computeCredits({ touchpoints: tps, orderAt: ORDER_AT, orderRevenueMinor: 10000, model: 'time_decay', halfLifeDays: 7 })
    const w = Object.fromEntries(c.map(x => [x.touchpointId, x.weight]))
    expect(w.t3).toBeGreaterThan(w.t2)
    expect(w.t2).toBeGreaterThan(w.t1)
    expect(c.reduce((s, x) => s + x.weight, 0)).toBeCloseTo(1, 5)
  })

  it('position_based gives 40/40 to ends, 20 split in the middle', () => {
    const c = computeCredits({ touchpoints: tps, orderAt: ORDER_AT, orderRevenueMinor: 10000, model: 'position_based' })
    const w = Object.fromEntries(c.map(x => [x.touchpointId, x.weight]))
    expect(w.t1).toBeCloseTo(0.4); expect(w.t3).toBeCloseTo(0.4); expect(w.t2).toBeCloseTo(0.2)
  })

  it('excludes touchpoints outside the lookback window', () => {
    const old: EngineTouchpoint = { id: 'old', occurredAt: at(45) }
    const c = computeCredits({ touchpoints: [old, ...tps], orderAt: ORDER_AT, orderRevenueMinor: 10000, model: 'linear', lookbackDays: 30 })
    expect(c.find(x => x.touchpointId === 'old')).toBeUndefined()
    expect(c).toHaveLength(3)
  })

  it('no touchpoints in window → no credits', () => {
    expect(computeCredits({ touchpoints: [], orderAt: ORDER_AT, orderRevenueMinor: 10000 })).toEqual([])
  })

  it('single touchpoint gets full credit', () => {
    const c = computeCredits({ touchpoints: [tps[0]], orderAt: ORDER_AT, orderRevenueMinor: 5000, model: 'time_decay' })
    expect(c).toHaveLength(1)
    expect(c[0].weight).toBe(1)
    expect(c[0].creditedRevenue).toBe(5000)
  })
})
