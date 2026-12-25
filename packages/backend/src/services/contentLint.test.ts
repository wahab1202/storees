import { describe, it, expect } from 'vitest'
import { lintCampaignContent, blockingFindings } from './contentLint.js'

const GOOD_HTML = '<p>Hello! Here is our big weekend sale with lots of great deals picked for you.</p>' +
  '<a href="{{unsubscribe_url}}">Unsubscribe</a>'
const GOOD_TEXT = 'Hello! Here is our big weekend sale with lots of great deals. Unsubscribe anytime.'

describe('contentLint — blocking (error) findings', () => {
  it('empty subject is a blocking error', () => {
    const b = blockingFindings(lintCampaignContent({ subject: '', html: GOOD_HTML, text: GOOD_TEXT }))
    expect(b.map(f => f.code)).toContain('subject_empty')
  })

  it('empty body is a blocking error', () => {
    const b = blockingFindings(lintCampaignContent({ subject: 'Weekend sale', html: '', text: GOOD_TEXT }))
    expect(b.map(f => f.code)).toContain('html_empty')
  })

  it('missing unsubscribe link is a blocking error', () => {
    const b = blockingFindings(lintCampaignContent({
      subject: 'Weekend sale',
      html: '<p>Hello! Here is our big weekend sale with lots of great deals picked for you.</p>',
      text: GOOD_TEXT,
    }))
    expect(b.map(f => f.code)).toContain('no_unsubscribe_link')
  })

  it('a valid email has no blocking findings', () => {
    const b = blockingFindings(lintCampaignContent({ subject: 'Weekend sale', html: GOOD_HTML, text: GOOD_TEXT }))
    expect(b).toHaveLength(0)
  })
})

describe('contentLint — advisory (non-blocking) findings', () => {
  it('all-caps subject is a warning, not blocking', () => {
    const findings = lintCampaignContent({ subject: 'HUGE SALE NOW', html: GOOD_HTML, text: GOOD_TEXT })
    expect(findings.map(f => f.code)).toContain('subject_all_caps')
    expect(blockingFindings(findings).map(f => f.code)).not.toContain('subject_all_caps')
  })

  it('recognizes an in-body /u/ unsubscribe path (no error)', () => {
    const b = blockingFindings(lintCampaignContent({
      subject: 'Weekend sale',
      html: '<p>Hello! Here is our big weekend sale with lots of great deals picked for you.</p><a href="https://s.io/u/abc">Unsubscribe</a>',
      text: GOOD_TEXT,
    }))
    expect(b).toHaveLength(0)
  })
})
