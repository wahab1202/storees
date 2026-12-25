import { Router } from 'express'
import crypto from 'node:crypto'
import { eq, and } from 'drizzle-orm'
import { db } from '../db/connection.js'
import { projects, customers, events, orders } from '../db/schema.js'
import { handleSubscriptionUpdate } from '../services/billingService.js'
import { verifyHmac } from '../services/shopifyService.js'
import { processWebhookEvent } from '../services/eventProcessor.js'
import { handleProductWebhook, handleCollectionWebhook } from '../services/catalogService.js'
import { resolveCustomerId, exportCustomerData, eraseCustomer, purgeShopData } from '../services/dataSubjectService.js'
import { redis } from '../services/redis.js'

const router = Router()

const SHOPIFY_API_SECRET = process.env.SHOPIFY_API_SECRET ?? process.env.SHOPIFY_CLIENT_SECRET ?? ''
const WEBHOOK_DEDUP_TTL = 86400 // 24 hours
const WEBHOOK_DEDUP_PREFIX = 'shopify-webhook:'
const DLQ_PREFIX = 'shopify-dlq:'

// Shopify webhook topic → standard event name mapping (customer-scoped events only)
const TOPIC_EVENT_MAP: Record<string, string> = {
  'customers/create': 'customer_created',
  'customers/update': 'customer_updated',
  'orders/create': 'order_placed',
  'orders/fulfilled': 'order_fulfilled',
  'orders/cancelled': 'order_cancelled',
  'checkouts/create': 'checkout_started',
  'carts/create': 'cart_created',
  'carts/update': 'cart_updated',
}

// Catalog topics route to a different handler (no customer identity, no event row)
const CATALOG_PRODUCT_TOPICS = new Set(['products/create', 'products/update', 'products/delete'])
const CATALOG_COLLECTION_TOPICS = new Set(['collections/create', 'collections/update', 'collections/delete'])

