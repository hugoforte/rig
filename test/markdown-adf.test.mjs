// Markdown to ADF for what rig writes to Jira over its REST API, and ADF back to text for what it
// reads. Exact documents, since Jira renders exactly what it is sent.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { markdownToAdf, adfToText, tidyText } from '../bin/markdown-adf.mjs'

const doc = (...content) => ({ type: 'doc', version: 1, content })
const p = (...content) => ({ type: 'paragraph', content })
const t = text => ({ type: 'text', text })
const code = text => ({ type: 'text', text, marks: [{ type: 'code' }] })
const bold = text => ({ type: 'text', text, marks: [{ type: 'strong' }] })
const link = (text, href = text) => ({ type: 'text', text, marks: [{ type: 'link', attrs: { href } }] })
const li = (...content) => ({ type: 'listItem', content })
const ul = (...items) => ({ type: 'bulletList', content: items })
const ol = (...items) => ({ type: 'orderedList', content: items })

test('markdownToAdf: a ticket body as rig writes it, the context-doc line linked', () => {
  const body = [
    'The export restarts from zero after a failure.', '',
    'It should pick up where it stopped.', '',
    'The design lives in the work record: https://github.com/acme/rig-data/blob/main/work/x/context.md', '',
    'Opened by `rig new x --ticket`.',
  ].join('\n')
  assert.deepEqual(markdownToAdf(body), doc(
    p(t('The export restarts from zero after a failure.')),
    p(t('It should pick up where it stopped.')),
    p(t('The design lives in the work record: '), link('https://github.com/acme/rig-data/blob/main/work/x/context.md')),
    p(t('Opened by '), code('rig new x --ticket'), t('.')),
  ))
})

test('markdownToAdf: a close comment with its list of PR links and the footer', () => {
  const body = [
    '`rig close` ran. Every attached PR is merged.', '',
    '- billing: https://github.com/acme/billing/pull/7',
    '- web: https://github.com/acme/web/pull/9', '',
    'Context doc: work/x/context.md in the rig data root', '',
    'rig moves this ticket only when a work starts on it: move it yourself.',
  ].join('\n')
  assert.deepEqual(markdownToAdf(body), doc(
    p(code('rig close'), t(' ran. Every attached PR is merged.')),
    ul(
      li(p(t('billing: '), link('https://github.com/acme/billing/pull/7'))),
      li(p(t('web: '), link('https://github.com/acme/web/pull/9'))),
    ),
    p(t('Context doc: work/x/context.md in the rig data root')),
    p(t('rig moves this ticket only when a work starts on it: move it yourself.')),
  ))
})

test('markdownToAdf: headings, bold, a named link, and a line that ends in a hard break', () => {
  assert.deepEqual(markdownToAdf('## Why\n\nThis is **not** optional, see [the ADR](https://example.invalid/adr).\n\nfirst line  \nsecond line\\\nthird'), doc(
    { type: 'heading', attrs: { level: 2 }, content: [t('Why')] },
    p(t('This is '), bold('not'), t(' optional, see '), link('the ADR', 'https://example.invalid/adr'), t('.')),
    p(t('first line'), { type: 'hardBreak' }, t('second line'), { type: 'hardBreak' }, t('third')),
  ))
})

test('markdownToAdf: a single line break inside a paragraph is a space', () => {
  assert.deepEqual(markdownToAdf('one\ntwo'), doc(p(t('one two'))))
})

test('markdownToAdf: an ordered list with a bullet list nested one level, and a continuation line', () => {
  assert.deepEqual(markdownToAdf('1. Merge api\n   then wait\n   - for CI\n   - for the deploy\n2. Merge web'), doc(
    ol(
      li(p(t('Merge api then wait')), ul(li(p(t('for CI'))), li(p(t('for the deploy'))))),
      li(p(t('Merge web'))),
    ),
  ))
})

