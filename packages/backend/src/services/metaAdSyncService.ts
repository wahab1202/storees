import { and, eq } from 'drizzle-orm'
import { db } from '../db/connection.js'
import { adConnections, adEntities, adDailyStats } from '../db/schema.js'
import { encrypt, decrypt } from './encryption.js'

/**
 * Meta (Facebook/Instagram) ad sync. Connects an ad account (system-user token),
 * syncs the campaign/adset/ad hierarchy into ad_entities, and pulls daily spend +
 * metrics into ad_daily_stats (Insights, level=campaign AND level=ad, time_increment=1).
 *
 * Built to the documented Graph shapes; the exact Insights field list is best-effort
 * (parse strings, tolerate missing). Spend arrives in the account's MAJOR currency
 * units (e.g. "5339.5") → stored ×100 as minor units. Verify against a real account.
 */

const GRAPH = `https://graph.facebook.com/${process.env.META_GRAPH_VERSION ?? 'v23.0'}`

type GraphList = { data?: Record<string, unknown>[]; paging?: { next?: string }; error?: { message?: string } }

async function graphGet(pathOrUrl: string, token: string, params?: Record<string, string>): Promise<GraphList> {
  let url: string
  if (pathOrUrl.startsWith('http')) {
    url = pathOrUrl // a paging.next URL (already carries token + cursor)
  } else {
    const u = new URL(`${GRAPH}/${pathOrUrl}`)
    for (const [k, v] of Object.entries(params ?? {})) u.searchParams.set(k, v)
    u.searchParams.set('access_token', token)
    url = u.toString()
  }
  const resp = await fetch(url)
  const data = await resp.json() as GraphList
  if (!resp.ok || data.error) throw new Error(data.error?.message ?? `Meta Graph error (HTTP ${resp.status})`)
  return data
}

async function graphGetAll(path: string, token: string, params: Record<string, string>): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = []
  let page = await graphGet(path, token, { ...params, limit: '200' })
  out.push(...(page.data ?? []))
  let next = page.paging?.next
  let guard = 0
  while (next && guard++ < 50) {
    page = await graphGet(next, token)
    out.push(...(page.data ?? []))
    next = page.paging?.next
  }
  return out
}

function normAct(id: string): string {
  const s = id.trim()
  return s.startsWith('act_') ? s : `act_${s}`
}

/** Validate the token against the ad account and upsert the connection (token encrypted). */
export async function connectMetaAdAccount(
  projectId: string,
  input: { externalAccountId: string; accessToken: string },
): Promise<{ ok: true; connectionId: string; name: string } | { ok: false; error: string }> {
  const act = normAct(String(input.externalAccountId ?? ''))
  const token = String(input.accessToken ?? '').trim()
  if (!act || act === 'act_' || !token) return { ok: false, error: 'externalAccountId and accessToken are required' }

  let info: { name?: string; currency?: string; timezone_name?: string }
  try {
    const u = new URL(`${GRAPH}/${act}`)
    u.searchParams.set('fields', 'name,currency,timezone_name')
    u.searchParams.set('access_token', token)
    const resp = await fetch(u.toString())
    info = await resp.json() as typeof info & { error?: { message?: string } }
    if (!resp.ok || (info as { error?: unknown }).error) {
      return { ok: false, error: (info as { error?: { message?: string } }).error?.message ?? `Meta rejected the credentials (HTTP ${resp.status})` }
    }
  } catch (err) {
    return { ok: false, error: `Could not reach Meta: ${(err as Error).message}` }
  }

  const [row] = await db.insert(adConnections).values({
    projectId, platform: 'meta', externalAccountId: act,
    currency: info.currency ?? null, timezone: info.timezone_name ?? null,
    credentialsEncrypted: encrypt(token), status: 'active',
  }).onConflictDoUpdate({
    target: [adConnections.projectId, adConnections.platform, adConnections.externalAccountId],
    set: { currency: info.currency ?? null, timezone: info.timezone_name ?? null, credentialsEncrypted: encrypt(token), status: 'active', updatedAt: new Date() },
  }).returning({ id: adConnections.id })

  return { ok: true, connectionId: row.id, name: info.name ?? act }
}

function ymd(d: Date): string { return d.toISOString().slice(0, 10) }

