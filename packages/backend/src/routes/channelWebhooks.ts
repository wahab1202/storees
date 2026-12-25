import { Router } from 'express'
import crypto from 'node:crypto'
import { metaWhatsappProvider } from '../services/providers/metaWhatsappProvider.js'
import { gupshupWhatsappProvider } from '../services/providers/gupshupProvider.js'
import { twilioWhatsappProvider } from '../services/providers/twilioProvider.js'
import { birdWhatsappProvider } from '../services/providers/birdProvider.js'
import { vonageWhatsappProvider } from '../services/providers/vonageProvider.js'
import {
  findProjectByMetaPhoneNumberId,
  findProjectByGupshupApp,
  findProjectByWhatsappFromNumber,
  findProjectByWabaId,
  persistInboundMessages,
} from '../services/whatsappInboundService.js'
import { handleDeliveryReceipt } from '../services/messageStatusService.js'
import { recordConversationUsage } from '../services/whatsappUsageService.js'
import { handleMetaTemplateStatusEvent } from '../services/templateStatusService.js'
import { getChannelProvider } from '../services/channelProviderRegistry.js'
import { decrypt } from '../services/encryption.js'

/**
 * The expected webhook secret for a Pinnacle callback. Prefers the per-project
 * secret stored at connect time (resolved via the payload's phone_number_id or
 * WABA id); falls back to the legacy platform env for connections made before
 * per-project secrets existed. Returns null when neither is available.
 */
async function resolvePinnacleWebhookSecret(phoneNumberId?: string, wabaId?: string): Promise<string | null> {
  let projectId: string | null = null
  if (phoneNumberId) projectId = await findProjectByMetaPhoneNumberId(phoneNumberId)
  if (!projectId && wabaId) projectId = await findProjectByWabaId(wabaId)
  if (projectId) {
    const channel = await getChannelProvider(projectId, 'whatsapp')
    const stored = channel?.config?.webhookSecret
    if (stored) return decrypt(stored)
  }
  return process.env.PINNACLE_WEBHOOK_SECRET ?? null
}

const router = Router()

// ============ TWILIO WEBHOOK ============
// Twilio sends form-encoded POST with MessageSid + MessageStatus

router.post('/twilio', async (req, res) => {
  try {
    const body = req.body as Record<string, string>
    const { MessageSid, MessageStatus, From, To } = body

    // Branch 1 — outbound delivery status update (has MessageStatus)
    if (MessageStatus && MessageSid) {
      const statusMap: Record<string, 'delivered' | 'read' | 'failed'> = {
        delivered: 'delivered',
        read: 'read',
        undelivered: 'failed',
        failed: 'failed',
      }
      const mapped = statusMap[MessageStatus]
      if (mapped) {
        // SMS or WhatsApp — Twilio uses same webhook for both. Channel inferred from From prefix.
        const channel = From?.startsWith('whatsapp:') ? 'whatsapp' : 'sms'
        await handleDeliveryReceipt(MessageSid, mapped, channel, 'twilio')
      }
    }

    // Branch 2 — inbound WhatsApp message (no MessageStatus, From has whatsapp: prefix)
    if (!MessageStatus && From?.startsWith('whatsapp:') && twilioWhatsappProvider.parseInbound) {
      const parsed = twilioWhatsappProvider.parseInbound(body)
      if (parsed.length > 0 && To) {
        const projectId = await findProjectByWhatsappFromNumber(To)  // To = our business number
        if (projectId) {
          await persistInboundMessages(projectId, 'twilio', parsed)
        } else {
          console.warn(`[whatsapp/twilio] inbound received but no project matched fromNumber=${To}`)
        }
      }
    }

    res.sendStatus(200)
  } catch (err) {
    console.error('Twilio webhook error:', err)
    res.sendStatus(500)
  }
})

// ============ GUPSHUP WEBHOOK ============

