-- 0092: Ad attribution foundation (Meta + Google Ads).
--
-- Structures only — ingestion/sync/attribution engine come later. All additive
-- (CREATE TABLE IF NOT EXISTS); nothing changes for existing tenants. Money columns
-- are minor units (paise/cents) as integers per the project money convention.
-- See docs/AD_ATTRIBUTION_PLAN.md.

-- Per-project connected ad account (Meta or Google).
CREATE TABLE IF NOT EXISTS ad_connections (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id            uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  platform              varchar(20) NOT NULL,                       -- 'meta' | 'google'
  external_account_id   varchar(255) NOT NULL,                      -- Meta act_<id> / Google customer id (no hyphens)
  login_customer_id     varchar(255),                               -- Google MCC, nullable
  currency              varchar(10),
  timezone              varchar(64),
  credentials_encrypted text,                                       -- encrypted token / refresh token
  status                varchar(20) NOT NULL DEFAULT 'active',      -- active | error | disconnected
  last_synced_at        timestamptz,
  created_at            timestamptz NOT NULL DEFAULT NOW(),
  updated_at            timestamptz NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ad_connections_unique ON ad_connections (project_id, platform, external_account_id);

-- Synced campaign/adset/ad hierarchy.
CREATE TABLE IF NOT EXISTS ad_entities (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id             uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  connection_id          uuid NOT NULL REFERENCES ad_connections(id) ON DELETE CASCADE,
  platform               varchar(20) NOT NULL,
  level                  varchar(20) NOT NULL,                      -- 'campaign' | 'adset' | 'ad'
  external_id            varchar(255) NOT NULL,
  parent_external_id     varchar(255),
  name                   varchar(500),
  status                 varchar(40),
  objective              varchar(80),
  creative_external_id   varchar(255),
  creative_thumbnail_url text,
  created_at             timestamptz NOT NULL DEFAULT NOW(),
  updated_at             timestamptz NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ad_entities_unique ON ad_entities (connection_id, level, external_id);
CREATE INDEX IF NOT EXISTS idx_ad_entities_project ON ad_entities (project_id, platform, level);

-- Daily spend/metrics per entity. Re-pulled for a trailing window each sync.
CREATE TABLE IF NOT EXISTS ad_daily_stats (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id               uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  connection_id            uuid NOT NULL REFERENCES ad_connections(id) ON DELETE CASCADE,
  level                    varchar(20) NOT NULL,
  external_id              varchar(255) NOT NULL,
  stat_date                date NOT NULL,
  currency                 varchar(10),
  spend                    bigint NOT NULL DEFAULT 0,               -- minor units (paise/cents)
  impressions              bigint NOT NULL DEFAULT 0,
  clicks                   bigint NOT NULL DEFAULT 0,
  inline_link_clicks       bigint NOT NULL DEFAULT 0,
  reach                    bigint,
  ctr                      numeric(10,4),
  cpc                      numeric(14,4),
  cpm                      numeric(14,4),
  platform_conversions     numeric(14,2),                          -- reconciliation only
  platform_conversion_value numeric(16,2),
  attribution_setting      varchar(40) NOT NULL DEFAULT 'default',
  pulled_at                timestamptz NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ad_daily_stats_unique ON ad_daily_stats (connection_id, level, external_id, stat_date, attribution_setting);
CREATE INDEX IF NOT EXISTS idx_ad_daily_stats_project_date ON ad_daily_stats (project_id, stat_date);

-- Anonymous-first ad click/landing touchpoints (keyed like anonymous_sessions).
CREATE TABLE IF NOT EXISTS ad_touchpoints (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id           uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  session_id           varchar(255),
  device_id            varchar(255),
  customer_id          uuid REFERENCES customers(id) ON DELETE SET NULL,  -- NULL until identified
  occurred_at          timestamptz NOT NULL DEFAULT NOW(),
  platform             varchar(20) NOT NULL,                       -- 'meta'|'google'|'organic'|'direct'|'other'
  click_id_type        varchar(20),                                -- 'fbclid'|'gclid'|'gbraid'|'wbraid'|null
  click_id             text,                                       -- case-preserved
  fbc                  text,
  fbp                  text,
  gclid                text,
  gbraid               text,
  wbraid               text,
  utm_source           varchar(255),
  utm_medium           varchar(255),
  utm_campaign         varchar(255),
  utm_content          varchar(255),
  utm_term             varchar(255),
  utm_id               varchar(255),
  landing_url          text,
  page_url             text,
  referrer_url         text,
  connection_id        uuid REFERENCES ad_connections(id) ON DELETE SET NULL,
  campaign_external_id varchar(255),
  adset_external_id    varchar(255),
  ad_external_id       varchar(255),
  created_at           timestamptz NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ad_touchpoints_customer ON ad_touchpoints (project_id, customer_id, occurred_at);
CREATE INDEX IF NOT EXISTS idx_ad_touchpoints_session ON ad_touchpoints (project_id, session_id);
CREATE INDEX IF NOT EXISTS idx_ad_touchpoints_device ON ad_touchpoints (project_id, device_id);

-- Per-order, per-touchpoint attribution credit under a model.
CREATE TABLE IF NOT EXISTS ad_attribution_credits (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id           uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  order_id             uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  touchpoint_id        uuid NOT NULL REFERENCES ad_touchpoints(id) ON DELETE CASCADE,
  model                varchar(30) NOT NULL,                       -- first_touch|last_touch|linear|time_decay|position_based
  weight               numeric(8,6) NOT NULL,
  credited_revenue     bigint NOT NULL DEFAULT 0,                  -- minor units
  campaign_external_id varchar(255),
  adset_external_id    varchar(255),
  ad_external_id       varchar(255),
  computed_at          timestamptz NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ad_credits_unique ON ad_attribution_credits (order_id, touchpoint_id, model);
CREATE INDEX IF NOT EXISTS idx_ad_credits_project ON ad_attribution_credits (project_id, computed_at);
