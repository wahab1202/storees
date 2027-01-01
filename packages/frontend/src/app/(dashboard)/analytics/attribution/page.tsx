'use client'

import { useMemo, useState } from 'react'
import { cn } from '@/lib/utils'
import { toast } from 'sonner'
import {
  Target,
  TrendingUp,
  Loader2,
  RefreshCw,
  Link2,
  CircleDollarSign,
  ShoppingCart,
  Facebook,
  Chrome,
} from 'lucide-react'
import {
  ComposedChart,
  Bar,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ResponsiveContainer,
} from 'recharts'
import {
  useAdPerformance,
  useAdConnections,
  useConnectMeta,
  useConnectGoogle,
  useSyncConnection,
  useSpendOverview,
  useSegmentLeaders,
  useSegmentAdPerformance,
  type AdLevel,
  type AdPerfRow,
} from '@/hooks/useAttribution'
import { useSegments } from '@/hooks/useSegments'

const DATE_RANGES = [
  { value: '7', label: 'Last 7 days' },
  { value: '14', label: 'Last 14 days' },
  { value: '30', label: 'Last 30 days' },
  { value: '90', label: 'Last 90 days' },
]

const LEVELS: { value: AdLevel; label: string }[] = [
  { value: 'campaign', label: 'Campaign' },
  { value: 'adset', label: 'Ad set' },
  { value: 'ad', label: 'Ad' },
]

