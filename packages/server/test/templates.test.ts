import { LOCALES, TEMPLATE_KINDS } from '@sub2api-ticket/shared'
import { afterAll, describe, expect, test } from 'vitest'
import { AppError } from '../src/errors'
import {
  DEFAULT_TEMPLATES,
  escapeMarkdown,
  MAIL_FOOTERS,
  markdownListItem,
  renderTemplate,
  sampleUpdates,
  sampleVars,
  templateVariables,
} from '../src/mail/templates'
import { closeAll, createTestContext, dialectsUnderTest, loginAs } from './helpers'

afterAll(closeAll)

// biome-ignore lint/suspicious/noExplicitAny: loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

const baseVars = {
  'site.name': 'Help',
  'ticket.no': '#000123',
  'ticket.subject': 'Hi',
  'ticket.status': 'Open',
  link: 'https://x.com/t/123',
  'recipient.name': 'Ann',
}

describe('renderTemplate', () => {
  test('user values cannot inject html or markdown links', () => {
    const out = renderTemplate(
      { subject: 'S {{ticket.subject}}', body: 'Subject: {{ticket.subject}}\n\n[open]({{link}})' },
      { ...baseVars, 'ticket.subject': '<img src=x onerror=1> [click](javascript:alert(1))' },
      { kind: 'agent_replied' },
    )
    expect(out.html).not.toContain('<img')
    expect(out.html).not.toMatch(/href="\s*javascript:/i)
    expect(out.html).not.toMatch(/<a [^>]*javascript:/i)
    expect(out.html).toContain('href="https://x.com/t/123"')
  })

  test('escapes every markdown special character in values', () => {
    const special = '\\`*_{}[]()#+-.!|<>~'
    expect(escapeMarkdown(special)).toBe([...special].map((c) => `\\${c}`).join(''))
    const out = renderTemplate(
      { subject: 's', body: '{{ticket.subject}}' },
      { ...baseVars, 'ticket.subject': '**bold** _it_ # h' },
      { kind: 'agent_replied' },
    )
    expect(out.html).not.toContain('<strong>')
    expect(out.html).not.toContain('<em>')
    expect(out.html).toContain('**bold**')
  })

  test('template raw html is escaped', () => {
    const out = renderTemplate(
      { subject: 's', body: 'hi <script>alert(1)</script>\n\n<div onclick=1>x</div>' },
      baseVars,
      { kind: 'agent_replied' },
    )
    expect(out.html).not.toContain('<script>')
    expect(out.html).not.toContain('<div onclick')
    expect(out.html).toContain('&lt;script&gt;')
  })

  test('non-http links and images are not rendered as such', () => {
    const out = renderTemplate(
      {
        subject: 's',
        body: '[a](javascript:x) [b](data:text/html,x) ![pic](https://x.com/p.png) ![bad](javascript:y) [ok](http://x.com)',
      },
      baseVars,
      { kind: 'agent_replied' },
    )
    expect(out.html).not.toMatch(/href="\s*(javascript|data):/i)
    expect(out.html).not.toContain('<img')
    expect(out.html).toContain('href="https://x.com/p.png"')
    expect(out.html).toContain('href="http://x.com"')
  })

  test('unknown variable is rejected', () => {
    for (const tpl of [
      { subject: '{{nope}}', body: 'x' },
      { subject: 'x', body: '{{ reply.excerpt }}' }, // not available for test kind
    ]) {
      expect(() => renderTemplate(tpl, { 'site.name': 'S' }, { kind: 'test' })).toThrow(AppError)
    }
    expect.assertions(4)
    try {
      renderTemplate({ subject: 'x', body: '{{bad.var}}' }, baseVars, { kind: 'agent_replied' })
    } catch (e) {
      expect((e as AppError).status).toBe(422)
      expect((e as AppError).code).toBe('TEMPLATE_INVALID')
    }
  })

  test('user values cannot create headings, code blocks or quote escapes', () => {
    const r = (v: string, body = '{{ticket.subject}}') =>
      renderTemplate(
        { subject: 's', body },
        { ...baseVars, 'ticket.subject': v, 'reply.excerpt': v },
        { kind: 'agent_replied' },
      ).html
    for (const v of [
      'Title\n===',
      'Title\n---',
      'a\n\n    code',
      'ok\n# x',
      '    indented',
      '\n\n- item',
    ]) {
      const html = r(v)
      expect(html, v).not.toMatch(/<h[1-6]|<pre|<code|<ul|<ol|<li/)
    }
    const q = r('line1\n\nATTACKER TEXT', '> {{reply.excerpt}}\n\nTEMPLATE')
    expect(q).toContain('<blockquote>')
    expect(q.match(/<blockquote>[\s\S]*<\/blockquote>/)?.[0]).toContain('ATTACKER TEXT')
  })

  test('bare urls and autolinks in values are not links', () => {
    for (const v of ['https://evil.com/phish', '<https://evil.com>', 'www.evil.com', 'a@b.com']) {
      const out = renderTemplate(
        { subject: 's', body: 'x {{ticket.subject}}' },
        { ...baseVars, 'ticket.subject': v },
        { kind: 'agent_replied' },
      )
      const content = out.html.slice(out.html.indexOf('x '))
      expect(content, v).not.toContain('<a ')
      expect(out.text).toBe(`x ${v}`)
    }
  })

  test('text part has no escape backslashes', () => {
    const out = renderTemplate(
      { subject: 's', body: '{{ticket.subject}} {{link}}' },
      { ...baseVars, 'ticket.subject': 'a*b_c [d](e) #f\n=g' },
      { kind: 'agent_replied' },
    )
    expect(out.text).not.toContain('\\')
    expect(out.text).toBe('a*b_c [d](e) #f =g https://x.com/t/123')
  })

  test('link must be absolute http(s)', () => {
    for (const link of [
      'javascript:alert(1)',
      '/relative',
      'https://x.com/a b',
      'https://x.com/a)b',
      'https://x.com/<a>',
      'ftp://x.com',
    ]) {
      expect(() =>
        renderTemplate(
          { subject: 's', body: '[go]({{link}})' },
          { ...baseVars, link },
          { kind: 'agent_replied' },
        ),
      ).toThrow()
    }
  })

  test('markdownListItem escapes and flattens parts', () => {
    expect(markdownListItem(['10:02', 'Sam *x*\n# y', 'replied'])).toBe(
      '- 10:02 · Sam \\*x\\* \\# y · replied',
    )
  })

  test('digest updates: escaped Markdown in html, literal text in text/plain', () => {
    const tpl = { subject: 's', body: 'Updates:\n\n{{updates}}\n\nend' }
    const out = renderTemplate(
      tpl,
      // a raw `updates` string is never substituted: items are the only source
      { ...baseVars, updates: '<b>raw</b>' },
      {
        kind: 'digest',
        locale: 'en',
        updateItems: [
          ['Sam', 'replied: <img src=x onerror=1> a.b-c(d)'],
          ['Ann', 'line1\nline2 *x*'],
        ],
      },
    )
    expect(out.text).toContain('- Sam · replied: <img src=x onerror=1> a.b-c(d)')
    expect(out.text).toContain('- Ann · line1 line2 *x*')
    expect(out.text).not.toContain('\\')
    expect(out.text).not.toContain('<b>raw</b>')
    expect(out.html).not.toContain('<img')
    expect(out.html).toContain('&lt;img src=x onerror=1&gt; a.b-c(d)')
    expect(out.html).toContain('<li>')
    expect(out.html).not.toContain('<b>raw</b>')
  })

  test('subject newlines are removed', () => {
    const out = renderTemplate(
      { subject: 'A {{ticket.subject}}', body: 'x' },
      { ...baseVars, 'ticket.subject': 'line1\r\nBcc: evil@x.com\nline3' },
      { kind: 'agent_replied' },
    )
    expect(out.subject).not.toMatch(/[\r\n]/)
    expect(out.subject.startsWith('A line1')).toBe(true)
  })

  test('subject is plain text, body text keeps substituted markdown', () => {
    const out = renderTemplate(
      { subject: '{{ticket.subject}}', body: '{{ticket.subject}} {{link}}' },
      { ...baseVars, 'ticket.subject': 'a_b' },
      { kind: 'agent_replied' },
    )
    expect(out.subject).toBe('a_b')
    expect(out.text).toBe('a_b https://x.com/t/123')
  })

  test('html layout has no external resources', () => {
    const out = renderTemplate({ subject: 's', body: 'x' }, baseVars, { kind: 'agent_replied' })
    expect(out.html).not.toMatch(/<link|<script|<style|@import|src=/)
    expect(out.html).toContain('Help')
  })

  test('{{#if var}} sections render only when the value is not empty, still escaped', () => {
    const tpl = {
      subject: 's',
      body: 'Top\n\n{{#if reply.excerpt}}{{reply.author}} wrote:\n\n> {{reply.excerpt}}\n\n{{/if}}End',
    }
    const withReply = renderTemplate(
      tpl,
      { ...baseVars, 'reply.author': 'Sam', 'reply.excerpt': '<b>x</b> [y](https://e.vil)' },
      { kind: 'ticket_resolved' },
    )
    expect(withReply.html).toContain('<blockquote>')
    expect(withReply.html).toContain('&lt;b&gt;x&lt;/b&gt; [y](https://e.vil)')
    expect(withReply.html).not.toContain('href="https://e.vil"')
    expect(withReply.text).toContain('Sam wrote:')
    expect(withReply.text).not.toContain('{{')
    for (const empty of ['', '   ']) {
      const without = renderTemplate(
        tpl,
        { ...baseVars, 'reply.author': 'Sam', 'reply.excerpt': empty },
        { kind: 'ticket_resolved' },
      )
      expect(without.html).not.toContain('<blockquote>')
      expect(without.html).not.toContain('wrote')
      expect(without.text).not.toContain('wrote')
      expect(without.text).toContain('Top')
      expect(without.text).toContain('End')
    }
  })

  test('sections are validated: known variable, closed, not nested', () => {
    const bad = [
      '{{#if nope}}x{{/if}}',
      '{{#if reply.excerpt}}x',
      'x{{/if}}',
      '{{#if reply.excerpt}}{{#if reply.author}}x{{/if}}{{/if}}',
      '{{#if reply.excerpt}}{{nope}}{{/if}}',
    ]
    for (const body of bad) {
      expect(() =>
        renderTemplate({ subject: 's', body }, baseVars, { kind: 'ticket_resolved' }),
      ).toThrow(AppError)
    }
    // reply variables exist for the resolved mail, not for the test mail
    expect(() =>
      renderTemplate(
        { subject: 's', body: '{{#if reply.excerpt}}x{{/if}}' },
        { 'site.name': 'x' },
        { kind: 'test' },
      ),
    ).toThrow(AppError)
  })

  test('the resolved mail may quote the resolving reply', () => {
    expect(templateVariables('ticket_resolved')).toEqual(
      expect.arrayContaining(['reply.excerpt', 'reply.author']),
    )
    for (const locale of LOCALES) {
      const tpl = DEFAULT_TEMPLATES.ticket_resolved[locale]
      expect(tpl.body).toMatch(
        /\{\{#if reply\.excerpt\}\}[\s\S]*> \{\{reply\.excerpt\}\}[\s\S]*\{\{\/if\}\}/,
      )
    }
  })

  test('text/plain is the rendered Markdown as plain text, without template markup', () => {
    const out = renderTemplate(
      {
        subject: 's',
        body: [
          '# Heading {{ticket.no}}',
          '',
          'Hi **{{recipient.name}}**, _see_ `code`',
          'second line',
          '',
          '> {{reply.excerpt}}',
          '',
          '- one **b**',
          '- two',
          '',
          '1. first',
          '',
          '[View ticket]({{link}}) · [{{link}}]({{link}}) · [ftp](ftp://x.y) · ![logo](https://x.com/l.png)',
        ].join('\n'),
      },
      { ...baseVars, 'recipient.name': 'A*n_n', 'reply.excerpt': 'a [b](c) **d** <i>' },
      { kind: 'agent_replied' },
    )
    expect(out.text).toBe(
      [
        'Heading #000123',
        '',
        'Hi A*n_n, see code',
        'second line',
        '',
        '> a [b](c) **d** <i>',
        '',
        '- one b',
        '- two',
        '',
        '1. first',
        '',
        'View ticket: https://x.com/t/123 · https://x.com/t/123 · ftp · logo: https://x.com/l.png',
      ].join('\n'),
    )
    // HTML escaping is unchanged
    expect(out.html).toContain('a [b](c) **d** &lt;i&gt;')
  })

  test('default templates: no ** or ]( in text/plain, the link stays a plain URL', () => {
    for (const kind of TEMPLATE_KINDS) {
      for (const locale of LOCALES) {
        const vars = sampleVars(kind, locale)
        const out = renderTemplate(DEFAULT_TEMPLATES[kind][locale], vars, {
          kind,
          locale,
          updateItems: sampleUpdates(locale),
        })
        expect(out.text, `${kind}/${locale}`).not.toContain('**')
        expect(out.text, `${kind}/${locale}`).not.toContain('](')
        expect(out.text, `${kind}/${locale}`).not.toMatch(/^#/m)
        if (kind !== 'test') expect(out.text).toContain(`: ${vars.link}`)
        if (kind === 'digest') expect(out.text).toMatch(/^- /m)
      }
    }
  })

  test('bare {{link}} in a custom template survives intact in the text part', () => {
    // k codes are base64url: `_` and `-` would otherwise turn into emphasis or get eaten.
    const link = 'https://tickets.test/t/123?k=ab_cd_ef-gh__ij_-kl_mn'
    const rating = `${link}#rate`
    const out = renderTemplate(
      {
        subject: 'S {{link}}',
        body: 'Open {{link}} now.\n\nRate: {{rating.link}}\n\n_{{link}}_ and [here]({{link}})',
      },
      { link, 'rating.link': rating },
      { kind: 'ticket_resolved', locale: 'en' },
    )
    expect(out.text.split('\n\n')).toEqual([
      `Open ${link} now.`,
      `Rate: ${rating}`,
      `${link} and here: ${link}`,
    ])
    expect(out.subject).toBe(`S ${link}`)
    // the HTML part shows the same URL, and the Markdown link points at it
    const htmlLink = link.replaceAll('&', '&amp;')
    expect(out.html).toContain(`Open ${htmlLink} now.`)
    expect(out.html).toContain(`<em>${htmlLink}</em>`)
    expect(out.html).toContain(`<a href="${htmlLink}" style="color:#2563eb">here</a>`)
    expect(out.html).not.toContain('link.invalid')
    expect(out.text).not.toContain('link.invalid')
  })

  test('the footer matches the audience: staff, requester, status notice, none for tests', () => {
    const footer = (kind: Parameters<typeof renderTemplate>[2]['kind'], locale: 'zh' | 'en') =>
      renderTemplate({ subject: 's', body: 'b' }, sampleVars(kind, locale), { kind, locale }).html
    for (const locale of LOCALES) {
      expect(footer('ticket_created', locale)).toContain(MAIL_FOOTERS.staff[locale])
      expect(footer('ticket_assigned', locale)).toContain(MAIL_FOOTERS.staff[locale])
      expect(footer('agent_replied', locale)).toContain(MAIL_FOOTERS.requester[locale])
      expect(footer('ticket_resolved', locale)).toContain(MAIL_FOOTERS.status[locale])
      const test = footer('test', locale)
      for (const f of Object.values(MAIL_FOOTERS)) expect(test).not.toContain(f[locale])
      // explicit audience wins (a digest to staff)
      expect(
        renderTemplate({ subject: 's', body: 'b' }, sampleVars('digest', locale), {
          kind: 'digest',
          locale,
          footer: 'staff',
        }).html,
      ).toContain(MAIL_FOOTERS.staff[locale])
    }
    // staff turn mail off on their notification preferences, not on the ticket page
    expect(MAIL_FOOTERS.staff.en).not.toMatch(/ticket page/)
    expect(MAIL_FOOTERS.staff.zh).toContain('通知偏好')
    expect(MAIL_FOOTERS.status.en).toMatch(/always sent/)
  })

  test('every default template renders with sample vars in both locales', () => {
    for (const kind of TEMPLATE_KINDS) {
      for (const locale of LOCALES) {
        const tpl = DEFAULT_TEMPLATES[kind][locale]
        const out = renderTemplate(tpl, sampleVars(kind, locale), {
          kind,
          updateItems: sampleUpdates(locale),
        })
        expect(out.subject).not.toContain('{{')
        expect(out.text).not.toContain('{{')
        expect(out.html).not.toContain('{{')
        expect(out.subject.length).toBeGreaterThan(0)
        if (kind !== 'test') expect(tpl.body.trimEnd()).toMatch(/\{\{link\}\}\)$/)
        // No hard-coded URL: every link in a default mail must point at this deployment.
        expect(tpl.body).not.toMatch(/https?:\/\//)
      }
    }
    expect(DEFAULT_TEMPLATES.digest.en.subject).toMatch(/updates/i)
    expect(templateVariables('digest')).toContain('updates')
    expect(templateVariables('test')).toEqual(['site.name'])
  })
})

describe.each(dialectsUnderTest())('template endpoints (%s)', (d) => {
  async function setup() {
    const c = await createTestContext({ dialect: d })
    const admin = await loginAs(c, { id: 1, email: 'admin@x.com', role: 'admin' })
    const user = await loginAs(c, { id: 2, email: 'u@x.com' })
    const agent = await loginAs(c, { id: 3, email: 'a@x.com', role: 'agent' })
    const req = (path: string, s: { session: string }, method: string, body?: unknown) =>
      c.app.request(`/api/admin/email/templates${path}`, {
        method,
        headers: { authorization: `Bearer ${s.session}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    return { ...c, admin, user, agent, req }
  }

  test('GET lists every kind x locale as default', async () => {
    const { req, admin } = await setup()
    const list = await j(await req('', admin, 'GET'))
    expect(list).toHaveLength(TEMPLATE_KINDS.length * LOCALES.length)
    expect(list.every((t: { isDefault: boolean }) => t.isDefault)).toBe(true)
    const t = list.find(
      (x: { kind: string; locale: string }) => x.kind === 'digest' && x.locale === 'en',
    )
    expect(t.variables).toContain('updates')
  })

  test('admin only', async () => {
    const { req, user, agent } = await setup()
    const body = { subject: 's', body: 'b' }
    for (const s of [user, agent]) {
      expect((await req('', s, 'GET')).status).toBe(403)
      expect((await req('/agent_replied/en', s, 'PUT', body)).status).toBe(403)
      expect((await req('/agent_replied/en', s, 'DELETE')).status).toBe(403)
      expect((await req('/agent_replied/en/preview', s, 'POST', body)).status).toBe(403)
    }
  })

  test('PUT overrides, DELETE restores default, both audited', async () => {
    const { req, admin, db } = await setup()
    const put = await req('/agent_replied/en', admin, 'PUT', {
      subject: 'Re {{ticket.no}}',
      body: 'Hello {{recipient.name}} [go]({{link}})',
    })
    expect(put.status).toBe(200)
    const dto = await j(put)
    expect(dto).toMatchObject({
      kind: 'agent_replied',
      locale: 'en',
      isDefault: false,
      subject: 'Re {{ticket.no}}',
    })
    const list = await j(await req('', admin, 'GET'))
    const got = list.find(
      (x: { kind: string; locale: string }) => x.kind === 'agent_replied' && x.locale === 'en',
    )
    expect(got.isDefault).toBe(false)
    expect(list.filter((x: { isDefault: boolean }) => !x.isDefault)).toHaveLength(1)

    const del = await req('/agent_replied/en', admin, 'DELETE')
    expect(del.status).toBe(200)
    expect(await j(del)).toMatchObject({
      isDefault: true,
      subject: DEFAULT_TEMPLATES.agent_replied.en.subject,
    })
    const rows = await db.selectFrom('auditLogs').select('action').orderBy('createdAt').execute()
    const actions = rows.map((r) => r.action)
    expect(actions).toContain('email.template.update')
    expect(actions).toContain('email.template.reset')
  })

  test('PUT with unknown variable or multiline subject is 422 TEMPLATE_INVALID', async () => {
    const { req, admin } = await setup()
    for (const b of [
      { subject: '{{nope}}', body: 'x' },
      { subject: 'x', body: '{{reply.excerpt}} {{updates}}' },
      { subject: 'a\nb', body: 'x' },
    ]) {
      const r = await req('/test/en', admin, 'PUT', b)
      expect(r.status).toBe(422)
      expect((await j(r)).error.code).toBe('TEMPLATE_INVALID')
    }
  })

  test('unknown kind or locale is 404; bad body is 400', async () => {
    const { req, admin } = await setup()
    const b = { subject: 's', body: 'b' }
    expect((await req('/nope/en', admin, 'PUT', b)).status).toBe(404)
    expect((await req('/test/fr', admin, 'DELETE')).status).toBe(404)
    expect((await req('/test/fr/preview', admin, 'POST', b)).status).toBe(404)
    expect((await req('/test/en', admin, 'PUT', { subject: '', body: 'b' })).status).toBe(400)
  })

  test('preview renders with sample vars and stores nothing', async () => {
    const { req, admin } = await setup()
    const r = await req('/agent_replied/zh/preview', admin, 'POST', {
      subject: '回复 {{ticket.no}}',
      body: '你好 {{recipient.name}} <script>x</script> [看]({{link}})',
    })
    expect(r.status).toBe(200)
    const p = await j(r)
    expect(p.subject).not.toContain('{{')
    expect(p.html).not.toContain('<script>')
    expect(p.text).toContain('你好')
    const list = await j(await req('', admin, 'GET'))
    expect(list.every((t: { isDefault: boolean }) => t.isDefault)).toBe(true)
    const bad = await req('/agent_replied/zh/preview', admin, 'POST', {
      subject: '{{x}}',
      body: 'b',
    })
    expect(bad.status).toBe(422)
  })
})