// POST /api/webhooks/shopify/:projectId
// Body is raw Buffer (parsed by express.raw() in index.ts)
router.post('/shopify/:projectId', async (req, res) => {
  const { projectId } = req.params
  const hmacHeader = req.headers['x-shopify-hmac-sha256'] as string
  const topic = req.headers['x-shopify-topic'] as string
  const webhookId = req.headers['x-shopify-webhook-id'] as string | undefined
  const rawBody = req.body as Buffer

  if (!hmacHeader || !topic) {
    res.status(400).json({ success: false, error: 'Missing Shopify headers' })
    return
  }

  try {
    // Idempotency check — skip if we've already processed this webhook
    if (webhookId) {
      const dedupKey = `${WEBHOOK_DEDUP_PREFIX}${webhookId}`
      const alreadyProcessed = await redis.set(dedupKey, '1', 'EX', WEBHOOK_DEDUP_TTL, 'NX')
      if (!alreadyProcessed) {
        console.log(`Duplicate webhook skipped: ${webhookId} (${topic})`)
        res.status(200).json({ success: true })
        return
      }
    }

    // Look up project for webhook secret
    const [project] = await db
      .select({ webhookSecret: projects.webhookSecret })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1)

    if (!project?.webhookSecret) {
      res.status(404).json({ success: false, error: 'Project not found' })
      return
    }

    // HMAC verification — uses raw body before JSON parse
    if (!verifyHmac(rawBody, hmacHeader, project.webhookSecret)) {
      console.error(`HMAC verification failed for project ${projectId}, topic ${topic}`)
      res.status(401).json({ success: false, error: 'HMAC verification failed' })
      return
    }

    // Parse JSON from raw body
    const payload = JSON.parse(rawBody.toString('utf-8'))

    // Catalog webhooks (products/*, collections/*) take a different path — no
    // customer identity, no events row, just upsert/archive the catalog table.
    if (CATALOG_PRODUCT_TOPICS.has(topic) || CATALOG_COLLECTION_TOPICS.has(topic)) {
      console.log(`Catalog webhook received: ${topic} for project ${projectId}`)
      res.status(200).json({ success: true })

      const handler = CATALOG_PRODUCT_TOPICS.has(topic)
        ? handleProductWebhook(projectId, topic, payload)
        : handleCollectionWebhook(projectId, topic, payload)

      handler.catch(err => {
        console.error(`Catalog webhook processing failed for ${topic}:`, err)
        const dlqEntry = JSON.stringify({
          webhookId,
          projectId,
          topic,
          error: err instanceof Error ? err.message : String(err),
          payload,
          failedAt: new Date().toISOString(),
        })
        redis.lpush(`${DLQ_PREFIX}${projectId}`, dlqEntry).catch(() => {})
        redis.ltrim(`${DLQ_PREFIX}${projectId}`, 0, 999).catch(() => {})
      })
      return
    }

    // App subscription billing status changes (approved / cancelled / frozen) —
    // keep the project's plan + status in sync with Shopify.
    if (topic === 'app_subscriptions/update') {
      res.status(200).json({ success: true })
      handleSubscriptionUpdate(projectId, payload).catch(err =>
        console.error('app_subscriptions/update processing failed:', err))
      return
    }

    // SHIPMENT TRACKING → DELIVERED.
    //
    // Shopify has no "order delivered" topic. Delivery arrives as a fulfillment event —
    // the courier's tracking update — and only some of those mean the customer has it.
    // They also carry no customer at all, just the order id, so on their own they are
    // dropped like any event Storees cannot tie to a person. The order is already known
    // here, so the customer is read from it and the update goes on as a delivery.
    if (topic === 'fulfillment_events/create') {
      res.status(200).json({ success: true })
      const delivery = await deliveryFromTracking(projectId, payload)
      if (!delivery) return
      console.log(`Webhook received: ${topic} (${payload.status}) → order_delivered for project ${projectId}`)
      processWebhookEvent(projectId, 'order_delivered', delivery).catch(err => {
        console.error('Async event processing failed for order_delivered:', err)
        const dlqEntry = JSON.stringify({ webhookId, projectId, topic, eventName: 'order_delivered',
          error: err instanceof Error ? err.message : String(err), payload, failedAt: new Date().toISOString() })
        redis.lpush(`${DLQ_PREFIX}${projectId}`, dlqEntry).catch(() => {})
        redis.ltrim(`${DLQ_PREFIX}${projectId}`, 0, 999).catch(() => {})
      })
      return
    }

    // A REFUND, as the reversal it is.
    //
    // Shopify will not cancel an order that has been paid; the shop refunds it instead.
    // Storees never subscribed to refunds, so a refunded order kept counting as revenue
    // and never read "Refunded". Like tracking updates, a refund names the order but not
    // the customer, so the customer is read from the order Storees already holds.
    if (topic === 'refunds/create') {
      res.status(200).json({ success: true })
      const refund = await reversalFromRefund(projectId, payload)
      if (!refund) return
      console.log(`Webhook received: ${topic} → order_refunded for project ${projectId}`)
      processWebhookEvent(projectId, 'order_refunded', refund).catch(err => {
        console.error('Async event processing failed for order_refunded:', err)
        const dlqEntry = JSON.stringify({ webhookId, projectId, topic, eventName: 'order_refunded',
          error: err instanceof Error ? err.message : String(err), payload, failedAt: new Date().toISOString() })
        redis.lpush(`${DLQ_PREFIX}${projectId}`, dlqEntry).catch(() => {})
        redis.ltrim(`${DLQ_PREFIX}${projectId}`, 0, 999).catch(() => {})
      })
      return
    }

    // Map topic to standard customer-scoped event name
    const eventName = TOPIC_EVENT_MAP[topic]
    if (!eventName) {
      console.warn(`Unknown webhook topic: ${topic}`)
      res.status(200).json({ success: true })
      return
    }

    console.log(`Webhook received: ${topic} → ${eventName} for project ${projectId}`)

    // Respond 200 quickly — Shopify retries if response takes > 5 seconds
    res.status(200).json({ success: true })

    // Process asynchronously after responding
    processWebhookEvent(projectId, eventName, payload).catch(err => {
      console.error(`Async event processing failed for ${eventName}:`, err)
      // Dead letter queue — store failed events in Redis for manual inspection
      const dlqEntry = JSON.stringify({
        webhookId,
        projectId,
        topic,
        eventName,
        error: err instanceof Error ? err.message : String(err),
        payload,
        failedAt: new Date().toISOString(),
      })
      redis.lpush(`${DLQ_PREFIX}${projectId}`, dlqEntry).catch(() => {})
      redis.ltrim(`${DLQ_PREFIX}${projectId}`, 0, 999).catch(() => {}) // keep last 1000
    })
  } catch (err) {
    console.error('Webhook processing error:', err)
    // Still return 200 to prevent Shopify retries on our errors
    res.status(200).json({ success: true })
  }
})

