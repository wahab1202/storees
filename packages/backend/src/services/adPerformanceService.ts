import { and, eq, asc, inArray } from 'drizzle-orm'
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
  cac: number | null       // major units per conversion (blended: all orders)
  roas: number | null
  newConversions: number   // Σ weight on orders that are the customer's FIRST
  newOrders: number        // distinct attributed orders that are a first order
  newCustomerCac: number | null // spend / new-customer conversions — true acquisition cost
}

const CREDIT_COL: Record<AdLevel, string> = {
  campaign: 'campaign_external_id',
  adset: 'adset_external_id',
  ad: 'ad_external_id',
}

// Same columns on ad_touchpoints (for the segment cost join).
const TOUCH_COL: Record<AdLevel, string> = {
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

  // Attributed credits per entity, counted by ORDER date in the same window. `is_first`
  // flags an order as the customer's very first (no earlier order) → true new-customer
  // acquisition; new_conversions/new_orders split those out so CAC can be reported as
  // cost-per-NEW-customer, not just cost-per-order (which counts repeat buyers too).
  const credits = await db.execute(sql`
    WITH order_first AS (
      SELECT o.id,
             NOT EXISTS (
               SELECT 1 FROM orders o2
               WHERE o2.customer_id = o.customer_id
                 AND o2.project_id = o.project_id
                 AND o2.created_at < o.created_at
             ) AS is_first
      FROM orders o
      WHERE o.project_id = ${projectId}
        AND o.customer_id IS NOT NULL
        AND o.created_at >= ${since}::date
        AND o.created_at <  (${until}::date + INTERVAL '1 day')
    )
    SELECT c.${sql.raw(col)}            AS external_id,
           COALESCE(SUM(c.credited_revenue),0)::bigint AS revenue,
           COALESCE(SUM(c.weight),0)::float            AS conversions,
           COUNT(DISTINCT c.order_id)::int             AS orders,
           COALESCE(SUM(CASE WHEN f.is_first THEN c.weight ELSE 0 END),0)::float        AS new_conversions,
           COUNT(DISTINCT CASE WHEN f.is_first THEN c.order_id END)::int                AS new_orders
    FROM ad_attribution_credits c
    JOIN order_first f ON f.id = c.order_id
    WHERE c.project_id = ${projectId} AND c.model = ${model}
      AND c.${sql.raw(col)} IS NOT NULL
    GROUP BY c.${sql.raw(col)}
  `)

  const names = await db
    .select({ externalId: adEntities.externalId, name: adEntities.name })
    .from(adEntities)
    .where(and(eq(adEntities.projectId, projectId), eq(adEntities.level, level)))
  const nameOf = new Map(names.map(n => [n.externalId, n.name]))

  type Agg = { spend: number; impressions: number; clicks: number; revenue: number; conversions: number; orders: number; newConversions: number; newOrders: number }
  const byId = new Map<string, Agg>()
  const get = (id: string): Agg => {
    let a = byId.get(id)
    if (!a) { a = { spend: 0, impressions: 0, clicks: 0, revenue: 0, conversions: 0, orders: 0, newConversions: 0, newOrders: 0 }; byId.set(id, a) }
    return a
  }
  for (const r of spend.rows as Array<Record<string, unknown>>) {
    const a = get(String(r.external_id))
    a.spend = Number(r.spend); a.impressions = Number(r.impressions); a.clicks = Number(r.clicks)
  }
  for (const r of credits.rows as Array<Record<string, unknown>>) {
    const a = get(String(r.external_id))
    a.revenue = Number(r.revenue); a.conversions = Number(r.conversions); a.orders = Number(r.orders)
    a.newConversions = Number(r.new_conversions); a.newOrders = Number(r.new_orders)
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
    newConversions: Number(a.newConversions.toFixed(4)),
    newOrders: a.newOrders,
    newCustomerCac: a.newConversions > 0 ? Number((a.spend / 100 / a.newConversions).toFixed(2)) : null,
  })).sort((x, y) => y.spend - x.spend)

  const t = rows.reduce((acc, r) => ({
    spend: acc.spend + r.spend, impressions: acc.impressions + r.impressions, clicks: acc.clicks + r.clicks,
    revenue: acc.revenue + r.revenue, conversions: acc.conversions + r.conversions, orders: acc.orders + r.orders,
    newConversions: acc.newConversions + r.newConversions, newOrders: acc.newOrders + r.newOrders,
  }), { spend: 0, impressions: 0, clicks: 0, revenue: 0, conversions: 0, orders: 0, newConversions: 0, newOrders: 0 })

  return {
    rows,
    totals: {
      ...t,
      conversions: Number(t.conversions.toFixed(4)),
      cac: t.conversions > 0 ? Number((t.spend / t.conversions).toFixed(2)) : null,
      roas: t.spend > 0 ? Number((t.revenue / t.spend).toFixed(2)) : null,
      newConversions: Number(t.newConversions.toFixed(4)),
      newCustomerCac: t.newConversions > 0 ? Number((t.spend / t.newConversions).toFixed(2)) : null,
    },
  }
}

