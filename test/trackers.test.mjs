// Which tracker a ticket is told in. A key shaped `ABC-123` is held by Jira and by Linear
// alike, so its shape cannot say which; the org's tracker in rig.json does. The routing is
// tested as a function first, then end to end through `rig new` and `rig close`, with the
// in-memory twg missing from PATH throughout, so any ticket sent to Jira by mistake shows.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { trackerOfKey, untrackedKeys } from '../bin/trackers.mjs'
import { makeInstall, readJson } from './harness.mjs'

// ----------------------------------------------------------------- the routing

test('trackerOfKey: a key a Linear team claims goes to Linear, though it has the shape Jira keys have', () => {
  const trackers = { a: { kind: 'linear', team: 'ABC' }, b: { kind: 'jira', project: 'PROJ' } }
  assert.deepEqual(trackerOfKey(trackers, 'ABC-1', ['a', 'b']), { kind: 'linear', org: 'a', config: trackers.a })
  assert.deepEqual(trackerOfKey(trackers, 'PROJ-2', ['a', 'b']), { kind: 'jira', org: 'b', config: trackers.b })
})

test('trackerOfKey: a claim on the prefix holds whichever orgs the work has', () => {
  const trackers = { a: { kind: 'linear', team: 'ABC' }, b: { kind: 'jira', project: 'PROJ' } }
  assert.equal(trackerOfKey(trackers, 'PROJ-2', ['a']).kind, 'jira')
})

test('trackerOfKey: a key nothing claims goes to the kind of tracker its work\'s orgs keep', () => {
  assert.deepEqual(trackerOfKey({ k: { kind: 'linear' } }, 'XYZ-9', ['k']), { kind: 'linear', org: 'k', config: { kind: 'linear' } })
  assert.equal(trackerOfKey({ k: { kind: 'jira', project: 'MAIN' } }, 'OTHER-4', ['k']).kind, 'jira',
    'a second project on the same Jira site still reaches Jira')
})

test('trackerOfKey: an org whose tracker is none, or absent, holds no ticket, and the reason names it', () => {
  const none = trackerOfKey({ k: { kind: 'none' } }, 'ABC-1', ['k'])
  assert.equal(none.kind, 'none')
  assert.match(none.reason, /k: none/)
  assert.equal(trackerOfKey({}, 'ABC-1', ['k']).kind, 'none')
})

test('trackerOfKey: a GitHub tracker holds owner/repo#n keys, not ABC-123 ones', () => {
  assert.equal(trackerOfKey({ k: { kind: 'github', repo: 'k/tracker' } }, 'ABC-1', ['k']).kind, 'none')
})

test('trackerOfKey: an owner/repo#n key is GitHub\'s whatever the orgs keep, since it names its repo', () => {
  assert.deepEqual(trackerOfKey({ k: { kind: 'none' } }, 'acme/platform#3', ['k']), { kind: 'github' })
})

test('trackerOfKey: two kinds that could hold an unclaimed key are not guessed between', () => {
  const r = trackerOfKey({ a: { kind: 'jira', project: 'P' }, b: { kind: 'linear' } }, 'XYZ-1', ['a', 'b'])
  assert.equal(r.kind, 'ambiguous')
  assert.match(r.reason, /a \(jira\) and b \(linear\)/)
})

test('trackerOfKey: two orgs claiming one prefix go to the one of them the work is in, and otherwise neither is guessed', () => {
  // Two Jira sites can each have a PP project, so the same kind is no answer on its own.
  const same = { a: { kind: 'jira', project: 'PP', via: 'rest', site: 'a.example.invalid' }, b: { kind: 'jira', project: 'PP', via: 'rest', site: 'b.example.invalid' } }
  assert.deepEqual(trackerOfKey(same, 'PP-1', ['b']), { kind: 'jira', org: 'b', config: same.b })
  assert.deepEqual(trackerOfKey(same, 'PP-1', ['a', 'c']), { kind: 'jira', org: 'a', config: same.a })
  for (const orgs of [[], ['c'], ['a', 'b']]) {
    const r = trackerOfKey(same, 'PP-1', orgs)
    assert.equal(r.kind, 'ambiguous', orgs.join())
    assert.match(r.reason, /a \(jira\) and b \(jira\) both claim PP/)
  }
  const split = { a: { kind: 'jira', project: 'PP' }, b: { kind: 'linear', team: 'PP' } }
  assert.equal(trackerOfKey(split, 'PP-1', []).kind, 'ambiguous')
})

