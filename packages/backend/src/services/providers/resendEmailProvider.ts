import { Resend } from 'resend'
import type { EmailProvider, DomainDnsRecord } from '../emailProviderRegistry.js'

type ResendRecord = { type?: string; name?: string; value?: string; ttl?: string | number; priority?: number; status?: string }
function mapResendRecords(records: ResendRecord[] | undefined): DomainDnsRecord[] {
  return (records ?? []).map(r => ({
    type: r.type ?? 'CNAME',
    name: r.name ?? '',
    value: r.value ?? '',
    ttl: r.ttl,
    priority: r.priority,
    status: r.status,
  }))
}

const clients = new Map<string, Resend>()

function getClient(apiKey: string): Resend {
  const key = apiKey || ''
  let client = clients.get(key)
  if (!client) {
    if (!apiKey) {
      console.warn('RESEND_API_KEY not set — emails will not be sent')
    }
    client = new Resend(apiKey)
    clients.set(key, client)
  }
  return client
}

export const resendEmailProvider: EmailProvider = {
  name: 'resend',
  async send(command, config) {
    const { data, error } = await getClient(config.apiKey ?? '').emails.send({
      from: command.from || config.fromEmail || 'Storees <noreply@storees.app>',
      to: command.to,
      subject: command.subject,
      html: command.html,
      ...(command.text ? { text: command.text } : {}),
      ...(command.replyTo ? { replyTo: command.replyTo } : {}),
      ...(command.cc && command.cc.length > 0 ? { cc: command.cc } : {}),
      ...(command.bcc && command.bcc.length > 0 ? { bcc: command.bcc } : {}),
      ...(command.attachments && command.attachments.length > 0 ? { attachments: command.attachments } : {}),
    })

    if (error) {
      console.error('Resend error:', error)
      return null
    }

    return data?.id ? { messageId: data.id, provider: 'resend' } : null
  },

  async registerDomain(domain, config) {
    const { data, error } = await getClient(config.apiKey ?? '').domains.create({ name: domain })
    if (error || !data) {
      throw new Error(`Resend domain create failed: ${error?.message ?? 'unknown error'}`)
    }
    const d = data as { id: string; records?: ResendRecord[] }
    return { providerDomainId: d.id, records: mapResendRecords(d.records), status: 'pending', verified: false }
  },

  async checkDomainStatus(providerDomainId, _domain, config) {
    const { data, error } = await getClient(config.apiKey ?? '').domains.get(providerDomainId)
    if (error || !data) {
      throw new Error(`Resend domain lookup failed: ${error?.message ?? 'unknown error'}`)
    }
    const d = data as { id: string; status: string; records?: ResendRecord[] }
    return { providerDomainId: d.id, records: mapResendRecords(d.records), status: d.status, verified: d.status === 'verified' }
  },
}