router.post('/gupshup', async (req, res) => {
  try {
    const payload = req.body as {
      type?: string
      app?: string
      payload?: { id?: string; type?: string; destination?: string }
    }

    // Branch 1 — delivery status updates
    if (payload.type === 'message-event' && payload.payload?.id) {
      const typeMap: Record<string, 'delivered' | 'read' | 'failed'> = {
        delivered: 'delivered',
        read: 'read',
        failed: 'failed',
      }
      const mapped = typeMap[payload.payload.type ?? '']
      if (mapped) {
        await handleDeliveryReceipt(payload.payload.id, mapped, 'whatsapp', 'gupshup')
      }
    }

    // Branch 2 — inbound user messages
    if (payload.type === 'message' && gupshupWhatsappProvider.parseInbound) {
      const parsed = gupshupWhatsappProvider.parseInbound(payload)
      if (parsed.length > 0) {
        const projectId = payload.app ? await findProjectByGupshupApp(payload.app) : null
        if (projectId) {
          await persistInboundMessages(projectId, 'gupshup', parsed)
        } else {
          console.warn(`[whatsapp/gupshup] inbound received but no project matched app=${payload.app}`)
        }
      }
    }

    res.json({ status: 'ok' })
  } catch (err) {
    console.error('Gupshup webhook error:', err)
    res.sendStatus(500)
  }
})

// ============ BIRD (MESSAGEBIRD) WEBHOOK ============

router.post('/bird', async (req, res) => {
  try {
    const body = req.body as { id?: string; status?: string; type?: string; message?: { to?: string; channelId?: string } }

    // Branch 1 — delivery receipt
    if (body.id && body.status) {
      const statusMap: Record<string, 'delivered' | 'read' | 'failed'> = {
        delivered: 'delivered',
        read: 'read',
        failed: 'failed',
        expired: 'failed',
      }
      const mapped = statusMap[body.status]
      if (mapped) {
        const channel = body.message?.channelId ? 'whatsapp' : 'sms'
        await handleDeliveryReceipt(body.id, mapped, channel, 'bird')
      }
    }

    // Branch 2 — inbound WhatsApp message (Conversations API: type='message.created')
    if (body.type === 'message.created' && birdWhatsappProvider.parseInbound) {
      const parsed = birdWhatsappProvider.parseInbound(body)
      if (parsed.length > 0 && body.message?.to) {
        const projectId = await findProjectByWhatsappFromNumber(body.message.to)
        if (projectId) await persistInboundMessages(projectId, 'bird', parsed)
        else console.warn(`[whatsapp/bird] inbound received but no project matched fromNumber=${body.message.to}`)
      }
    }

    res.sendStatus(200)
  } catch (err) {
    console.error('Bird webhook error:', err)
    res.sendStatus(500)
  }
})

// ============ VONAGE WEBHOOK ============

router.post('/vonage', async (req, res) => {
  try {
    const body = req.body as {
      message_uuid?: string
      status?: string
      channel?: string
      message_type?: string
      from?: string
      to?: string
    }

    // Branch 1 — delivery receipt (has status)
    if (body.message_uuid && body.status) {
      const statusMap: Record<string, 'delivered' | 'read' | 'failed'> = {
        delivered: 'delivered',
        read: 'read',
        rejected: 'failed',
        failed: 'failed',
      }
      const mapped = statusMap[body.status]
      if (mapped) {
        const channel = body.channel === 'whatsapp' ? 'whatsapp' : 'sms'
        await handleDeliveryReceipt(body.message_uuid, mapped, channel, 'vonage')
      }
    }

    // Branch 2 — inbound message (no status, has message_type + from)
    if (!body.status && body.channel === 'whatsapp' && body.message_type && body.from && vonageWhatsappProvider.parseInbound) {
      const parsed = vonageWhatsappProvider.parseInbound(body)
      if (parsed.length > 0 && body.to) {
        const projectId = await findProjectByWhatsappFromNumber(body.to)
        if (projectId) await persistInboundMessages(projectId, 'vonage', parsed)
        else console.warn(`[whatsapp/vonage] inbound received but no project matched fromNumber=${body.to}`)
      }
    }

    res.sendStatus(200)
  } catch (err) {
    console.error('Vonage webhook error:', err)
    res.sendStatus(500)
  }
})

// ============ FCM (PUSH) — CLIENT-REPORTED EVENTS ============
// FCM has no server-side delivery webhook; the mobile SDK pings this endpoint
// when a notification is delivered or tapped, with the FCM messageId we gave it.