test('trackerOfKey: when the work\'s orgs keep no tracker for the key, the one kind the data root keeps holds it', () => {
  const trackers = { lin: { kind: 'linear' }, gh: { kind: 'github', repo: 'gh/tracker' } }
  assert.equal(trackerOfKey(trackers, 'XYZ-7', ['gh']).kind, 'linear', 'fetched at rig new from Linear, so told there at close')
  assert.equal(trackerOfKey({ ...trackers, j: { kind: 'jira', project: 'MAIN' } }, 'XYZ-7', ['gh']).kind, 'ambiguous')
})

test('trackerOfKey: the reason for none says what each org keeps, an org rig.json does not name included', () => {
  const { reason } = trackerOfKey({ gh: { kind: 'github', repo: 'gh/t' }, quiet: { kind: 'none' } }, 'ABC-1', ['gh', 'quiet', 'someoss'])
  assert.match(reason, /gh: github, quiet: none, someoss: no tracker/)
})

test('trackerOfKey: a prefix two kinds both claim goes to the claim the work\'s own org makes', () => {
  const trackers = { a: { kind: 'jira', project: 'ABC' }, b: { kind: 'linear', team: 'ABC' } }
  assert.deepEqual(trackerOfKey(trackers, 'ABC-1', ['b']), { kind: 'linear', org: 'b', config: trackers.b })
  const r = trackerOfKey(trackers, 'ABC-1', ['c'])
  assert.equal(r.kind, 'ambiguous')
  assert.match(r.reason, /a \(jira\) and b \(linear\) both claim ABC/)
})

test('trackerOfKey: a key of neither shape is said to be so', () => {
  const r = trackerOfKey({ k: { kind: 'jira', project: 'P' } }, 'not a key', ['k'])
  assert.equal(r.kind, 'unknown')
  assert.match(r.reason, /neither PROJ-123 nor owner\/repo#n/)
})

// ----------------------------------------------------- keys no tracker holds

const NOW = Date.parse('2026-12-09T12:00:00Z')
const daysAgo = n => new Date(NOW - n * 86400000).toISOString()
const untracked = (org, works, trackers = { me: { kind: 'none' } }, rootOrgs = ['me']) =>
  untrackedKeys(org, { trackers, works, rootOrgs, now: NOW })

test('untrackedKeys: counts open and recently closed works with a key nothing holds, naming one', () => {
  const works = [
    { orgs: ['me'], tickets: ['ABC-12'], closedAt: null },
    { orgs: ['me'], tickets: ['ABC-13'], closedAt: daysAgo(10) },
  ]
  assert.deepEqual(untracked('me', works), { count: 2, example: 'ABC-12' })
})

test('untrackedKeys: a work closed more than 30 days ago is old news', () => {
  assert.equal(untracked('me', [{ orgs: ['me'], tickets: ['ABC-12'], closedAt: daysAgo(31) }]), null)
})

test('untrackedKeys: an owner/repo#n key names its own place, so it is skipped', () => {
  assert.equal(untracked('me', [{ orgs: ['me'], tickets: ['acme/billing#4'], closedAt: null }]), null)
})

test('untrackedKeys: a key another org of the root holds is skipped, as close would route it there', () => {
  const trackers = { me: { kind: 'none' }, client: { kind: 'jira', project: 'CL' } }
  assert.equal(untracked('me', [{ orgs: ['me'], tickets: ['CL-4'], closedAt: null }], trackers), null)
})

test('untrackedKeys: a work with no repo yet counts for every org of its root', () => {
  const works = [{ orgs: [], tickets: ['ABC-1'], closedAt: null }]
  const trackers = { me: { kind: 'none' }, other: { kind: 'none' } }
  assert.deepEqual(untracked('other', works, trackers, ['me', 'other']), { count: 1, example: 'ABC-1' })
  assert.equal(untracked('else', [{ orgs: ['me'], tickets: ['ABC-1'], closedAt: null }]), null, 'a work in another org does not count')
})

// ------------------------------------------------------------- end to end
//
// One installation, its tests in order. twg is missing throughout; Linear is the in-memory
// adapter behind RIG_FAKE_LINEAR. GitHub is faked only because `rig init` asks it about auth.
const install = makeInstall({
  prefix: 'rig-trackers-',
  inProcess: true,
  github: { auth: 'ok', repos: {} },
  twg: { present: false, issues: {} },
  linear: {
    teams: ['ABC'],
    issues: {
      'ABC-1': { title: 'Quiet one', body: '', comments: [] },
      'XYZ-7': { title: 'Linear work', body: '', comments: [] },
      'ABC-5': { title: 'Fetched from Linear', body: 'The Linear brief.', comments: [] },
    },
  },
})
after(install.cleanup)

const linear = () => readJson(install.linearStateFile)
const setLinear = state => fs.writeFileSync(install.linearStateFile, JSON.stringify(state))
const setTracker = tracker => {
  const file = path.join(install.dataRoot, 'rig.json')
  fs.writeFileSync(file, JSON.stringify({ ...readJson(file), tracker: { acme: tracker } }, null, 2))
}
const record = id => readJson(path.join(install.dataRoot, 'work', id, 'work.json'))

// The data root, acme's tracker none, and its work `quiet` carrying ABC-1, open: made by whichever
// of the tests below runs first, so each also runs on its own.
function quietOpen () {
  if (fs.existsSync(path.join(install.dataRoot, 'work', 'quiet', 'work.json'))) return
  let r = install.rig(['init', '--data-root', install.dataRoot, '--work-root', install.workRoot,
    '--orgs', 'acme', '--tracker', 'acme=none', '--email', 'you@acme.example'])
  assert.equal(r.code, 0, r.out)
  r = install.rig(['new', 'quiet', '--key', 'ABC-1', '--title', 'Quiet'])
  assert.equal(r.code, 0, r.out)
}
// The same with `quiet` closed, as the doctor tests read it.
function quietClosed () {
  quietOpen()
  if (record('quiet').closedAt) return
  const r = install.rig(['close', '--work', 'quiet'])
  assert.equal(r.code, 0, r.out)
}

test('an org whose tracker is none closes a work with an ABC-123 ticket in one quiet line, never reaching twg', () => {
  quietOpen()
  const r = install.rig(['close', '--work', 'quiet'])
  assert.equal(r.code, 0, r.out)
  assert.doesNotMatch(r.out, /twg/)
  const lines = r.out.split('\n').filter(l => l.includes('ABC-1'))
  assert.equal(lines.length, 1, r.out)
  assert.match(lines[0], /ABC-1: not told, no tracker in rig\.json holds it \(acme: none\)/)
  assert.doesNotMatch(lines[0], /^!/, 'a note, not a warning')
  assert.deepEqual(linear().issues['ABC-1'].comments, [])
})

test('doctor tells an org whose tracker is none, while its recent works carry keys, to set one', () => {
  quietClosed()
  const r = install.rig(['doctor'])
  assert.match(r.out, /! acme: tracker is none, but 1 work carries keys like ABC-1: set its tracker in rig\.json \(`rig prompt setup`\)/)
  assert.doesNotMatch(r.out, /acme: no tracker/)
})

test('doctor routes a key with the whole of rig.json, so a key a tracker of an org not in orgs holds is no warning', () => {
  quietClosed()
  const file = path.join(install.dataRoot, 'rig.json')
  const was = fs.readFileSync(file, 'utf8')
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(was), tracker: { acme: { kind: 'none' }, client: { kind: 'jira', project: 'ABC' } } }, null, 2))
  try {
    const r = install.rig(['doctor'])
    assert.doesNotMatch(r.out, /tracker is none/)
  } finally {
    fs.writeFileSync(file, was)
  }
})