// ── GDPR compliance webhooks ──
// Shopify requires these three endpoints. They use the app-level API secret for HMAC.

router.post('/shopify/compliance', async (req, res) => {
  const hmacHeader = req.headers['x-shopify-hmac-sha256'] as string
  const topic = req.headers['x-shopify-topic'] as string
  const rawBody = req.body as Buffer

  if (!hmacHeader || !SHOPIFY_API_SECRET) {
    res.status(401).json({ success: false, error: 'Missing HMAC or API secret' })
    return
  }

  // Verify HMAC using the app's API secret (not per-project webhook secret)
  if (!verifyHmac(rawBody, hmacHeader, SHOPIFY_API_SECRET)) {
    console.error('GDPR webhook HMAC verification failed')
    res.status(401).json({ success: false, error: 'HMAC verification failed' })
    return
  }

  const payload = JSON.parse(rawBody.toString('utf-8'))

  try {
    switch (topic) {
      case 'customers/data_request': {
        // Shopify asks: "what data do you have for this customer?" (GDPR Art. 15 / DPDP §11)
        const { shop_domain, customer } = payload
        const email = customer?.email
        console.log(`[GDPR] Data request for customer ${email} from ${shop_domain}`)

        if (email) {
          const [project] = await db
            .select({ id: projects.id })
            .from(projects)
            .where(eq(projects.shopifyDomain, shop_domain))
            .limit(1)

          if (project) {
            const customerId = await resolveCustomerId(project.id, { email })
            if (customerId) {
              const data = await exportCustomerData(project.id, customerId)
              // The merchant fulfils the request via the admin DSAR export; we record
              // that the request arrived + the compiled dataset size for the audit trail.
              console.log(`[GDPR] Compiled data export for ${email} in project ${project.id}`,
                { records: data ? Object.keys(data).length : 0 })
            }
          }
        }
        break
      }

      case 'customers/redact': {
        // Shopify says: "delete this customer's data" (GDPR Art. 17 / DPDP §12)
        const { shop_domain, customer } = payload
        const email = customer?.email
        console.log(`[GDPR] Customer redact request for ${email} from ${shop_domain}`)

        if (email) {
          const [project] = await db
            .select({ id: projects.id })
            .from(projects)
            .where(eq(projects.shopifyDomain, shop_domain))
            .limit(1)

          if (project) {
            const customerId = await resolveCustomerId(project.id, { email })
            if (customerId) {
              await eraseCustomer(project.id, customerId)
              console.log(`[GDPR] Customer ${email} erased across all PII stores in project ${project.id}`)
            }
          }
        }
        break
      }

      case 'shop/redact': {
        // Shopify says: "merchant uninstalled, delete all their data"
        const { shop_domain } = payload
        console.log(`[GDPR] Shop redact request for ${shop_domain}`)

        const [project] = await db
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.shopifyDomain, shop_domain))
          .limit(1)

        if (project) {
          // Anonymise the tenant's customer PII, then sever the Shopify connection.
          await purgeShopData(project.id)
          await db.update(projects).set({ webhookSecret: null, updatedAt: new Date() })
            .where(eq(projects.id, project.id))
          console.log(`[GDPR] Shop ${shop_domain} PII purged + credentials cleared`)
        }
        break
      }

      default:
        console.warn(`[GDPR] Unknown compliance topic: ${topic}`)
    }
  } catch (err) {
    console.error('[GDPR] Compliance webhook error:', err)
  }

  // Always return 200 to Shopify
  res.status(200).json({ success: true })
})

