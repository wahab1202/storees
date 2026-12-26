import { and, eq, gte, lte } from 'drizzle-orm'
import { db } from '../db/connection.js'
import { orders, adTouchpoints, adAttributionCredits } from '../db/schema.js'
import { computeCredits, type AttributionModel } from './adAttributionEngine.js'

const DAY_MS = 86_400_000
const DEFAULT_MODEL: AttributionModel = 'time_decay'
const DEFAULT_LOOKBACK_DAYS = 30
const DEFAULT_HALF_LIFE_DAYS = 7

/**
 * Credit an order's ad touchpoints and persist the result. Loads the customer's
 * touchpoints inside the lookback window, runs the model (default time_decay / 7-day
 * half-life / 30-day lookback), and upserts ad_attribution_credits (idempotent on the
 * order+touchpoint+model unique index). orders.total is major units (decimal) → ×100
 * for minor-unit credited revenue.
 */
export async function runOrderAttribution(
  projectId: string,
  orderId: string,
  opts: { model?: AttributionModel; lookbackDays?: number; halfLifeDays?: number } = {},
): Promise<{ ok: boolean; credits: number; reason?: string; model?: AttributionModel }> {
  const model = opts.model ?? DEFAULT_MODEL
  const lookbackDays = opts.lookbackDays ?? DEFAULT_LOOKBACK_DAYS
  const halfLifeDays = opts.halfLifeDays ?? DEFAULT_HALF_LIFE_DAYS

  const [order] = await db
    .select({ customerId: orders.customerId, total: orders.total, createdAt: orders.createdAt })
    .from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.projectId, projectId)))
    .limit(1)
  if (!order) return { ok: false, credits: 0, reason: 'order_not_found' }

  const orderAt = new Date(order.createdAt)
  const windowStart = new Date(orderAt.getTime() - lookbackDays * DAY_MS)

  const tps = await db
    .select({
      id: adTouchpoints.id,
      occurredAt: adTouchpoints.occurredAt,
      campaignExternalId: adTouchpoints.campaignExternalId,
      adsetExternalId: adTouchpoints.adsetExternalId,
      adExternalId: adTouchpoints.adExternalId,
    })
    .from(adTouchpoints)
    .where(and(
      eq(adTouchpoints.projectId, projectId),
      eq(adTouchpoints.customerId, order.customerId),
      lte(adTouchpoints.occurredAt, orderAt),
      gte(adTouchpoints.occurredAt, windowStart),
    ))

  const credits = computeCredits({
    touchpoints: tps.map(t => ({ ...t, occurredAt: new Date(t.occurredAt) })),
    orderAt,
    orderRevenueMinor: Math.round(Number(order.total) * 100),
    model,
    lookbackDays,
    halfLifeDays,
  })
  if (credits.length === 0) return { ok: true, credits: 0, model }

  await db.insert(adAttributionCredits).values(credits.map(c => ({
    projectId,
    orderId,
    touchpointId: c.touchpointId,
    model,
    weight: String(c.weight),
    creditedRevenue: c.creditedRevenue,
    campaignExternalId: c.campaignExternalId,
    adsetExternalId: c.adsetExternalId,
    adExternalId: c.adExternalId,
  }))).onConflictDoNothing({
    target: [adAttributionCredits.orderId, adAttributionCredits.touchpointId, adAttributionCredits.model],
  })

  return { ok: true, credits: credits.length, model }
}