/**
 * Average cost-per-click per entity (minor units), from synced daily stats. Used to
 * estimate the ad spend a customer "consumed": their clicks × the campaign's avg CPC.
 * Keyed by external_id at campaign and ad level (only entities with clicks > 0).
 */
async function loadAvgCpc(projectId: string): Promise<{ campaign: Map<string, number>; ad: Map<string, number> }> {
  const rows = await db.execute(sql`
    SELECT level, external_id,
           COALESCE(SUM(spend),0)::bigint  AS spend,
           COALESCE(SUM(clicks),0)::bigint AS clicks
    FROM ad_daily_stats
    WHERE project_id = ${projectId} AND level IN ('campaign','ad')
    GROUP BY level, external_id
  `)
  const campaign = new Map<string, number>()
  const ad = new Map<string, number>()
  for (const r of rows.rows as Array<Record<string, unknown>>) {
    const clicks = Number(r.clicks)
    if (clicks <= 0) continue
    const cpc = Number(r.spend) / clicks // minor units per click
    ;(String(r.level) === 'ad' ? ad : campaign).set(String(r.external_id), cpc)
  }
  return { campaign, ad }
}

/** Cost (minor units) to attribute to one touchpoint: its campaign's avg CPC, else ad's. */
function touchCost(
  t: { campaignExternalId: string | null; adExternalId: string | null },
  cpc: { campaign: Map<string, number>; ad: Map<string, number> },
): number {
  if (t.campaignExternalId && cpc.campaign.has(t.campaignExternalId)) return cpc.campaign.get(t.campaignExternalId)!
  if (t.adExternalId && cpc.ad.has(t.adExternalId)) return cpc.ad.get(t.adExternalId)!
  return 0
}

export type SpendOverviewDay = {
  date: string
  metaSpend: number
  googleSpend: number
  spend: number
  revenue: number
}

export type SpendOverview = {
  byDay: SpendOverviewDay[]
  totals: {
    spend: number
    metaSpend: number
    googleSpend: number
    impressions: number
    clicks: number
    revenue: number
    roas: number | null
  }
}

/**
 * Account-wide ad spend report over a window: daily spend split by platform (campaign
 * level, to avoid double-counting the ad level) with attributed revenue overlaid, plus
 * totals + blended ROAS. All money in major units for display.
 */