test('doctor counts a key a stage carries, not only the work\'s own', () => {
  quietClosed()
  const file = path.join(install.dataRoot, 'work', 'quiet', 'work.json')
  const was = fs.readFileSync(file, 'utf8')
  const w = JSON.parse(was)
  fs.writeFileSync(file, JSON.stringify({ ...w, tickets: [], stages: [...(w.stages || []), { branch: 'feat/quiet-two', tickets: ['ABC-2'] }] }, null, 2))
  try {
    const r = install.rig(['doctor'])
    assert.match(r.out, /acme: tracker is none, but 1 work carries keys like ABC-2/)
  } finally {
    fs.writeFileSync(file, was)
  }
})

test('an org tracking in Linear is told on close, through Linear, whatever the key looks like', () => {
  setTracker({ kind: 'linear' })
  let r = install.rig(['new', 'lin', '--key', 'XYZ-7', '--title', 'Linear work'])
  assert.equal(r.code, 0, r.out)
  r = install.rig(['close', '--work', 'lin'])
  assert.equal(r.code, 0, r.out)
  assert.doesNotMatch(r.out, /twg/)
  assert.match(r.out, /commented on XYZ-7/)
  const [comment, ...more] = linear().issues['XYZ-7'].comments
  assert.equal(more.length, 0)
  assert.match(comment, /`rig close` ran\./)
  assert.match(comment, /rig does not move this issue: move it yourself\./)
})

test('rig new --key fetches the brief from the org\'s Linear team', () => {
  setTracker({ kind: 'linear', team: 'ABC' })
  const r = install.rig(['new', 'fetched', '--key', 'ABC-5'])
  assert.equal(r.code, 0, r.out)
  assert.equal(record('fetched').title, 'Fetched from Linear')
  assert.match(fs.readFileSync(path.join(install.dataRoot, 'work', 'fetched', 'context.md'), 'utf8'), /The Linear brief\./)
})

