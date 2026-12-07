import {
  LOCALES,
  type Locale,
  TEMPLATE_KINDS,
  type TemplateDto,
  type TemplateKind,
  type TemplatePut,
} from '@sub2api-ticket/shared'
import { Marked, type Token, type Tokens } from 'marked'
import { atomic } from '../db/atomic'
import type { Db } from '../db/schema'
import type { AppDeps } from '../deps'
import { auditQuery } from '../domain/audit'
import { AppError } from '../errors'

export interface TemplateText {
  subject: string
  body: string
}

// ---------------------------------------------------------------- variables

const COMMON = [
  'site.name',
  'ticket.no',
  'ticket.subject',
  'ticket.status',
  'link',
  'recipient.name',
] as const
/** Kinds that may quote a reply. For `ticket_resolved` the values are empty when the ticket was
 *  resolved without a public reply (use a `{{#if reply.excerpt}}` section). */
const REPLY_KINDS: readonly TemplateKind[] = [
  'user_replied',
  'agent_replied',
  'info_requested',
  'ticket_created',
  'ticket_resolved',
]

export function isTemplateKind(v: string): v is TemplateKind {
  return (TEMPLATE_KINDS as readonly string[]).includes(v)
}
export function isLocale(v: string): v is Locale {
  return (LOCALES as readonly string[]).includes(v)
}

/** The only variable names a template of this kind may reference. */
export function templateVariables(kind: TemplateKind): string[] {
  if (kind === 'test') return ['site.name']
  const vars: string[] = [...COMMON]
  if (REPLY_KINDS.includes(kind)) vars.push('reply.excerpt', 'reply.author')
  if (kind === 'ticket_assigned') vars.push('actor.name')
  // `rating.link`: the ticket page at its rating form (the site address when links are off).
  if (kind === 'ticket_resolved') vars.push('rating.link')
  if (kind === 'digest') vars.push('updates')
  // `sla.target`: the deadline's name in the mail's language; `sla.overdue`: non-empty once the
  // deadline has passed (for `{{#if sla.overdue}}`).
  if (kind === 'sla_warning') vars.push('sla.target', 'sla.overdue')
  return vars
}

