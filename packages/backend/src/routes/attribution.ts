import { Router } from 'express'
import { and, eq, desc } from 'drizzle-orm'
import { db } from '../db/connection.js'
import { adAttributionCredits, adConnections } from '../db/schema.js'
import { requireProjectId } from '../middleware/projectId.js'
import { requireRole } from '../middleware/agentScope.js'
import type { AuthenticatedRequest } from '../middleware/requireAuth.js'
import { runOrderAttribution } from '../services/adAttributionService.js'
import type { AttributionModel } from '../services/adAttributionEngine.js'
import { connectMetaAdAccount, syncMetaConnection } from '../services/metaAdSyncService.js'
import { connectGoogleAdsAccount, syncGoogleConnection } from '../services/googleAdsSyncService.js'
import { getAdPerformance, getCustomerJourney, getSpendOverview, getCustomerAdCosts, getSegmentAdPerformance, getSegmentAdLeaders, type AdLevel } from '../services/adPerformanceService.js'

const router = Router()

const AD_LEVELS = new Set<AdLevel>(['campaign', 'adset', 'ad'])

// POST /api/attribution/connections/meta — connect a Meta ad account (admin).
router.post('/connections/meta', requireRole('admin'), requireProjectId, async (req: AuthenticatedRequest, res) => {
  try {
    const { externalAccountId, accessToken } = (req.body ?? {}) as { externalAccountId?: string; accessToken?: string }
    const result = await connectMetaAdAccount(req.projectId!, { externalAccountId: String(externalAccountId ?? ''), accessToken: String(accessToken ?? '') })
    if (!result.ok) return res.status(400).json({ success: false, error: result.error })
    res.json({ success: true, data: result })
  } catch (err) {
    console.error('[attribution/connect-meta] error:', err)
    res.status(500).json({ success: false, error: 'Failed to connect Meta ad account' })
  }
})

// POST /api/attribution/connections/google — connect a Google Ads account (admin).
router.post('/connections/google', requireRole('admin'), requireProjectId, async (req: AuthenticatedRequest, res) => {
  try {
    const { externalAccountId, refreshToken, loginCustomerId } = (req.body ?? {}) as { externalAccountId?: string; refreshToken?: string; loginCustomerId?: string }
    const result = await connectGoogleAdsAccount(req.projectId!, {
      externalAccountId: String(externalAccountId ?? ''),
      refreshToken: String(refreshToken ?? ''),
      loginCustomerId: loginCustomerId ? String(loginCustomerId) : undefined,
    })
    if (!result.ok) return res.status(400).json({ success: false, error: result.error })
    res.json({ success: true, data: result })
  } catch (err) {
    console.error('[attribution/connect-google] error:', err)
    res.status(500).json({ success: false, error: 'Failed to connect Google Ads account' })
  }
})

// POST /api/attribution/connections/:id/sync — pull entities + daily stats (admin).
// Dispatches to the right platform syncer based on the connection.
router.post('/connections/:id/sync', requireRole('admin'), requireProjectId, async (req: AuthenticatedRequest, res) => {
  try {
    const days = Number((req.body ?? {}).days) || undefined
    const [conn] = await db.select({ platform: adConnections.platform })
      .from(adConnections)
      .where(and(eq(adConnections.id, req.params.id as string), eq(adConnections.projectId, req.projectId!)))
      .limit(1)
    if (!conn) return res.status(404).json({ success: false, error: 'connection_not_found' })

    const result = conn.platform === 'google'
      ? await syncGoogleConnection(req.projectId!, req.params.id as string, { days })
      : await syncMetaConnection(req.projectId!, req.params.id as string, { days })
    if (!result.ok) return res.status(404).json({ success: false, error: result.reason ?? 'Sync failed' })
    res.json({ success: true, data: result })
  } catch (err) {
    console.error('[attribution/sync] error:', err)
    res.status(500).json({ success: false, error: (err as Error).message || 'Failed to sync ad account' })
  }
})

// GET /api/attribution/connections — list connected ad accounts.
router.get('/connections', requireProjectId, async (req: AuthenticatedRequest, res) => {
  try {
    const rows = await db.select({
      id: adConnections.id, platform: adConnections.platform, externalAccountId: adConnections.externalAccountId,
      currency: adConnections.currency, status: adConnections.status, lastSyncedAt: adConnections.lastSyncedAt,
    }).from(adConnections).where(eq(adConnections.projectId, req.projectId!))
    res.json({ success: true, data: rows })
  } catch (err) {
    console.error('[attribution/connections] error:', err)
    res.status(500).json({ success: false, error: 'Failed to load connections' })
  }
})

// GET /api/attribution/performance?since=&until=&level=campaign — CAC + ROAS rollup.
router.get('/performance', requireProjectId, async (req: AuthenticatedRequest, res) => {
  try {
    const since = String(req.query.since ?? '').trim()
    const until = String(req.query.until ?? '').trim()
    if (!/^\d{4}-\d{2}-\d{2}$/.test(since) || !/^\d{4}-\d{2}-\d{2}$/.test(until)) {
      return res.status(400).json({ success: false, error: 'since and until are required as YYYY-MM-DD' })
    }
    const levelRaw = String(req.query.level ?? 'campaign') as AdLevel
    const level = AD_LEVELS.has(levelRaw) ? levelRaw : 'campaign'
    const data = await getAdPerformance(req.projectId!, { since, until, level })
    res.json({ success: true, data })
  } catch (err) {
    console.error('[attribution/performance] error:', err)
    res.status(500).json({ success: false, error: 'Failed to load ad performance' })
  }
})