test('rig new --ticket --dry-run previews the Linear issue and creates nothing', () => {
  const r = install.rig(['new', 'made', '--title', 'Made in Linear', '--ticket', '--dry-run'], { input: 'The brief.\n\nMore of it.' })
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /would create a Linear issue in team ABC/)
  assert.match(r.out, /More of it\./, 'the whole brief, as Jira gets it')
  assert.equal(Object.keys(linear().issues).length, 3)
  assert.ok(!fs.existsSync(path.join(install.dataRoot, 'work', 'made')))
})

test('rig new --ticket opens the issue in the org\'s Linear team and records its key', () => {
  const r = install.rig(['new', 'made', '--title', 'Made in Linear', '--ticket'], { input: 'The brief.\n\nMore of it.' })
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /ticket ABC-6/)
  assert.deepEqual(record('made').tickets, ['ABC-6'])
  const issue = linear().issues['ABC-6']
  assert.equal(issue.title, 'Made in Linear')
  assert.match(issue.body, /^The brief\.\n\nMore of it\.\n\nThe design lives in the work record/)
})

test('a Linear tracker with no API key says where one goes, and the work is still made', () => {
  const state = linear()
  setLinear({ ...state, present: false })
  const r = install.rig(['new', 'keyless', '--title', 'No key', '--ticket'], { input: 'brief' })
  setLinear(state)
  assert.equal(r.code, 1, r.out)
  assert.match(r.out, /no Linear API key/)
  assert.deepEqual(record('keyless').tickets, [])
})

test('doctor names a missing Linear API key when an org tracks in Linear', () => {
  const state = linear()
  setLinear({ ...state, present: false })
  const r = install.rig(['doctor'])
  setLinear(state)
  assert.match(r.out, /acme: tracker Linear ABC via the Linear API, can: fetch, create, comment, transition\n/)
  assert.match(r.out, /! acme: no Linear API key: set LINEAR_API_KEY, or name a dotenv file holding LINEAR_API_KEY=… in rig\.local\.json's linear\.keyFile \(a secrets tool on this machine may place that file for you\)/)
  assert.doesNotMatch(r.out, /twg/, 'no org tracks in Jira, so twg is not asked about')
  assert.doesNotMatch(r.out, /tracker is none/, 'an org with a tracker is not told to set one')
})

// The real Linear adapter, for what is asked of the key before any request: no test sends one.
const realLinear = (extra = {}) => {
  const env = { ...install.env, LINEAR_API_KEY: '', ...extra }
  delete env.RIG_FAKE_LINEAR
  return env
}

test('rig new --key on a prefix two kinds of tracker claim says why it fetched nothing', () => {
  const file = path.join(install.dataRoot, 'rig.json')
  const was = fs.readFileSync(file, 'utf8')
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(was), orgs: ['acme', 'beta'],
    tracker: { acme: { kind: 'jira', project: 'ABC' }, beta: { kind: 'linear', team: 'ABC' } } }, null, 2))
  try {
    const r = install.rig(['new', 'amb', '--key', 'ABC-5'])
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /ABC-5: not fetched, acme \(jira\) and beta \(linear\) both claim ABC/)
  } finally {
    fs.writeFileSync(file, was)
  }
})

test('a Linear tracker with no team refuses --ticket before the work is made', () => {
  setTracker({ kind: 'linear' })
  const r = install.rig(['new', 'teamless', '--title', 'No team', '--ticket'], { input: 'brief' })
  assert.equal(r.code, 1, r.out)
  assert.match(r.out, /tracker for acme is Linear but has no "team"/)
  assert.ok(!fs.existsSync(path.join(install.dataRoot, 'work', 'teamless')), 'no record left behind')
})

// What `tracker.<org>` lacks for a create, and what a create's own options get wrong, is refused
// before the record exists, whatever the kind: a refusal after it leaves a half-made work.
const refusedBeforeTheRecord = (id, tracker, refusal, args = []) => {
  setTracker(tracker)
  const r = install.rig(['new', id, '--title', 'Refused', '--ticket', ...args], { input: 'brief' })
  assert.equal(r.code, 1, r.out)
  assert.match(r.out, refusal)
  assert.ok(!fs.existsSync(path.join(install.dataRoot, 'work', id)), 'no record left behind')
}

test('a GitHub tracker with no repo refuses --ticket before the work is made', () => {
  refusedBeforeTheRecord('repoless', { kind: 'github' }, /tracker for acme is GitHub but has no "repo" \(owner\/name\) in rig\.json/)
})

test('a Jira tracker with no project or no type refuses --ticket before the work is made', () => {
  const missing = /tracker for acme is Jira but is missing "project" or "type" in rig\.json/
  refusedBeforeTheRecord('typeless', { kind: 'jira', project: 'ABC' }, missing)
  refusedBeforeTheRecord('projectless', { kind: 'jira', type: 'Story' }, missing)
})