const VAR_RE = /\{\{\s*([^{}\s]*)\s*\}\}/g
/** `{{#if name}}` opens a section, `{{/if}}` closes it (see applySections). */
const SECTION_TAG_RE = /\{\{\s*#if\s+([^{}\s]*)\s*\}\}|\{\{\s*\/if\s*\}\}/g
const SECTION_RE = /\{\{\s*#if\s+([^{}\s]*)\s*\}\}([\s\S]*?)\{\{\s*\/if\s*\}\}/g

function invalid(message: string): AppError {
  return new AppError(422, 'TEMPLATE_INVALID', message)
}

/** Sections must name an allowed variable, be closed, and not nest. */
function validateSections(text: string, allowed: Set<string>): void {
  let open = false
  for (const m of text.matchAll(SECTION_TAG_RE)) {
    if (m[1] !== undefined) {
      if (open) throw invalid('{{#if}} sections cannot be nested')
      if (!allowed.has(m[1])) throw invalid(`Unknown variable: ${m[1]}`)
      open = true
    } else {
      if (!open) throw invalid('{{/if}} without a matching {{#if}}')
      open = false
    }
  }
  if (open) throw invalid('{{#if}} without a matching {{/if}}')
}

/** Throws 422 TEMPLATE_INVALID for unknown variables, malformed sections or a multi-line subject. */
export function validateTemplate(tpl: TemplateText, kind: TemplateKind): void {
  if (/[\r\n]/.test(tpl.subject)) throw invalid('Subject must be a single line')
  const allowed = new Set(templateVariables(kind))
  for (const text of [tpl.subject, tpl.body]) {
    validateSections(text, allowed)
    for (const m of text.replace(SECTION_TAG_RE, '').matchAll(VAR_RE)) {
      if (!allowed.has(m[1] ?? '')) throw invalid(`Unknown variable: ${m[1]}`)
    }
  }
}

/**
 * `{{#if name}}…{{/if}}`: the template text inside is kept when the value of `name` is not blank,
 * dropped otherwise. Applied to the template before any value is substituted, so values can never
 * open or close a section; the kept text is rendered (and escaped) like the rest of the template.
 */
function applySections(text: string, vars: Record<string, string>): string {
  return text.replace(SECTION_RE, (_m, name: string, inner: string) =>
    (vars[name] ?? '').trim() ? inner : '',
  )
}

// ---------------------------------------------------------------- rendering

const MD_SPECIAL = new Set([...'\\`*_{}[]()#+-.!|<>~='])

/** Backslash-escape every Markdown-significant character of a user-supplied value. */
export function escapeMarkdown(s: string): string {
  let out = ''
  for (const ch of s) out += MD_SPECIAL.has(ch) ? `\\${ch}` : ch
  return out
}

/** One line, single spaces, trimmed: a value can never start a block (heading, code, quote). */
export function flattenValue(s: string): string {
  return s
    .replace(/[\r\n\t\u2028\u2029]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** One Markdown list item (every part flattened and escaped), for the HTML part of `updates`. */
export function markdownListItem(parts: string[]): string {
  return `- ${parts.map((p) => escapeMarkdown(flattenValue(p))).join(' · ')}`
}

/** The same item for text/plain: flattened (one line, so it cannot start a block), unescaped. */
export function textListItem(parts: string[]): string {
  return `- ${parts.map(flattenValue).join(' · ')}`
}

const HTML_ESC: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}
function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => HTML_ESC[c] ?? c)
}

const isHttp = (href: string) => /^https?:\/\//i.test(href.trim())

// Dedicated instance: no global marked state is touched.
const md = new Marked({
  gfm: true,
  breaks: true,
  tokenizer: {
    // No bare-URL / <url> autolinks: user text never becomes a link. `[t](url)` still works.
    url: () => undefined,
    autolink: () => undefined,
  },
  renderer: {
    html(token) {
      return escapeHtml(token.text)
    },
    link(token) {
      const inner = this.parser.parseInline(token.tokens)
      if (!isHttp(token.href)) return inner
      return `<a href="${escapeHtml(token.href)}" style="color:#2563eb">${inner}</a>`
    },
    image(token) {
      const label = escapeHtml(token.text || token.href)
      if (!isHttp(token.href)) return label
      return `<a href="${escapeHtml(token.href)}" style="color:#2563eb">${label}</a>`
    },
  },
})

// ---------------------------------------------------------------- text/plain

/** `label: url`, or the bare url when the label is the url (or empty); non-http links keep only
 *  their label, as in the HTML part. */
function linkText(label: string, href: string): string {
  if (!isHttp(href)) return label
  const l = label.trim()
  return !l || l === href.trim() ? href : `${l}: ${href}`
}

function inlineText(tokens: Token[] | undefined): string {
  let out = ''
  for (const t of tokens ?? []) {
    switch (t.type) {
      case 'br':
        out += '\n'
        break
      case 'link':
        out += linkText(inlineText((t as Tokens.Link).tokens), (t as Tokens.Link).href)
        break
      case 'image':
        out += linkText((t as Tokens.Image).text, (t as Tokens.Image).href)
        break
      default: {
        // strong, em, del, text with children: just their text; escape, codespan, html, text:
        // their literal text (values were Markdown-escaped, so this gives them back verbatim).
        const children = (t as { tokens?: Token[] }).tokens
        out += children ? inlineText(children) : 'text' in t ? String(t.text) : t.raw
      }
    }
  }
  return out
}

const prefixLines = (s: string, first: string, rest: string) =>
  s
    .split('\n')
    .map((l, i) => (i === 0 ? first : rest) + l)
    .join('\n')

function blockTexts(tokens: Token[]): string[] {
  const blocks: string[] = []
  for (const t of tokens) {
    switch (t.type) {
      case 'space':
      case 'def':
        break
      case 'paragraph':
      case 'heading':
        blocks.push(inlineText((t as Tokens.Paragraph).tokens))
        break
      case 'text':
        blocks.push((t as Tokens.Text).tokens ? inlineText((t as Tokens.Text).tokens) : t.text)
        break
      case 'blockquote': {
        const inner = blockTexts((t as Tokens.Blockquote).tokens).join('\n\n')
        blocks.push(
          inner
            .split('\n')
            .map((l) => (l ? `> ${l}` : '>'))
            .join('\n'),
        )
        break
      }
      case 'list': {
        const list = t as Tokens.List
        const start = typeof list.start === 'number' ? list.start : 1
        blocks.push(
          list.items
            .map((item, i) => {
              const marker = list.ordered ? `${start + i}. ` : '- '
              const body = blockTexts(item.tokens).join('\n')
              return prefixLines(body, marker, ' '.repeat(marker.length))
            })
            .join('\n'),
        )
        break
      }
      case 'code':
        blocks.push((t as Tokens.Code).text)
        break
      case 'hr':
        blocks.push('---')
        break
      case 'table': {
        const tb = t as Tokens.Table
        blocks.push(
          [tb.header, ...tb.rows]
            .map((row) => row.map((cell) => inlineText(cell.tokens)).join(' | '))
            .join('\n'),
        )
        break
      }
      default: {
        const children = (t as { tokens?: Token[] }).tokens
        blocks.push(children ? inlineText(children) : 'text' in t ? String(t.text) : t.raw)
      }
    }
  }
  return blocks
}

/**
 * text/plain from the same (escaped) Markdown the HTML part is rendered from: template markup is
 * dropped (`**`, `_`, `#`, `[text](url)` → `text: url`), lists keep `- ` / `1. `, quotes keep `> `,
 * and values come back exactly as given (their Markdown escapes resolve to the literal characters,
 * nothing is HTML-escaped).
 */
export function markdownToText(markdown: string): string {
  return blockTexts(md.lexer(markdown))
    .join('\n\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Server-built absolute URLs, substituted as-is (checked by renderTemplate). */
const RAW_VARS = new Set(['link', 'rating.link'])

function substitute(
  text: string,
  vars: Record<string, string>,
  mapValue: (name: string, v: string) => string,
): string {
  return text.replace(VAR_RE, (_m, name: string) => mapValue(name, vars[name] ?? ''))
}

/** Who a mail is for, which decides how it can be turned off. */
export type MailFooter = 'staff' | 'requester' | 'status' | 'none'

/** Footer copy per audience. Staff switch mail off on their notification preferences page;
 *  requesters on the ticket page (or with the unsubscribe link); status notices always go out. */
export const MAIL_FOOTERS: Record<Exclude<MailFooter, 'none'>, Record<Locale, string>> = {
  staff: {
    zh: '你可以在工单中心的“通知偏好”页面选择接收哪些邮件通知。',
    en: 'You can choose which email notifications you get on the Notification preferences page of the ticket center.',
  },
  requester: {
    zh: '不想再收到回复通知？可以在工单页取消勾选“有新回复时邮件通知我”，或使用邮件客户端的退订功能。',
    en: 'To stop reply notifications, untick “Email me about new replies” on the ticket page, or use the unsubscribe option of your mail app.',
  },
  status: {
    zh: '工单状态变化（例如已解决）的通知始终发送，不能退订。',
    en: 'Notices about your ticket status, such as this one, are always sent.',
  },
}

/** Default audience per kind (previews, test mail); notification mails pass it explicitly. */
function footerFor(kind: TemplateKind): MailFooter {
  if (kind === 'test') return 'none'
  if (kind === 'ticket_resolved') return 'status'
  if (
    kind === 'ticket_created' ||
    kind === 'user_replied' ||
    kind === 'ticket_assigned' ||
    kind === 'sla_warning'
  ) {
    return 'staff'
  }
  return 'requester'
}

function layout(siteName: string, bodyHtml: string, footer: string | null): string {
  const foot = footer
    ? `\n<div style="padding:16px 24px;font-size:12px;color:#6b7280;">${escapeHtml(footer)}</div>`
    : ''
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f4f5f7;">
<div style="max-width:600px;margin:0 auto;padding:24px 12px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;color:#1f2937;">
<div style="background:#111827;color:#ffffff;padding:16px 24px;border-radius:8px 8px 0 0;font-size:18px;font-weight:600;">${escapeHtml(siteName)}</div>
<div style="background:#ffffff;padding:24px;font-size:15px;line-height:1.6;border:1px solid #e5e7eb;border-top:0;">${bodyHtml}</div>${foot}
</div>
</body></html>`
}

const SAFE_LINK = /^https?:\/\/[^\s()<>]+$/i

/**
 * `link` is substituted raw and must be an absolute http(s) URL built by the server; anything else
 * is a programming error and throws. `{{updates}}` (digest) is built here from `opts.updateItems`,
 * one list item per entry: `markdownListItem` for the HTML part, `textListItem` for text/plain.
 * A `vars.updates` string is ignored, so no caller can substitute raw Markdown.
 */
export function renderTemplate(
  tpl: TemplateText,
  vars: Record<string, string>,
  opts: { kind: TemplateKind; locale?: Locale; updateItems?: string[][]; footer?: MailFooter },
): { subject: string; text: string; html: string } {
  validateTemplate({ subject: tpl.subject.replace(/[\r\n]+/g, ' '), body: tpl.body }, opts.kind)
  const subjectTpl = applySections(tpl.subject, vars)
  const bodyTpl = applySections(tpl.body, vars)
  for (const name of RAW_VARS) {
    const v = vars[name]
    if (v !== undefined && !SAFE_LINK.test(v)) {
      throw new Error(
        `renderTemplate: ${name} must be an absolute http(s) URL without whitespace or ()<>`,
      )
    }
  }
  const items = opts.updateItems ?? []
  // Digest lines in the subject (never used by the defaults) stay literal text.
  const updatesText = items.map(textListItem).join('\n')
  const subject = substitute(subjectTpl, vars, (n, v) =>
    flattenValue(n === 'updates' ? updatesText : v),
  )
    .replace(/[\r\n\u2028\u2029]+/g, ' ')
    .trim()
  const updatesMd = items.map(markdownListItem).join('\n')
  // Links go through Markdown as opaque placeholders (an http URL of letters and digits only),
  // so a bare `{{link}}` keeps its `_`, `*`, `~`… instead of turning them into emphasis; the real
  // URLs are put back into the rendered text and HTML.
  const nonce = crypto.randomUUID().replaceAll('-', '')
  const placeholderOf = new Map<string, string>()
  const markdown = substitute(bodyTpl, vars, (n, v) => {
    if (n === 'updates') return updatesMd
    if (!RAW_VARS.has(n)) return escapeMarkdown(flattenValue(v))
    // One placeholder per variable, so `[{{link}}]({{link}})` still reads as label === url.
    let placeholder = placeholderOf.get(n)
    if (!placeholder) {
      placeholder = `https://link.invalid/L${nonce}N${placeholderOf.size}E`
      placeholderOf.set(n, placeholder)
    }
    return placeholder
  })
  const restore = (s: string, encode: (url: string) => string) => {
    let out = s
    for (const [n, placeholder] of placeholderOf) {
      out = out.replaceAll(placeholder, encode(vars[n] ?? ''))
    }
    return out
  }
  const bodyHtml = restore(md.parse(markdown, { async: false }), escapeHtml)
  const footer = opts.footer ?? footerFor(opts.kind)
  return {
    subject,
    text: restore(markdownToText(markdown), (url) => url),
    html: layout(
      vars['site.name'] ?? '',
      bodyHtml,
      footer === 'none' ? null : MAIL_FOOTERS[footer][opts.locale ?? 'zh'],
    ),
  }
}

/** First 500 characters of a reply body, `…` appended when cut. */
export function replyExcerpt(body: string, max = 500): string {
  const chars = [...body.trim()]
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('')
}

// ---------------------------------------------------------------- defaults

type Copy = Record<Locale, TemplateText>

const S = '[{{site.name}}]'

export const DEFAULT_TEMPLATES: Record<TemplateKind, Copy> = {
  ticket_created: {
    zh: {
      subject: `${S} 新工单 {{ticket.no}}：{{ticket.subject}}`,
      body: '你好 {{recipient.name}}，\n\n有一张新工单需要关注：**{{ticket.no}} {{ticket.subject}}**\n\n{{reply.author}} 写道：\n\n> {{reply.excerpt}}\n\n[查看工单]({{link}})',
    },
    en: {
      subject: `${S} New ticket {{ticket.no}}: {{ticket.subject}}`,
      body: 'Hi {{recipient.name}},\n\nA new ticket needs your attention: **{{ticket.no}} {{ticket.subject}}**\n\n{{reply.author}} wrote:\n\n> {{reply.excerpt}}\n\n[View ticket]({{link}})',
    },
  },
  user_replied: {
    zh: {
      subject: `${S} 工单 {{ticket.no}} 有新回复：{{ticket.subject}}`,
      body: '你好 {{recipient.name}}，\n\n{{reply.author}} 在工单 **{{ticket.no}} {{ticket.subject}}** 中回复了：\n\n> {{reply.excerpt}}\n\n当前状态：{{ticket.status}}\n\n[查看工单]({{link}})',
    },
    en: {
      subject: `${S} New reply on ticket {{ticket.no}}: {{ticket.subject}}`,
      body: 'Hi {{recipient.name}},\n\n{{reply.author}} replied on **{{ticket.no}} {{ticket.subject}}**:\n\n> {{reply.excerpt}}\n\nCurrent status: {{ticket.status}}\n\n[View ticket]({{link}})',
    },
  },
  agent_replied: {
    zh: {
      subject: `${S} 工单 {{ticket.no}} 有新回复：{{ticket.subject}}`,
      body: '你好 {{recipient.name}}，\n\n客服 {{reply.author}} 回复了你的工单 **{{ticket.no}} {{ticket.subject}}**：\n\n> {{reply.excerpt}}\n\n如有其他问题，直接在工单里回复即可。\n\n[查看工单]({{link}})',
    },
    en: {
      subject: `${S} New reply on your ticket {{ticket.no}}: {{ticket.subject}}`,
      body: 'Hi {{recipient.name}},\n\n{{reply.author}} from support replied to your ticket **{{ticket.no}} {{ticket.subject}}**:\n\n> {{reply.excerpt}}\n\nIf you have more questions, just reply on the ticket.\n\n[View ticket]({{link}})',
    },
  },
  info_requested: {
    zh: {
      subject: `${S} 工单 {{ticket.no}} 需要你补充信息：{{ticket.subject}}`,
      body: '你好 {{recipient.name}}，\n\n处理工单 **{{ticket.no}} {{ticket.subject}}** 还需要你补充一些信息：\n\n> {{reply.excerpt}}\n\n{{reply.author}} 正在等你的回复，补充后我们会尽快继续处理。\n\n[去回复]({{link}})',
    },
    en: {
      subject: `${S} We need more information on ticket {{ticket.no}}: {{ticket.subject}}`,
      body: 'Hi {{recipient.name}},\n\nWe need a bit more information to move ticket **{{ticket.no}} {{ticket.subject}}** forward:\n\n> {{reply.excerpt}}\n\n{{reply.author}} is waiting for your reply, and we will pick it up again as soon as you respond.\n\n[Reply now]({{link}})',
    },
  },
  ticket_resolved: {
    zh: {
      subject: `${S} 工单 {{ticket.no}} 已解决：{{ticket.subject}}`,
      body: '你好 {{recipient.name}}，\n\n你的工单 **{{ticket.no}} {{ticket.subject}}** 已标记为“{{ticket.status}}”。\n\n{{#if reply.excerpt}}{{reply.author}} 写道：\n\n> {{reply.excerpt}}\n\n{{/if}}如果问题还没有解决，可以随时在工单里回复，我们会重新跟进。\n\n欢迎[为本次服务评分]({{rating.link}})，帮助我们做得更好。\n\n[查看工单]({{link}})',
    },
    en: {
      subject: `${S} Ticket {{ticket.no}} is resolved: {{ticket.subject}}`,
      body: 'Hi {{recipient.name}},\n\nYour ticket **{{ticket.no}} {{ticket.subject}}** is now marked as "{{ticket.status}}".\n\n{{#if reply.excerpt}}{{reply.author}} wrote:\n\n> {{reply.excerpt}}\n\n{{/if}}If the problem is not solved, reply on the ticket any time and we will pick it up again.\n\nHow did we do? [Rate this support]({{rating.link}}) to help us improve.\n\n[View ticket]({{link}})',
    },
  },
  ticket_assigned: {
    zh: {
      subject: `${S} 工单 {{ticket.no}} 已分配给你：{{ticket.subject}}`,
      body: '你好 {{recipient.name}}，\n\n{{actor.name}} 把工单 **{{ticket.no}} {{ticket.subject}}** 分配给了你，当前状态：{{ticket.status}}。\n\n[查看工单]({{link}})',
    },
    en: {
      subject: `${S} Ticket {{ticket.no}} was assigned to you: {{ticket.subject}}`,
      body: 'Hi {{recipient.name}},\n\n{{actor.name}} assigned ticket **{{ticket.no}} {{ticket.subject}}** to you. Current status: {{ticket.status}}.\n\n[View ticket]({{link}})',
    },
  },
  sla_warning: {
    zh: {
      subject: `${S} SLA 预警：工单 {{ticket.no}}：{{ticket.subject}}`,
      body: '你好 {{recipient.name}}，\n\n工单 **{{ticket.no}} {{ticket.subject}}** 的{{sla.target}}时限即将到期（不足 60 分钟）或已经超时。\n\n{{#if sla.overdue}}**这张工单已经超时**，请尽快处理。\n\n{{/if}}当前状态：{{ticket.status}}\n\n[查看工单]({{link}})',
    },
    en: {
      subject: `${S} SLA warning on ticket {{ticket.no}}: {{ticket.subject}}`,
      body: 'Hi {{recipient.name}},\n\nThe {{sla.target}} deadline of ticket **{{ticket.no}} {{ticket.subject}}** is less than 60 minutes away or has already passed.\n\n{{#if sla.overdue}}**This ticket is already overdue**, please follow up as soon as possible.\n\n{{/if}}Current status: {{ticket.status}}\n\n[View ticket]({{link}})',
    },
  },
  digest: {
    zh: {
      subject: `${S} 工单 {{ticket.no}} 有多条更新：{{ticket.subject}}`,
      body: '你好 {{recipient.name}}，\n\n工单 **{{ticket.no}} {{ticket.subject}}** 刚刚有多条更新：\n\n{{updates}}\n\n当前状态：{{ticket.status}}\n\n[查看工单]({{link}})',
    },
    en: {
      subject: `${S} Multiple updates on ticket {{ticket.no}}: {{ticket.subject}}`,
      body: 'Hi {{recipient.name}},\n\nTicket **{{ticket.no}} {{ticket.subject}}** has several new updates:\n\n{{updates}}\n\nCurrent status: {{ticket.status}}\n\n[View ticket]({{link}})',
    },
  },
  test: {
    zh: {
      subject: `${S} 测试邮件`,
      body: '这是一封来自 {{site.name}} 的测试邮件。\n\n收到它说明邮件发送配置正常，你可以放心启用通知了。',
    },
    en: {
      subject: `${S} Test email`,
      body: 'This is a test email from {{site.name}}.\n\nIf you can read it, your email settings work and notifications are ready to go.',
    },
  },
}

// ---------------------------------------------------------------- samples

export function sampleVars(kind: TemplateKind, locale: Locale): Record<string, string> {
  const zh = locale === 'zh'
  const all: Record<string, string> = {
    'site.name': zh ? '工单中心' : 'Support Center',
    'ticket.no': '#000123',
    'ticket.subject': zh ? '无法登录账号' : 'Cannot sign in to my account',
    'ticket.status': zh ? '处理中' : 'In progress',
    link: 'https://tickets.example.com/tickets/123',
    'rating.link': 'https://tickets.example.com/tickets/123#rate',
    'recipient.name': zh ? '小明' : 'Alex',
    'reply.author': zh ? '小李' : 'Sam',
    'reply.excerpt': zh
      ? '你好，我们已经定位到问题，请清除缓存后再试一次。'
      : 'Hi, we found the problem. Please clear your cache and try again.',
    'actor.name': zh ? '管理员' : 'Admin',
    'sla.target': zh ? '首次响应' : 'first response',
    'sla.overdue': '',
  }
  // `updates` comes from sampleUpdates (renderTemplate's updateItems), never from vars.
  return Object.fromEntries(
    templateVariables(kind)
      .filter((v) => v !== 'updates')
      .map((v) => [v, all[v] ?? '']),
  )
}

/** Sample digest items for previews (see renderTemplate `updateItems`). */
export function sampleUpdates(locale: Locale): string[][] {
  return locale === 'zh'
    ? [
        ['小李', '回复了工单：已经定位到问题'],
        ['小明', '回复了工单：好的，我试试'],
      ]
    : [
        ['Sam', 'replied: We found the problem'],
        ['Alex', 'replied: Thanks, I will try it'],
      ]
}

// ---------------------------------------------------------------- storage

function toDto(kind: TemplateKind, locale: Locale, row?: TemplateText): TemplateDto {
  const t = row ?? DEFAULT_TEMPLATES[kind][locale]
  return {
    kind,
    locale,
    subject: t.subject,
    body: t.body,
    isDefault: !row,
    variables: templateVariables(kind),
  }
}

export async function getTemplate(
  db: Db,
  kind: TemplateKind,
  locale: Locale,
): Promise<TemplateDto> {
  const row = await db
    .selectFrom('emailTemplates')
    .select(['subject', 'body'])
    .where('kind', '=', kind)
    .where('locale', '=', locale)
    .executeTakeFirst()
  return toDto(kind, locale, row)
}

export async function listTemplates(db: Db): Promise<TemplateDto[]> {
  const rows = await db.selectFrom('emailTemplates').selectAll().execute()
  const byKey = new Map(rows.map((r) => [`${r.kind}/${r.locale}`, r]))
  return TEMPLATE_KINDS.flatMap((kind) =>
    LOCALES.map((locale) => toDto(kind, locale, byKey.get(`${kind}/${locale}`))),
  )
}

export async function putTemplate(
  deps: AppDeps,
  actorId: string,
  kind: TemplateKind,
  locale: Locale,
  body: TemplatePut,
): Promise<TemplateDto> {
  validateTemplate(body, kind)
  const now = deps.now()
  await atomic(deps.db, deps.dialect, [
    deps.db
      .insertInto('emailTemplates')
      .values({ kind, locale, subject: body.subject, body: body.body, updatedAt: now })
      .onConflict((oc) =>
        oc
          .columns(['kind', 'locale'])
          .doUpdateSet({ subject: body.subject, body: body.body, updatedAt: now }),
      )
      .compile(),
    auditQuery(
      deps.db,
      {
        actorId,
        action: 'email.template.update',
        targetType: 'email_template',
        targetId: `${kind}/${locale}`,
        data: { kind, locale },
      },
      now,
    ),
  ])
  return toDto(kind, locale, body)
}

export async function resetTemplate(
  deps: AppDeps,
  actorId: string,
  kind: TemplateKind,
  locale: Locale,
): Promise<TemplateDto> {
  const now = deps.now()
  await atomic(deps.db, deps.dialect, [
    deps.db
      .deleteFrom('emailTemplates')
      .where('kind', '=', kind)
      .where('locale', '=', locale)
      .compile(),
    auditQuery(
      deps.db,
      {
        actorId,
        action: 'email.template.reset',
        targetType: 'email_template',
        targetId: `${kind}/${locale}`,
        data: { kind, locale },
      },
      now,
    ),
  ])
  return toDto(kind, locale)
}
