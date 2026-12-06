import DOMPurify from 'dompurify'
import { Marked } from 'marked'

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const md = new Marked({
  gfm: true,
  breaks: true,
  // raw HTML in the source is shown as text, never interpreted
  renderer: { html: ({ text }) => escapeHtml(text) },
})

DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') {
    node.setAttribute('target', '_blank')
    node.setAttribute('rel', 'noopener noreferrer nofollow')
  }
})

export function renderMarkdown(src: string): string {
  const html = md.parse(src, { async: false })
  return DOMPurify.sanitize(html, { USE_PROFILES: { html: true } })
}