test('an unknown tracker kind refuses --ticket before the work is made', () => {
  refusedBeforeTheRecord('unknown-kind', { kind: 'paper' }, /unknown tracker kind "paper" for acme/)
})

test('a Jira sprint set to active with no board refuses --ticket before the work is made', () => {
  refusedBeforeTheRecord('boardless', { kind: 'jira', project: 'ABC', type: 'Story', fields: { sprint: 'active' } },
    /tracker for acme has fields\.sprint "active" but no "board" in rig\.json/)
  refusedBeforeTheRecord('boardless-flag', { kind: 'jira', project: 'ABC', type: 'Story' },
    /tracker for acme has fields\.sprint "active" but no "board" in rig\.json/, ['--field', 'sprint=active'])
})

test('a --field with no equals sign refuses --ticket on a Jira tracker before the work is made', () => {
  refusedBeforeTheRecord('fieldless', { kind: 'jira', project: 'ABC', type: 'Story' },
    /--field wants name=value, got "story_points"/, ['--field', 'story_points'])
})

test('a --ticket that will create nothing is ignored, however little the tracker has to create with', () => {
  setTracker({ kind: 'github' })
  let r = install.rig(['new', 'keyed', '--key', 'acme/app#3', '--title', 'Keyed', '--ticket'], { input: 'brief' })
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /--ticket ignored: the work already has acme\/app#3/)
  r = install.rig(['new', 'PROJ-12-thing', '--title', 'Key in the id', '--ticket'], { input: 'brief' })
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /--ticket ignored: the work already has PROJ-12/)
  r = install.rig(['new', 'keyed', '--ticket', '--dry-run'], { input: 'brief' })
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /keyed already has a ticket \(acme\/app#3\) — nothing to preview/)
})

test('doctor names the key file that is missing, rather than asking for one', () => {
  setTracker({ kind: 'linear', team: 'ABC' })
  const missing = path.join(install.tmp, 'no-such', '.secrets.env')
  const machineFile = path.join(install.install, 'rig.local.json')
  const local = readJson(machineFile)
  fs.writeFileSync(machineFile, JSON.stringify({ ...local, linear: { keyFile: missing } }, null, 2))
  try {
    const r = install.rig(['doctor'], { env: realLinear() })
    assert.ok(r.out.includes(`acme: rig.local.json's linear.keyFile names ${missing}, which does not exist: place the file with this machine's secrets tool`), r.out)
  } finally {
    fs.writeFileSync(machineFile, JSON.stringify(local, null, 2))
  }
})

test('doctor finds a Linear key placed through linear.keyFile, and never prints it', () => {
  setTracker({ kind: 'linear', team: 'ABC' })
  const keyFile = path.join(install.tmp, 'placed', '.secrets.env')
  fs.mkdirSync(path.dirname(keyFile), { recursive: true })
  fs.writeFileSync(keyFile, 'LINEAR_API_KEY=lin_api_placed_not_a_real_key\n')
  const machineFile = path.join(install.install, 'rig.local.json')
  const local = readJson(machineFile)
  fs.writeFileSync(machineFile, JSON.stringify({ ...local, linear: { keyFile } }, null, 2))
  try {
    const r = install.rig(['doctor'], { env: realLinear() })
    assert.match(r.out, /✓ acme: Linear API key placed/)
    assert.doesNotMatch(r.out, /lin_api_placed/)
  } finally {
    fs.writeFileSync(machineFile, JSON.stringify(local, null, 2))
  }
})

test('doctor still reports on a machine with two data roots and none current, one of them tracking in Linear', () => {
  const other = path.join(install.tmp, 'other-root')
  fs.mkdirSync(other, { recursive: true })
  fs.writeFileSync(path.join(other, 'rig.json'), JSON.stringify({ orgs: ['beta'], tracker: { beta: { kind: 'none' } } }))
  const machine = path.join(install.tmp, 'two-roots.local.json')
  fs.writeFileSync(machine, JSON.stringify({ workRoot: install.workRoot, dataRoots: { a: { path: install.dataRoot }, b: { path: other } } }))
  const r = install.rig(['doctor'], { env: realLinear({ RIG_LOCAL_CONFIG: machine }) })
  assert.match(r.out, /none is current/)
  assert.match(r.out, /Linear API key/, 'the report goes on past the selection it cannot make')
})

test('doctor says twg is missing when an org tracks in Jira, and how to fix it', () => {
  setTracker({ kind: 'jira', project: 'ABC' })
  const r = install.rig(['doctor'])
  assert.match(r.out, /acme: tracker Jira ABC via twg, can: fetch, create, comment, transition, fields, parent\n/)
  assert.match(r.out, /! acme: twg not found on PATH: install twg: Jira ticket creation, fetch and write-back need it/)
})