export async function getSpendOverview(projectId: string, opts: { since: string; until: string }): Promise<SpendOverview> {
  const { since, until } = opts

  const spend = await db.execute(sql`
    SELECT s.stat_date::text                         AS date,
           c.platform                                AS platform,
           COALESCE(SUM(s.spend),0)::bigint          AS spend,
           COALESCE(SUM(s.impressions),0)::bigint    AS impressions,
           COALESCE(SUM(s.clicks),0)::bigint         AS clicks
    FROM ad_daily_stats s
    JOIN ad_connections c ON c.id = s.connection_id
    WHERE s.project_id = ${projectId} AND s.level = 'campaign'
      AND s.stat_date >= ${since}::date AND s.stat_date <= ${until}::date
    GROUP BY s.stat_date, c.platform
  `)

  const revenue = await db.execute(sql`
    SELECT o.created_at::date::text                       AS date,
           COALESCE(SUM(c.credited_revenue),0)::bigint    AS revenue
    FROM ad_attribution_credits c
    JOIN orders o ON o.id = c.order_id
    WHERE c.project_id = ${projectId} AND c.model = 'time_decay'
      AND o.created_at >= ${since}::date
      AND o.created_at <  (${until}::date + INTERVAL '1 day')
    GROUP BY o.created_at::date
  `)

  const byDay = new Map<string, SpendOverviewDay>()
  const day = (d: string): SpendOverviewDay => {
    let x = byDay.get(d)
    if (!x) { x = { date: d, metaSpend: 0, googleSpend: 0, spend: 0, revenue: 0 }; byDay.set(d, x) }
    return x
  }
  let metaMinor = 0, googleMinor = 0, imprTot = 0, clicksTot = 0
  for (const r of spend.rows as Array<Record<string, unknown>>) {
    const d = day(String(r.date))
    const minor = Number(r.spend)
    if (String(r.platform) === 'google') { d.googleSpend += minor / 100; googleMinor += minor }
    else { d.metaSpend += minor / 100; metaMinor += minor }
    d.spend += minor / 100
    imprTot += Number(r.impressions); clicksTot += Number(r.clicks)
  }
  let revMinor = 0
  for (const r of revenue.rows as Array<Record<string, unknown>>) {
    day(String(r.date)).revenue += Number(r.revenue) / 100
    revMinor += Number(r.revenue)
  }

  const rows = [...byDay.values()]
    .map(d => ({ ...d, metaSpend: round2(d.metaSpend), googleSpend: round2(d.googleSpend), spend: round2(d.spend), revenue: round2(d.revenue) }))
    .sort((a, b) => a.date.localeCompare(b.date))

  const spendMajor = (metaMinor + googleMinor) / 100
  const revMajor = revMinor / 100
  return {
    byDay: rows,
    totals: {
      spend: round2(spendMajor),
      metaSpend: round2(metaMinor / 100),
      googleSpend: round2(googleMinor / 100),
      impressions: imprTot,
      clicks: clicksTot,
      revenue: round2(revMajor),
      roas: spendMajor > 0 ? Number((revMajor / spendMajor).toFixed(2)) : null,
    },
  }
}

function round2(n: number): number { return Number(n.toFixed(2)) }

export type CustomerAdCost = { touches: number; estAdCost: number; platforms: string[] }

/**
 * Estimated lifetime ad spend "consumed" by each given customer: Σ over their
 * touchpoints of the campaign's average CPC (major units). A best-effort estimate —
 * it attributes each ad click the campaign's blended cost-per-click.
 */
export async function getCustomerAdCosts(projectId: string, customerIds: string[]): Promise<Record<string, CustomerAdCost>> {
  const out: Record<string, CustomerAdCost> = {}
  if (customerIds.length === 0) return out

  const cpc = await loadAvgCpc(projectId)
  const tps = await db
    .select({
      customerId: adTouchpoints.customerId,
      platform: adTouchpoints.platform,
      campaignExternalId: adTouchpoints.campaignExternalId,
      adExternalId: adTouchpoints.adExternalId,
    })
    .from(adTouchpoints)
    .where(and(eq(adTouchpoints.projectId, projectId), inArray(adTouchpoints.customerId, customerIds)))

  const acc = new Map<string, { touches: number; costMinor: number; platforms: Set<string> }>()
  for (const t of tps) {
    if (!t.customerId) continue
    let a = acc.get(t.customerId)
    if (!a) { a = { touches: 0, costMinor: 0, platforms: new Set() }; acc.set(t.customerId, a) }
    a.touches++
    a.costMinor += touchCost(t, cpc)
    a.platforms.add(t.platform)
  }
  for (const id of customerIds) {
    const a = acc.get(id)
    out[id] = a
      ? { touches: a.touches, estAdCost: round2(a.costMinor / 100), platforms: [...a.platforms] }
      : { touches: 0, estAdCost: 0, platforms: [] }
  }
  return out
}