/**
 * A Shopify refund, as a reversal Storees can process — or null.
 *
 * FULL refunds only. Storees holds one status per order and has no notion of a part
 * refund; marking a partly refunded order "refunded" would take its whole value off the
 * books to settle a fraction of it. Counting it in full is the smaller error, and it is
 * the same rule the history pull applies (`partially_refunded` is not a reversal there).
 */
async function reversalFromRefund(
  projectId: string, refund: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  const orderId = refund.order_id != null ? String(refund.order_id) : ''
  if (!orderId) return null

  const [row] = await db
    .select({ total: orders.total, externalId: customers.externalId, email: customers.email, phone: customers.phone })
    .from(orders)
    .innerJoin(customers, eq(customers.id, orders.customerId))
    .where(and(eq(orders.projectId, projectId), eq(orders.externalOrderId, orderId)))
    .limit(1)
  if (!row) {
    console.warn(`[shopify] refund for order ${orderId} not recorded — Storees has no such order (project ${projectId})`)
    return null
  }

  // What actually went back: the successful refund transactions.
  const refunded = ((refund.transactions as Array<Record<string, unknown>>) ?? [])
    .filter(t => String(t.kind) === 'refund' && String(t.status) === 'success')
    .reduce((sum, t) => sum + (Number(t.amount) || 0), 0)
  const total = Number(row.total)
  if (!(refunded > 0) || refunded + 0.005 < total) {
    console.log(`[shopify] refund of ${refunded} on order ${orderId} (total ${total}) is partial — order still counts`)
    return null
  }

  return {
    order_id: orderId,
    total,
    refunded_at: refund.processed_at ?? refund.created_at,
    customer: { id: row.externalId, email: row.email, phone: row.phone },
  }
}

/** Courier statuses that mean the customer now has the parcel. `picked_up` is the
 *  customer collecting it themselves (local pickup). Everything else — in transit, out for
 *  delivery, a failed attempt — is not delivery and is not turned into one. */
const DELIVERED_TRACKING_STATUSES = new Set(['delivered', 'picked_up'])

/**
 * A Shopify tracking update, as a delivery event Storees can process — or null.
 *
 * Null when it is not a delivery, or when Storees has no such order (it cannot know whose
 * parcel it is). The customer comes from the order row; the moment comes from the courier
 * (`happened_at`), carried as `delivered_at` so the order's delivered date is when it
 * arrived, not when this message did.
 */
async function deliveryFromTracking(
  projectId: string, tracking: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  const status = String(tracking.status ?? '').toLowerCase()
  if (!DELIVERED_TRACKING_STATUSES.has(status)) return null
  const orderId = tracking.order_id != null ? String(tracking.order_id) : ''
  if (!orderId) return null

  const [row] = await db
    .select({ externalId: customers.externalId, email: customers.email, phone: customers.phone })
    .from(orders)
    .innerJoin(customers, eq(customers.id, orders.customerId))
    .where(and(eq(orders.projectId, projectId), eq(orders.externalOrderId, orderId)))
    .limit(1)
  if (!row) {
    console.warn(`[shopify] delivery for order ${orderId} not recorded — Storees has no such order (project ${projectId})`)
    return null
  }

  return {
    order_id: orderId,
    fulfillment_id: tracking.fulfillment_id,
    delivery_status: 'delivered',
    delivered_at: tracking.happened_at ?? tracking.created_at,
    customer: { id: row.externalId, email: row.email, phone: row.phone },
  }
}

