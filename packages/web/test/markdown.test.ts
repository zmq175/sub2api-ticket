// @vitest-environment jsdom
// DOMPurify does not sanitize correctly under happy-dom, so this suite runs in jsdom.
import { describe, expect, it } from 'vitest'
import { renderMarkdown } from '../src/markdown'

describe('renderMarkdown', () => {
  it('sanitizes script in markdown', () => {
    const out = renderMarkdown('hi <script>alert(1)</script> <img src=x onerror=alert(1)>')
    expect(out).not.toContain('<script')
    // raw HTML is escaped to inert text, so no real tag may carry an event handler
    expect(out).not.toMatch(/<[^>]*onerror\s*=/i)
    expect(out).not.toContain('<img')
  })

  it('does not let markdown images smuggle attributes', () => {
    const out = renderMarkdown('![x](x "t\\" onerror=\\"alert(1)")')
    const doc = new DOMParser().parseFromString(out, 'text/html')
    expect(doc.querySelectorAll('[onerror]').length).toBe(0)
  })

  it('renders raw html as escaped text', () => {
    expect(renderMarkdown('<b>x</b>')).toContain('&lt;b&gt;')
  })

  it('links open safely', () => {
    const out = renderMarkdown('[x](https://example.com)')
    expect(out).toContain('rel="noopener noreferrer nofollow"')
    expect(out).toContain('target="_blank"')
  })

  it('drops javascript: urls', () => {
    expect(renderMarkdown('[x](javascript:alert(1))')).not.toContain('javascript:')
  })

  it('renders gfm', () => {
    expect(renderMarkdown('~~a~~')).toContain('<del>a</del>')
  })
})