// GET /api/attribution/overview?since=&until= — account-wide daily spend + attributed revenue.
router.get('/overview', requireProjectId, async (req: AuthenticatedRequest, res) => {
  try {
    const since = String(req.query.since ?? '').trim()
    const until = String(req.query.until ?? '').trim()
    if (!/^\d{4}-\d{2}-\d{2}$/.test(since) || !/^\d{4}-\d{2}-\d{2}$/.test(until)) {
      return res.status(400).json({ success: false, error: 'since and until are required as YYYY-MM-DD' })
    }
    const data = await getSpendOverview(req.projectId!, { since, until })
    res.json({ success: true, data })
  } catch (err) {
    console.error('[attribution/overview] error:', err)
    res.status(500).json({ success: false, error: 'Failed to load spend overview' })
  }
})

// GET /api/attribution/segment-leaders?level= — top ad per segment by attributed revenue.
router.get('/segment-leaders', requireProjectId, async (req: AuthenticatedRequest, res) => {
  try {
    const levelRaw = String(req.query.level ?? 'campaign') as AdLevel
    const level = AD_LEVELS.has(levelRaw) ? levelRaw : 'campaign'
    const data = await getSegmentAdLeaders(req.projectId!, { level })
    res.json({ success: true, data })
  } catch (err) {
    console.error('[attribution/segment-leaders] error:', err)
    res.status(500).json({ success: false, error: 'Failed to load segment leaders' })
  }
})

// GET /api/attribution/segments/:segmentId/performance?level= — ads driving one segment.
router.get('/segments/:segmentId/performance', requireProjectId, async (req: AuthenticatedRequest, res) => {
  try {
    const levelRaw = String(req.query.level ?? 'campaign') as AdLevel
    const level = AD_LEVELS.has(levelRaw) ? levelRaw : 'campaign'
    const data = await getSegmentAdPerformance(req.projectId!, req.params.segmentId as string, { level })
    res.json({ success: true, data })
  } catch (err) {
    console.error('[attribution/segment-performance] error:', err)
    res.status(500).json({ success: false, error: 'Failed to load segment ad performance' })
  }
})

// POST /api/attribution/customer-costs — estimated lifetime ad cost per customer (batch).
// Body: { customerIds: string[] }. Used to enrich the customer list.
router.post('/customer-costs', requireProjectId, async (req: AuthenticatedRequest, res) => {
  try {
    const ids = (req.body ?? {}).customerIds
    const customerIds = Array.isArray(ids) ? ids.filter((x: unknown): x is string => typeof x === 'string').slice(0, 500) : []
    const data = await getCustomerAdCosts(req.projectId!, customerIds)
    res.json({ success: true, data })
  } catch (err) {
    console.error('[attribution/customer-costs] error:', err)
    res.status(500).json({ success: false, error: 'Failed to load customer ad costs' })
  }
})

// GET /api/attribution/customers/:customerId/journey — the customer's ad journey timeline.
router.get('/customers/:customerId/journey', requireProjectId, async (req: AuthenticatedRequest, res) => {
  try {
    const data = await getCustomerJourney(req.projectId!, req.params.customerId as string)
    res.json({ success: true, data })
  } catch (err) {
    console.error('[attribution/journey] error:', err)
    res.status(500).json({ success: false, error: 'Failed to load customer ad journey' })
  }
})

// POST /api/attribution/orders/:orderId/run — credit an order's ad touchpoints.
// Admin-only. Body: { model? } (defaults to time_decay). Manual trigger for now;
// auto-run on order creation is the next step (wire into the order pipeline).
router.post('/orders/:orderId/run', requireRole('admin'), requireProjectId, async (req: AuthenticatedRequest, res) => {
  try {
    const orderId = req.params.orderId as string
    const model = (req.body ?? {}).model as AttributionModel | undefined
    const result = await runOrderAttribution(req.projectId!, orderId, model ? { model } : {})
    if (!result.ok) return res.status(404).json({ success: false, error: result.reason ?? 'Attribution failed' })
    res.json({ success: true, data: result })
  } catch (err) {
    console.error('[attribution/run] error:', err)
    res.status(500).json({ success: false, error: 'Failed to run attribution' })
  }
})

// GET /api/attribution/orders/:orderId — the credits recorded for an order.
router.get('/orders/:orderId', requireProjectId, async (req: AuthenticatedRequest, res) => {
  try {
    const orderId = req.params.orderId as string
    const rows = await db
      .select()
      .from(adAttributionCredits)
      .where(and(eq(adAttributionCredits.projectId, req.projectId!), eq(adAttributionCredits.orderId, orderId)))
      .orderBy(desc(adAttributionCredits.weight))
    res.json({ success: true, data: rows })
  } catch (err) {
    console.error('[attribution/get] error:', err)
    res.status(500).json({ success: false, error: 'Failed to load attribution credits' })
  }
})

export default router