router.post('/fcm', async (req, res) => {
  try {
    const { messageId, status } = req.body as { messageId?: string; status?: string }

    const statusMap: Record<string, 'delivered' | 'read' | 'failed'> = {
      delivered: 'delivered',
      tapped: 'read',
      read: 'read',
      failed: 'failed',
    }

    const mapped = statusMap[status ?? '']
    if (mapped && messageId) {
      await handleDeliveryReceipt(messageId, mapped, 'push', 'fcm')
    }

    res.sendStatus(200)
  } catch (err) {
    console.error('FCM webhook error:', err)
    res.sendStatus(500)
  }
})

// ============ WHATSAPP (META) WEBHOOK ============

// GET — webhook verification (Meta requires this)
router.get('/whatsapp', (req, res) => {
  const mode = req.query['hub.mode']
  const token = req.query['hub.verify_token']
  const challenge = req.query['hub.challenge']

  if (mode === 'subscribe' && token === process.env.WA_VERIFY_TOKEN) {
    res.status(200).send(challenge)
  } else {
    res.sendStatus(403)
  }
})

// POST — delivery receipts AND inbound messages
router.post('/whatsapp', async (req, res) => {
  try {
    // Raw body (this route is mounted with express.raw) → verify signature, then parse.
    const rawBuf = req.body as Buffer
    const parsedBody = Buffer.isBuffer(rawBuf) ? JSON.parse(rawBuf.toString('utf-8')) : rawBuf

    // X-Hub-Signature-256: HMAC-SHA256 of the raw body with the tenant's Meta app
    // secret. Resolve the tenant from the payload's phone_number_id and verify ONLY
    // when the app secret is configured — manual-token tenants use their own Meta app,
    // so we can't verify until they store it (settings.channels.whatsapp.config.appSecret),
    // and we fall back to a global META_APP_SECRET if set. When neither exists we process
    // as before (logged unverified) so this is backward compatible.
    if (Buffer.isBuffer(rawBuf)) {
      const pnId = parsedBody?.entry?.[0]?.changes?.[0]?.value?.metadata?.phone_number_id ?? null
      const sigProjectId = pnId ? await findProjectByMetaPhoneNumberId(pnId) : null
      let appSecret: string | null = null
      if (sigProjectId) {
        const ch = await getChannelProvider(sigProjectId, 'whatsapp')
        const enc = (ch?.config as Record<string, string> | undefined)?.appSecret
        if (enc) { try { appSecret = decrypt(enc) } catch { appSecret = null } }
      }
      if (!appSecret && process.env.META_APP_SECRET) appSecret = process.env.META_APP_SECRET
      if (appSecret) {
        const header = (req.headers['x-hub-signature-256'] as string | undefined) ?? ''
        const expected = 'sha256=' + crypto.createHmac('sha256', appSecret).update(rawBuf).digest('hex')
        const hb = Buffer.from(header)
        const eb = Buffer.from(expected)
        if (hb.length !== eb.length || !crypto.timingSafeEqual(hb, eb)) {
          console.error(`[whatsapp/meta] X-Hub-Signature-256 verification failed (project ${sigProjectId ?? 'unknown'})`)
          return res.sendStatus(401)
        }
      } else {
        console.warn('[whatsapp/meta] inbound not signature-verified — no Meta app secret configured for this tenant')
      }
    }

    const body = parsedBody as {
      entry?: Array<{
        id?: string  // WABA id for template events
        changes?: Array<{
          field?: string  // 'messages' | 'message_template_status_update' | ...
          value?: {
            statuses?: Array<{
              id: string
              status: string
              conversation?: { id?: string; origin?: { type?: string }; expiration_timestamp?: string | number }
              pricing?: { billable?: boolean; pricing_model?: string; category?: string }
            }>
            messages?: unknown[]
            metadata?: { phone_number_id?: string }
            // template_status_update fields
            event?: string
            message_template_id?: string | number
            message_template_name?: string
            message_template_language?: string
            reason?: string
            previous_category?: string
            new_category?: string
          }
        }>
      }>
    }

    // Branch 1 — outbound delivery status updates + usage metering. Meta attaches
    // `conversation` + `pricing` (marketing/utility/authentication/service) to
    // status events; we record one billable conversation per id for the usage
    // dashboard. Project resolved once per change from metadata.phone_number_id.
    const statusMap: Record<string, 'delivered' | 'read' | 'failed'> = {
      delivered: 'delivered',
      read: 'read',
      failed: 'failed',
    }
    for (const entry of body.entry ?? []) {
      for (const change of entry.changes ?? []) {
        const statuses = change.value?.statuses ?? []
        if (statuses.length === 0) continue
        const phoneNumberId = change.value?.metadata?.phone_number_id ?? null
        let usageProjectId: string | null | undefined  // undefined = not yet resolved
        for (const status of statuses) {
          const mapped = statusMap[status.status]
          if (mapped) await handleDeliveryReceipt(status.id, mapped, 'whatsapp', 'meta')

          if (status.conversation || status.pricing) {
            if (usageProjectId === undefined) {
              usageProjectId = phoneNumberId ? await findProjectByMetaPhoneNumberId(phoneNumberId) : null
            }
            if (usageProjectId) await recordConversationUsage(usageProjectId, 'meta', phoneNumberId, status)
          }
        }
      }
    }

    // Branch 1b — template status updates (Phase F1b-5).
    // Meta sends these as `field: 'message_template_status_update'` with the
    // WABA id at entry[].id. We resolve the project from the WABA id and
    // hand off to the template status service which updates the row + alerts
    // on category changes.
    for (const entry of body.entry ?? []) {
      for (const change of entry.changes ?? []) {
        if (change.field !== 'message_template_status_update') continue
        const wabaId = entry.id
        if (!wabaId) continue
        const projectId = await findProjectByWabaId(wabaId)
        if (!projectId) {
          console.warn(`[whatsapp/meta] template status event for unknown WABA=${wabaId}`)
          continue
        }
        await handleMetaTemplateStatusEvent(projectId, change.value ?? {})
      }
    }

    // Branch 2 — inbound user messages
    const hasInbound = (body.entry ?? []).some(e =>
      (e.changes ?? []).some(c => (c.value?.messages ?? []).length > 0),
    )
    if (hasInbound && metaWhatsappProvider.parseInbound) {
      const parsed = metaWhatsappProvider.parseInbound(body)
      // Resolve project from the metadata.phone_number_id of any change with messages
      let projectId: string | null = null
      for (const entry of body.entry ?? []) {
        for (const change of entry.changes ?? []) {
          if ((change.value?.messages ?? []).length > 0 && change.value?.metadata?.phone_number_id) {
            projectId = await findProjectByMetaPhoneNumberId(change.value.metadata.phone_number_id)
            if (projectId) break
          }
        }
        if (projectId) break
      }
      if (projectId && parsed.length > 0) {
        await persistInboundMessages(projectId, 'meta', parsed)
      } else if (parsed.length > 0) {
        console.warn(`[whatsapp/meta] inbound received but no project matched phone_number_id`)
      }
    }

    res.sendStatus(200)
  } catch (err) {
    console.error('WhatsApp webhook error:', err)
    res.sendStatus(500)
  }
})

