import { describe, it, expect } from 'vitest'
import { parseTouchpoint, buildFbc } from './adTouchpointParse.js'

describe('buildFbc', () => {
  it('formats fb.1.<ms>.<fbclid>', () => {
    expect(buildFbc('IwAR2abc', 1712248396000)).toBe('fb.1.1712248396000.IwAR2abc')
  })
})

describe('parseTouchpoint', () => {
  it('fbclid → meta, builds fbc, paid', () => {
    const r = parseTouchpoint({ fbclid: 'IwAR2abc', nowMs: 1712248396000 })
    expect(r.platform).toBe('meta')
    expect(r.clickIdType).toBe('fbclid')
    expect(r.clickId).toBe('IwAR2abc')
    expect(r.fbc).toBe('fb.1.1712248396000.IwAR2abc')
    expect(r.isPaid).toBe(true)
  })

  it('gclid → google, paid', () => {
    const r = parseTouchpoint({ gclid: 'Cj0K123' })
    expect(r.platform).toBe('google')
    expect(r.clickIdType).toBe('gclid')
    expect(r.isPaid).toBe(true)
  })

  it('paid UTM without a click id → platform from source, paid', () => {
    const r = parseTouchpoint({ utmSource: 'facebook', utmMedium: 'cpc', utmCampaign: 'summer' })
    expect(r.platform).toBe('meta')
    expect(r.clickId).toBeNull()
    expect(r.isPaid).toBe(true)
    expect(r.utmCampaign).toBe('summer')
  })

  it('organic/email UTMs are NOT paid', () => {
    expect(parseTouchpoint({ utmSource: 'newsletter', utmMedium: 'email' }).isPaid).toBe(false)
    expect(parseTouchpoint({ utmSource: 'blog', utmMedium: 'referral' }).isPaid).toBe(false)
  })

  it('no params → direct, not paid', () => {
    const r = parseTouchpoint({})
    expect(r.platform).toBe('direct')
    expect(r.isPaid).toBe(false)
  })

  it('parses click ids + utms from a landing URL', () => {
    const r = parseTouchpoint({ url: 'https://shop.com/sale?fbclid=AbC123&utm_source=fb&utm_medium=paidsocial&utm_campaign=120', nowMs: 1000 })
    expect(r.clickId).toBe('AbC123')
    expect(r.platform).toBe('meta')
    expect(r.utmMedium).toBe('paidsocial')
    expect(r.utmCampaign).toBe('120')
    expect(r.isPaid).toBe(true)
  })

  it('preserves fbclid case (not lowercased)', () => {
    expect(parseTouchpoint({ url: 'https://x.com/?fbclid=AbCdEf' }).clickId).toBe('AbCdEf')
  })

  it('gbraid/wbraid classify as google', () => {
    expect(parseTouchpoint({ gbraid: 'g1' }).platform).toBe('google')
    expect(parseTouchpoint({ wbraid: 'w1' }).clickIdType).toBe('wbraid')
  })
})
