import { Router } from 'express'
import { and, eq, desc } from 'drizzle-orm'
import { db } from '../db/connection.js'
import { adAttributionCredits } from '../db/schema.js'
import { requireProjectId } from '../middleware/projectId.js'
import { requireRole } from '../middleware/agentScope.js'
import type { AuthenticatedRequest } from '../middleware/requireAuth.js'
import { runOrderAttribution } from '../services/adAttributionService.js'
import type { AttributionModel } from '../services/adAttributionEngine.js'

const router = Router()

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