export type SegmentAdRow = {
  externalId: string
  name: string | null
  revenue: number       // major, attributed (time_decay) for this segment's customers
  conversions: number   // Σ weight
  orders: number
  estCost: number       // major, segment customers' clicks on this entity × avg CPC
  cac: number | null
  roas: number | null
}

export type SegmentAdPerformance = {
  segmentId: string
  level: AdLevel
  rows: SegmentAdRow[]
  totals: { revenue: number; conversions: number; orders: number; estCost: number; cac: number | null; roas: number | null }
}

/**
 * Which ads drive revenue for ONE segment. Attributed revenue/conversions come from the
 * segment members' orders; est cost is segment-attributable (their clicks × campaign avg
 * CPC), so ROAS/CAC are meaningful at the segment level (unlike raw account spend, which
 * can't be split by segment).
 */
export async function getSegmentAdPerformance(
  projectId: string,
  segmentId: string,
  opts: { level?: AdLevel } = {},
): Promise<SegmentAdPerformance> {
  const level = opts.level ?? 'campaign'
  const col = CREDIT_COL[level]
  const tcol = TOUCH_COL[level]

  const credits = await db.execute(sql`
    SELECT c.${sql.raw(col)}                           AS external_id,
           COALESCE(SUM(c.credited_revenue),0)::bigint AS revenue,
           COALESCE(SUM(c.weight),0)::float            AS conversions,
           COUNT(DISTINCT c.order_id)::int             AS orders
    FROM ad_attribution_credits c
    JOIN orders o ON o.id = c.order_id
    JOIN customer_segments cs ON cs.customer_id = o.customer_id AND cs.segment_id = ${segmentId}
    WHERE c.project_id = ${projectId} AND c.model = 'time_decay' AND c.${sql.raw(col)} IS NOT NULL
    GROUP BY c.${sql.raw(col)}
  `)

  // Clicks per entity by this segment's members (for est cost).
  const clicks = await db.execute(sql`
    SELECT t.${sql.raw(tcol)}       AS external_id,
           COUNT(*)::int            AS clicks
    FROM ad_touchpoints t
    JOIN customer_segments cs ON cs.customer_id = t.customer_id AND cs.segment_id = ${segmentId}
    WHERE t.project_id = ${projectId} AND t.${sql.raw(tcol)} IS NOT NULL
    GROUP BY t.${sql.raw(tcol)}
  `)

  const cpc = await loadAvgCpc(projectId)
  const cpcMap = level === 'ad' ? cpc.ad : cpc.campaign

  const names = await db
    .select({ externalId: adEntities.externalId, name: adEntities.name })
    .from(adEntities)
    .where(and(eq(adEntities.projectId, projectId), eq(adEntities.level, level)))
  const nameOf = new Map(names.map(n => [n.externalId, n.name]))

  type Agg = { revenue: number; conversions: number; orders: number; costMinor: number }
  const byId = new Map<string, Agg>()
  const get = (id: string): Agg => {
    let a = byId.get(id)
    if (!a) { a = { revenue: 0, conversions: 0, orders: 0, costMinor: 0 }; byId.set(id, a) }
    return a
  }
  for (const r of credits.rows as Array<Record<string, unknown>>) {
    const a = get(String(r.external_id))
    a.revenue = Number(r.revenue); a.conversions = Number(r.conversions); a.orders = Number(r.orders)
  }
  for (const r of clicks.rows as Array<Record<string, unknown>>) {
    const id = String(r.external_id)
    get(id).costMinor = Number(r.clicks) * (cpcMap.get(id) ?? 0)
  }

  const rows: SegmentAdRow[] = [...byId.entries()].map(([externalId, a]) => {
    const revenue = a.revenue / 100
    const estCost = a.costMinor / 100
    return {
      externalId,
      name: nameOf.get(externalId) ?? null,
      revenue: round2(revenue),
      conversions: Number(a.conversions.toFixed(4)),
      orders: a.orders,
      estCost: round2(estCost),
      cac: a.conversions > 0 ? round2(estCost / a.conversions) : null,
      roas: estCost > 0 ? round2(revenue / estCost) : null,
    }
  }).sort((x, y) => y.revenue - x.revenue)

  const t = rows.reduce((acc, r) => ({
    revenue: acc.revenue + r.revenue, conversions: acc.conversions + r.conversions,
    orders: acc.orders + r.orders, estCost: acc.estCost + r.estCost,
  }), { revenue: 0, conversions: 0, orders: 0, estCost: 0 })

  return {
    segmentId, level, rows,
    totals: {
      revenue: round2(t.revenue), conversions: Number(t.conversions.toFixed(4)), orders: t.orders, estCost: round2(t.estCost),
      cac: t.conversions > 0 ? round2(t.estCost / t.conversions) : null,
      roas: t.estCost > 0 ? round2(t.revenue / t.estCost) : null,
    },
  }
}

