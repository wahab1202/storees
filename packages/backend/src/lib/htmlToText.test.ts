import { describe, it, expect } from 'vitest'
import { htmlToPlainText } from './htmlToText.js'

describe('htmlToPlainText', () => {
  it('strips tags and keeps readable text', () => {
    expect(htmlToPlainText('<p>Hello <b>world</b></p>')).toBe('Hello world')
  })

  it('turns block/br tags into newlines', () => {
    expect(htmlToPlainText('<p>One</p><p>Two</p>')).toBe('One\nTwo')
    expect(htmlToPlainText('Line1<br>Line2')).toBe('Line1\nLine2')
  })

  it('keeps link URLs alongside their label', () => {
    expect(htmlToPlainText('<a href="https://x.com/u/123">Unsubscribe</a>')).toBe('Unsubscribe (https://x.com/u/123)')
  })

  it('emits the bare URL when the label already is the URL', () => {
    expect(htmlToPlainText('<a href="https://x.com">https://x.com</a>')).toBe('https://x.com')
  })

  it('decodes common HTML entities', () => {
    expect(htmlToPlainText('<p>Tom &amp; Jerry &lt;3 &quot;hi&quot;</p>')).toBe('Tom & Jerry <3 "hi"')
  })

  it('drops style/script content', () => {
    expect(htmlToPlainText('<style>p{color:red}</style><p>Visible</p><script>alert(1)</script>')).toBe('Visible')
  })

  it('collapses excess whitespace and blank lines', () => {
    expect(htmlToPlainText('<p>A</p>\n\n\n\n<p>B</p>')).toBe('A\n\nB')
  })

  it('returns empty string for empty input', () => {
    expect(htmlToPlainText('')).toBe('')
  })
})
