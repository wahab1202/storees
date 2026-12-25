/**
 * Pure mapping from a Razorpay Magic Checkout webhook payload to a canonical Storees
 * event (the shape processWebhookEvent expects). No I/O — unit-testable in isolation.
 *
 * Per Razorpay docs: contact lives on the ORDER's customer_details (Magic Checkout),
 * with the payment entity as fallback; amounts are paise; Magic Checkout webhooks carry
 * NO line items (only at order-create / in notes); there is NO abandoned-cart webhook —
 * `order.created` (an order made before payment) is the phone-capture / abandonment
 * signal, mapped to checkout_started.
 */

export type RazorpayAddress = {
  name?: string; line1?: string; line2?: string; city?: string; state?: string
  zipcode?: string; country?: string; contact?: string
}
export type RazorpayEntity = {
  id?: string
  email?: string | null
  contact?: string | null       // E.164 phone, e.g. +919876543210
  amount?: number               // paise (minor units)
  order_id?: string
  created_at?: number           // unix seconds
  notes?: Record<string, unknown>
  customer_details?: {
    name?: string; email?: string; contact?: string
    shipping_address?: RazorpayAddress; billing_address?: RazorpayAddress
  }
}

export function splitName(full?: string | null): { first_name?: string; last_name?: string } {
  const n = (full ?? '').trim()
  if (!n) return {}
  const i = n.indexOf(' ')
  return i === -1 ? { first_name: n } : { first_name: n.slice(0, i), last_name: n.slice(i + 1) }
}

// order.paid (prepaid) carries both entities; order.placed is the COD confirmation;
// payment.captured carries only the payment entity.
export const RZP_ORDER_PLACED = new Set(['payment.captured', 'order.paid', 'order.placed'])

export function normalizeRazorpay(
  event: string,
  body: Record<string, unknown>,
): { eventName: string; payload: Record<string, unknown> } | null {
  const payloadWrap = body.payload as Record<string, unknown> | undefined
  const payment = (payloadWrap?.payment as Record<string, unknown> | undefined)?.entity as RazorpayEntity | undefined
  const order = (payloadWrap?.order as Record<string, unknown> | undefined)?.entity as RazorpayEntity | undefined
  const cust = order?.customer_details
  const money = payment ?? order
  const ship = cust?.shipping_address

  const phone = cust?.contact ?? payment?.contact ?? ship?.contact ?? null
  const email = cust?.email ?? payment?.email ?? null
  if (!phone && !email) return null // nothing to identify the buyer by

  // Amount can sit on either entity (order.paid carries both; payment.captured only
  // the payment; order.placed only the order), so source it from whichever has it.
  const amountPaise = payment?.amount ?? order?.amount ?? null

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
        total: amountPaise != null ? amountPaise / 100 : 0,
        line_items: [],
      },
    }
  }

  // Order created but not yet paid → abandonment candidate (captures the phone).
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
