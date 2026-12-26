/**
 * Pure multi-touch attribution. No I/O — unit-tested. Given a customer's ad
 * touchpoints and an order, credit each touchpoint under a model. Weights sum to 1
 * (within rounding); credited revenue is apportioned by weight.
 *
 * Defaults (locked with Wahab): time_decay, 7-day half-life, 30-day click lookback.
 */

export type AttributionModel = 'first_touch' | 'last_touch' | 'linear' | 'time_decay' | 'position_based'

export type EngineTouchpoint = {
  id: string
  occurredAt: Date
  campaignExternalId?: string | null
  adsetExternalId?: string | null
  adExternalId?: string | null
}

export type Credit = {
  touchpointId: string
  weight: number
  creditedRevenue: number // minor units
  campaignExternalId: string | null
  adsetExternalId: string | null
  adExternalId: string | null
}

export type ComputeInput = {
  touchpoints: EngineTouchpoint[]
  orderAt: Date
  orderRevenueMinor: number
  model?: AttributionModel
  lookbackDays?: number
  halfLifeDays?: number
}

const DAY_MS = 86_400_000

function rawWeights(tps: EngineTouchpoint[], model: AttributionModel, orderAt: Date, halfLifeDays: number): number[] {
  const n = tps.length
  switch (model) {
    case 'first_touch':
      return tps.map((_, i) => (i === 0 ? 1 : 0))
    case 'last_touch':
      return tps.map((_, i) => (i === n - 1 ? 1 : 0))
    case 'linear':
      return tps.map(() => 1)
    case 'position_based': {
      if (n === 1) return [1]
      if (n === 2) return [0.5, 0.5]
      const mid = 0.2 / (n - 2)
      return tps.map((_, i) => (i === 0 || i === n - 1 ? 0.4 : mid))
    }
    case 'time_decay':
    default:
      return tps.map(t => Math.pow(2, -((orderAt.getTime() - t.occurredAt.getTime()) / DAY_MS) / halfLifeDays))
  }
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6
}

export function computeCredits(input: ComputeInput): Credit[] {
  const model = input.model ?? 'time_decay'
  const lookbackDays = input.lookbackDays ?? 30
  const halfLifeDays = input.halfLifeDays ?? 7
  const windowStart = input.orderAt.getTime() - lookbackDays * DAY_MS

  const tps = input.touchpoints
    .filter(t => t.occurredAt.getTime() <= input.orderAt.getTime() && t.occurredAt.getTime() >= windowStart)
    .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime())
  if (tps.length === 0) return []

  const weights = rawWeights(tps, model, input.orderAt, halfLifeDays)
  const sum = weights.reduce((s, w) => s + w, 0) || 1
  const normalized = weights.map(w => w / sum)

  return tps.map((t, i) => ({
    touchpointId: t.id,
    weight: round6(normalized[i]),
    creditedRevenue: Math.round(normalized[i] * input.orderRevenueMinor),
    campaignExternalId: t.campaignExternalId ?? null,
    adsetExternalId: t.adsetExternalId ?? null,
    adExternalId: t.adExternalId ?? null,
  }))
}
