import { and, eq, asc } from 'drizzle-orm'
import { db } from '../db/connection.js'
import { sql } from 'drizzle-orm'
import { adEntities, adTouchpoints, adAttributionCredits } from '../db/schema.js'

/**
 * Ad performance rollup: CAC + ROAS per campaign/adset/ad over a date window, joining
 * synced spend (ad_daily_stats) with attributed credits (ad_attribution_credits × orders).
 *
 *   ROAS = attributed credited revenue / spend
 *   CAC  = spend / attributed conversions (Σ credit weight, by order date in-window)
 *
 * Money in minor units internally; the response exposes major-unit figures for display.
 * "Attributed conversions" are weighted (fractional) credits; a true new-customer CAC
 * would filter to first orders — noted as a refinement.
 */

export type AdLevel = 'campaign' | 'adset' | 'ad'

export type AdPerfRow = {
  externalId: string
  name: string | null
  spend: number            // major units
  impressions: number
  clicks: number
  revenue: number          // major units (attributed, credited)
  conversions: number      // Σ weight
  orders: number           // distinct attributed orders
  cac: number | null       // major units per conversion
  roas: number | null
}

const CREDIT_COL: Record<AdLevel, string> = {
  campaign: 'campaign_external_id',
  adset: 'adset_external_id',
  ad: 'ad_external_id',
}

export async function getAdPerformance(
  projectId: string,
  opts: { since: string; until: string; level?: AdLevel; model?: string },
): Promise<{ rows: AdPerfRow[]; totals: Omit<AdPerfRow, 'externalId' | 'name'> }> {
  const level: AdLevel = opts.level ?? 'campaign'
  const model = opts.model ?? 'time_decay'
  const col = CREDIT_COL[level]
  const { since, until } = opts

  // Spend + delivery metrics per entity (minor units).
  const spend = await db.execute(sql`
    SELECT external_id,
           COALESCE(SUM(spend),0)::bigint       AS spend,
           COALESCE(SUM(impressions),0)::bigint AS impressions,
           COALESCE(SUM(clicks),0)::bigint      AS clicks
    FROM ad_daily_stats
    WHERE project_id = ${projectId} AND level = ${level}
      AND stat_date >= ${since}::date AND stat_date <= ${until}::date
    GROUP BY external_id
  `)

  // Attributed credits per entity, counted by ORDER date in the same window.
  const credits = await db.execute(sql`
    SELECT c.${sql.raw(col)}            AS external_id,
           COALESCE(SUM(c.credited_revenue),0)::bigint AS revenue,
           COALESCE(SUM(c.weight),0)::float            AS conversions,
           COUNT(DISTINCT c.order_id)::int             AS orders
    FROM ad_attribution_credits c
    JOIN orders o ON o.id = c.order_id
    WHERE c.project_id = ${projectId} AND c.model = ${model}
      AND c.${sql.raw(col)} IS NOT NULL
      AND o.created_at >= ${since}::date
      AND o.created_at <  (${until}::date + INTERVAL '1 day')
    GROUP BY c.${sql.raw(col)}
  `)

  const names = await db
    .select({ externalId: adEntities.externalId, name: adEntities.name })
    .from(adEntities)
    .where(and(eq(adEntities.projectId, projectId), eq(adEntities.level, level)))
  const nameOf = new Map(names.map(n => [n.externalId, n.name]))

  type Agg = { spend: number; impressions: number; clicks: number; revenue: number; conversions: number; orders: number }
  const byId = new Map<string, Agg>()
  const get = (id: string): Agg => {
    let a = byId.get(id)
    if (!a) { a = { spend: 0, impressions: 0, clicks: 0, revenue: 0, conversions: 0, orders: 0 }; byId.set(id, a) }
    return a
  }
  for (const r of spend.rows as Array<Record<string, unknown>>) {
    const a = get(String(r.external_id))
    a.spend = Number(r.spend); a.impressions = Number(r.impressions); a.clicks = Number(r.clicks)
  }
  for (const r of credits.rows as Array<Record<string, unknown>>) {
    const a = get(String(r.external_id))
    a.revenue = Number(r.revenue); a.conversions = Number(r.conversions); a.orders = Number(r.orders)
  }

  const rows: AdPerfRow[] = [...byId.entries()].map(([externalId, a]) => ({
    externalId,
    name: nameOf.get(externalId) ?? null,
    spend: a.spend / 100,
    impressions: a.impressions,
    clicks: a.clicks,
    revenue: a.revenue / 100,
    conversions: Number(a.conversions.toFixed(4)),
    orders: a.orders,
    cac: a.conversions > 0 ? Number((a.spend / 100 / a.conversions).toFixed(2)) : null,
    roas: a.spend > 0 ? Number((a.revenue / a.spend).toFixed(2)) : null,
  })).sort((x, y) => y.spend - x.spend)

  const t = rows.reduce((acc, r) => ({
    spend: acc.spend + r.spend, impressions: acc.impressions + r.impressions, clicks: acc.clicks + r.clicks,
    revenue: acc.revenue + r.revenue, conversions: acc.conversions + r.conversions, orders: acc.orders + r.orders,
  }), { spend: 0, impressions: 0, clicks: 0, revenue: 0, conversions: 0, orders: 0 })

  return {
    rows,
    totals: {
      ...t,
      conversions: Number(t.conversions.toFixed(4)),
      cac: t.conversions > 0 ? Number((t.spend / t.conversions).toFixed(2)) : null,
      roas: t.spend > 0 ? Number((t.revenue / t.spend).toFixed(2)) : null,
    },
  }
}

