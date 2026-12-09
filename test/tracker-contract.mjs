// The tracker port's contract (docs/adr/0006-providers-are-ports.md): the cases every provider
// in bin/providers/ passes, whichever adapter it stands on. Run once per provider over its
// in-memory adapter and once over the real adapter fed canned answers of the real tool's shape,
// so a fake that drifts from the adapter it stands in for fails here.
//
// `setup()` answers a fresh world each call:
//   provider             the provider, made over the adapter under test
//   config               a `tracker.<org>` entry it can create in, with `org` set
//   flagArg, flagVia     the argument and `+via` `rig init --tracker org=<kind>[+via]:<arg>`
//                        would give it (`flagVia` optional)
//   seed({ title, body, status })   puts a ticket in the tracker, in `status` ("To Do" when not
//                        given), and answers its key
//   read(key)            { title, body, comments, closed, status } of a ticket, as the tracker
//                        holds it: markdown, or the ADF document a tracker that takes ADF was sent
// A tracker that transitions has the states "To Do", "In Progress", "In Review" and "Done"; one
// with a transition graph offers To Do > In Progress > In Review > Done, each also back one step,
// and Done back to To Do (bin/jira.mjs's FAKE_WORKFLOW).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { markdownToAdf } from '../bin/markdown-adf.mjs'
import { TrackerError } from '../bin/errors.mjs'

// `markdown` as a tracker holding `held` holds it: as it is, or as the ADF it was sent as.
const asHeld = (held, markdown) => (typeof held === 'string' ? markdown : markdownToAdf(markdown))
const asText = held => (typeof held === 'string' ? held : JSON.stringify(held))

const CAN = ['fetch', 'create', 'comment', 'close', 'transition', 'fields', 'parent']

// What rig.mjs hands a create: the body shape and the link decision are rig's.
const createInput = config => ({
  config,
  summary: 'Make the export resumable',
  brief: 'The export restarts from zero after a failure.\n\nIt should pick up where it stopped.',
  fields: [],
  parent: undefined,
  ticketBody: (prose, { link }) => [prose, ...(link ? ['', 'The design lives in the work record: work/x/context.md'] : []), '', 'Opened by `rig new x --ticket`.'].join('\n'),
  linkOrSay: () => true,
})

// The body a preview shows: a verbatim, indented description where there is one, else the one
// `body` line a short preview gives.
function previewedBody (lines) {
  const at = lines.findIndex(l => /\(markdown, (as sent|sent as ADF)\):$/.test(l))
  if (at >= 0) return { whole: true, text: lines.slice(at + 1).map(l => l.replace(/^ {4}/, '')).join('\n') }
  const line = lines.find(l => /^\s+body\s/.test(l))
  return line ? { whole: false, text: line.replace(/^\s+body\s+/, '') } : null
}

