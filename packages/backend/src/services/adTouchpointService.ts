import { and, eq, sql } from 'drizzle-orm'
import { db } from '../db/connection.js'
import { adTouchpoints } from '../db/schema.js'
import { parseTouchpoint, type TouchpointInput } from './adTouchpointParse.js'

export type RecordTouchpointInput = TouchpointInput & {
  sessionId?: string | null
  deviceId?: string | null
  customerId?: string | null
  landingUrl?: string | null
  pageUrl?: string | null
  referrerUrl?: string | null
}

/**
 * Record an ad landing as a touchpoint (anonymous-first). Only PAID visits are stored
 * (a click id or a paid UTM) so we don't write a row per pageview. Deduped on
 * (project, session, click id) so one ad click yields one touchpoint even if the SDK
 * fires on several pages. Returns the new touchpoint id, or null when skipped.
 */
export async function recordTouchpoint(projectId: string, input: RecordTouchpointInput): Promise<string | null> {
  const parsed = parseTouchpoint({ ...input, url: input.url ?? input.landingUrl })
  if (!parsed.isPaid) return null // not an ad-sourced visit — ignore

  // One touchpoint per (session, click id). No click id (paid UTM only) → allow,
  // but dedupe identical UTM landings within the same session.
  if (input.sessionId) {
    const dupePredicate = parsed.clickId
      ? and(eq(adTouchpoints.projectId, projectId), eq(adTouchpoints.sessionId, input.sessionId), eq(adTouchpoints.clickId, parsed.clickId))
      : and(
          eq(adTouchpoints.projectId, projectId),
          eq(adTouchpoints.sessionId, input.sessionId),
          sql`${adTouchpoints.clickId} IS NULL`,
          eq(adTouchpoints.utmCampaign, parsed.utmCampaign ?? ''),
        )
    const [existing] = await db.select({ id: adTouchpoints.id }).from(adTouchpoints).where(dupePredicate).limit(1)
    if (existing) return existing.id
  }

  const [row] = await db.insert(adTouchpoints).values({
    projectId,
    sessionId: input.sessionId ?? null,
    deviceId: input.deviceId ?? null,
    customerId: input.customerId ?? null,
    platform: parsed.platform,
    clickIdType: parsed.clickIdType,
    clickId: parsed.clickId,
    fbc: parsed.fbc,
    fbp: parsed.fbp,
    gclid: parsed.gclid,
    gbraid: parsed.gbraid,
    wbraid: parsed.wbraid,
    utmSource: parsed.utmSource,
    utmMedium: parsed.utmMedium,
    utmCampaign: parsed.utmCampaign,
    utmContent: parsed.utmContent,
    utmTerm: parsed.utmTerm,
    utmId: parsed.utmId,
    landingUrl: input.landingUrl ?? input.url ?? null,
    pageUrl: input.pageUrl ?? null,
    referrerUrl: input.referrerUrl ?? null,
  }).returning({ id: adTouchpoints.id })

  return row?.id ?? null
}
