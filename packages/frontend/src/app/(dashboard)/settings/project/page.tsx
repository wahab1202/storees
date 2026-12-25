'use client'

import { useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { PageHeader } from '@/components/layout/PageHeader'
import { NumberInput } from '@/components/ui/NumberInput'
import {
  useProjects,
  useUpdateProjectFeatures,
  useEmailDomain,
  useRegisterEmailDomain,
  useFrequencyCaps,
  useUpdateFrequencyCaps,
  useRazorpayConfig,
  useSaveRazorpayConfig,
  type EmailDnsRecord,
  type FrequencyCaps,
} from '@/hooks/useProjects'
import { getProjectId } from '@/lib/project'
import { api } from '@/lib/api'
import { cn } from '@/lib/utils'
import { Loader2, CheckCircle2, AlertCircle, Copy, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'

export default function ProjectSettingsPage() {
  const { data: projectsResp, isLoading } = useProjects()
  const projects = projectsResp?.data ?? []

  let activeId: string | null = null
  try {
    activeId = getProjectId()
  } catch {
    // no active project
  }

  const project = projects.find(p => p.id === activeId) ?? null
  const updateFeatures = useUpdateProjectFeatures(activeId ?? '')

  const [agentScoped, setAgentScoped] = useState(false)
  useEffect(() => {
    setAgentScoped(!!project?.features?.agentScopedAccess)
  }, [project?.id, project?.features?.agentScopedAccess])

  if (isLoading) {
    return (
      <div className="flex items-center gap-2 py-8 text-sm text-slate-500">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading project settings…
      </div>
    )
  }

  if (!project) {
    return (
      <div className="rounded-lg border border-slate-200 bg-white p-6 text-sm text-slate-600">
        No active project selected.
      </div>
    )
  }

  const handleToggleAgentScoped = (next: boolean) => {
    setAgentScoped(next)
    updateFeatures.mutate(
      { agentScopedAccess: next },
      {
        onSuccess: () => {
          toast.success(next ? 'Dealer-scoped access enabled' : 'Dealer-scoped access disabled')
        },
        onError: (err: Error) => {
          setAgentScoped(!next) // revert
          toast.error(err.message || 'Failed to update setting')
        },
      },
    )
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Project Settings"
        description={`Per-project configuration for ${project.name}`}
      />

      <section className="rounded-lg border border-slate-200 bg-white">
        <header className="px-6 py-4 border-b border-slate-200">
          <h2 className="text-base font-semibold text-slate-900">B2B / Dealer access</h2>
          <p className="mt-1 text-sm text-slate-500">
            Required for distributors with multi-region/dealer hierarchies (e.g. GowelMart).
          </p>
        </header>

        <div className="px-6 py-5 flex items-start justify-between gap-6">
          <div className="flex-1">
            <div className="text-sm font-medium text-slate-900">Enable dealer-scoped access</div>
            <p className="mt-1 text-sm text-slate-500">
              When enabled: agent/manager logins see only their assigned dealer&apos;s customers, the
              segment builder gains <strong>Dealer / Region / City</strong> filters, and the Dealers
              and Team settings tabs become available.
            </p>
          </div>

          <Toggle
            checked={agentScoped}
            onChange={handleToggleAgentScoped}
            disabled={updateFeatures.isPending}
          />
        </div>
      </section>

      <EmailDomainSection projectId={project.id} projectName={project.name} />

      <FrequencyCapsSection projectId={project.id} />

      <RazorpaySection projectId={project.id} />
    </div>
  )
}

function RazorpaySection({ projectId }: { projectId: string }) {
  const { data: resp, isLoading } = useRazorpayConfig(projectId)
  const save = useSaveRazorpayConfig(projectId)
  const cfg = resp?.data
  const [secret, setSecret] = useState('')

  const endpointUrl = cfg?.endpointUrl ?? ''

  const handleSave = () => {
    const v = secret.trim()
    if (!v) { toast.error('Enter the webhook secret from the Razorpay Dashboard'); return }
    save.mutate(v, {
      onSuccess: () => { setSecret(''); toast.success('Razorpay webhook secret saved') },
      onError: (err: Error) => toast.error(err.message || 'Failed to save'),
    })
  }

  return (
    <section className="rounded-lg border border-slate-200 bg-white">
      <header className="px-6 py-4 border-b border-slate-200">
        <h2 className="text-base font-semibold text-slate-900">Razorpay Magic Checkout</h2>
        <p className="mt-1 text-sm text-slate-500">
          Capture orders + buyer phone numbers from Razorpay Magic Checkout. Add the endpoint
          below as a webhook in your Razorpay Dashboard, then paste its secret here.
        </p>
      </header>
      <div className="px-6 py-5 space-y-4">
        {isLoading ? (
          <div className="flex items-center gap-2 text-sm text-slate-500"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</div>
        ) : (
          <>
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1.5">Webhook endpoint URL</label>
              <div className="flex items-center gap-2">
                <input
                  readOnly
                  value={endpointUrl}
                  className="flex-1 px-3 py-2 border border-slate-200 rounded-lg text-sm bg-slate-50 text-slate-600"
                />
                <button
                  type="button"
                  onClick={() => { navigator.clipboard?.writeText(endpointUrl).then(() => toast.success('Copied')).catch(() => {}) }}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-sm rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50"
                >
                  <Copy className="h-4 w-4" /> Copy
                </button>
              </div>
              <p className="mt-1.5 text-xs text-slate-500">
                In Razorpay Dashboard → Settings → Webhooks, add this URL for events:
                order.paid, payment.captured, order.placed, order.created.
              </p>
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1.5">Webhook secret</label>
              <div className="flex items-center gap-2">
                <input
                  type="password"
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                  placeholder={cfg?.configured ? '•••••••• (configured — enter a new value to replace)' : 'Paste the secret you set on Razorpay'}
                  className="flex-1 px-3 py-2 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
                <button
                  type="button"
                  onClick={handleSave}
                  disabled={save.isPending}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  {save.isPending && <Loader2 className="h-4 w-4 animate-spin" />} Save
                </button>
              </div>
              <p className="mt-1.5 text-xs flex items-center gap-1.5">
                {cfg?.configured
                  ? <span className="text-emerald-600 inline-flex items-center gap-1"><CheckCircle2 className="h-3.5 w-3.5" /> Connected — webhooks will be verified.</span>
                  : <span className="text-slate-500 inline-flex items-center gap-1"><AlertCircle className="h-3.5 w-3.5" /> Not configured yet.</span>}
              </p>
            </div>
          </>
        )}
      </div>
    </section>
  )
}

function FrequencyCapsSection({ projectId }: { projectId: string }) {
  const { data: capsResp, isLoading } = useFrequencyCaps(projectId)
  const update = useUpdateFrequencyCaps(projectId)

  const channels: Array<{ key: keyof FrequencyCaps; label: string; help: string }> = [
    { key: 'whatsapp_marketing', label: 'WhatsApp marketing',  help: 'Meta recommends ≤2 per week to keep WABA quality HIGH.' },
    { key: 'sms_marketing',      label: 'SMS marketing',       help: 'TRAI guidance: don’t exceed 5 per week or carriers throttle.' },
    { key: 'email_marketing',    label: 'Email marketing',     help: 'Per-day cap; bounce/complaint rates rise sharply above 1/day.' },
    { key: 'push_marketing',     label: 'Push marketing',      help: 'Per-day cap; iOS notifications get hidden after a few in-day.' },
  ]

  const [form, setForm] = useState<FrequencyCaps>({})
  useEffect(() => {
    if (capsResp?.data?.frequencyCaps) setForm(capsResp.data.frequencyCaps)
  }, [capsResp?.data?.frequencyCaps])

  const handleSave = () => {
    update.mutate(form, {
      onSuccess: () => toast.success('Frequency caps updated'),
      onError: (err: Error) => toast.error(err.message || 'Failed to update'),
    })
  }

  return (
    <section className="rounded-lg border border-slate-200 bg-white">
      <header className="px-6 py-4 border-b border-slate-200">
        <h2 className="text-base font-semibold text-slate-900">Frequency caps</h2>
        <p className="mt-1 text-sm text-slate-500">
          Maximum marketing messages per channel per customer in a rolling window. Transactional sends
          (order receipts, OTPs) bypass these caps. Set <code className="text-xs bg-slate-100 px-1 rounded">max = 0</code> to disable a channel’s cap.
        </p>
      </header>

      <div className="px-6 py-5 space-y-3">
        {isLoading ? (
          <div className="flex items-center gap-2 text-sm text-slate-500">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading…
          </div>
        ) : (
          <>
            {channels.map(({ key, label, help }) => {
              const cap = form[key] ?? { perDays: 7, max: 1 }
              return (
                <div key={key} className="flex flex-col sm:flex-row sm:items-center gap-3 sm:gap-4 py-2 border-b border-slate-100 last:border-0">
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-medium text-slate-900">{label}</div>
                    <div className="text-xs text-slate-500 mt-0.5">{help}</div>
                  </div>
                  <div className="flex items-center gap-2 text-sm">
                    <span className="text-slate-600">Max</span>
                    <NumberInput
                      min={0}
                      max={100}
                      value={cap.max}
                      onChange={n => setForm(f => ({ ...f, [key]: { ...cap, max: n ?? 0 } }))}
                      className="w-16 px-2 py-1 border border-slate-300 rounded text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500"
                    />
                    <span className="text-slate-600">per</span>
                    <NumberInput
                      min={1}
                      max={90}
                      value={cap.perDays}
                      onChange={n => setForm(f => ({ ...f, [key]: { ...cap, perDays: n ?? 1 } }))}
                      className="w-16 px-2 py-1 border border-slate-300 rounded text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500"
                    />
                    <span className="text-slate-600">{cap.perDays === 1 ? 'day' : 'days'}</span>
                  </div>
                </div>
              )
            })}

            <div className="pt-2">
              <button
                onClick={handleSave}
                disabled={update.isPending}
                className="inline-flex items-center gap-2 px-4 py-2 bg-indigo-600 text-white text-sm font-medium rounded-md hover:bg-indigo-700 disabled:opacity-60"
              >
                {update.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
                Save caps
              </button>
            </div>
          </>
        )}
      </div>
    </section>
  )
}

function EmailDomainSection({ projectId, projectName }: { projectId: string; projectName: string }) {
  const qc = useQueryClient()
  const { data: domainResp, isLoading } = useEmailDomain(projectId)
  const registerDomain = useRegisterEmailDomain(projectId)
  const status = domainResp?.data ?? null

  const [domain, setDomain] = useState('')
  const [fromName, setFromName] = useState(projectName)
  const [fromLocalPart, setFromLocalPart] = useState('hello')
  const [refreshing, setRefreshing] = useState(false)

  useEffect(() => {
    if (status?.fromName) setFromName(status.fromName)
  }, [status?.fromName])

  // Mailbox providers (Gmail in particular) treat unrepliable senders as a
  // negative trust signal — recipients who can't reply hit "Mark as spam"
  // more often. Resend's Insights tab flags this. Warn loudly but don't block.
  const isNoReplyPattern = /^(no-?reply|donot-?reply|do-?not-?reply)/i.test(fromLocalPart.trim())

  const handleRegister = () => {
    if (!domain.trim()) {
      toast.error('Enter a domain')
      return
    }
    if (!fromName.trim()) {
      toast.error('Enter a from-name')
      return
    }
    if (!fromLocalPart.trim()) {
      toast.error('Enter an inbox name')
      return
    }
    registerDomain.mutate(
      {
        domain: domain.trim().toLowerCase(),
        fromName: fromName.trim(),
        fromLocalPart: fromLocalPart.trim().toLowerCase(),
      },
      {
        onSuccess: () => toast.success('Domain registered. Add the DNS records below to verify.'),
        onError: (err: Error) => toast.error(err.message || 'Failed to register domain'),
      },
    )
  }

  const handleRefresh = async () => {
    setRefreshing(true)
    try {
      // Force a re-fetch from Resend
      await api.get(`/api/onboarding/projects/${projectId}/email-domain`)
      await qc.invalidateQueries({ queryKey: ['email-domain', projectId] })
      toast.success('Status refreshed')
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setRefreshing(false)
    }
  }

  return (
    <section className="rounded-lg border border-slate-200 bg-white">
      <header className="px-6 py-4 border-b border-slate-200">
        <h2 className="text-base font-semibold text-slate-900">Email sending domain</h2>
        <p className="mt-1 text-sm text-slate-500">
          Send marketing email from your own domain. DKIM/SPF reputation accumulates against your
          brand, not the shared Storees pool — required before high-volume campaigns.
        </p>
      </header>

      <div className="px-6 py-5">
        {isLoading ? (
          <div className="flex items-center gap-2 text-sm text-slate-500">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading domain status…
          </div>
        ) : !status?.registered ? (
          <div className="space-y-4">
            <div className="rounded-md border border-amber-200 bg-amber-50 p-3 flex gap-3 items-start">
              <AlertCircle className="h-5 w-5 text-amber-600 flex-shrink-0 mt-0.5" />
              <div className="text-sm text-amber-900">
                <strong>No sending domain registered.</strong> Campaigns from this project will use
                the shared Storees pool, which is rate-capped to protect platform reputation. Register
                your own domain to send at full volume.
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="block text-sm">
                <span className="block font-medium text-slate-700 mb-1">Domain (subdomain recommended)</span>
                <input
                  type="text"
                  value={domain}
                  onChange={e => setDomain(e.target.value)}
                  placeholder="mail.yourbrand.com"
                  className="w-full px-3 py-2 border border-slate-300 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500"
                />
              </label>
              <label className="block text-sm">
                <span className="block font-medium text-slate-700 mb-1">From name (display name)</span>
                <input
                  type="text"
                  value={fromName}
                  onChange={e => setFromName(e.target.value)}
                  placeholder="Your Brand"
                  className="w-full px-3 py-2 border border-slate-300 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500"
                />
              </label>
            </div>

            <div>
              <label className="block text-sm">
                <span className="block font-medium text-slate-700 mb-1">Inbox name</span>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={fromLocalPart}
                    onChange={e => setFromLocalPart(e.target.value)}
                    placeholder="hello"
                    className={cn(
                      'w-32 px-3 py-2 border rounded-md text-sm font-mono focus:outline-none focus:ring-2',
                      isNoReplyPattern
                        ? 'border-amber-400 focus:ring-amber-400/30 focus:border-amber-500'
                        : 'border-slate-300 focus:ring-indigo-500/30 focus:border-indigo-500',
                    )}
                  />
                  <span className="text-sm text-slate-500 font-mono">
                    @{domain || 'mail.yourbrand.com'}
                  </span>
                </div>
              </label>
              {isNoReplyPattern ? (
                <div className="mt-2 rounded-md border border-amber-300 bg-amber-50 p-3 flex gap-2 items-start">
                  <AlertCircle className="h-4 w-4 text-amber-600 flex-shrink-0 mt-0.5" />
                  <div className="text-xs text-amber-900">
                    <strong>Avoid &ldquo;noreply&rdquo;.</strong> Mailbox providers (Gmail especially) treat
                    unrepliable senders as a small negative trust signal — recipients who can&apos;t reply
                    hit &ldquo;Mark as spam&rdquo; more often, hurting your domain&apos;s reputation over time.
                    Use a real, monitored address like <code className="bg-amber-100 px-1 rounded">hello</code>,
                    {' '}<code className="bg-amber-100 px-1 rounded">team</code>, or
                    {' '}<code className="bg-amber-100 px-1 rounded">support</code>. Set up forwarding to a
                    real inbox so replies actually reach a human.
                  </div>
                </div>
              ) : (
                <p className="mt-1.5 text-xs text-slate-500">
                  The inbox name shown to recipients. Pick something humans can reply to (e.g.{' '}
                  <code className="bg-slate-100 px-1 rounded">hello</code> or{' '}
                  <code className="bg-slate-100 px-1 rounded">team</code>) — don&apos;t use{' '}
                  <code className="bg-slate-100 px-1 rounded">noreply</code>.
                </p>
              )}
            </div>

            <button
              onClick={handleRegister}
              disabled={registerDomain.isPending}
              className="inline-flex items-center gap-2 px-4 py-2 bg-indigo-600 text-white text-sm font-medium rounded-md hover:bg-indigo-700 disabled:opacity-60 disabled:cursor-not-allowed"
            >
              {registerDomain.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
              Register with Resend
            </button>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="flex items-center justify-between gap-4">
              <div>
                <div className="text-sm font-medium text-slate-900">{status.domain}</div>
                <div className="text-sm text-slate-500">
                  Sending as <code className="text-xs bg-slate-100 px-1.5 py-0.5 rounded">{status.fromName} &lt;{status.fromAddress}&gt;</code>
                </div>
              </div>
              <StatusBadge verified={status.verified} status={status.status} />
            </div>

            {!status.verified && (
              <>
                <div className="rounded-md border border-blue-200 bg-blue-50 p-3 text-sm text-blue-900">
                  Add the DNS records below to your domain&apos;s DNS provider (Cloudflare, Route53,
                  Google Domains, etc.). Verification typically takes 5-30 minutes after the records
                  propagate.
                </div>

                <DnsRecordTable records={status.records} />

                <button
                  onClick={handleRefresh}
                  disabled={refreshing}
                  className="inline-flex items-center gap-2 px-4 py-2 border border-slate-300 text-slate-700 text-sm font-medium rounded-md hover:bg-slate-50 disabled:opacity-60"
                >
                  <RefreshCw className={cn('h-4 w-4', refreshing && 'animate-spin')} />
                  Check verification status
                </button>
              </>
            )}

            {status.verified && (
              <div className="rounded-md border border-emerald-200 bg-emerald-50 p-3 flex gap-3 items-start">
                <CheckCircle2 className="h-5 w-5 text-emerald-600 flex-shrink-0 mt-0.5" />
                <div className="text-sm text-emerald-900">
                  <strong>Domain verified.</strong> Future campaigns will send from{' '}
                  <code>{status.fromAddress}</code> with full DKIM/SPF authentication.
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  )
}

function StatusBadge({ verified, status }: { verified: boolean; status: string }) {
  if (verified) {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-emerald-100 text-emerald-700">
        <CheckCircle2 className="h-3.5 w-3.5" /> Verified
      </span>
    )
  }
  if (status === 'failed' || status === 'temporary_failure') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-red-100 text-red-700">
        <AlertCircle className="h-3.5 w-3.5" /> Failed
      </span>
    )
  }
  return (
    <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-amber-100 text-amber-700">
      <Loader2 className="h-3.5 w-3.5" /> Pending
    </span>
  )
}

function DnsRecordTable({ records }: { records: EmailDnsRecord[] }) {
  if (records.length === 0) return null

  const copy = (val: string) => {
    navigator.clipboard.writeText(val)
    toast.success('Copied')
  }

  return (
    <div className="border border-slate-200 rounded-md overflow-hidden">
      <table className="w-full text-sm">
        <thead className="bg-slate-50 text-slate-500 text-xs uppercase tracking-wide">
          <tr>
            <th className="px-3 py-2 text-left font-medium">Type</th>
            <th className="px-3 py-2 text-left font-medium">Name / Host</th>
            <th className="px-3 py-2 text-left font-medium">Value</th>
            <th className="px-3 py-2 text-left font-medium w-12"></th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {records.map((r, i) => (
            <tr key={i} className="hover:bg-slate-50">
              <td className="px-3 py-2 font-mono text-xs text-slate-600">{r.type}</td>
              <td className="px-3 py-2 font-mono text-xs text-slate-700 break-all">{r.name}</td>
              <td className="px-3 py-2 font-mono text-xs text-slate-700 break-all">{r.value}</td>
              <td className="px-3 py-2">
                <button
                  onClick={() => copy(r.value)}
                  title="Copy value"
                  className="text-slate-400 hover:text-slate-700"
                >
                  <Copy className="h-3.5 w-3.5" />
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function Toggle({
  checked,
  onChange,
  disabled,
}: {
  checked: boolean
  onChange: (next: boolean) => void
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        'relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2',
        checked ? 'bg-indigo-600' : 'bg-slate-300',
        disabled && 'opacity-60 cursor-not-allowed',
      )}
    >
      <span
        className={cn(
          'pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out',
          checked ? 'translate-x-5' : 'translate-x-0',
        )}
      />
    </button>
  )
}
