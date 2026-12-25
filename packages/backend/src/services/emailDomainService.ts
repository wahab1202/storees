import { eq } from 'drizzle-orm'
import { db } from '../db/connection.js'
import { projectEmailSenders, projects } from '../db/schema.js'
import { getEmailProviderForProject, getRegisteredEmailProvider } from './emailProviderRegistry.js'

/**
 * Per-tenant sending domain management — PROVIDER-AGNOSTIC. Each project can
 * register a from-domain (e.g. mail.tenantbrand.com); DKIM/SPF reputation
 * accumulates against the tenant's own domain so one bad list never tanks
 * deliverability for the rest of the platform.
 *
 * The actual domain-identity calls live on the email provider (Resend, SES, …)
 * via the registry, so this service just: resolves the project's sending
 * provider, asks it to create / check the identity, and persists the handle +
 * verification stamp. Which provider is used follows the project's marketing
 * email provider (projects.email_marketing_provider).
 *
 * Lifecycle:
 *   1. registerDomain(projectId, 'mail.tenantbrand.com') → provider creates the
 *      identity, we store email_domain_provider(+_id) and the DNS records to show.
 *   2. Tenant publishes the records in their DNS (Cloudflare/Route53).
 *   3. checkDomainStatus(projectId) → provider reports status; on verified we
 *      stamp email_domain_verified_at. Until then, sends fall back to the shared
 *      pool (rate-capped + warm-up gated).
 */

export type DnsRecord = {
  type: string
  name: string
  value: string
  ttl?: number | string
  priority?: number
  status?: string
}

export type DomainStatusResult = {
  domainId: string
  domain: string
  status: string // 'not_started' | 'pending' | 'verified' | 'failed' | 'temporary_failure'
  records: DnsRecord[]
  verified: boolean
}

async function upsertDefaultSender(projectId: string, verifiedAt: Date | null = null) {
  const [project] = await db
    .select({
      id: projects.id,
      emailFromAddress: projects.emailFromAddress,
      emailFromName: projects.emailFromName,
    })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1)
  if (!project?.emailFromAddress) return

  await db
    .insert(projectEmailSenders)
    .values({
      projectId,
      address: project.emailFromAddress,
      displayName: project.emailFromName,
      verifiedAt,
    })
    .onConflictDoUpdate({
      target: [projectEmailSenders.projectId, projectEmailSenders.address],
      set: {
        displayName: project.emailFromName,
        verifiedAt,
        updatedAt: new Date(),
      },
    })
}

/** Resolve the project's sending provider + its config, and assert it supports domains. */
async function resolveDomainProvider(projectId: string) {
  const { provider: providerName, config } = await getEmailProviderForProject(projectId, 'promotional')
  const provider = getRegisteredEmailProvider(providerName)
  if (!provider.registerDomain || !provider.checkDomainStatus) {
    throw new Error(`Email provider "${providerName}" does not support per-tenant sending domains`)
  }
  return { providerName, config, provider }
}

/** Register a new sending domain with the project's provider and persist the handle.
 *  fromLocalPart is the inbox name (the part before @). We default to 'hello' rather
 *  than 'noreply' because mailbox providers treat unrepliable senders as a small
 *  negative trust signal — noreply raises the chance recipients hit "Mark as spam".
 */
export async function registerDomain(
  projectId: string,
  domain: string,
  fromName: string,
  fromLocalPart: string = 'hello',
): Promise<DomainStatusResult> {
  // Validate the domain shape early — provider errors are opaque.
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(domain)) {
    throw new Error(`Invalid domain format: ${domain}`)
  }
  // Accept the safe local-part subset that works everywhere.
  const safeLocal = fromLocalPart.trim().toLowerCase()
  if (!/^[a-z0-9._+-]{1,64}$/.test(safeLocal)) {
    throw new Error(`Invalid local-part: "${fromLocalPart}". Use letters, digits, dots, hyphens, underscores, plus.`)
  }

  const [project] = await db
    .select({ id: projects.id, emailDomainProviderId: projects.emailDomainProviderId, resendDomainId: projects.resendDomainId })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1)
  if (!project) throw new Error('Project not found')

  const { providerName, config, provider } = await resolveDomainProvider(projectId)
  const fromAddress = `${safeLocal}@${domain}`

  // Already registered → refresh status instead of creating a duplicate, and keep
  // the from-name/address in step with any edit.
  if (project.emailDomainProviderId ?? project.resendDomainId) {
    const existing = await checkDomainStatus(projectId)
    await db
      .update(projects)
      .set({ emailFromName: fromName, emailFromAddress: fromAddress, updatedAt: new Date() })
      .where(eq(projects.id, projectId))
    return existing
  }

  const reg = await provider.registerDomain!(domain, config)

  await db
    .update(projects)
    .set({
      emailDomainProvider: providerName,
      emailDomainProviderId: reg.providerDomainId,
      // Keep the legacy Resend column populated only when Resend is the provider.
      resendDomainId: providerName === 'resend' ? reg.providerDomainId : null,
      emailFromAddress: fromAddress,
      emailFromName: fromName,
      emailDomainVerifiedAt: null, // freshly registered — not yet verified
      updatedAt: new Date(),
    })
    .where(eq(projects.id, projectId))
  await upsertDefaultSender(projectId, null)

  return { domainId: reg.providerDomainId, domain, status: reg.status, records: reg.records, verified: reg.verified }
}

/** Refresh verification via the project's provider. On success, stamp email_domain_verified_at. */
export async function checkDomainStatus(projectId: string): Promise<DomainStatusResult> {
  const [project] = await db
    .select({
      id: projects.id,
      emailDomainProviderId: projects.emailDomainProviderId,
      resendDomainId: projects.resendDomainId,
      emailFromAddress: projects.emailFromAddress,
      emailDomainVerifiedAt: projects.emailDomainVerifiedAt,
    })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1)
  if (!project) throw new Error('Project not found')

  const providerDomainId = project.emailDomainProviderId ?? project.resendDomainId
  if (!providerDomainId) {
    throw new Error('No domain registered for this project — call registerDomain first')
  }
  const domain = project.emailFromAddress?.split('@')[1] ?? providerDomainId

  const { provider } = await resolveDomainProvider(projectId)
  const { config } = await getEmailProviderForProject(projectId, 'promotional')
  const result = await provider.checkDomainStatus!(providerDomainId, domain, config)

  // Stamp verified-at the first time we see it verified; clear it if the provider
  // reports otherwise, so a previously-verified-then-broken domain stops counting.
  if (result.verified && !project.emailDomainVerifiedAt) {
    const verifiedAt = new Date()
    await db.update(projects).set({ emailDomainVerifiedAt: verifiedAt, updatedAt: new Date() }).where(eq(projects.id, projectId))
    await upsertDefaultSender(projectId, verifiedAt)
  } else if (!result.verified && project.emailDomainVerifiedAt) {
    await db.update(projects).set({ emailDomainVerifiedAt: null, updatedAt: new Date() }).where(eq(projects.id, projectId))
    await upsertDefaultSender(projectId, null)
  } else {
    await upsertDefaultSender(projectId, project.emailDomainVerifiedAt)
  }

  return { domainId: providerDomainId, domain, status: result.status, records: result.records, verified: result.verified }
}