export function trackerContract (name, setup) {
  test(`${name}: declares every member of the port its capabilities promise`, () => {
    const { provider } = setup()
    assert.equal(typeof provider.kind, 'string')
    assert.equal(typeof provider.label, 'string')
    assert.deepEqual(Object.keys(provider.can).sort(), [...CAN].sort())
    for (const c of CAN) assert.equal(typeof provider.can[c], 'boolean', `can.${c}`)
    assert.equal(typeof provider.flagUsage, 'string')
    for (const member of ['parseFlag', 'configProblems', 'claims', 'owns', 'placeOf', 'linkScope', 'ignoredOptions']) {
      assert.equal(typeof provider[member], 'function', member)
    }
    for (const member of ['sameKey', 'check', 'via']) {
      if (member in provider) assert.equal(typeof provider[member], 'function', `${member}, where present`)
    }
    assert.equal('check' in provider, 'via' in provider, 'a tracker reached through a tool says which, and checks it')
    assert.equal(typeof provider.fetch === 'function', provider.can.fetch, 'fetch is there exactly when can.fetch')
    assert.equal(typeof provider.close === 'function', provider.can.close, 'close is there exactly when can.close')
    assert.equal(typeof provider.comment === 'function', provider.can.comment, 'comment is there exactly when can.comment')
    assert.equal(typeof provider.transition === 'function', provider.can.transition, 'transition is there exactly when can.transition')
    for (const member of ['create', 'prepareCreate', 'previewCreate']) {
      assert.equal(typeof provider[member] === 'function', provider.can.create, `${member} is there exactly when can.create`)
    }
    if (provider.can.comment && !provider.can.close) assert.ok(provider.footer, 'a tracker rig comments in and does not close says so in a footer')
  })

  test(`${name}: check answers data, the same answer each time it is asked`, t => {
    const { provider, config } = setup()
    if (!provider.check) return t.skip('reaches no tool or key')
    const result = provider.check(config, config.org)
    assert.equal(typeof result.ok, 'boolean')
    assert.equal(typeof result.tool, 'string')
    assert.match(result.line, /\S/)
    if (result.ok) assert.equal(result.fix, undefined)
    else assert.match(result.fix, /\S/, 'a failing check says what to do')
    assert.equal(provider.check(config, config.org), result, 'asked once per way in')
    assert.match(provider.via(config), /\S/)
  })

  test(`${name}: a config read from --tracker has no problem for routing`, () => {
    const { provider, flagArg, flagVia } = setup()
    const config = provider.parseFlag('acme', flagArg, flagVia)
    assert.equal(config.kind, provider.kind)
    assert.deepEqual(provider.configProblems(config, 'acme'), [])
  })

  test(`${name}: the config a create uses has no problem, and one with nothing in it names the org`, () => {
    const { provider, config } = setup()
    assert.deepEqual(provider.configProblems(config, config.org, { create: true }), [])
    for (const problem of provider.configProblems({ kind: provider.kind }, 'acme', { create: true })) assert.match(problem, /acme/)
  })

  test(`${name}: fetch answers the title and body of a ticket`, t => {
    const { provider, config, seed } = setup()
    if (!provider.can.fetch) return t.skip('cannot fetch')
    const key = seed({ title: 'A bug', body: 'Steps to reproduce' })
    assert.deepEqual(provider.fetch(key, { org: config.org, config }), { title: 'A bug', body: 'Steps to reproduce' })
  })

  test(`${name}: create answers a key it owns, and the tracker holds the ticket it sent`, t => {
    const { provider, config, read } = setup()
    if (!provider.can.create) return t.skip('cannot create')
    const input = createInput(config)
    const key = provider.create(input)
    assert.ok(provider.owns(key), `${key} is ${provider.label}'s shape`)
    const made = read(key)
    assert.equal(made.title, input.summary)
    assert.match(asText(made.body), /The design lives in the work record/)
    if (provider.can.fetch) assert.equal(provider.fetch(key, { org: config.org, config }).title, input.summary)
  })

  test(`${name}: create sends what previewCreate shows, and prepareCreate writes nothing until sent`, t => {
    const { provider, config, read } = setup()
    if (!provider.can.create) return t.skip('cannot create')
    const input = createInput(config)
    const lines = provider.previewCreate(input)
    assert.ok(lines.length > 0 && lines.every(l => typeof l === 'string'))
    assert.ok(lines.some(l => l.includes(input.summary)), 'the preview names the title')
    const { doing, send } = provider.prepareCreate(input)
    assert.match(doing, /\S/)
    const key = send()
    const shown = previewedBody(lines)
    assert.ok(shown, 'the preview shows the body')
    const sent = read(key).body
    if (shown.whole) assert.deepEqual(sent, asHeld(sent, shown.text))
    else assert.ok(sent.startsWith(shown.text), `"${sent}" starts with what the preview showed`)
  })

  test(`${name}: a comment is recorded on the ticket`, t => {
    const { provider, config, seed, read } = setup()
    if (!provider.can.comment) return t.skip('cannot comment')
    const key = seed({ title: 'A bug', body: 'b' })
    const body = '`rig close` ran.\n\n- acme/app: https://example.invalid/pull/1'
    provider.comment(key, body, { org: config.org, config })
    const comments = read(key).comments
    assert.deepEqual(comments, [asHeld(comments[0], body)])
  })

  // The route a close hands a transition: the org's config, with its map.
  const mappedRoute = (config, transitions) => ({ org: config.org, config: { ...config, transitions } })

  test(`${name}: transition moves a ticket to the last state of the moment's path, and says from where`, t => {
    const { provider, config, seed, read } = setup()
    if (!provider.can.transition) return t.skip('cannot transition')
    const key = seed({ title: 'A bug', body: 'b' })
    const moved = provider.transition(key, 'prOpened', mappedRoute(config, { prOpened: ['To Do', 'In Progress', 'In Review'] }))
    assert.equal(moved.from, 'To Do')
    assert.equal(moved.to, 'In Review')
    assert.equal(moved.hops.at(-1), 'In Review')
    assert.equal(read(key).status, 'In Review')
  })

  test(`${name}: transition of a ticket already in the last state moves nothing`, t => {
    const { provider, config, seed, read } = setup()
    if (!provider.can.transition) return t.skip('cannot transition')
    const key = seed({ title: 'A bug', body: 'b', status: 'Done' })
    assert.deepEqual(provider.transition(key, 'landed', mappedRoute(config, { landed: ['In Review', 'done'] })), { from: 'Done', to: 'Done', hops: [] })
    assert.equal(read(key).status, 'Done')
  })

  test(`${name}: transition moves forward only, leaving a ticket a later moment maps where it is`, t => {
    const { provider, config, seed, read } = setup()
    if (!provider.can.transition) return t.skip('cannot transition')
    const map = { started: ['To Do', 'In Progress'], prOpened: 'In Review', landed: 'Done' }
    const review = seed({ title: 'A bug', body: 'b', status: 'In Review' })
    assert.deepEqual(provider.transition(review, 'started', mappedRoute(config, map)),
      { from: 'In Review', to: 'In Review', hops: [], stays: `${review} is past In Progress (In Review), not moved` })
    assert.equal(read(review).status, 'In Review')
    const done = seed({ title: 'A bug', body: 'b', status: 'Done' })
    assert.equal(provider.transition(done, 'prOpened', mappedRoute(config, map)).stays, `${done} is past In Review (Done), not moved`)
    assert.equal(read(done).status, 'Done')
  })

  test(`${name}: transition to a state the tracker cannot reach is a tracker failure naming where the ticket is`, t => {
    const { provider, config, seed, read } = setup()
    if (!provider.can.transition) return t.skip('cannot transition')
    const key = seed({ title: 'A bug', body: 'b' })
    assert.throws(() => provider.transition(key, 'landed', mappedRoute(config, { landed: 'Shipped' })), e => {
      assert.ok(e instanceof TrackerError, e.message)
      assert.match(e.message, new RegExp(`${key} is in "To Do"`))
      assert.match(e.message, /"Shipped"/)
      return true
    })
    assert.equal(read(key).status, 'To Do')
  })

  test(`${name}: a transitions map is checked, and refused where the tracker cannot transition`, () => {
    const { provider, config } = setup()
    const mapped = { ...config, transitions: { started: 'In Progress', landed: ['In Review', 'Done'] } }
    if (provider.can.transition) {
      assert.deepEqual(provider.configProblems(mapped, 'acme'), [])
      assert.match(provider.configProblems({ ...config, transitions: { shipped: 'Done' } }, 'acme')[0], /transitions\.shipped in rig\.json, which is not a moment rig knows: started, prOpened, landed/)
      assert.match(provider.configProblems({ ...config, transitions: { landed: [] } }, 'acme')[0], /transitions\.landed in rig\.json that is not a state name or a list of them/)
      assert.match(provider.configProblems({ ...config, transitions: { landed: 7 } }, 'acme')[0], /transitions\.landed/)
      assert.match(provider.configProblems({ ...config, transitions: 'Done' }, 'acme')[0], /"transitions" in rig\.json that is not an object/)
    } else {
      assert.match(provider.configProblems(mapped, 'acme')[0], new RegExp(`tracker for acme is ${provider.label}, and rig moves no ${provider.label} ticket: remove "transitions" from rig\\.json`))
    }
  })

  test(`${name}: close closes the ticket`, t => {
    const { provider, seed, read } = setup()
    if (!provider.can.close) return t.skip('cannot close')
    const key = seed({ title: 'A bug', body: 'b' })
    assert.equal(read(key).closed, false)
    provider.close(key)
    assert.equal(read(key).closed, true)
  })

  test(`${name}: a key it owns is placed by its org's config, or names its own place and scope`, () => {
    const { provider, config, seed } = setup()
    if (!provider.can.comment) return
    const key = seed({ title: 'A bug', body: 'b' })
    assert.ok(provider.owns(key))
    const place = provider.placeOf(key)
    if (place) assert.equal(provider.linkScope(key), place)
    else assert.equal(provider.claims(config), key.slice(0, key.indexOf('-')), 'a key no place names is claimed by the prefix in its org\'s config')
  })
}