function ymd(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export default function AttributionPage() {
  const [dateRange, setDateRange] = useState('30')
  const [level, setLevel] = useState<AdLevel>('campaign')

  const { since, until } = useMemo(() => {
    const days = Number(dateRange)
    const u = new Date()
    const s = new Date(Date.now() - days * 24 * 60 * 60 * 1000)
    return { since: ymd(s), until: ymd(u) }
  }, [dateRange])

  const perf = useAdPerformance({ since, until, level })
  const overview = useSpendOverview({ since, until })
  const connections = useAdConnections()

  const currency = connections.data?.data?.find(c => c.currency)?.currency ?? 'USD'
  const fmtMoney = useMemo(() => {
    try {
      return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: 0 })
    } catch {
      return new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 })
    }
  }, [currency])
  const money = (v: number) => fmtMoney.format(v)

  const rows = perf.data?.data?.rows ?? []
  const totals = perf.data?.data?.totals

  return (
    <div>
      <div className="mb-6 flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-xl font-semibold text-heading">Ad Attribution</h1>
          <p className="text-sm text-text-secondary mt-1">
            Which Meta &amp; Google campaigns drive revenue — multi-touch CAC &amp; ROAS, time-decay attribution.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <select
            value={level}
            onChange={(e) => setLevel(e.target.value as AdLevel)}
            className="px-3 py-2 border border-border rounded-lg text-sm text-text-primary bg-white"
          >
            {LEVELS.map(l => <option key={l.value} value={l.value}>{l.label}</option>)}
          </select>
          <select
            value={dateRange}
            onChange={(e) => setDateRange(e.target.value)}
            className="px-3 py-2 border border-border rounded-lg text-sm text-text-primary bg-white"
          >
            {DATE_RANGES.map(d => <option key={d.value} value={d.value}>{d.label}</option>)}
          </select>
        </div>
      </div>

      {/* KPI cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
        <Kpi label="Ad spend" value={totals ? money(totals.spend) : '—'} icon={CircleDollarSign} loading={perf.isLoading} />
        <Kpi label="Attributed revenue" value={totals ? money(totals.revenue) : '—'} icon={TrendingUp} loading={perf.isLoading} />
        <Kpi
          label="Blended ROAS"
          value={totals?.roas != null ? `${totals.roas}x` : '—'}
          icon={Target}
          loading={perf.isLoading}
          tone={totals?.roas != null ? (totals.roas >= 1 ? 'good' : 'bad') : undefined}
        />
        <Kpi label="Attributed orders" value={totals ? String(totals.orders) : '—'} icon={ShoppingCart} loading={perf.isLoading} />
      </div>

      {/* Spend overview chart */}
      <div className="bg-white border border-border rounded-xl p-6 mb-6">
        <div className="flex items-center justify-between mb-4 flex-wrap gap-2">
          <h2 className="text-sm font-semibold text-heading">Spend over time</h2>
          {overview.data?.data?.totals && (
            <div className="flex items-center gap-4 text-xs text-text-secondary">
              <span><span className="inline-block w-2.5 h-2.5 rounded-sm bg-[#4F46E5] mr-1 align-middle" />Meta {money(overview.data.data.totals.metaSpend)}</span>
              <span><span className="inline-block w-2.5 h-2.5 rounded-sm bg-[#38BDF8] mr-1 align-middle" />Google {money(overview.data.data.totals.googleSpend)}</span>
              <span><span className="inline-block w-2.5 h-0.5 bg-green-500 mr-1 align-middle" />Attr. revenue {money(overview.data.data.totals.revenue)}</span>
            </div>
          )}
        </div>
        {overview.isLoading ? (
          <div className="h-72 flex items-center justify-center text-text-muted"><Loader2 className="w-5 h-5 animate-spin" /></div>
        ) : (overview.data?.data?.byDay.length ?? 0) === 0 ? (
          <div className="h-72 flex items-center justify-center text-sm text-text-secondary">No spend in this window yet.</div>
        ) : (
          <div className="h-72">
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={overview.data!.data!.byDay}>
                <CartesianGrid strokeDasharray="3 3" stroke="#f0f0f0" vertical={false} />
                <XAxis dataKey="date" tick={{ fontSize: 11 }} tickFormatter={(v) => { const d = new Date(v); return `${d.getMonth() + 1}/${d.getDate()}` }} />
                <YAxis tick={{ fontSize: 11 }} tickFormatter={(v) => money(Number(v))} width={70} />
                <Tooltip
                  contentStyle={{ fontSize: 12, borderRadius: 8 }}
                  formatter={(v) => money(Number(v))}
                  labelFormatter={(v) => new Date(v as string).toLocaleDateString()}
                />
                <Legend wrapperStyle={{ fontSize: 12 }} />
                <Bar dataKey="metaSpend" name="Meta" stackId="spend" fill="#4F46E5" radius={[0, 0, 0, 0]} />
                <Bar dataKey="googleSpend" name="Google" stackId="spend" fill="#38BDF8" radius={[3, 3, 0, 0]} />
                <Line type="monotone" dataKey="revenue" name="Attr. revenue" stroke="#22C55E" strokeWidth={2} dot={false} />
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        )}
      </div>

      {/* Performance table */}
      <div className="bg-white border border-border rounded-xl overflow-hidden mb-6">
        <div className="px-6 py-4 border-b border-border">
          <h2 className="text-sm font-semibold text-heading">Performance by {LEVELS.find(l => l.value === level)?.label.toLowerCase()}</h2>
        </div>

        {perf.isLoading ? (
          <div className="p-12 flex items-center justify-center text-text-muted">
            <Loader2 className="w-5 h-5 animate-spin" />
          </div>
        ) : perf.isError ? (
          <div className="p-12 text-center text-sm text-red-500">Failed to load ad performance.</div>
        ) : rows.length === 0 ? (
          <div className="p-12 text-center">
            <Target className="w-10 h-10 text-text-muted mx-auto mb-3" />
            <p className="text-sm text-text-secondary">
              No attributed ad activity in this window. Connect an ad account below and sync, then revenue from ad-driven
              customers will roll up here.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-text-secondary border-b border-border">
                  <th className="px-6 py-3 font-medium">Name</th>
                  <th className="px-4 py-3 font-medium text-right">Spend</th>
                  <th className="px-4 py-3 font-medium text-right">Impr.</th>
                  <th className="px-4 py-3 font-medium text-right">Clicks</th>
                  <th className="px-4 py-3 font-medium text-right">Attr. revenue</th>
                  <th className="px-4 py-3 font-medium text-right">Orders</th>
                  <th className="px-4 py-3 font-medium text-right" title="Blended cost per attributed order (all buyers)">CAC</th>
                  <th className="px-4 py-3 font-medium text-right" title="Spend ÷ first-time (new) customers acquired — true acquisition cost">New-cust. CAC</th>
                  <th className="px-6 py-3 font-medium text-right">ROAS</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r: AdPerfRow) => (
                  <tr key={r.externalId} className="border-b border-border last:border-0 hover:bg-surface">
                    <td className="px-6 py-3">
                      <span className="font-medium text-heading">{r.name ?? r.externalId}</span>
                      {r.name && <span className="block text-xs text-text-muted">{r.externalId}</span>}
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums text-text-primary">{money(r.spend)}</td>
                    <td className="px-4 py-3 text-right tabular-nums text-text-secondary">{r.impressions.toLocaleString()}</td>
                    <td className="px-4 py-3 text-right tabular-nums text-text-secondary">{r.clicks.toLocaleString()}</td>
                    <td className="px-4 py-3 text-right tabular-nums text-text-primary">{money(r.revenue)}</td>
                    <td className="px-4 py-3 text-right tabular-nums text-text-secondary">{r.orders}</td>
                    <td className="px-4 py-3 text-right tabular-nums text-text-primary">{r.cac != null ? money(r.cac) : '—'}</td>
                    <td className="px-4 py-3 text-right tabular-nums text-text-primary">
                      {r.newCustomerCac != null ? money(r.newCustomerCac) : '—'}
                      {r.newOrders > 0 && <span className="block text-xs text-text-muted">{r.newOrders} new</span>}
                    </td>
                    <td className="px-6 py-3 text-right">
                      {r.roas != null ? (
                        <span className={cn(
                          'inline-block px-2 py-0.5 rounded-md text-xs font-semibold tabular-nums',
                          r.roas >= 1 ? 'bg-green-50 text-green-700' : 'bg-red-50 text-red-600',
                        )}>
                          {r.roas}x
                        </span>
                      ) : <span className="text-text-muted">—</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
              {totals && (
                <tfoot>
                  <tr className="border-t border-border bg-surface font-medium">
                    <td className="px-6 py-3 text-heading">Total</td>
                    <td className="px-4 py-3 text-right tabular-nums text-heading">{money(totals.spend)}</td>
                    <td className="px-4 py-3 text-right tabular-nums text-text-secondary">{totals.impressions.toLocaleString()}</td>
                    <td className="px-4 py-3 text-right tabular-nums text-text-secondary">{totals.clicks.toLocaleString()}</td>
                    <td className="px-4 py-3 text-right tabular-nums text-heading">{money(totals.revenue)}</td>
                    <td className="px-4 py-3 text-right tabular-nums text-text-secondary">{totals.orders}</td>
                    <td className="px-4 py-3 text-right tabular-nums text-heading">{totals.cac != null ? money(totals.cac) : '—'}</td>
                    <td className="px-4 py-3 text-right tabular-nums text-heading">{totals.newCustomerCac != null ? money(totals.newCustomerCac) : '—'}</td>
                    <td className="px-6 py-3 text-right tabular-nums text-heading">{totals.roas != null ? `${totals.roas}x` : '—'}</td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        )}
      </div>

      <SegmentSection level={level} money={money} />

      <ConnectionsPanel />
    </div>
  )
}

function SegmentSection({ level, money }: { level: AdLevel; money: (v: number) => string }) {
  const segments = useSegments()
  const leaders = useSegmentLeaders(level)
  const segList = segments.data?.data ?? []
  const nameOf = useMemo(() => new Map(segList.map(s => [s.id, s.name])), [segList])

  const [segmentId, setSegmentId] = useState<string>('')
  // Default to the highest-revenue segment once leaders load.
  const defaultSeg = leaders.data?.data?.[0]?.segmentId
  const activeSeg = segmentId || defaultSeg || ''
  const perf = useSegmentAdPerformance(activeSeg || undefined, level)
  const rows = perf.data?.data?.rows ?? []
  const totals = perf.data?.data?.totals
  const leaderRows = leaders.data?.data ?? []

  return (
    <div className="bg-white border border-border rounded-xl overflow-hidden mb-6">
      <div className="px-6 py-4 border-b border-border">
        <h2 className="text-sm font-semibold text-heading">Which ads perform for which segment</h2>
        <p className="text-xs text-text-secondary mt-0.5">Attributed revenue by {level} within a segment, with segment-attributable ROAS (members&apos; clicks × avg CPC).</p>
      </div>

      {/* Leaderboard: top ad per segment */}
      {leaders.isLoading ? (
        <div className="p-8 flex items-center justify-center text-text-muted"><Loader2 className="w-5 h-5 animate-spin" /></div>
      ) : leaderRows.length === 0 ? (
        <div className="p-8 text-center text-sm text-text-secondary">
          No segment has attributed ad revenue yet. Once ad-sourced customers in a segment place orders, their top campaigns show here.
        </div>
      ) : (
        <div className="overflow-x-auto border-b border-border">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-text-secondary border-b border-border">
                <th className="px-6 py-3 font-medium">Segment</th>
                <th className="px-4 py-3 font-medium">Best-performing {level}</th>
                <th className="px-4 py-3 font-medium text-right">Its revenue</th>
                <th className="px-6 py-3 font-medium text-right">Share of segment</th>
              </tr>
            </thead>
            <tbody>
              {leaderRows.map(l => (
                <tr
                  key={l.segmentId}
                  onClick={() => setSegmentId(l.segmentId)}
                  className={cn('border-b border-border last:border-0 cursor-pointer hover:bg-surface', activeSeg === l.segmentId && 'bg-accent/5')}
                >
                  <td className="px-6 py-3 font-medium text-heading">{nameOf.get(l.segmentId) ?? l.segmentId.slice(0, 8)}</td>
                  <td className="px-4 py-3 text-text-primary">{l.topName ?? l.topExternalId ?? '—'}</td>
                  <td className="px-4 py-3 text-right tabular-nums text-text-primary">{money(l.revenue)}</td>
                  <td className="px-6 py-3 text-right tabular-nums text-text-secondary">
                    {l.segmentRevenue > 0 ? `${Math.round((l.revenue / l.segmentRevenue) * 100)}%` : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Drill-down: full breakdown for the selected segment */}
      {leaderRows.length > 0 && (
        <div className="px-6 py-4">
          <div className="flex items-center gap-3 mb-3 flex-wrap">
            <span className="text-xs font-medium text-text-secondary">Breakdown for</span>
            <select
              value={activeSeg}
              onChange={(e) => setSegmentId(e.target.value)}
              className="px-3 py-1.5 border border-border rounded-lg text-sm text-text-primary bg-white"
            >
              {segList.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
            {totals && (
              <span className="text-xs text-text-muted">
                {money(totals.revenue)} revenue · {money(totals.estCost)} est. cost · ROAS {totals.roas != null ? `${totals.roas}x` : '—'}
              </span>
            )}
          </div>

          {perf.isLoading ? (
            <div className="py-8 flex items-center justify-center text-text-muted"><Loader2 className="w-5 h-5 animate-spin" /></div>
          ) : rows.length === 0 ? (
            <p className="py-6 text-sm text-text-secondary text-center">No attributed ad revenue for this segment.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs text-text-secondary border-b border-border">
                    <th className="py-2 pr-4 font-medium">Name</th>
                    <th className="px-4 py-2 font-medium text-right">Attr. revenue</th>
                    <th className="px-4 py-2 font-medium text-right">Orders</th>
                    <th className="px-4 py-2 font-medium text-right">Est. cost</th>
                    <th className="px-4 py-2 font-medium text-right">ROAS</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map(r => (
                    <tr key={r.externalId} className="border-b border-border last:border-0">
                      <td className="py-2 pr-4 font-medium text-heading">{r.name ?? r.externalId}</td>
                      <td className="px-4 py-2 text-right tabular-nums text-text-primary">{money(r.revenue)}</td>
                      <td className="px-4 py-2 text-right tabular-nums text-text-secondary">{r.orders}</td>
                      <td className="px-4 py-2 text-right tabular-nums text-text-primary">{money(r.estCost)}</td>
                      <td className="px-4 py-2 text-right">
                        {r.roas != null ? (
                          <span className={cn('inline-block px-2 py-0.5 rounded-md text-xs font-semibold tabular-nums', r.roas >= 1 ? 'bg-green-50 text-green-700' : 'bg-red-50 text-red-600')}>{r.roas}x</span>
                        ) : <span className="text-text-muted">—</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function Kpi({ label, value, icon: Icon, loading, tone }: {
  label: string
  value: string
  icon: typeof Target
  loading?: boolean
  tone?: 'good' | 'bad'
}) {
  return (
    <div className="bg-white border border-border rounded-xl p-4">
      <div className="flex items-center gap-2 mb-2">
        <Icon className="w-4 h-4 text-text-muted" />
        <p className="text-xs text-text-secondary">{label}</p>
      </div>
      {loading ? (
        <div className="h-6 w-20 bg-surface rounded animate-pulse" />
      ) : (
        <p className={cn(
          'text-xl font-bold',
          tone === 'good' ? 'text-green-600' : tone === 'bad' ? 'text-red-500' : 'text-heading',
        )}>
          {value}
        </p>
      )}
    </div>
  )
}

type ConnectForm = 'meta' | 'google'

function ConnectionsPanel() {
  const connections = useAdConnections()
  const connectMeta = useConnectMeta()
  const connectGoogle = useConnectGoogle()
  const syncConn = useSyncConnection()
  const [form, setForm] = useState<ConnectForm | null>(null)
  // Meta fields
  const [metaAccountId, setMetaAccountId] = useState('')
  const [metaToken, setMetaToken] = useState('')
  // Google fields
  const [gCustomerId, setGCustomerId] = useState('')
  const [gRefresh, setGRefresh] = useState('')
  const [gLoginId, setGLoginId] = useState('')

  const list = connections.data?.data ?? []
  const pending = connectMeta.isPending || connectGoogle.isPending

  const reset = () => {
    setForm(null)
    setMetaAccountId(''); setMetaToken('')
    setGCustomerId(''); setGRefresh(''); setGLoginId('')
  }

  const open = (which: ConnectForm) => setForm(f => (f === which ? null : which))

  const connectMetaNow = async () => {
    if (!metaAccountId.trim() || !metaToken.trim()) { toast.error('Ad account ID and access token are required'); return }
    try {
      const res = await connectMeta.mutateAsync({ externalAccountId: metaAccountId.trim(), accessToken: metaToken.trim() })
      if (res.success) { toast.success('Meta ad account connected'); reset() }
      else toast.error((res as { error?: string }).error ?? 'Failed to connect')
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to connect')
    }
  }

  const connectGoogleNow = async () => {
    if (!gCustomerId.trim() || !gRefresh.trim()) { toast.error('Customer ID and refresh token are required'); return }
    try {
      const res = await connectGoogle.mutateAsync({
        externalAccountId: gCustomerId.trim(),
        refreshToken: gRefresh.trim(),
        loginCustomerId: gLoginId.trim() || undefined,
      })
      if (res.success) { toast.success('Google Ads account connected'); reset() }
      else toast.error((res as { error?: string }).error ?? 'Failed to connect')
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to connect')
    }
  }

  const sync = async (id: string) => {
    try {
      const res = await syncConn.mutateAsync(id)
      if (res.success) toast.success('Sync started — spend & entities refreshed')
      else toast.error((res as { error?: string }).error ?? 'Sync failed')
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Sync failed')
    }
  }

  return (
    <div className="bg-white border border-border rounded-xl overflow-hidden">
      <div className="px-6 py-4 border-b border-border flex items-center justify-between gap-3 flex-wrap">
        <div>
          <h2 className="text-sm font-semibold text-heading">Ad accounts</h2>
          <p className="text-xs text-text-secondary mt-0.5">Connect Meta or Google Ads to pull campaigns &amp; daily spend.</p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => open('meta')}
            className={cn(
              'px-3 py-1.5 rounded-lg text-sm font-medium border flex items-center gap-1.5',
              form === 'meta' ? 'border-accent text-accent bg-accent/5' : 'border-border text-text-primary hover:bg-surface',
            )}
          >
            <Facebook className="w-4 h-4" /> Connect Meta
          </button>
          <button
            onClick={() => open('google')}
            className={cn(
              'px-3 py-1.5 rounded-lg text-sm font-medium border flex items-center gap-1.5',
              form === 'google' ? 'border-accent text-accent bg-accent/5' : 'border-border text-text-primary hover:bg-surface',
            )}
          >
            <Chrome className="w-4 h-4" /> Connect Google
          </button>
        </div>
      </div>

      {form === 'meta' && (
        <div className="px-6 py-4 border-b border-border bg-surface/50 space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-text-secondary mb-1.5">Ad account ID</label>
              <input
                value={metaAccountId}
                onChange={(e) => setMetaAccountId(e.target.value)}
                placeholder="act_1234567890"
                className="w-full px-3 py-2 border border-border rounded-lg text-sm text-text-primary"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-text-secondary mb-1.5">System-user access token</label>
              <input
                value={metaToken}
                onChange={(e) => setMetaToken(e.target.value)}
                type="password"
                placeholder="EAAB..."
                className="w-full px-3 py-2 border border-border rounded-lg text-sm text-text-primary"
              />
            </div>
          </div>
          <div className="flex justify-end gap-2">
            <button onClick={reset} className="px-3 py-1.5 rounded-lg text-sm text-text-secondary hover:bg-surface">Cancel</button>
            <button
              onClick={connectMetaNow}
              disabled={pending}
              className="px-4 py-1.5 rounded-lg text-sm font-medium bg-accent text-white hover:bg-accent-hover flex items-center gap-1.5 disabled:opacity-50"
            >
              {connectMeta.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Link2 className="w-4 h-4" />}
              Connect
            </button>
          </div>
          <p className="text-[11px] text-text-muted">
            The token is verified against the Graph API and stored encrypted. The account&apos;s token is never exposed again.
          </p>
        </div>
      )}

      {form === 'google' && (
        <div className="px-6 py-4 border-b border-border bg-surface/50 space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-xs font-medium text-text-secondary mb-1.5">Customer ID</label>
              <input
                value={gCustomerId}
                onChange={(e) => setGCustomerId(e.target.value)}
                placeholder="123-456-7890"
                className="w-full px-3 py-2 border border-border rounded-lg text-sm text-text-primary"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-text-secondary mb-1.5">OAuth refresh token</label>
              <input
                value={gRefresh}
                onChange={(e) => setGRefresh(e.target.value)}
                type="password"
                placeholder="1//0g..."
                className="w-full px-3 py-2 border border-border rounded-lg text-sm text-text-primary"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-text-secondary mb-1.5">Login customer ID <span className="text-text-muted font-normal">(MCC, optional)</span></label>
              <input
                value={gLoginId}
                onChange={(e) => setGLoginId(e.target.value)}
                placeholder="098-765-4321"
                className="w-full px-3 py-2 border border-border rounded-lg text-sm text-text-primary"
              />
            </div>
          </div>
          <div className="flex justify-end gap-2">
            <button onClick={reset} className="px-3 py-1.5 rounded-lg text-sm text-text-secondary hover:bg-surface">Cancel</button>
            <button
              onClick={connectGoogleNow}
              disabled={pending}
              className="px-4 py-1.5 rounded-lg text-sm font-medium bg-accent text-white hover:bg-accent-hover flex items-center gap-1.5 disabled:opacity-50"
            >
              {connectGoogle.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Link2 className="w-4 h-4" />}
              Connect
            </button>
          </div>
          <p className="text-[11px] text-text-muted">
            Needs the server-side Google Ads OAuth client &amp; developer token. The refresh token is verified via the
            API and stored encrypted.
          </p>
        </div>
      )}

      {connections.isLoading ? (
        <div className="p-8 flex items-center justify-center text-text-muted"><Loader2 className="w-5 h-5 animate-spin" /></div>
      ) : list.length === 0 ? (
        <div className="p-8 text-center text-sm text-text-secondary">No ad accounts connected yet.</div>
      ) : (
        <div className="divide-y divide-border">
          {list.map(c => (
            <div key={c.id} className="px-6 py-3 flex items-center justify-between gap-4">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium text-heading capitalize">{c.platform}</span>
                  <span className={cn(
                    'text-[11px] px-1.5 py-0.5 rounded',
                    c.status === 'active' ? 'bg-green-50 text-green-700' : 'bg-amber-50 text-amber-700',
                  )}>{c.status}</span>
                </div>
                <p className="text-xs text-text-muted truncate">
                  {c.externalAccountId}
                  {c.lastSyncedAt ? ` · synced ${new Date(c.lastSyncedAt).toLocaleString()}` : ' · never synced'}
                </p>
              </div>
              <button
                onClick={() => sync(c.id)}
                disabled={syncConn.isPending}
                className="px-3 py-1.5 rounded-lg text-sm font-medium border border-border text-text-primary hover:bg-surface flex items-center gap-1.5 disabled:opacity-50 shrink-0"
              >
                <RefreshCw className={cn('w-4 h-4', syncConn.isPending && 'animate-spin')} /> Sync
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