export type JourneyTouch = {
  id: string
  occurredAt: string
  platform: string
  clickIdType: string | null
  campaignExternalId: string | null
  campaignName: string | null
  utmSource: string | null
  utmMedium: string | null
  utmCampaign: string | null
  landingUrl: string | null
  creditedRevenue: number     // major units (attributed, time_decay, summed across this customer's orders)
}

export type CustomerJourney = {
  summary: {
    totalTouches: number
    paidTouches: number
    platforms: string[]
    firstTouchAt: string | null
    lastTouchAt: string | null
    attributedRevenue: number // major units, time_decay
  }
  touchpoints: JourneyTouch[]
}

/**
 * Reconstruct one customer's ad journey: every touchpoint stitched to them, in order,
 * enriched with the synced campaign name and the revenue each touch earned under the
 * default time-decay model (summed across all of the customer's attributed orders).
 */
export async function getCustomerJourney(projectId: string, customerId: string): Promise<CustomerJourney> {
  const tps = await db
    .select({
      id: adTouchpoints.id,
      occurredAt: adTouchpoints.occurredAt,
      platform: adTouchpoints.platform,
      clickIdType: adTouchpoints.clickIdType,
      campaignExternalId: adTouchpoints.campaignExternalId,
      utmSource: adTouchpoints.utmSource,
      utmMedium: adTouchpoints.utmMedium,
      utmCampaign: adTouchpoints.utmCampaign,
      landingUrl: adTouchpoints.landingUrl,
    })
    .from(adTouchpoints)
    .where(and(eq(adTouchpoints.projectId, projectId), eq(adTouchpoints.customerId, customerId)))
    .orderBy(asc(adTouchpoints.occurredAt))

  // Credited revenue per touchpoint (time_decay), summed across the customer's orders.
  const credits = await db
    .select({ touchpointId: adAttributionCredits.touchpointId, creditedRevenue: adAttributionCredits.creditedRevenue })
    .from(adAttributionCredits)
    .where(and(eq(adAttributionCredits.projectId, projectId), eq(adAttributionCredits.model, 'time_decay')))
  const revByTp = new Map<string, number>()
  for (const c of credits) revByTp.set(c.touchpointId, (revByTp.get(c.touchpointId) ?? 0) + Number(c.creditedRevenue))

  // Campaign names (campaign level) for this project.
  const names = await db
    .select({ externalId: adEntities.externalId, name: adEntities.name })
    .from(adEntities)
    .where(and(eq(adEntities.projectId, projectId), eq(adEntities.level, 'campaign')))
  const nameOf = new Map(names.map(n => [n.externalId, n.name]))

  const touchpoints: JourneyTouch[] = tps.map(t => ({
    id: t.id,
    occurredAt: new Date(t.occurredAt).toISOString(),
    platform: t.platform,
    clickIdType: t.clickIdType,
    campaignExternalId: t.campaignExternalId,
    campaignName: t.campaignExternalId ? (nameOf.get(t.campaignExternalId) ?? null) : null,
    utmSource: t.utmSource,
    utmMedium: t.utmMedium,
    utmCampaign: t.utmCampaign,
    landingUrl: t.landingUrl,
    creditedRevenue: (revByTp.get(t.id) ?? 0) / 100,
  }))

  const platforms = [...new Set(touchpoints.map(t => t.platform))]
  const paidTouches = touchpoints.filter(t => t.platform === 'meta' || t.platform === 'google').length
  const attributedRevenue = touchpoints.reduce((s, t) => s + t.creditedRevenue, 0)

  return {
    summary: {
      totalTouches: touchpoints.length,
      paidTouches,
      platforms,
      firstTouchAt: touchpoints[0]?.occurredAt ?? null,
      lastTouchAt: touchpoints[touchpoints.length - 1]?.occurredAt ?? null,
      attributedRevenue: Number(attributedRevenue.toFixed(2)),
    },
    touchpoints,
  }
}
