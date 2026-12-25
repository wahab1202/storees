# Ad Attribution & CAC — Design Plan (Meta + Google Ads)

**Status:** design + initial DB structures (migration `0092`). Sync jobs, attribution
engine, Meta CAPI sender and the reporting UI are **not yet built** — this doc + the
tables are the foundation to fine-tune and build against.

## Goal (what Wahab asked for)
Know **which ad a customer came through**, reconstruct their **cross-platform ad
journey** while still anonymous (e.g. Meta ad 1 → Meta ad 2 → Google ad 1 → site →
identify at checkout), measure **per-ad performance**, and compute **CAC** per
ad/campaign and **per customer segment** — so we can see which ad performs for which
kind of buyer and re-target/redo ads accordingly.

## The flow
```
Ad click (fbclid/gclid/gbraid + utm_*) 
  → landing capture → ad_touchpoints row (anonymous, keyed by session/device id)
  → … more touchpoints (multi-touch, still anonymous)
  → identify at checkout (email/phone) → anonymous_sessions link → backfill customer_id
     onto the touchpoint chain (reuses the existing anonymous-identity merge model)
  → Shopify/Razorpay order → attribution engine credits the touchpoint chain
     → ad_attribution_credits
  → join with ad_daily_stats (synced spend) → ROAS + CAC by campaign/adset/ad/segment
  → (optional) Meta CAPI Purchase sent back with fbc/fbp for better match + new-customer signal
```

## 1. Capture (landing → anonymous touchpoint)
A landing handler (SDK event or a server endpoint) reads from the landing URL:
- **Meta:** `fbclid` (case-sensitive). Build `_fbc` as `fb.<subdomainIndex>.<creationMs>.<fbclid>` (subdomainIndex=1 server-side), and read `_fbp`.
- **Google:** `gclid`, `gbraid`, `wbraid` (case-sensitive).
- **UTMs:** `utm_source/medium/campaign/content/term/id`. Ad-level mapping is reliable only when UTMs carry IDs via dynamic templates (Meta `{{campaign.id}}/{{adset.id}}/{{ad.id}}`, Google `{{campaignid}}/{{adgroupid}}/{{creative}}`); otherwise fall back to name match, then platform-only.

One `ad_touchpoints` row per landing/session that has a click id or paid UTM. Keyed by
the SDK's `session_id` + durable `device_id` (same keys as `anonymous_sessions`), with
`customer_id` NULL until identified.

## 2. Stitch (identify → backfill)
On identify (checkout email/phone, login, email click) the existing anonymous-identity
merge writes `anonymous_sessions(session_id/device_id → customer_id)`. Extend that merge
to **backfill `customer_id` on `ad_touchpoints`** with the same session/device id and
`occurred_at ≤` identify time. Touchpoints are retained after identify — attribution
looks back across the customer's whole linked chain.

## 3. Sync ad performance (daily job per connection)
- **Meta Insights:** `GET /v{ver}/{ad-account}/insights?level=ad&time_increment=1&fields=...` → spend (string, parse), impressions, clicks, inline_link_clicks, ctr, cpc, cpm, reach, actions/action_values, plus campaign/adset/ad id+name. Auth: system-user token + `ads_read`, per ad account.
- **Google Ads:** `POST /v{ver}/customers/{cid}/googleAds:searchStream` with GAQL `SELECT campaign.id, ad_group.id, ad_group_ad.ad.id, metrics.impressions, metrics.clicks, metrics.ctr, metrics.average_cpc, metrics.cost_micros, segments.date FROM ad_group_ad WHERE segments.date DURING ...`. `cost_micros / 1e6`. Auth: OAuth + **developer-token** header + `login-customer-id` for MCC.
- Upsert `ad_entities` (hierarchy) + `ad_daily_stats` (spend/metrics). **Re-pull the last ~7–28 days each run** (platform numbers change after the fact).

## 4. Attribution + CAC
Models: first-touch, last-touch, **linear**, **time-decay** (w ∝ 2^(−Δdays/halfLife), halfLife ~7d), position-based. For each order, take the customer's touchpoints in `[orderTime − lookback, orderTime]` (clicks lookback ~30d), weight them, write `ad_attribution_credits` (weight + credited_revenue).

- **CAC per campaign c** over window W = `spend_c(W) / Σ(first-order credit wₒ,c)`. "New customer" = the tenant's first order for that customer; fractional credit so a customer split across campaigns counts once.
- **Per segment:** same formula filtered by segment (product, geo, RFM, audience).
- Report **blended CAC** (all spend / all new customers) alongside **paid CAC**, and show platform-reported conversions only as a reconciliation column (they won't match our count).

## 5. Meta CAPI (optional, improves match + new-customer signal)
On order create, send a `Purchase` server event: `event_id = shopify/razorpay order id` (dedupes with the pixel within 48h), `action_source='website'`, `user_data` with `fbc`,`fbp`, hashed `em`/`ph`, `client_user_agent`, `client_ip_address`, `custom_data.{currency,value}`, and `customer_segmentation = new_customer_to_business` on first order. `event_time` in seconds, ≤7 days old.

## DB structures (shipped in migration 0092 — see schema.ts)
- **`ad_connections`** — per-project Meta/Google account + encrypted credential ref + sync status.
- **`ad_entities`** — synced campaign/adset/ad hierarchy (level + external_id + parent + name + creative).
- **`ad_daily_stats`** — daily spend/impressions/clicks/etc. per entity (spend in minor units; re-pulled window).
- **`ad_touchpoints`** — anonymous-first click/landing rows (click ids, fbc/fbp, utm_*, resolved ad ids), `customer_id` nullable.
- **`ad_attribution_credits`** — per-order, per-touchpoint credit under a model (weight + credited revenue).
Customers/orders/anonymous_sessions already exist and are reused.

## Open items to verify before deep build
- Meta Insights exact parameter/metric list + API version; Meta CAPI endpoint path.
- Google `developer-token`/`login-customer-id` headers; `click_view` for gclid→ad; wbraid specifics.
- UTM dynamic-template variable names per platform; lookback + half-life defaults (tune with Wahab).
- Whether to capture touchpoints via the browser SDK, a server landing endpoint, or both.

## Build order (when we go deep, with Wahab)
1. Capture endpoint/SDK hook → `ad_touchpoints`; extend identity merge to backfill them.
2. Connection onboarding (Meta system-user token + ad account; Google OAuth) → `ad_connections`.
3. Daily sync jobs → `ad_entities` + `ad_daily_stats`.
4. Attribution engine → `ad_attribution_credits`; CAC/ROAS aggregation.
5. Reporting UI (per-ad performance, customer ad-journey timeline, CAC by segment).
6. Meta CAPI purchase sender.
