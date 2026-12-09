// Atlassian Document Format (ADF), both ways, for what rig reads from Jira and writes to it.
// Pure: no I/O.
//
// `markdownToAdf` turns the markdown rig writes (a brief, the context-doc line, a close comment
// with its list of PR links) into the ADF document Jira's REST API v3 takes for a description or
// a comment. It knows the markdown rig writes, not all of CommonMark: paragraphs, headings, bullet
// and ordered lists (nested one level), fenced code blocks, inline code, bold, links (`[t](url)`
// and bare http(s) URLs), and hard breaks (a line ending in two spaces or a backslash). Anything
// else is kept as plain text, never dropped. A single line break inside a paragraph is a space,
// as markdown reads it.
//
// `adfToText` flattens an ADF tree back to plain text, which is all rig does with a description
// it reads.

const doc = content => ({ type: 'doc', version: 1, content })
const text = (t, marks) => (marks?.length ? { type: 'text', text: t, marks } : { type: 'text', text: t })
const paragraph = content => ({ type: 'paragraph', content })

// One run of inline markdown as ADF inline nodes, joined from `lines` with hard breaks where a
// line asked for one and a space where it did not.
function inline (lines) {
  const out = []
  lines.forEach((raw, i) => {
    const hard = /( {2,}|\\)$/.test(raw)
    const line = raw.replace(/( {2,}|\\)$/, '')
    out.push(...inlineLine(i < lines.length - 1 && !hard ? `${line} ` : line))
    if (hard && i < lines.length - 1) out.push({ type: 'hardBreak' })
  })
  // Adjacent plain text nodes are one.
  return out.reduce((acc, n) => {
    const last = acc.at(-1)
    if (n.type === 'text' && !n.marks && last?.type === 'text' && !last.marks) last.text += n.text
    else acc.push(n)
    return acc
  }, []).filter(n => n.type !== 'text' || n.text)
}

// `code`, **bold**, [text](url) and bare http(s) URLs, in the order they start.
const INLINE = /`([^`]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>()]*[^\s<>().,;:!?'"])/g

function inlineLine (line) {
  const out = []
  let at = 0
  for (const m of line.matchAll(INLINE)) {
    if (m.index > at) out.push(text(line.slice(at, m.index)))
    if (m[1] !== undefined) out.push(text(m[1], [{ type: 'code' }]))
    else if (m[2] !== undefined) out.push(text(m[2], [{ type: 'strong' }]))
    else if (m[3] !== undefined) out.push(text(m[3], [{ type: 'link', attrs: { href: m[4] } }]))
    else out.push(text(m[5], [{ type: 'link', attrs: { href: m[5] } }]))
    at = m.index + m[0].length
  }
  if (at < line.length) out.push(text(line.slice(at)))
  return out
}

const ITEM = /^( *)([-*+]|\d+[.)]) +(.*)$/
const listType = marker => (/\d/.test(marker) ? 'orderedList' : 'bulletList')

// A list starting at `lines[i]`: its items, each with the lines of its text and a nested list of
// the items indented under it. Answers the ADF list and the index after it.
function list (lines, i) {
  const top = ITEM.exec(lines[i])
  const type = listType(top[2])
  const items = []
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) break
    const m = ITEM.exec(line)
    if (m && m[1].length < 2) {
      if (listType(m[2]) !== type) break
      items.push({ text: [m[3]], nested: [] })
    } else if (m && items.length) {
      const nested = items.at(-1).nested
      const kind = listType(m[2])
      nested.push({ type: kind, text: [m[3]], start: m[2], restart: !nested.length || nested.at(-1).type !== kind })
    } else if (items.length && /^ +\S/.test(line)) {
      // Only the indent goes: trailing spaces or a backslash are a hard break for inline() to read.
      const last = items.at(-1)
      const text = line.replace(/^ +/, '')
      if (last.nested.length) last.nested.at(-1).text.push(text)
      else last.text.push(text)
    } else break
    i++
  }
  // An ordered list that starts past one says its first number, as Jira's `order` attribute.
  const node = (t, marker, content) => ({ type: t, ...(t === 'orderedList' && Number.parseInt(marker) > 1 ? { attrs: { order: Number.parseInt(marker) } } : {}), content })
  const asItem = lines => ({ type: 'listItem', content: [paragraph(inline(lines))] })
  const content = items.map(it => {
    const children = [paragraph(inline(it.text))]
    // Consecutive nested items of one kind make one list; a change of kind starts another.
    const groups = []
    for (const n of it.nested) {
      if (n.restart) groups.push({ type: n.type, start: n.start, items: [] })
      groups.at(-1).items.push(asItem(n.text))
    }
    for (const g of groups) children.push(node(g.type, g.start, g.items))
    return { type: 'listItem', content: children }
  })
  return { node: node(type, top[2], content), next: i }
}