test('doctor says a twg older than 1.3 needs updating', () => {
  setTracker({ kind: 'jira', project: 'ABC' })
  const was = fs.readFileSync(install.twgStateFile, 'utf8')
  fs.writeFileSync(install.twgStateFile, JSON.stringify({ ...JSON.parse(was), present: true, version: 'twg version 1.1.0' }))
  try {
    const r = install.rig(['doctor'])
    assert.match(r.out, /! acme: twg 1\.1\.0 is older than 1\.3: update twg to 1\.3 or later/)
  } finally {
    fs.writeFileSync(install.twgStateFile, was)
  }
})

test('an org tracking in Jira, with twg missing, says plainly that twg is what is missing', () => {
  setTracker({ kind: 'jira', project: 'ABC' })
  let r = install.rig(['new', 'jw', '--key', 'ABC-8', '--title', 'Jira work'])
  assert.equal(r.code, 0, r.out)
  r = install.rig(['close', '--work', 'jw'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /ABC-8: could not comment \(Jira is reached through twg, and twg is not on PATH: install it, set acme's tracker to reach Jira through its REST API \("via": "rest"\), or set it to the one that holds ABC-8\)/)
})

// `rig init` again, as a machine is set up, with one tracker for acme.
const initWith = tracker => install.rig(['init', '--data-root', install.dataRoot, '--work-root', install.workRoot,
  '--orgs', 'acme', '--tracker', `acme=${tracker}`, '--email', 'you@acme.example'])
// Runs `fn` with the fake state in `file` changed by `change`, then puts it back.
const withState = (file, change, fn) => {
  const was = fs.readFileSync(file, 'utf8')
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(was), ...change }))
  try { return fn() } finally { fs.writeFileSync(file, was) }
}

test('rig init warns, and goes on, when an org tracks in Jira and twg is missing or too old', () => {
  let r = initWith('jira:ABC')
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /! twg not found on PATH: install twg: Jira ticket creation, fetch and write-back need it/)
  r = withState(install.twgStateFile, { present: true, version: 'twg version 1.1.0' }, () => initWith('jira:ABC'))
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /! twg 1\.1\.0 is older than 1\.3: update twg to 1\.3 or later/)
})

test('rig init with a GitHub tracker and gh logged out says gh once', () => {
  const r = withState(install.githubStateFile, { auth: 'unauthenticated' }, () => initWith('github:acme/tracker'))
  assert.equal(r.code, 0, r.out)
  assert.equal(r.out.split('\n').filter(l => /gh is not authenticated/.test(l)).length, 1, r.out)
})

// ------------------------------------------------- Jira through its REST API

const REST_TOKEN = 'ATATT_placed_not_a_real_token'
const jiraRestState = path.join(install.tmp, 'jira-rest.json')
const withRestFake = (extra = {}) => ({ env: { ...install.env, RIG_FAKE_JIRA_REST: jiraRestState, ...extra } })

test('rig init --tracker org=jira+rest writes via and site into rig.json', () => {
  const r = initWith('jira+rest:ABC@acme.atlassian.net')
  assert.equal(r.code, 0, r.out)
  assert.deepEqual(readJson(path.join(install.dataRoot, 'rig.json')).tracker.acme, { kind: 'jira', project: 'ABC', via: 'rest', site: 'acme.atlassian.net' })
  assert.doesNotMatch(r.out, /twg/, 'a REST org needs no twg')
})

test('rig init --tracker again keeps what the flag does not say: type, fields, board and transitions', () => {
  const kept = { type: 'Story', fields: { assignee: 'me', sprint: 'active' }, board: 42, transitions: { started: ['In Progress'], landed: ['Done'] } }
  setTracker({ kind: 'jira', project: 'ABC', via: 'rest', site: 'acme.atlassian.net', ...kept })
  const before = readJson(path.join(install.dataRoot, 'rig.json'))
  let r = initWith('jira+rest:ABC@acme.atlassian.net')
  assert.equal(r.code, 0, r.out)
  assert.deepEqual(readJson(path.join(install.dataRoot, 'rig.json')), before, 'the same flag again changes nothing')
  // Switching the way in is what the setup prompt has the flag for: the flag's keys win.
  r = initWith('jira+twg:ABC')
  assert.equal(r.code, 0, r.out)
  assert.deepEqual(readJson(path.join(install.dataRoot, 'rig.json')).tracker.acme, { kind: 'jira', project: 'ABC', via: 'twg', site: 'acme.atlassian.net', ...kept })
  // Another kind is another tracker: nothing of the old one means anything to it.
  r = initWith('github:acme/tracker')
  assert.equal(r.code, 0, r.out)
  assert.deepEqual(readJson(path.join(install.dataRoot, 'rig.json')).tracker.acme, { kind: 'github', repo: 'acme/tracker' })
})