// ── Razorpay Magic Checkout webhooks ──
// Magic Checkout captures the buyer's phone + email + address at a first-party
// checkout, so Storees learns the contact (phone-first, for WhatsApp/abandoned-cart)
// even when there's no Shopify order. We ingest Razorpay's webhooks and feed the
// SAME canonical event pipeline as Shopify (processWebhookEvent), so segments and
// flows work identically regardless of the order source.
//
// Config per project: settings.integrations.razorpay.webhookSecret (the secret set
// on the Razorpay Dashboard → Webhooks for this project's endpoint).
//
// Signature: Razorpay sends `x-razorpay-signature` = hex HMAC-SHA256 of the raw
// body with the webhook secret (note: hex, unlike Shopify's base64).

type RazorpayAddress = {
  name?: string; line1?: string; line2?: string; city?: string; state?: string
  zipcode?: string; country?: string; contact?: string
}
type RazorpayEntity = {
  id?: string
  email?: string | null
  contact?: string | null       // E.164 phone, e.g. +919876543210
  amount?: number               // paise (minor units)
  order_id?: string
  created_at?: number           // unix seconds
  notes?: Record<string, unknown>
  // Magic Checkout enriches the ORDER entity with the buyer's details.
  customer_details?: {
    name?: string; email?: string; contact?: string
    shipping_address?: RazorpayAddress; billing_address?: RazorpayAddress
  }
}

function splitName(full?: string | null): { first_name?: string; last_name?: string } {
  const n = (full ?? '').trim()
  if (!n) return {}
  const i = n.indexOf(' ')
  return i === -1 ? { first_name: n } : { first_name: n.slice(0, i), last_name: n.slice(i + 1) }
}

// A paid/confirmed order. order.paid (prepaid) carries both entities; order.placed is
// the COD confirmation; payment.captured carries only the payment entity.
const RZP_ORDER_PLACED = new Set(['payment.captured', 'order.paid', 'order.placed'])

/**
 * Razorpay event → canonical Storees event + a payload shaped for processWebhookEvent
 * (canonical-first keys: email/phone/first_name/order_id/total/line_items/created_at).
 *
 * Contact comes from the ORDER's customer_details when present (Magic Checkout), else
 * the payment entity. Magic Checkout webhooks carry NO line items (those exist only at
 * order-create / in notes), and there is NO abandoned-cart webhook — `order.created`
 * (an order made before payment) is the phone-capture / abandonment signal, mapped to
 * checkout_started so the abandoned-cart flow can act on it.
 */
function normalizeRazorpay(event: string, body: Record<string, unknown>): { eventName: string; payload: Record<string, unknown> } | null {
  const payloadWrap = body.payload as Record<string, unknown> | undefined
  const payment = (payloadWrap?.payment as Record<string, unknown> | undefined)?.entity as RazorpayEntity | undefined
  const order = (payloadWrap?.order as Record<string, unknown> | undefined)?.entity as RazorpayEntity | undefined
  const cust = order?.customer_details
  const money = payment ?? order
  const ship = cust?.shipping_address

  const phone = cust?.contact ?? payment?.contact ?? ship?.contact ?? null
  const email = cust?.email ?? payment?.email ?? null
  if (!phone && !email) return null // nothing to identify the buyer by

  // Razorpay amounts are paise (minor units); the canonical pipeline stores the
  // major-unit value Shopify emits (e.g. 499.00), so divide by 100.
  const base: Record<string, unknown> = {
    external_id: phone ?? email ?? money?.id,
    email,
    phone,
    ...splitName(cust?.name ?? ship?.name),
    ...(ship?.city ? { city: ship.city } : {}),
    ...(ship?.state ? { region: ship.state } : {}),
    created_at: money?.created_at ? new Date(money.created_at * 1000).toISOString() : new Date().toISOString(),
    source: 'razorpay_magic_checkout',
    ...(ship ? { shipping_address: ship } : {}),
    ...(order?.notes ?? payment?.notes ? { notes: order?.notes ?? payment?.notes } : {}),
  }

  if (RZP_ORDER_PLACED.has(event)) {
    return {
      eventName: 'order_placed',
      payload: {
        ...base,
        order_id: payment?.order_id ?? order?.id ?? money?.id,
        total: money?.amount != null ? money.amount / 100 : 0,
        line_items: [], // not present in Magic Checkout webhooks (only at order-create)
      },
    }
  }

  // Order created but not yet paid → abandonment candidate. Captures the phone even
  // when the buyer never completes payment (Bitespeed-style first-party capture).
  if (event === 'order.created') {
    return {
      eventName: 'checkout_started',
      payload: {
        ...base,
        checkout_id: order?.id ?? money?.id,
        total: order?.amount != null ? order.amount / 100 : 0,
        line_items: [],
      },
    }
  }

  return null
}

