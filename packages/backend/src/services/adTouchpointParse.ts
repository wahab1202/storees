/**
 * Pure parsing of an ad landing into a normalized touchpoint. No I/O — unit-tested.
 *
 * Reads click identifiers + UTMs from an explicit set of fields or from a landing URL,
 * infers the platform, and builds the Meta `fbc` cookie value. Ad-level external-id
 * resolution is deliberately NOT guessed from UTMs here (fragile across merchants); the
 * raw UTMs + click ids are stored and matched to the synced ad hierarchy later.
 */

export type ParsedTouchpoint = {
  platform: 'meta' | 'google' | 'organic' | 'direct' | 'other'
  clickIdType: 'fbclid' | 'gclid' | 'gbraid' | 'wbraid' | null
  clickId: string | null
  fbc: string | null
  fbp: string | null
  gclid: string | null
  gbraid: string | null
  wbraid: string | null
  utmSource: string | null
  utmMedium: string | null
  utmCampaign: string | null
  utmContent: string | null
  utmTerm: string | null
  utmId: string | null
  /** True when this looks like a PAID visit worth recording (don't store every pageview). */
  isPaid: boolean
}

export type TouchpointInput = {
  url?: string | null            // landing URL (query is parsed for missing fields)
  fbclid?: string | null
  gclid?: string | null
  gbraid?: string | null
  wbraid?: string | null
  fbp?: string | null            // _fbp cookie value, passed through as-is
  utmSource?: string | null
  utmMedium?: string | null
  utmCampaign?: string | null
  utmContent?: string | null
  utmTerm?: string | null
  utmId?: string | null
  nowMs?: number                 // injectable clock for the fbc timestamp
}

const PAID_MEDIA = new Set(['cpc', 'ppc', 'paid', 'paidsocial', 'paid_social', 'paid-social', 'display', 'cpm', 'social_paid'])

function fromUrl(url: string | null | undefined, key: string): string | null {
  if (!url) return null
  try {
    // fbclid is case-sensitive — read the raw query value without lowercasing.
    const q = url.includes('?') ? url.slice(url.indexOf('?') + 1) : ''
    const params = new URLSearchParams(q)
    const v = params.get(key)
    return v && v.trim() ? v : null
  } catch {
    return null
  }
}

export function buildFbc(fbclid: string, nowMs: number): string {
  // fb.<subdomainIndex>.<creationMs>.<fbclid>; subdomainIndex 1 for server-generated.
  return `fb.1.${nowMs}.${fbclid}`
}

export function parseTouchpoint(input: TouchpointInput): ParsedTouchpoint {
  const nowMs = input.nowMs ?? Date.now()
  const pick = (explicit: string | null | undefined, key: string): string | null =>
    (explicit && String(explicit).trim()) ? String(explicit) : fromUrl(input.url, key)

  const fbclid = pick(input.fbclid, 'fbclid')
  const gclid = pick(input.gclid, 'gclid')
  const gbraid = pick(input.gbraid, 'gbraid')
  const wbraid = pick(input.wbraid, 'wbraid')

  const utmSource = pick(input.utmSource, 'utm_source')
  const utmMedium = pick(input.utmMedium, 'utm_medium')
  const utmCampaign = pick(input.utmCampaign, 'utm_campaign')
  const utmContent = pick(input.utmContent, 'utm_content')
  const utmTerm = pick(input.utmTerm, 'utm_term')
  const utmId = pick(input.utmId, 'utm_id')

  // Click id: priority fbclid → gclid → gbraid → wbraid.
  let clickIdType: ParsedTouchpoint['clickIdType'] = null
  let clickId: string | null = null
  if (fbclid) { clickIdType = 'fbclid'; clickId = fbclid }
  else if (gclid) { clickIdType = 'gclid'; clickId = gclid }
  else if (gbraid) { clickIdType = 'gbraid'; clickId = gbraid }
  else if (wbraid) { clickIdType = 'wbraid'; clickId = wbraid }

  // Platform inference.
  const src = (utmSource ?? '').toLowerCase()
  let platform: ParsedTouchpoint['platform']
  if (fbclid || /facebook|instagram|\big\b|meta|\bfb\b/.test(src)) platform = 'meta'
  else if (gclid || gbraid || wbraid || /google|adwords|youtube|gads/.test(src)) platform = 'google'
  else if (utmSource || utmMedium) platform = 'other'
  else platform = 'direct'

  // Only a real paid signal — a click id, or a paid UTM medium (cpc/ppc/paid…) —
  // counts. Organic/email/referral UTMs are not ad touchpoints and are ignored.
  const med = (utmMedium ?? '').toLowerCase()
  const isPaid = !!clickId || PAID_MEDIA.has(med)

  return {
    platform,
    clickIdType,
    clickId,
    fbc: fbclid ? buildFbc(fbclid, nowMs) : null,
    fbp: (input.fbp && input.fbp.trim()) ? input.fbp : null,
    gclid, gbraid, wbraid,
    utmSource, utmMedium, utmCampaign, utmContent, utmTerm, utmId,
    isPaid,
  }
}
