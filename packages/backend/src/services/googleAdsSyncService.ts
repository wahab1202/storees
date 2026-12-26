import { and, eq } from 'drizzle-orm'
import { db } from '../db/connection.js'
import { adConnections, adEntities, adDailyStats } from '../db/schema.js'
import { encrypt, decrypt } from './encryption.js'

/**
 * Google Ads sync — the Google counterpart of metaAdSyncService. Connects a customer
 * account (OAuth refresh token), syncs the campaign / ad-group / ad hierarchy into
 * ad_entities, and pulls daily spend + metrics into ad_daily_stats (campaign AND ad
 * level, segmented by date).
 *
 * Google specifics vs Meta:
 *  - Auth is a per-connection OAuth refresh token exchanged for a short-lived access
 *    token at request time, PLUS platform-level OAuth client + developer token (env).
 *  - Reporting is GAQL via POST .../googleAds:searchStream (returns ALL rows, no paging).
 *  - Money is metrics.cost_micros: int64 returned AS A STRING, micros of the account
 *    currency → minor units (cents/paise) = cost_micros / 10_000.
 *  - int64 fields (ids, impressions, clicks) also come back as strings.
 *
 * Built to the documented REST shapes (v26); field names in responses are camelCase.
 * Best-effort — verify against a real account. Level mapping: campaign→'campaign',
 * ad_group→'adset', ad_group_ad→'ad' (matches ad_daily_stats / attribution join keys).
 *
 * Required env (platform-level, shared across tenants):
 *   GOOGLE_ADS_CLIENT_ID, GOOGLE_ADS_CLIENT_SECRET, GOOGLE_ADS_DEVELOPER_TOKEN
 *   GOOGLE_ADS_API_VERSION (optional, default 'v26' — bump as Google retires versions)
 */

const API_VERSION = process.env.GOOGLE_ADS_API_VERSION ?? 'v26'
const ADS_BASE = `https://googleads.googleapis.com/${API_VERSION}`
const TOKEN_URL = 'https://oauth2.googleapis.com/token'

type GoogleRow = Record<string, Record<string, unknown>>

/** Customer ids must be digits only (strip dashes a user might paste). */
function normCustomerId(id: string): string {
  return String(id ?? '').replace(/[^0-9]/g, '')
}

function requireEnv(): { ok: true; clientId: string; clientSecret: string; devToken: string } | { ok: false; error: string } {
  const clientId = process.env.GOOGLE_ADS_CLIENT_ID
  const clientSecret = process.env.GOOGLE_ADS_CLIENT_SECRET
  const devToken = process.env.GOOGLE_ADS_DEVELOPER_TOKEN
  if (!clientId || !clientSecret || !devToken) {
    return { ok: false, error: 'Google Ads is not configured on the server (GOOGLE_ADS_CLIENT_ID / _SECRET / _DEVELOPER_TOKEN)' }
  }
  return { ok: true, clientId, clientSecret, devToken }
}

/** Exchange a refresh token for a short-lived access token. */
async function getAccessToken(refreshToken: string, clientId: string, clientSecret: string): Promise<string> {
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  })
  const resp = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  })
  const data = await resp.json() as { access_token?: string; error?: string; error_description?: string }
  if (!resp.ok || !data.access_token) {
    throw new Error(data.error_description ?? data.error ?? `OAuth token exchange failed (HTTP ${resp.status})`)
  }
  return data.access_token
}