router.post('/razorpay/:projectId', async (req, res) => {
  const { projectId } = req.params
  const signature = req.headers['x-razorpay-signature'] as string | undefined
  const eventId = req.headers['x-razorpay-event-id'] as string | undefined
  const rawBody = req.body as Buffer

  if (!signature) {
    res.status(400).json({ success: false, error: 'Missing Razorpay signature' })
    return
  }

  try {
    // Per-project webhook secret from settings.integrations.razorpay.
    const [project] = await db
      .select({ settings: projects.settings })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1)
    const settings = (project?.settings ?? {}) as Record<string, unknown>
    const integrations = (settings.integrations ?? {}) as Record<string, { webhookSecret?: string }>
    const secret = integrations.razorpay?.webhookSecret
    if (!secret) {
      res.status(404).json({ success: false, error: 'Razorpay not configured for this project' })
      return
    }

    // HMAC-SHA256 hex over the raw body, timing-safe compare.
    const computed = crypto.createHmac('sha256', secret).update(rawBody).digest('hex')
    const sigBuf = Buffer.from(signature)
    const computedBuf = Buffer.from(computed)
    if (sigBuf.length !== computedBuf.length || !crypto.timingSafeEqual(sigBuf, computedBuf)) {
      console.error(`Razorpay HMAC verification failed for project ${projectId}`)
      res.status(401).json({ success: false, error: 'Signature verification failed' })
      return
    }

    // Idempotency on Razorpay's event id.
    if (eventId) {
      const dedupKey = `${WEBHOOK_DEDUP_PREFIX}rzp:${eventId}`
      const fresh = await redis.set(dedupKey, '1', 'EX', WEBHOOK_DEDUP_TTL, 'NX')
      if (!fresh) {
        res.status(200).json({ success: true })
        return
      }
    }

    const body = JSON.parse(rawBody.toString('utf-8')) as Record<string, unknown>
    const event = String(body.event ?? '')
    const normalized = normalizeRazorpay(event, body)

    // Respond fast; Razorpay retries on slow/failed responses.
    res.status(200).json({ success: true })

    if (!normalized) {
      console.log(`Razorpay webhook ignored (unmapped event: ${event}) for project ${projectId}`)
      return
    }

    console.log(`Razorpay webhook: ${event} → ${normalized.eventName} for project ${projectId}`)
    processWebhookEvent(projectId, normalized.eventName, normalized.payload).catch(err => {
      console.error(`Razorpay event processing failed for ${normalized.eventName}:`, err)
      const dlqEntry = JSON.stringify({
        source: 'razorpay', eventId, projectId, event, eventName: normalized.eventName,
        error: err instanceof Error ? err.message : String(err), failedAt: new Date().toISOString(),
      })
      redis.lpush(`${DLQ_PREFIX}${projectId}`, dlqEntry).catch(() => {})
      redis.ltrim(`${DLQ_PREFIX}${projectId}`, 0, 999).catch(() => {})
    })
  } catch (err) {
    console.error('Razorpay webhook processing error:', err)
    res.status(200).json({ success: true })
  }
})

export default router