/** Sync entities + daily stats for a connection. Returns counts. */
export async function syncMetaConnection(
  projectId: string,
  connectionId: string,
  opts: { days?: number } = {},
): Promise<{ ok: boolean; entities: number; statRows: number; reason?: string }> {
  const [conn] = await db.select({
    externalAccountId: adConnections.externalAccountId,
    credentialsEncrypted: adConnections.credentialsEncrypted,
    currency: adConnections.currency,
  }).from(adConnections).where(and(eq(adConnections.id, connectionId), eq(adConnections.projectId, projectId))).limit(1)
  if (!conn) return { ok: false, entities: 0, statRows: 0, reason: 'connection_not_found' }

  const token = decrypt(conn.credentialsEncrypted ?? '')
  const act = conn.externalAccountId
  const days = opts.days ?? 28

  // 1. Hierarchy → ad_entities.
  const [campaigns, adsets, ads] = await Promise.all([
    graphGetAll(`${act}/campaigns`, token, { fields: 'id,name,status,objective' }),
    graphGetAll(`${act}/adsets`, token, { fields: 'id,name,status,campaign_id' }),
    graphGetAll(`${act}/ads`, token, { fields: 'id,name,status,adset_id' }),
  ])

  const entityRows: typeof adEntities.$inferInsert[] = [
    ...campaigns.map(c => ({ projectId, connectionId, platform: 'meta', level: 'campaign', externalId: String(c.id), name: (c.name as string) ?? null, status: (c.status as string) ?? null, objective: (c.objective as string) ?? null })),
    ...adsets.map(a => ({ projectId, connectionId, platform: 'meta', level: 'adset', externalId: String(a.id), parentExternalId: (a.campaign_id as string) ?? null, name: (a.name as string) ?? null, status: (a.status as string) ?? null })),
    ...ads.map(a => ({ projectId, connectionId, platform: 'meta', level: 'ad', externalId: String(a.id), parentExternalId: (a.adset_id as string) ?? null, name: (a.name as string) ?? null, status: (a.status as string) ?? null })),
  ]
  for (const e of entityRows) {
    await db.insert(adEntities).values(e).onConflictDoUpdate({
      target: [adEntities.connectionId, adEntities.level, adEntities.externalId],
      set: { parentExternalId: e.parentExternalId ?? null, name: e.name ?? null, status: e.status ?? null, objective: e.objective ?? null, updatedAt: new Date() },
    })
  }

  // 2. Daily insights at campaign + ad level → ad_daily_stats.
  const until = ymd(new Date())
  const since = ymd(new Date(Date.now() - days * 86_400_000))
  const timeRange = JSON.stringify({ since, until })
  const fields = 'spend,impressions,clicks,inline_link_clicks,ctr,cpc,cpm,reach,campaign_id,ad_id'

  let statRows = 0
  for (const level of ['campaign', 'ad'] as const) {
    const rows = await graphGetAll(`${act}/insights`, token, { level, time_increment: '1', time_range: timeRange, fields })
    for (const r of rows) {
      const externalId = level === 'campaign' ? String(r.campaign_id ?? '') : String(r.ad_id ?? '')
      const statDate = String(r.date_start ?? '')
      if (!externalId || !statDate) continue
      await db.insert(adDailyStats).values({
        projectId, connectionId, level, externalId, statDate,
        currency: conn.currency ?? null,
        spend: Math.round(Number(r.spend ?? 0) * 100),
        impressions: Math.round(Number(r.impressions ?? 0)),
        clicks: Math.round(Number(r.clicks ?? 0)),
        inlineLinkClicks: Math.round(Number(r.inline_link_clicks ?? 0)),
        reach: r.reach != null ? Math.round(Number(r.reach)) : null,
        ctr: r.ctr != null ? String(r.ctr) : null,
        cpc: r.cpc != null ? String(r.cpc) : null,
        cpm: r.cpm != null ? String(r.cpm) : null,
      }).onConflictDoUpdate({
        target: [adDailyStats.connectionId, adDailyStats.level, adDailyStats.externalId, adDailyStats.statDate, adDailyStats.attributionSetting],
        set: {
          spend: Math.round(Number(r.spend ?? 0) * 100),
          impressions: Math.round(Number(r.impressions ?? 0)),
          clicks: Math.round(Number(r.clicks ?? 0)),
          inlineLinkClicks: Math.round(Number(r.inline_link_clicks ?? 0)),
          reach: r.reach != null ? Math.round(Number(r.reach)) : null,
          ctr: r.ctr != null ? String(r.ctr) : null,
          cpc: r.cpc != null ? String(r.cpc) : null,
          cpm: r.cpm != null ? String(r.cpm) : null,
          pulledAt: new Date(),
        },
      })
      statRows++
    }
  }

  await db.update(adConnections).set({ lastSyncedAt: new Date(), status: 'active', updatedAt: new Date() }).where(eq(adConnections.id, connectionId))
  return { ok: true, entities: entityRows.length, statRows }
}