test('an org reaching Jira through its REST API opens and comments through it, never twg', () => {
  setTracker({ kind: 'jira', project: 'ABC', type: 'Story', via: 'rest', site: 'acme.atlassian.net' })
  fs.writeFileSync(jiraRestState, JSON.stringify({ issues: {} }))
  let r = install.rig(['new', 'rested', '--title', 'Made over REST', '--ticket'], { input: 'The brief.', ...withRestFake() })
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /ticket ABC-1/)
  assert.equal(readJson(jiraRestState).issues['ABC-1'].title, 'Made over REST')
  r = install.rig(['close', '--work', 'rested'], withRestFake())
  assert.equal(r.code, 0, r.out)
  assert.doesNotMatch(r.out, /twg/)
  assert.match(readJson(jiraRestState).issues['ABC-1'].comments[0], /`rig close` ran\./)
})

test('doctor finds the Jira API token placed through jira.keyFile, and never prints it', () => {
  setTracker({ kind: 'jira', project: 'ABC', via: 'rest', site: 'acme.atlassian.net' })
  const keyFile = path.join(install.tmp, 'jira-placed', '.secrets.env')
  fs.mkdirSync(path.dirname(keyFile), { recursive: true })
  fs.writeFileSync(keyFile, `JIRA_EMAIL=dev@acme.example\nJIRA_API_TOKEN=${REST_TOKEN}\n`)
  const machineFile = path.join(install.install, 'rig.local.json')
  const local = readJson(machineFile)
  fs.writeFileSync(machineFile, JSON.stringify({ ...local, jira: { keyFile } }, null, 2))
  try {
    const r = install.rig(['doctor'], { env: { ...install.env, JIRA_EMAIL: '', JIRA_API_TOKEN: '' } })
    assert.match(r.out, /· acme: tracker Jira ABC via the Jira REST API, can: fetch, create, comment, transition, fields, parent\n/)
    assert.match(r.out, /✓ acme: Jira API token placed, for acme\.atlassian\.net/)
    assert.doesNotMatch(r.out + (r.err || ''), new RegExp(REST_TOKEN))
    assert.doesNotMatch(r.out, /twg/)
  } finally {
    fs.writeFileSync(machineFile, JSON.stringify(local, null, 2))
  }
})

test('doctor says where the Jira API token goes when none is placed, and an unknown via', () => {
  setTracker({ kind: 'jira', project: 'ABC', via: 'rest', site: 'acme.atlassian.net' })
  let r = install.rig(['doctor'], { env: { ...install.env, JIRA_EMAIL: '', JIRA_API_TOKEN: '' } })
  assert.match(r.out, /! acme: no Jira API token: set JIRA_EMAIL and JIRA_API_TOKEN, or name a dotenv file holding both in rig\.local\.json's jira\.keyFile/)
  setTracker({ kind: 'jira', project: 'ABC', via: 'soap' })
  r = install.rig(['doctor'])
  assert.match(r.out, /! acme: tracker for acme names via "soap", which is not a way rig reaches Jira: twg or rest/)
  r = install.rig(['new', 'soapy', '--title', 'Soap', '--ticket'], { input: 'brief' })
  assert.equal(r.code, 1, r.out)
  assert.match(r.out, /names via "soap", which is not a way rig reaches Jira: twg or rest/)
  assert.ok(!fs.existsSync(path.join(install.dataRoot, 'work', 'soapy')), 'refused before the record')
})

test('two orgs at two Jira sites: each ticket is fetched and commented at its own org\'s site', () => {
  const file = path.join(install.dataRoot, 'rig.json')
  const was = fs.readFileSync(file, 'utf8')
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(was), orgs: ['acme', 'beta'], tracker: {
    acme: { kind: 'jira', project: 'ABC', via: 'rest', site: 'acme.atlassian.net' },
    beta: { kind: 'jira', project: 'XYZ', via: 'rest', site: 'example.atlassian.net' },
  } }, null, 2))
  fs.writeFileSync(jiraRestState, JSON.stringify({ issues: {
    'ABC-1': { title: 'At acme', body: '', comments: [] },
    'XYZ-1': { title: 'At beta', body: '', comments: [] },
  } }))
  try {
    // Each key is fetched by a rig new --key of its own, so each site is asked for one.
    let r = install.rig(['new', 'twosites', '--key', 'ABC-1'], withRestFake())
    assert.equal(r.code, 0, r.out)
    r = install.rig(['new', 'twosites-beta', '--key', 'XYZ-1'], withRestFake())
    assert.equal(r.code, 0, r.out)
    r = install.rig(['ticket', 'XYZ-1', '--work', 'twosites'], withRestFake())
    assert.equal(r.code, 0, r.out)
    r = install.rig(['close', '--work', 'twosites'], withRestFake())
    assert.equal(r.code, 0, r.out)
    const calls = readJson(jiraRestState).calls
    assert.ok(calls.includes('acme.atlassian.net getIssue ABC-1'), calls.join('\n'))
    assert.ok(calls.includes('example.atlassian.net getIssue XYZ-1'), calls.join('\n'))
    assert.ok(calls.includes('acme.atlassian.net commentIssue ABC-1'), calls.join('\n'))
    assert.ok(calls.includes('example.atlassian.net commentIssue XYZ-1'), calls.join('\n'))
    assert.deepEqual(calls.filter(c => /ABC-1/.test(c) && !c.startsWith('acme.')), [])
    assert.deepEqual(calls.filter(c => /XYZ-1/.test(c) && !c.startsWith('example.')), [])
  } finally {
    fs.writeFileSync(file, was)
  }
})