// A fence's opening line, as CommonMark reads one: three or more backticks or tildes, indented at
// most three spaces, then an info string whose first word is the language. A backtick fence's
// info string holds no backtick, so "```rig new x```" is inline code, not a fence.
function fenceOpen (line) {
  const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
  if (!m || (m[1][0] === '`' && m[2].includes('`'))) return null
  return { marker: m[1], language: m[2].trim().split(/\s+/)[0] }
}
// Whether `line` closes a fence opened by `marker`: the same character, at least as many, and
// nothing after them.
const fenceCloses = (line, marker) => new RegExp(`^ {0,3}\\${marker[0]}{${marker.length},}\\s*$`).test(line)
const HEADING = /^(#{1,6}) +(.*?)(?: +#+)? *$/
const listStart = line => { const m = ITEM.exec(line); return !!m && m[1].length < 2 }

export function markdownToAdf (markdown) {
  const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n')
  const content = []
  let i = 0
  while (i < lines.length) {
    const from = i
    const line = lines[i]
    const fence = fenceOpen(line)
    if (!line.trim()) i++
    else if (fence) {
      const body = []
      i++
      while (i < lines.length && !fenceCloses(lines[i], fence.marker)) body.push(lines[i++])
      i++
      const code = body.join('\n')
      content.push({ type: 'codeBlock', ...(fence.language ? { attrs: { language: fence.language } } : {}), content: code ? [text(code)] : [] })
    } else if (HEADING.test(line)) {
      const heading = HEADING.exec(line)
      content.push({ type: 'heading', attrs: { level: heading[1].length }, content: inline([heading[2]]) })
      i++
    } else if (listStart(line)) {
      const { node, next } = list(lines, i)
      content.push(node)
      i = next
    } else {
      // A paragraph runs until a blank line or the start of any other block, as the branches
      // above test for one, so its first line is always taken.
      const para = []
      do {
        para.push(lines[i].replace(/^ +/, ''))
        i++
      } while (i < lines.length && lines[i].trim() && !fenceOpen(lines[i]) && !HEADING.test(lines[i]) && !listStart(lines[i]))
      content.push(paragraph(inline(para)))
    }
    if (i <= from) throw new Error(`markdownToAdf made no progress at line ${from + 1}: ${JSON.stringify(line)}`)
  }
  return doc(content)
}

// Block nodes that end a line of prose. Everything else either carries text, carries a URL
// (the card nodes), or is a container to recurse through (`doc`, `bulletList`, `table`).
const ADF_BLOCKS = new Set(['paragraph', 'heading', 'codeBlock', 'blockquote', 'rule', 'panel'])

// ADF flattened to plain text. A Jira description arrives as a node tree, and rig only ever
// shows it as prose, so it flattens it rather than model it. A plain string passes through
// unchanged, which is what a summary is and what a site serving wiki-markup descriptions gives.
export function adfToText (node) {
  if (node == null) return ''
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(adfToText).join('')
  switch (node.type) {
    case 'text': {
      const href = node.marks?.find(m => m.type === 'link')?.attrs?.href
      return href && href !== node.text ? `${node.text} (${href})` : (node.text || '')
    }
    case 'hardBreak': return '\n'
    case 'emoji': return node.attrs?.shortName || node.attrs?.text || ''
    case 'mention': return node.attrs?.text || ''
    // A card is the whole of its node: the URL is the only text there is to keep, and a
    // description that is nothing but one card is a real shape.
    case 'inlineCard': case 'blockCard': case 'embedCard': return node.attrs?.url || ''
  }
  const inner = adfToText(node.content)
  if (node.type === 'listItem') return `- ${inner.trim()}\n`
  return ADF_BLOCKS.has(node.type) ? `${inner}\n\n` : inner
}

// Text from `adfToText`, its blocks' blank lines collapsed: nested blocks leave runs of them.
export const tidyText = t => t.replace(/\n{3,}/g, '\n\n').trim()