/** Run a GAQL query via searchStream and return every result row (flattened across batches). */
async function searchStream(
  customerId: string,
  query: string,
  ctx: { accessToken: string; devToken: string; loginCustomerId?: string | null },
): Promise<GoogleRow[]> {
  const resp = await fetch(`${ADS_BASE}/customers/${customerId}/googleAds:searchStream`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ctx.accessToken}`,
      'developer-token': ctx.devToken,
      ...(ctx.loginCustomerId ? { 'login-customer-id': ctx.loginCustomerId } : {}),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query }),
  })
  const payload = await resp.json() as unknown
  if (!resp.ok) {
    // Error body is an object (or an array whose first element carries it).
    const errObj = Array.isArray(payload) ? payload[0] : payload
    const message = (errObj as { error?: { message?: string } })?.error?.message
    throw new Error(message ?? `Google Ads API error (HTTP ${resp.status})`)
  }
  // searchStream returns an array of batches: [{ results: [...] }, ...].
  const batches = (Array.isArray(payload) ? payload : [payload]) as Array<{ results?: GoogleRow[] }>
  const out: GoogleRow[] = []
  for (const b of batches) out.push(...(b.results ?? []))
  return out
}

/**
 * Validate the credentials against the customer account and upsert the connection
 * (refresh token encrypted). loginCustomerId is the MCC id when the account is managed.
 */
export async function connectGoogleAdsAccount(
  projectId: string,
  input: { externalAccountId: string; refreshToken: string; loginCustomerId?: string },
): Promise<{ ok: true; connectionId: string; name: string } | { ok: false; error: string }> {
  const env = requireEnv()
  if (!env.ok) return env

  const customerId = normCustomerId(input.externalAccountId)
  const refreshToken = String(input.refreshToken ?? '').trim()
  const loginCustomerId = input.loginCustomerId ? normCustomerId(input.loginCustomerId) : null
  if (!customerId || !refreshToken) return { ok: false, error: 'externalAccountId (customer ID) and refreshToken are required' }

  let name = customerId
  let currency: string | null = null
  let timezone: string | null = null
  try {
    const accessToken = await getAccessToken(refreshToken, env.clientId, env.clientSecret)
    const rows = await searchStream(
      customerId,
      'SELECT customer.id, customer.descriptive_name, customer.currency_code, customer.time_zone FROM customer LIMIT 1',
      { accessToken, devToken: env.devToken, loginCustomerId },
    )
    const c = rows[0]?.customer as { descriptiveName?: string; currencyCode?: string; timeZone?: string } | undefined
    if (c) {
      name = c.descriptiveName ?? customerId
      currency = c.currencyCode ?? null
      timezone = c.timeZone ?? null
    }
  } catch (err) {
    return { ok: false, error: `Google rejected the credentials: ${(err as Error).message}` }
  }

  const [row] = await db.insert(adConnections).values({
    projectId, platform: 'google', externalAccountId: customerId,
    loginCustomerId, currency, timezone,
    credentialsEncrypted: encrypt(refreshToken), status: 'active',
  }).onConflictDoUpdate({
    target: [adConnections.projectId, adConnections.platform, adConnections.externalAccountId],
    set: { loginCustomerId, currency, timezone, credentialsEncrypted: encrypt(refreshToken), status: 'active', updatedAt: new Date() },
  }).returning({ id: adConnections.id })

  return { ok: true, connectionId: row.id, name }
}

function ymd(d: Date): string { return d.toISOString().slice(0, 10) }
function microsToMinor(micros: unknown): number { return Math.round(Number(micros ?? 0) / 10_000) }

/** Sync entities + daily stats for a Google connection. Returns counts. */
export async function syncGoogleConnection(
  projectId: string,
  connectionId: string,
  opts: { days?: number } = {},
): Promise<{ ok: boolean; entities: number; statRows: number; reason?: string }> {
  const env = requireEnv()
  if (!env.ok) return { ok: false, entities: 0, statRows: 0, reason: env.error }

  const [conn] = await db.select({
    externalAccountId: adConnections.externalAccountId,
    loginCustomerId: adConnections.loginCustomerId,
    credentialsEncrypted: adConnections.credentialsEncrypted,
    currency: adConnections.currency,
  }).from(adConnections).where(and(eq(adConnections.id, connectionId), eq(adConnections.projectId, projectId))).limit(1)
  if (!conn) return { ok: false, entities: 0, statRows: 0, reason: 'connection_not_found' }

  const refreshToken = decrypt(conn.credentialsEncrypted ?? '')
  const customerId = conn.externalAccountId
  const days = opts.days ?? 28
  const accessToken = await getAccessToken(refreshToken, env.clientId, env.clientSecret)
  const ctx = { accessToken, devToken: env.devToken, loginCustomerId: conn.loginCustomerId }

  // 1. Hierarchy → ad_entities (campaign / ad_group→adset / ad_group_ad→ad).
  const [campaigns, adGroups, ads] = await Promise.all([
    searchStream(customerId, 'SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type FROM campaign', ctx),
    searchStream(customerId, 'SELECT ad_group.id, ad_group.name, ad_group.status, campaign.id FROM ad_group', ctx),
    searchStream(customerId, 'SELECT ad_group_ad.ad.id, ad_group_ad.ad.name, ad_group_ad.status, ad_group.id FROM ad_group_ad', ctx),
  ])

  const entityRows: typeof adEntities.$inferInsert[] = [
    ...campaigns.map(r => {
      const c = r.campaign as { id?: unknown; name?: string; status?: string; advertisingChannelType?: string }
      return { projectId, connectionId, platform: 'google', level: 'campaign', externalId: String(c.id), name: c.name ?? null, status: c.status ?? null, objective: c.advertisingChannelType ?? null }
    }),
    ...adGroups.map(r => {
      const g = r.adGroup as { id?: unknown; name?: string; status?: string }
      const c = r.campaign as { id?: unknown } | undefined
      return { projectId, connectionId, platform: 'google', level: 'adset', externalId: String(g.id), parentExternalId: c?.id != null ? String(c.id) : null, name: g.name ?? null, status: g.status ?? null }
    }),
    ...ads.map(r => {
      const aga = r.adGroupAd as { ad?: { id?: unknown; name?: string }; status?: string }
      const g = r.adGroup as { id?: unknown } | undefined
      return { projectId, connectionId, platform: 'google', level: 'ad', externalId: String(aga.ad?.id), parentExternalId: g?.id != null ? String(g.id) : null, name: aga.ad?.name ?? null, status: aga.status ?? null }
    }),
  ]
  for (const e of entityRows) {
    if (!e.externalId || e.externalId === 'undefined') continue
    await db.insert(adEntities).values(e).onConflictDoUpdate({
      target: [adEntities.connectionId, adEntities.level, adEntities.externalId],
      set: { parentExternalId: e.parentExternalId ?? null, name: e.name ?? null, status: e.status ?? null, objective: e.objective ?? null, updatedAt: new Date() },
    })
  }

  // 2. Daily stats at campaign + ad level → ad_daily_stats.
  const until = ymd(new Date())
  const since = ymd(new Date(Date.now() - days * 86_400_000))
  const dateFilter = `segments.date BETWEEN '${since}' AND '${until}'`

  const statSpecs = [
    { level: 'campaign' as const, query: `SELECT campaign.id, segments.date, metrics.cost_micros, metrics.impressions, metrics.clicks FROM campaign WHERE ${dateFilter}`, id: (r: GoogleRow) => (r.campaign as { id?: unknown })?.id },
    { level: 'ad' as const, query: `SELECT ad_group_ad.ad.id, segments.date, metrics.cost_micros, metrics.impressions, metrics.clicks FROM ad_group_ad WHERE ${dateFilter}`, id: (r: GoogleRow) => ((r.adGroupAd as { ad?: { id?: unknown } })?.ad)?.id },
  ]

  let statRows = 0
  for (const spec of statSpecs) {
    const rows = await searchStream(customerId, spec.query, ctx)
    for (const r of rows) {
      const externalId = spec.id(r) != null ? String(spec.id(r)) : ''
      const statDate = String((r.segments as { date?: unknown })?.date ?? '')
      if (!externalId || externalId === 'undefined' || !statDate) continue
      const m = (r.metrics ?? {}) as { costMicros?: unknown; impressions?: unknown; clicks?: unknown }
      const spend = microsToMinor(m.costMicros)
      const impressions = Math.round(Number(m.impressions ?? 0))
      const clicks = Math.round(Number(m.clicks ?? 0))
      await db.insert(adDailyStats).values({
        projectId, connectionId, level: spec.level, externalId, statDate,
        currency: conn.currency ?? null, spend, impressions, clicks,
      }).onConflictDoUpdate({
        target: [adDailyStats.connectionId, adDailyStats.level, adDailyStats.externalId, adDailyStats.statDate, adDailyStats.attributionSetting],
        set: { spend, impressions, clicks, pulledAt: new Date() },
      })
      statRows++
    }
  }

  await db.update(adConnections).set({ lastSyncedAt: new Date(), status: 'active', updatedAt: new Date() }).where(eq(adConnections.id, connectionId))
  return { ok: true, entities: entityRows.length, statRows }
}
