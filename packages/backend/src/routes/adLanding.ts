import { Router, type Request, type Response } from 'express'
import crypto from 'node:crypto'
import { recordTouchpoint } from '../services/adTouchpointService.js'

const router = Router()

/**
 * Server-side ad landing tracker — the other capture path (alongside the SDK's
 * POST /api/v1/touchpoint). A merchant points an ad's destination URL at:
 *   GET /api/track/land?projectId=<id>&to=<dest-url>&fbclid=...&utm_source=...
 * We record an anonymous touchpoint server-side, set/read first-party session +
 * device cookies, then 302 to `to`. Useful when the SDK hasn't loaded yet (first
 * paint) or for channels where only a link is configurable.
 */

function readCookie(req: Request, name: string): string | null {
  const header = req.headers.cookie
  if (!header) return null
  for (const part of header.split(';')) {
    const [k, ...rest] = part.trim().split('=')
    if (k === name) return decodeURIComponent(rest.join('='))
  }
  return null
}

router.get('/land', async (req: Request, res: Response) => {
  const projectId = String(req.query.projectId ?? '').trim()
  const to = String(req.query.to ?? '').trim()

  // Open-redirect guard: only redirect to an absolute https URL.
  let dest: URL
  try {
    dest = new URL(to)
    if (dest.protocol !== 'https:') throw new Error('non-https')
  } catch {
    res.status(400).json({ success: false, error: 'A valid https `to` URL is required' })
    return
  }
  if (!projectId) {
    res.status(400).json({ success: false, error: 'projectId is required' })
    return
  }

  // First-party session/device ids — reuse the SDK's cookies if present, else mint.
  let sessionId = readCookie(req, 'cdp_sid')
  let deviceId = readCookie(req, 'cdp_did')
  const setCookies: string[] = []
  const cookieOpts = 'Path=/; Max-Age=7776000; SameSite=Lax; Secure; HttpOnly' // 90d
  if (!sessionId) { sessionId = crypto.randomUUID(); setCookies.push(`cdp_sid=${sessionId}; ${cookieOpts}`) }
  if (!deviceId) { deviceId = crypto.randomUUID(); setCookies.push(`cdp_did=${deviceId}; ${cookieOpts}`) }
  if (setCookies.length) res.setHeader('Set-Cookie', setCookies)

  const q = req.query as Record<string, string | undefined>
  recordTouchpoint(projectId, {
    sessionId,
    deviceId,
    url: req.originalUrl,                 // carries the click ids + utm_* in its query
    landingUrl: to,
    referrerUrl: (req.headers.referer as string | undefined) ?? null,
    fbclid: q.fbclid ?? null,
    gclid: q.gclid ?? null,
    gbraid: q.gbraid ?? null,
    wbraid: q.wbraid ?? null,
    fbp: q.fbp ?? null,
    utmSource: q.utm_source ?? null,
    utmMedium: q.utm_medium ?? null,
    utmCampaign: q.utm_campaign ?? null,
    utmContent: q.utm_content ?? null,
    utmTerm: q.utm_term ?? null,
    utmId: q.utm_id ?? null,
  }).catch(err => console.error('[track/land] record failed:', err)) // never block the redirect

  res.redirect(302, dest.toString())
})

export default router
