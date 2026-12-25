import { eq } from 'drizzle-orm'
import { db } from '../db/connection.js'
import { projects } from '../db/schema.js'
import type { CampaignContentType } from '@storees/shared'

export type EmailAttachment = {
  filename: string
  content: string
  contentType: string
}

export type EmailSendCommand = {
  to: string
  subject: string
  html: string
  text?: string | null
  from?: string | null
  replyTo?: string | null
  cc?: string[]
  bcc?: string[]
  attachments?: EmailAttachment[]
}

export type EmailSendResult = {
  messageId: string
  provider: string
}

// Per-tenant sending-domain management (optional per provider). A provider that
// supports branded domains implements both: registerDomain creates the identity
// and returns the DNS records the tenant must publish; checkDomainStatus refreshes
// verification. providerDomainId is the provider's handle for the domain (Resend's
// domain id; for SES the domain name itself).
export type DomainDnsRecord = {
  type: string
  name: string
  value: string
  ttl?: number | string
  priority?: number
  status?: string
}
export type DomainRegistration = {
  providerDomainId: string
  records: DomainDnsRecord[]
  status: string // 'not_started' | 'pending' | 'verified' | 'failed'
  verified: boolean
}

export type EmailProvider = {
  name: string
  send(command: EmailSendCommand, config: Record<string, string>): Promise<EmailSendResult | null>
  registerDomain?(domain: string, config: Record<string, string>): Promise<DomainRegistration>
  checkDomainStatus?(providerDomainId: string, domain: string, config: Record<string, string>): Promise<DomainRegistration>
}

type EmailProviderConfig = {
  provider: string
  config: Record<string, string>
}

const providers = new Map<string, EmailProvider>()

// The provider used for system / no-project emails (signup verification, password
// reset) and as the cross-provider fallback. Defaults to 'resend' so behaviour is
// unchanged unless EMAIL_DEFAULT_PROVIDER is set (e.g. 'ses').
export function getDefaultEmailProvider(): string {
  return (process.env.EMAIL_DEFAULT_PROVIDER ?? 'resend').toLowerCase()
}

export function registerEmailProvider(provider: EmailProvider): void {
  providers.set(provider.name, provider)
  console.log(`[email] Registered provider: ${provider.name}`)
}

export async function getEmailProviderForProject(
  projectId: string | undefined,
  contentType: CampaignContentType | 'transactional' | 'promotional' = 'promotional',
): Promise<EmailProviderConfig> {
  if (!projectId) {
    return envFallback(getDefaultEmailProvider())
  }

  const [project] = await db
    .select({
      settings: projects.settings,
      emailMarketingProvider: projects.emailMarketingProvider,
      emailTransactionalProvider: projects.emailTransactionalProvider,
    })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1)

  const configuredProvider = contentType === 'transactional'
    ? project?.emailTransactionalProvider
    : project?.emailMarketingProvider
  const providerName = configuredProvider || getDefaultEmailProvider()
  const settings = (project?.settings ?? {}) as Record<string, unknown>
  const channels = (settings.channels ?? {}) as Record<string, { provider?: string; config?: Record<string, string> }>
  const emailChannel = channels.email
  const config = emailChannel?.provider === providerName ? emailChannel.config ?? {} : {}

  return {
    provider: providerName,
    config: {
      ...envConfig(providerName),
      ...config,
    },
  }
}

export function getRegisteredEmailProvider(name: string): EmailProvider {
  const provider = providers.get(name)
  if (!provider) {
    throw new Error(`Email provider "${name}" is not registered`)
  }
  return provider
}

function envFallback(provider: string): EmailProviderConfig {
  return { provider, config: envConfig(provider) }
}

function envConfig(provider: string): Record<string, string> {
  switch (provider) {
    case 'resend':
      return {
        apiKey: process.env.RESEND_API_KEY ?? '',
        fromEmail: process.env.FROM_EMAIL ?? 'Storees <noreply@storees.app>',
      }
    case 'sendgrid':
      return {
        apiKey: process.env.SENDGRID_API_KEY ?? '',
        fromEmail: process.env.FROM_EMAIL ?? 'Storees <noreply@storees.app>',
      }
    case 'mailgun':
      return {
        apiKey: process.env.MAILGUN_API_KEY ?? '',
        domain: process.env.MAILGUN_DOMAIN ?? '',
        baseUrl: process.env.MAILGUN_BASE_URL ?? '',
        fromEmail: process.env.FROM_EMAIL ?? 'Storees <noreply@storees.app>',
      }
    case 'postmark':
      return {
        serverToken: process.env.POSTMARK_SERVER_TOKEN ?? process.env.POSTMARK_API_KEY ?? '',
        fromEmail: process.env.FROM_EMAIL ?? 'Storees <noreply@storees.app>',
      }
    case 'ses':
      return {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? '',
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? '',
        sessionToken: process.env.AWS_SESSION_TOKEN ?? '',
        region: process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? 'us-east-1',
        fromEmail: process.env.FROM_EMAIL ?? 'Storees <noreply@storees.app>',
      }
    default:
      return {}
  }
}
