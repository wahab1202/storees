import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '@/lib/api'
import { withProject } from '@/lib/project'

export type AdLevel = 'campaign' | 'adset' | 'ad'

export type AdPerfRow = {
  externalId: string
  name: string | null
  spend: number
  impressions: number
  clicks: number
  revenue: number
  conversions: number
  orders: number
  cac: number | null
  roas: number | null
  newConversions: number
  newOrders: number
  newCustomerCac: number | null
}

export type AdPerformance = {
  rows: AdPerfRow[]
  totals: Omit<AdPerfRow, 'externalId' | 'name'>
}

export type AdConnection = {
  id: string
  platform: string
  externalAccountId: string
  currency: string | null
  status: string
  lastSyncedAt: string | null
}

export type JourneyTouch = {
  id: string
  occurredAt: string
  platform: string
  clickIdType: string | null
  campaignExternalId: string | null
  campaignName: string | null
  utmSource: string | null
  utmMedium: string | null
  utmCampaign: string | null
  landingUrl: string | null
  creditedRevenue: number
}

export type CustomerJourney = {
  summary: {
    totalTouches: number
    paidTouches: number
    platforms: string[]
    firstTouchAt: string | null
    lastTouchAt: string | null
    attributedRevenue: number
    estAdCost: number
  }
  touchpoints: JourneyTouch[]
}

export function useAdPerformance(params: { since: string; until: string; level: AdLevel }) {
  return useQuery({
    queryKey: ['ad-performance', params.since, params.until, params.level],
    queryFn: () =>
      api.get<AdPerformance>(
        withProject('/api/attribution/performance', { since: params.since, until: params.until, level: params.level }),
      ),
  })
}

export function useAdConnections() {
  return useQuery({
    queryKey: ['ad-connections'],
    queryFn: () => api.get<AdConnection[]>(withProject('/api/attribution/connections')),
  })
}

export function useConnectMeta() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (data: { externalAccountId: string; accessToken: string }) =>
      api.post<unknown>(withProject('/api/attribution/connections/meta'), data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ad-connections'] }),
  })
}

export function useConnectGoogle() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (data: { externalAccountId: string; refreshToken: string; loginCustomerId?: string }) =>
      api.post<unknown>(withProject('/api/attribution/connections/google'), data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ad-connections'] }),
  })
}

export function useSyncConnection() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (connectionId: string) =>
      api.post<unknown>(withProject(`/api/attribution/connections/${connectionId}/sync`), {}),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['ad-connections'] })
      qc.invalidateQueries({ queryKey: ['ad-performance'] })
    },
  })
}

export type SegmentAdRow = {
  externalId: string
  name: string | null
  revenue: number
  conversions: number
  orders: number
  estCost: number
  cac: number | null
  roas: number | null
}

export type SegmentAdPerformance = {
  segmentId: string
  level: AdLevel
  rows: SegmentAdRow[]
  totals: { revenue: number; conversions: number; orders: number; estCost: number; cac: number | null; roas: number | null }
}

export type SegmentLeader = {
  segmentId: string
  topExternalId: string | null
  topName: string | null
  revenue: number
  orders: number
  segmentRevenue: number
}

export function useSegmentLeaders(level: AdLevel) {
  return useQuery({
    queryKey: ['ad-segment-leaders', level],
    queryFn: () => api.get<SegmentLeader[]>(withProject('/api/attribution/segment-leaders', { level })),
  })
}

export function useSegmentAdPerformance(segmentId: string | undefined, level: AdLevel) {
  return useQuery({
    queryKey: ['ad-segment-performance', segmentId, level],
    enabled: !!segmentId,
    queryFn: () => api.get<SegmentAdPerformance>(withProject(`/api/attribution/segments/${segmentId}/performance`, { level })),
  })
}

export type SpendOverviewDay = {
  date: string
  metaSpend: number
  googleSpend: number
  spend: number
  revenue: number
}

export type SpendOverview = {
  byDay: SpendOverviewDay[]
  totals: {
    spend: number
    metaSpend: number
    googleSpend: number
    impressions: number
    clicks: number
    revenue: number
    roas: number | null
  }
}

export function useSpendOverview(params: { since: string; until: string }) {
  return useQuery({
    queryKey: ['ad-spend-overview', params.since, params.until],
    queryFn: () =>
      api.get<SpendOverview>(withProject('/api/attribution/overview', { since: params.since, until: params.until })),
  })
}

export type CustomerAdCost = { touches: number; estAdCost: number; platforms: string[] }

/** Batch estimated ad cost for a page of customers. Keyed on the id set. */
export function useCustomerAdCosts(customerIds: string[]) {
  const key = [...customerIds].sort().join(',')
  return useQuery({
    queryKey: ['ad-customer-costs', key],
    enabled: customerIds.length > 0,
    queryFn: () => api.post<Record<string, CustomerAdCost>>(withProject('/api/attribution/customer-costs'), { customerIds }),
  })
}

export function useCustomerJourney(customerId: string | undefined) {
  return useQuery({
    queryKey: ['ad-journey', customerId],
    enabled: !!customerId,
    queryFn: () => api.get<CustomerJourney>(withProject(`/api/attribution/customers/${customerId}/journey`)),
  })
}