export type SegmentLeader = {
  segmentId: string
  topExternalId: string | null
  topName: string | null
  revenue: number       // the top entity's attributed revenue for this segment
  orders: number
  segmentRevenue: number // segment's total attributed revenue (all entities)
}

/**
 * "Which ad performs best for which segment" at a glance: the top entity by attributed
 * revenue for each segment that has any attributed ad revenue.
 */
export async function getSegmentAdLeaders(projectId: string, opts: { level?: AdLevel } = {}): Promise<SegmentLeader[]> {
  const level = opts.level ?? 'campaign'
  const col = CREDIT_COL[level]

  const rows = await db.execute(sql`
    SELECT cs.segment_id                               AS segment_id,
           c.${sql.raw(col)}                           AS external_id,
           COALESCE(SUM(c.credited_revenue),0)::bigint AS revenue,
           COUNT(DISTINCT c.order_id)::int             AS orders
    FROM ad_attribution_credits c
    JOIN orders o ON o.id = c.order_id
    JOIN customer_segments cs ON cs.customer_id = o.customer_id
    WHERE c.project_id = ${projectId} AND c.model = 'time_decay' AND c.${sql.raw(col)} IS NOT NULL
    GROUP BY cs.segment_id, c.${sql.raw(col)}
  `)

  const names = await db
    .select({ externalId: adEntities.externalId, name: adEntities.name })
    .from(adEntities)
    .where(and(eq(adEntities.projectId, projectId), eq(adEntities.level, level)))
  const nameOf = new Map(names.map(n => [n.externalId, n.name]))

  type Acc = { total: number; top: { id: string; rev: number; orders: number } | null }
  const bySeg = new Map<string, Acc>()
  for (const r of rows.rows as Array<Record<string, unknown>>) {
    const seg = String(r.segment_id)
    const id = String(r.external_id)
    const rev = Number(r.revenue)
    const orders = Number(r.orders)
    let a = bySeg.get(seg)
    if (!a) { a = { total: 0, top: null }; bySeg.set(seg, a) }
    a.total += rev
    if (!a.top || rev > a.top.rev) a.top = { id, rev, orders }
  }

  return [...bySeg.entries()].map(([segmentId, a]) => ({
    segmentId,
    topExternalId: a.top?.id ?? null,
    topName: a.top ? (nameOf.get(a.top.id) ?? null) : null,
    revenue: round2((a.top?.rev ?? 0) / 100),
    orders: a.top?.orders ?? 0,
    segmentRevenue: round2(a.total / 100),
  })).sort((x, y) => y.segmentRevenue - x.segmentRevenue)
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
    estAdCost: number         // major units, estimated via campaign avg CPC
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
      adExternalId: adTouchpoints.adExternalId,
      utmSource: adTouchpoints.utmSource,
      utmMedium: adTouchpoints.utmMedium,
      utmCampaign: adTouchpoints.utmCampaign,
      landingUrl: adTouchpoints.landingUrl,
    })
    .from(adTouchpoints)
    .where(and(eq(adTouchpoints.projectId, projectId), eq(adTouchpoints.customerId, customerId)))
    .orderBy(asc(adTouchpoints.occurredAt))

  const cpc = await loadAvgCpc(projectId)
  const estAdCostMinor = tps.reduce((s, t) => s + touchCost(t, cpc), 0)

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
      estAdCost: round2(estAdCostMinor / 100),
    },
    touchpoints,
  }
}