// ============ WHATSAPP (PINNACLE) WEBHOOK ============
// Pinnacle is a BSP that relays Meta's Cloud API callbacks, so the payload shape
// is identical to the Meta handler above. Two differences:
//   1. Verification is the `x-storees-secret` header we registered via setwebhook
//      (Pinnacle echoes the headers object back on every callback), not Meta's
//      hub.verify_token handshake.
//   2. Inbound messages are NOT ingested — replies stay on the Pinnacle dashboard
//      (product decision). We handle delivery status + template status only.

router.post('/whatsapp/pinnacle', async (req, res) => {
  try {
    // Verify the relayed shared secret against the per-project secret (resolved
    // from the payload's phone_number_id / WABA id), falling back to the legacy
    // env. If neither is configured we process anyway (dev) but log it.
    const probe = req.body as {
      entry?: Array<{ id?: string; changes?: Array<{ value?: { metadata?: { phone_number_id?: string } } }> }>
    }
    let probePhoneNumberId: string | undefined
    let probeWabaId: string | undefined
    for (const entry of probe.entry ?? []) {
      if (!probeWabaId && entry.id) probeWabaId = entry.id
      for (const change of entry.changes ?? []) {
        if (!probePhoneNumberId && change.value?.metadata?.phone_number_id) {
          probePhoneNumberId = change.value.metadata.phone_number_id
        }
      }
    }
    const expected = await resolvePinnacleWebhookSecret(probePhoneNumberId, probeWabaId)
    if (expected) {
      const got = req.get('x-storees-secret')
      if (got !== expected) {
        console.warn('[whatsapp/pinnacle] rejected callback: bad or missing x-storees-secret')
        return res.sendStatus(403)
      }
    } else {
      console.warn('[whatsapp/pinnacle] no webhook secret configured — processing callback without verification')
    }

    const body = req.body as {
      entry?: Array<{
        id?: string  // WABA id for template events
        changes?: Array<{
          field?: string
          value?: {
            statuses?: Array<{
              id: string
              status: string
              errors?: Array<{ code?: number | string; title?: string; message?: string }>
            }>
            event?: string
            message_template_id?: string | number
            message_template_name?: string
            message_template_language?: string
            reason?: string
            previous_category?: string
            new_category?: string
          }
        }>
      }>
    }

    // Branch 1 — outbound delivery status (the send/delivered/read/failed funnel)
    for (const entry of body.entry ?? []) {
      for (const change of entry.changes ?? []) {
        for (const status of change.value?.statuses ?? []) {
          // 'sent' is intentionally not mapped — the row is already 'sent' at
          // send time; only delivered/read/failed are real transitions here.
          const statusMap: Record<string, 'delivered' | 'read' | 'failed'> = {
            delivered: 'delivered',
            read: 'read',
            failed: 'failed',
          }
          const mapped = statusMap[status.status]
          if (mapped) {
            // On failure, thread Meta's error code/text so it lands in
            // failure_reason (UI Recipients tab) instead of a blank "Failed".
            let errorText: string | undefined
            if (mapped === 'failed') {
              const e = status.errors?.[0]
              if (e) errorText = `(#${e.code ?? '?'}) ${e.title ?? e.message ?? 'Undeliverable'}`
            }
            await handleDeliveryReceipt(status.id, mapped, 'whatsapp', 'pinnacle', errorText)
          }
        }
      }
    }

    // Branch 2 — template status updates (the authoring approval tracker)
    for (const entry of body.entry ?? []) {
      for (const change of entry.changes ?? []) {
        if (change.field !== 'message_template_status_update') continue
        const wabaId = entry.id
        if (!wabaId) continue
        const projectId = await findProjectByWabaId(wabaId)
        if (!projectId) {
          console.warn(`[whatsapp/pinnacle] template status event for unknown WABA=${wabaId}`)
          continue
        }
        await handleMetaTemplateStatusEvent(projectId, change.value ?? {})
      }
    }

    // Branch 3 — inbound user messages (replies). Pinnacle relays Meta's Cloud
    // API inbound shape, so we reuse the Meta parser + project resolution by
    // phone_number_id. (Opted into beyond the original no-inbox MVP.)
    const inbound = req.body as {
      entry?: Array<{ changes?: Array<{ field?: string; value?: { messages?: unknown[]; metadata?: { phone_number_id?: string } } }> }>
    }
    const hasInbound = (inbound.entry ?? []).some(e =>
      (e.changes ?? []).some(c => (c.value?.messages ?? []).length > 0),
    )
    if (hasInbound && metaWhatsappProvider.parseInbound) {
      const parsed = metaWhatsappProvider.parseInbound(inbound)
      let inboundProjectId: string | null = null
      for (const entry of inbound.entry ?? []) {
        for (const change of entry.changes ?? []) {
          if ((change.value?.messages ?? []).length > 0 && change.value?.metadata?.phone_number_id) {
            inboundProjectId = await findProjectByMetaPhoneNumberId(change.value.metadata.phone_number_id)
            if (inboundProjectId) break
          }
        }
        if (inboundProjectId) break
      }
      if (inboundProjectId && parsed.length > 0) {
        await persistInboundMessages(inboundProjectId, 'pinnacle', parsed)
      } else if (parsed.length > 0) {
        console.warn('[whatsapp/pinnacle] inbound received but no project matched phone_number_id')
      }
    }

    res.sendStatus(200)
  } catch (err) {
    console.error('Pinnacle WhatsApp webhook error:', err)
    res.sendStatus(500)
  }
})

export default router
