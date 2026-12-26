'use client'

import { Loader2, Target, Facebook, Chrome, Globe } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useCustomerJourney, type JourneyTouch } from '@/hooks/useAttribution'

const PLATFORM_META: Record<string, { label: string; icon: typeof Globe; dot: string; chip: string }> = {
  meta: { label: 'Meta', icon: Facebook, dot: 'bg-blue-500', chip: 'bg-blue-50 text-blue-700' },
  google: { label: 'Google', icon: Chrome, dot: 'bg-amber-500', chip: 'bg-amber-50 text-amber-700' },
  organic: { label: 'Organic', icon: Globe, dot: 'bg-emerald-500', chip: 'bg-emerald-50 text-emerald-700' },
  direct: { label: 'Direct', icon: Globe, dot: 'bg-slate-400', chip: 'bg-slate-50 text-slate-600' },
  other: { label: 'Other', icon: Globe, dot: 'bg-slate-400', chip: 'bg-slate-50 text-slate-600' },
}

function meta(platform: string) {
  return PLATFORM_META[platform] ?? PLATFORM_META.other
}

function fmtDate(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
}

export function AdJourneyTab({ customerId }: { customerId: string }) {
  const { data, isLoading, isError } = useCustomerJourney(customerId)

  if (isLoading) {
    return (
      <div className="bg-white border border-border rounded-xl p-12 flex items-center justify-center text-text-muted">
        <Loader2 className="w-5 h-5 animate-spin" />
      </div>
    )
  }

  if (isError) {
    return (
      <div className="bg-white border border-border rounded-xl p-12 text-center text-sm text-red-500">
        Failed to load the ad journey.
      </div>
    )
  }

  const journey = data?.data
  const touchpoints = journey?.touchpoints ?? []
  const summary = journey?.summary

  if (touchpoints.length === 0) {
    return (
      <div className="bg-white border border-border rounded-xl p-12 text-center">
        <Target className="w-10 h-10 text-text-muted mx-auto mb-3" />
        <p className="text-sm text-text-secondary">
          No ad touchpoints recorded for this customer. Ad clicks captured before they were identified will appear here
          once they&apos;re stitched to this profile.
        </p>
      </div>
    )
  }

  return (
    <div className="space-y-6">
      {/* Summary */}
      {summary && (
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
          <SummaryTile label="Ad touchpoints" value={String(summary.totalTouches)} />
          <SummaryTile label="Paid clicks" value={String(summary.paidTouches)} />
          <SummaryTile
            label="Platforms"
            value={summary.platforms.length ? summary.platforms.map(p => meta(p).label).join(', ') : '—'}
          />
          <SummaryTile label="Est. ad cost" value={summary.estAdCost.toLocaleString()} prefix />
          <SummaryTile label="Attributed revenue" value={summary.attributedRevenue.toLocaleString()} prefix />
        </div>
      )}

      {/* Timeline */}
      <div className="bg-white border border-border rounded-xl p-6">
        <h3 className="text-sm font-semibold text-heading mb-5">Ad journey — anonymous clicks, stitched on identify</h3>
        <ol className="relative border-l border-border ml-3 space-y-6">
          {touchpoints.map((t: JourneyTouch, i: number) => {
            const m = meta(t.platform)
            const Icon = m.icon
            const isLast = i === touchpoints.length - 1
            return (
              <li key={t.id} className="ml-6">
                <span className={cn('absolute -left-[7px] flex items-center justify-center w-3.5 h-3.5 rounded-full ring-4 ring-white', m.dot)} />
                <div className="flex items-start justify-between gap-4 flex-wrap">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className={cn('inline-flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded font-medium', m.chip)}>
                        <Icon className="w-3 h-3" /> {m.label}
                      </span>
                      {isLast && (
                        <span className="text-[11px] px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 font-medium">Last touch before purchase</span>
                      )}
                      {t.clickIdType && (
                        <span className="text-[11px] text-text-muted font-mono">{t.clickIdType}</span>
                      )}
                    </div>
                    <p className="text-sm font-medium text-heading mt-1.5">
                      {t.campaignName ?? t.utmCampaign ?? 'Unmapped campaign'}
                    </p>
                    <p className="text-xs text-text-muted mt-0.5">
                      {fmtDate(t.occurredAt)}
                      {t.utmSource && ` · ${t.utmSource}`}
                      {t.utmMedium && ` / ${t.utmMedium}`}
                    </p>
                  </div>
                  {t.creditedRevenue > 0 && (
                    <div className="text-right shrink-0">
                      <p className="text-sm font-semibold text-green-600 tabular-nums">{t.creditedRevenue.toLocaleString()}</p>
                      <p className="text-[11px] text-text-muted">attributed</p>
                    </div>
                  )}
                </div>
              </li>
            )
          })}
        </ol>
        <p className="text-[11px] text-text-muted mt-5">
          Attributed revenue uses the time-decay model (7-day half-life, 30-day lookback) — more recent touches earn more credit.
        </p>
      </div>
    </div>
  )
}

function SummaryTile({ label, value, prefix }: { label: string; value: string; prefix?: boolean }) {
  return (
    <div className="bg-white border border-border rounded-xl p-4">
      <p className="text-xs text-text-secondary mb-1">{label}</p>
      <p className="text-lg font-bold text-heading truncate">{prefix && value !== '—' ? `≈ ${value}` : value}</p>
    </div>
  )
}