test('markdownToAdf: a hard break at the end of a list item\'s continuation line stays a hard break', () => {
  assert.deepEqual(markdownToAdf('- first\n  second  \n  third\\\n  fourth'), doc(
    ul(li(p(t('first second'), { type: 'hardBreak' }, t('third'), { type: 'hardBreak' }, t('fourth')))),
  ))
})

test('markdownToAdf: an ordered list that starts past one keeps its number', () => {
  assert.deepEqual(markdownToAdf('3. third'), doc({ type: 'orderedList', attrs: { order: 3 }, content: [li(p(t('third')))] }))
})

test('markdownToAdf: a fenced code block keeps its lines and language, markdown inside untouched', () => {
  assert.deepEqual(markdownToAdf('```js\nconst a = `x` // **not bold**\n\nreturn a\n```'), doc(
    { type: 'codeBlock', attrs: { language: 'js' }, content: [t('const a = `x` // **not bold**\n\nreturn a')] },
  ))
  assert.deepEqual(markdownToAdf('```\n```'), doc({ type: 'codeBlock', content: [] }))
})

test('markdownToAdf: an ordered list nested under a bullet keeps its number, and runs of one kind stay one list', () => {
  assert.deepEqual(markdownToAdf('- steps\n  3. third\n  4. fourth\n- kinds\n  - a\n  1. b\n  2. c'), doc(
    ul(
      li(p(t('steps')), { type: 'orderedList', attrs: { order: 3 }, content: [li(p(t('third'))), li(p(t('fourth')))] }),
      li(p(t('kinds')), ul(li(p(t('a')))), ol(li(p(t('b'))), li(p(t('c'))))),
    ),
  ))
})

test('markdownToAdf: any line opening with three backticks or tildes is a fence, whatever its info string', () => {
  assert.deepEqual(markdownToAdf('```c#\nvar a = 1;\n```'), doc({ type: 'codeBlock', attrs: { language: 'c#' }, content: [t('var a = 1;')] }))
  assert.deepEqual(markdownToAdf('```ts title=x\nlet a\n```'), doc({ type: 'codeBlock', attrs: { language: 'ts' }, content: [t('let a')] }))
  assert.deepEqual(markdownToAdf('  ~~~ foo bar\nx\n  ~~~'), doc({ type: 'codeBlock', attrs: { language: 'foo' }, content: [t('x')] }))
  assert.deepEqual(markdownToAdf('text\n````\na ``` b\n````'), doc(p(t('text')), { type: 'codeBlock', content: [t('a ``` b')] }))
})

test('markdownToAdf: three backticks with a backtick after them is inline code in a paragraph, not a fence', () => {
  const out = markdownToAdf('Run\n```rig new x```\nthen stop.')
  assert.deepEqual(out.content.map(n => n.type), ['paragraph'])
  assert.equal(adfToText(out).trim(), 'Run ``rig new x`` then stop.')
  assert.deepEqual(markdownToAdf('```rig new x```').content.map(n => n.type), ['paragraph'])
})

test('markdownToAdf: what it does not know stays as plain text', () => {
  assert.deepEqual(markdownToAdf('> quoted\n\n| a | b |'), doc(p(t('> quoted')), p(t('| a | b |'))))
  assert.deepEqual(markdownToAdf(''), doc())
})

test('markdownToAdf: a URL ending a sentence leaves the full stop out of the link', () => {
  assert.deepEqual(markdownToAdf('See https://example.invalid/pull/1.'), doc(p(t('See '), link('https://example.invalid/pull/1'), t('.'))))
})

test('adfToText: what markdownToAdf makes reads back as prose', () => {
  const back = tidyText(adfToText(markdownToAdf('Para one.\n\n- billing: https://example.invalid/pull/7\n\n## Next\n\nDone.')))
  assert.equal(back, 'Para one.\n\n- billing: https://example.invalid/pull/7\nNext\n\nDone.')
})
