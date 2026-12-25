# Razorpay Magic Checkout — Integration Setup

How to connect a project's Razorpay Magic Checkout so Storees ingests orders and
captures buyer phone numbers (for WhatsApp / abandoned-cart), the same way the
Shopify integration works.

## What it does
Razorpay Magic Checkout collects the buyer's phone + email + address at a first-party
checkout. Storees ingests Razorpay's webhooks and feeds them through the **same
canonical event pipeline as Shopify**, so segments, flows and abandoned-cart all work
regardless of the order source.

| Razorpay event | Storees event | Why it matters |
|---|---|---|
| `order.paid` (prepaid) | `order_placed` | Completed purchase + customer |
| `payment.captured` | `order_placed` | Completed purchase (payment entity) |
| `order.placed` (COD) | `order_placed` | COD confirmed order |
| `order.created` | `checkout_started` | **Phone capture / abandonment** — fires before payment, so you capture the buyer even if they never pay. There is no abandoned-cart webhook; this is the signal. |

Contact is read from the order's `customer_details` (Magic Checkout) with the payment
entity as fallback. Amounts are paise and converted to major units. Line items are
**not** present in Magic Checkout webhooks (only at order-create), so they're left empty.

## Setup (per project)

### 1. Add the webhook in the Razorpay Dashboard
Dashboard → **Settings → Webhooks → Add New Webhook**:
- **Webhook URL:** `https://<your-api-host>/api/webhooks/razorpay/<projectId>`
- **Secret:** generate a strong secret (you'll store it in step 2)
- **Active events:** `order.paid`, `payment.captured`, `order.placed`, `order.created`
- Save.

### 2. Store the secret on the project
Set `settings.integrations.razorpay.webhookSecret` on the project to the same secret.
(Until the Settings UI ships, set it directly, e.g. via SQL/admin:)
```sql
UPDATE projects
SET settings = jsonb_set(
  COALESCE(settings,'{}'::jsonb),
  '{integrations,razorpay}',
  jsonb_build_object('webhookSecret', '<the-secret>'),
  true
)
WHERE id = '<projectId>';
```

### 3. Test
Razorpay Dashboard → the webhook → **Send test webhook** (or place a ₹1 test order).
Watch the API logs for `Razorpay webhook: <event> → <eventName>` and confirm a
customer + order (or `checkout_started`) appears in Storees for that project.

## Security
The endpoint verifies Razorpay's `X-Razorpay-Signature` — a hex HMAC-SHA256 of the
**raw** request body with the project's webhook secret (timing-safe compare). Requests
with a missing/invalid signature are rejected (401). Duplicate deliveries are deduped
on `x-razorpay-event-id`.

## Known limitations / follow-ons
- **Line items**: not in Magic Checkout webhooks. If cart contents are needed in flows,
  persist them at order-create (keyed by `receipt`) or fetch `GET /v1/orders/:id`.
- **`customer_details` in the webhook body**: Razorpay's docs are ambiguous on whether
  this appears in the webhook vs only in `GET /v1/orders/:id`. The normalizer reads it
  defensively and falls back to the payment entity's `contact`/`email` (which *are*
  confirmed in webhook samples). If live webhooks lack `customer_details`, add a
  `GET /v1/orders/:id` enrichment call.
- **Abandoned cart**: there is no server webhook; `order.created` is the closest signal.
- **Settings UI** to enter the secret + show the endpoint URL is still to be built.

## Code
- Route + signature verify: `packages/backend/src/routes/webhooks.ts` (`/razorpay/:projectId`)
- Event mapping (pure, unit-tested): `packages/backend/src/services/razorpayNormalize.ts`
  (+ `razorpayNormalize.test.ts`)