test('two orgs claiming one Jira project at two sites: a ticket rig new --ticket --org opens is moved at that org\'s site', () => {
  const file = path.join(install.dataRoot, 'rig.json')
  const was = fs.readFileSync(file, 'utf8')
  const at = site => ({ kind: 'jira', project: 'ABC', type: 'Story', via: 'rest', site, transitions: { started: 'In Progress' } })
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(was), orgs: ['acme', 'beta'], tracker: {
    acme: at('acme.atlassian.net'),
    beta: at('example.atlassian.net'),
  } }, null, 2))
  fs.writeFileSync(jiraRestState, JSON.stringify({ issues: {} }))
  try {
    const r = install.rig(['new', 'samekey', '--title', 'Same key', '--ticket', '--org', 'beta'], { input: 'The brief.', ...withRestFake() })
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /moved ABC-1: To Do -> In Progress/)
    const calls = readJson(jiraRestState).calls
    assert.ok(calls.includes('example.atlassian.net transition ABC-1'), calls.join('\n'))
    assert.deepEqual(calls.filter(c => c.startsWith('acme.')), [], 'nothing reached the other org\'s site')
  } finally {
    fs.writeFileSync(file, was)
  }
})

test('a Jira site that is not Atlassian Cloud is refused by doctor and by create, unless rig.local.json lists it in jira.sites', () => {
  setTracker({ kind: 'jira', project: 'ABC', type: 'Story', via: 'rest', site: 'jira.example.com' })
  fs.writeFileSync(jiraRestState, JSON.stringify({ issues: {} }))
  const said = /Jira site "jira\.example\.com" is not an Atlassian Cloud site \(<name>\.atlassian\.net or <name>\.jira\.com\), so rig will not send this machine's Jira token there: if it is your Jira, list "jira\.example\.com" in jira\.sites in rig\.local\.json/
  let r = install.rig(['doctor'], withRestFake())
  assert.match(r.out, new RegExp(`! acme: ${said.source}`))
  r = install.rig(['new', 'untrusted', '--title', 'Untrusted', '--ticket'], { input: 'brief', ...withRestFake() })
  assert.equal(r.code, 1, r.out)
  assert.match(r.out, said)
  assert.deepEqual(readJson(jiraRestState).calls ?? [], [], 'nothing reached the site')
  assert.ok(!fs.existsSync(path.join(install.dataRoot, 'work', 'untrusted')), 'refused before the record')
  const machineFile = path.join(install.install, 'rig.local.json')
  const local = readJson(machineFile)
  fs.writeFileSync(machineFile, JSON.stringify({ ...local, jira: { sites: ['jira.example.com'] } }, null, 2))
  try {
    r = install.rig(['new', 'trusted', '--title', 'Trusted', '--ticket'], { input: 'brief', ...withRestFake() })
    assert.equal(r.code, 0, r.out)
    assert.ok(readJson(jiraRestState).calls.includes('jira.example.com createIssue'))
  } finally {
    fs.writeFileSync(machineFile, JSON.stringify(local, null, 2))
  }
})

test('doctor with a GitHub tracker and gh logged out says gh once, as the host, and counts it once', () => {
  setTracker({ kind: 'github', repo: 'acme/tracker' })
  const r = withState(install.githubStateFile, { auth: 'unauthenticated' }, () => install.rig(['doctor']))
  assert.match(r.out, /! gh authenticated — PR state and org resolution will not work/)
  assert.match(r.out, /· acme: tracker GitHub acme\/tracker via gh, can: create, comment, close\n/)
  assert.doesNotMatch(r.out, /acme: gh/)
  assert.match(r.out, /\n1 thing\(s\) to look at/)
})
