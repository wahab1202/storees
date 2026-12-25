import { describe, it, expect } from 'vitest'
import { normalizeRazorpay, splitName } from './razorpayNormalize.js'

describe('splitName', () => {
  it('splits full name into first/last', () => {
    expect(splitName('Gaurav Kumar')).toEqual({ first_name: 'Gaurav', last_name: 'Kumar' })
    expect(splitName('Gaurav')).toEqual({ first_name: 'Gaurav' })
    expect(splitName('Gaurav Kumar Sharma')).toEqual({ first_name: 'Gaurav', last_name: 'Kumar Sharma' })
    expect(splitName('')).toEqual({})
    expect(splitName(null)).toEqual({})
  })
})

describe('normalizeRazorpay', () => {
  it('payment.captured → order_placed with payment-entity contact + paise→major', () => {
    const res = normalizeRazorpay('payment.captured', {
      payload: { payment: { entity: { id: 'pay_1', email: 'a@b.com', contact: '+919000090000', amount: 49900, order_id: 'order_9' } } },
    })
    expect(res?.eventName).toBe('order_placed')
    expect(res?.payload.email).toBe('a@b.com')
    expect(res?.payload.phone).toBe('+919000090000')
    expect(res?.payload.order_id).toBe('order_9')
    expect(res?.payload.total).toBe(499)
    expect(res?.payload.source).toBe('razorpay_magic_checkout')
  })

  it('order.paid → prefers order.customer_details (name split, city/state, address)', () => {
    const res = normalizeRazorpay('order.paid', {
      payload: {
        order: { entity: { id: 'order_9', amount: 125000, customer_details: {
          name: 'Gaurav Kumar', email: 'g@k.com', contact: '+919111122222',
          shipping_address: { name: 'Gaurav Kumar', city: 'Chennai', state: 'Tamil Nadu', zipcode: '600001' },
        } } },
        payment: { entity: { id: 'pay_1', email: 'fallback@x.com', contact: '+910000000000' } },
      },
    })
    expect(res?.eventName).toBe('order_placed')
    expect(res?.payload.phone).toBe('+919111122222') // customer_details wins over payment
    expect(res?.payload.email).toBe('g@k.com')
    expect(res?.payload.first_name).toBe('Gaurav')
    expect(res?.payload.last_name).toBe('Kumar')
    expect(res?.payload.city).toBe('Chennai')
    expect(res?.payload.region).toBe('Tamil Nadu')
    expect(res?.payload.total).toBe(1250)
    expect(res?.payload.order_id).toBe('order_9')
  })

  it('order.created → checkout_started (abandonment / phone capture)', () => {
    const res = normalizeRazorpay('order.created', {
      payload: { order: { entity: { id: 'order_ab', amount: 30000, customer_details: { contact: '+919222233333' } } } },
    })
    expect(res?.eventName).toBe('checkout_started')
    expect(res?.payload.checkout_id).toBe('order_ab')
    expect(res?.payload.phone).toBe('+919222233333')
    expect(res?.payload.total).toBe(300)
  })

  it('order.placed (COD) → order_placed', () => {
    const res = normalizeRazorpay('order.placed', {
      payload: { order: { entity: { id: 'order_cod', amount: 50100, customer_details: { contact: '+919333344444' } } } },
    })
    expect(res?.eventName).toBe('order_placed')
    expect(res?.payload.total).toBe(501)
  })

  it('returns null when no phone or email to identify the buyer', () => {
    expect(normalizeRazorpay('order.paid', { payload: { order: { entity: { id: 'o', amount: 100 } } } })).toBeNull()
  })

  it('returns null for unmapped events', () => {
    expect(normalizeRazorpay('payment.failed', { payload: { payment: { entity: { contact: '+91900', amount: 100 } } } })).toBeNull()
    expect(normalizeRazorpay('refund.created', {})).toBeNull()
  })
})
