// Opt-in ticket transitions end to end (docs/adr/0007-opt-in-ticket-transitions.md): an org that
// maps rig's moments to its states has its tickets moved forward at `rig new` and `rig ticket`,
// `rig pr` and `rig close`, by the transitions its tracker offers, and an org that maps none is
// only commented on. Each test sets the tracker it needs and seeds its own tickets.
//
// acme tracks in the in-memory Jira, whose workflow is bin/jira.mjs's FAKE_WORKFLOW:
// To Do > In Progress > In Review > Done, each back one step, and Done back to To Do; or in the
// in-memory Linear, whose team has the states To Do, In Progress, In Review and Done.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { readJson } from './harness.mjs'
import { billingInstall } from './billing-install.mjs'
import { FAKE_WORKFLOW } from '../bin/jira.mjs'

const m = billingInstall('rig-transitions-', { linear: { present: true, teams: ['ABC'], issues: {} } })
const { dataRoot, rig, gitMust, github, commitWork, seedPr, worktree, cleanup } = m

after(cleanup)

const MAP = { started: ['To Do', 'In Progress'], prOpened: 'In Review', landed: ['In Review', 'Done'] }
const JIRA = { kind: 'jira', project: 'PROJ', type: 'Story', transitions: MAP }
// For the tests that create a ticket: in a project of its own, so a created key is never one
// another test seeds.
const CREATING = { ...JIRA, project: 'NEW' }
const setTracker = tracker => {
  const file = path.join(dataRoot, 'rig.json')
  fs.writeFileSync(file, JSON.stringify({ ...readJson(file), tracker: { acme: tracker } }, null, 2))
}
const twg = () => readJson(m.twgStateFile)
const editTwg = edit => { const state = twg(); edit(state); fs.writeFileSync(m.twgStateFile, JSON.stringify(state)) }
// A twg change for the length of `fn`.
const withTwg = (edit, undo, fn) => { editTwg(edit); try { return fn() } finally { editTwg(undo) } }
const seed = (key, status) => editTwg(s => { s.issues[key] = { title: `${key} title`, body: 'b', comments: [], ...(status ? { status } : {}) } })
const status = key => twg().issues[key].status ?? 'To Do'
const lastComment = key => twg().issues[key].comments.at(-1) ?? ''

const linear = () => readJson(m.linearStateFile)
const seedLinear = (key, state) => {
  const s = linear()
  s.issues[key] = { title: `${key} title`, body: 'b', comments: [], ...(state ? { state } : {}) }
  fs.writeFileSync(m.linearStateFile, JSON.stringify(s))
}

// A work made by `rig new id ...args`, attached to billing with one commit pushed.
const pushed = (id, ...args) => {
  const r = rig(['new', id, '--type', 'feat', ...args])
  assert.equal(r.code, 0, r.out)
  assert.equal(rig(['attach', 'billing', '--work', id]).code, 0)
  const dest = worktree(id, 'billing')
  commitWork(dest, `${id}: the work`)
  gitMust(dest, 'push', '-q', '-u', 'origin', 'HEAD')
  return dest
}
// The work's PR, merged on GitHub.
const merged = (id, dest, number) => seedPr({
  branch: m.record(id).branch, number, state: 'MERGED', head: gitMust(dest, 'rev-parse', 'HEAD'),
  url: `https://github.com/acme/billing/pull/${number}`, mergedAt: '2026-09-20T00:00:00Z',
})
// The PR `rig pr` opened for the work, merged on GitHub.
const mergeOpened = id => {
  const state = github()
  for (const pr of state.repos['acme/billing'].prs.filter(p => p.branch === m.record(id).branch)) Object.assign(pr, { state: 'MERGED', mergedAt: '2026-09-20T00:00:00Z' })
  m.setGithub(state)
}

test('rig new --key moves the ticket along the started path, and says from where to where', () => {
  setTracker(JIRA)
  seed('PROJ-1')
  const r = rig(['new', 'started', '--key', 'PROJ-1', '--type', 'feat'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /moved PROJ-1: To Do -> In Progress/)
  assert.equal(status('PROJ-1'), 'In Progress')
})

test('rig new --ticket --dry-run says it would move the new ticket, and creates and moves nothing', () => {
  setTracker(JIRA)
  const before = Object.keys(twg().issues).length
  const r = rig(['new', 'dry', '--title', 'Dry', '--type', 'feat', '--ticket', '--dry-run'], { input: 'brief' })
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /would move it to In Progress, as transitions\.started in rig\.json maps/)
  assert.equal(Object.keys(twg().issues).length, before)
})

test('rig new --key with --ticket --dry-run names the ticket it would move, and creates nothing', () => {
  setTracker(JIRA)
  seed('PROJ-2')
  const before = Object.keys(twg().issues).length
  const r = rig(['new', 'dry-key', '--key', 'PROJ-2', '--type', 'feat', '--ticket', '--dry-run'], { input: 'brief' })
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /--ticket would be ignored: the work would have PROJ-2/)
  assert.match(r.out, /would move PROJ-2 to In Progress, as transitions\.started in rig\.json maps/)
  assert.doesNotMatch(r.out, /would create/)
  assert.equal(Object.keys(twg().issues).length, before)
  assert.equal(status('PROJ-2'), 'To Do')
})

test('rig new --ticket creates the ticket and moves it to the started state', () => {
  setTracker(CREATING)
  const r = rig(['new', 'created', '--title', 'Created', '--type', 'feat', '--ticket'], { input: 'brief' })
  assert.equal(r.code, 0, r.out)
  const key = m.record('created').tickets[0]
  assert.match(r.out, new RegExp(`moved ${key}: To Do -> In Progress`))
  assert.equal(status(key), 'In Progress')
})

test('rig new leaves a ticket a person already took to In Review where it is: rig moves forward only', () => {
  setTracker(JIRA)
  seed('PROJ-3', 'In Review')
  const r = rig(['new', 'reviewed-already', '--key', 'PROJ-3', '--type', 'feat'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /PROJ-3 is past In Progress \(In Review\), not moved/)
  assert.equal(status('PROJ-3'), 'In Review')
})

test('rig ticket moves a ticket bound later along the started path, forward only', () => {
  setTracker(JIRA)
  seed('PROJ-4')
  seed('PROJ-5', 'Done')
  assert.equal(rig(['new', 'bound-later', '--title', 'Bound later', '--type', 'feat', '--no-ticket']).code, 0)
  let r = rig(['ticket', 'PROJ-4', '--work', 'bound-later'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /moved PROJ-4: To Do -> In Progress/)
  assert.equal(status('PROJ-4'), 'In Progress')
  r = rig(['ticket', 'PROJ-5', '--work', 'bound-later'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /PROJ-5 is past In Progress \(Done\), not moved/)
  assert.equal(status('PROJ-5'), 'Done')
})

test('a work that declined a ticket moves none, whatever key its id holds', () => {
  setTracker(JIRA)
  seed('PROJ-6')
  pushed('PROJ-6-spike', '--title', 'Spike', '--no-ticket')
  assert.equal(status('PROJ-6'), 'To Do')
  const r = rig(['pr', '--work', 'PROJ-6-spike'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /billing: PR #\d+/)
  assert.doesNotMatch(r.out, /\bmov(ed|ing)\b/)
  mergeOpened('PROJ-6-spike')
  const c = rig(['close', '--work', 'PROJ-6-spike'])
  assert.equal(c.code, 0, c.out)
  assert.doesNotMatch(c.out, /moved PROJ-6/)
  assert.equal(status('PROJ-6'), 'To Do')
})

test('a ticket another open work carries is not moved, and the line says which work', () => {
  setTracker({ kind: 'jira', project: 'PROJ', type: 'Story' })
  seed('PROJ-20')
  assert.equal(rig(['new', 'holder', '--key', 'PROJ-20', '--type', 'feat']).code, 0)
  setTracker(JIRA)
  const r = rig(['new', 'second', '--key', 'PROJ-20', '--type', 'feat'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /not moving PROJ-20: holder still carries it/)
  assert.equal(status('PROJ-20'), 'To Do')
})

test('a transition the tracker refuses is a warning, and rig new still makes the work', () => {
  setTracker(JIRA)
  seed('PROJ-30')
  withTwg(s => { s.failTransitions = true }, s => { delete s.failTransitions }, () => {
    const r = rig(['new', 'refused', '--key', 'PROJ-30', '--type', 'feat'])
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /PROJ-30: could not move to In Progress \(PROJ-30: transition "to In Progress" is not valid from "To Do"/)
    assert.ok(fs.existsSync(path.join(dataRoot, 'work', 'refused', 'work.json')))
  })
  assert.equal(status('PROJ-30'), 'To Do')
})

test('rig pr moves the ticket to the prOpened state when it opens the PR, and neither a second run nor --refresh moves it', () => {
  setTracker(JIRA)
  seed('PROJ-40')
  pushed('reviewed', '--key', 'PROJ-40')
  let r = rig(['pr', '--work', 'reviewed'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /billing: PR #\d+/)
  assert.match(r.out, /moved PROJ-40: In Progress -> In Review/)
  assert.equal(status('PROJ-40'), 'In Review')
  // A person takes it back; rig opens nothing new, so it moves nothing.
  editTwg(s => { s.issues['PROJ-40'].status = 'In Progress' })
  r = rig(['pr', '--work', 'reviewed'])
  assert.equal(r.code, 0, r.out)
  assert.doesNotMatch(r.out, /moved PROJ-40/)
  r = rig(['pr', '--refresh', '--work', 'reviewed'])
  assert.equal(r.code, 0, r.out)
  assert.doesNotMatch(r.out, /moved PROJ-40/)
  assert.equal(status('PROJ-40'), 'In Progress')
  assert.ok(github().repos['acme/billing'].prs.some(pr => pr.branch === m.record('reviewed').branch))
})

test('rig pr leaves a ticket the tracker\'s automation already put in Done where it is', () => {
  setTracker(JIRA)
  seed('PROJ-41')
  pushed('automated', '--key', 'PROJ-41')
  editTwg(s => { s.issues['PROJ-41'].status = 'Done' })
  // A workflow that lets Done go back to In Review, so only rig's own rule keeps it there.
  withTwg(s => { s.workflow = { ...FAKE_WORKFLOW, Done: ['In Review', 'To Do'] } }, s => { delete s.workflow }, () => {
    const r = rig(['pr', '--work', 'automated'])
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /PROJ-41 is past In Review \(Done\), not moved/)
  })
  assert.equal(status('PROJ-41'), 'Done')
})

test('rig close --dry-run lists the move beside the comment, and moves nothing', () => {
  setTracker(JIRA)
  seed('PROJ-50')
  const dest = pushed('landing-dry', '--key', 'PROJ-50')
  merged('landing-dry', dest, 50)
  const r = rig(['close', '--work', 'landing-dry', '--dry-run'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /comment on PROJ-50:[\s\S]*move PROJ-50 to Done/)
  assert.doesNotMatch(r.out, /move it yourself/)
  assert.equal(status('PROJ-50'), 'In Progress')
})

test('rig close of a work whose PRs merged moves the ticket along the landed path, and leaves the footer off', () => {
  setTracker(JIRA)
  seed('PROJ-51')
  const dest = pushed('landing', '--key', 'PROJ-51')
  merged('landing', dest, 51)
  const r = rig(['close', '--work', 'landing'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /moved PROJ-51: In Progress -> In Review -> Done/)
  assert.equal(status('PROJ-51'), 'Done')
  assert.match(lastComment('PROJ-51'), /Every attached PR is merged/)
  assert.doesNotMatch(lastComment('PROJ-51'), /move it yourself/)
})

test('a landed move that fails is made before the comment, which then says to move the ticket by hand', () => {
  setTracker(JIRA)
  seed('PROJ-52')
  const dest = pushed('landing-refused', '--key', 'PROJ-52')
  merged('landing-refused', dest, 52)
  withTwg(s => { s.failTransitions = true }, s => { delete s.failTransitions }, () => {
    const r = rig(['close', '--work', 'landing-refused'])
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /PROJ-52: could not move to Done/)
  })
  assert.equal(status('PROJ-52'), 'In Progress')
  assert.match(lastComment('PROJ-52'), /\n\nrig could not move this ticket to Done: move it yourself\.$/)
})

test('rig close --abandoned neither moves the ticket nor lists a move', () => {
  setTracker(JIRA)
  seed('PROJ-60')
  pushed('stopped', '--key', 'PROJ-60')
  const preview = rig(['close', '--work', 'stopped', '--abandoned', '--dry-run'])
  assert.doesNotMatch(preview.out, /move PROJ-60/)
  const r = rig(['close', '--work', 'stopped', '--abandoned', '--yes'])
  assert.equal(r.code, 0, r.out)
  assert.doesNotMatch(r.out, /moved PROJ-60/)
  assert.equal(status('PROJ-60'), 'In Progress')
})

test('rig ticket on a closed or abandoned work records the key and starts nothing', () => {
  setTracker(JIRA)
  seed('PROJ-61')
  pushed('stopped-late', '--title', 'Stopped late', '--no-ticket')
  assert.equal(rig(['close', '--work', 'stopped-late', '--abandoned', '--yes']).code, 0)
  const r = rig(['ticket', 'PROJ-61', '--work', 'stopped-late'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /recorded PROJ-61 on stopped-late/)
  assert.match(r.out, /stopped-late is abandoned, so PROJ-61 was not moved/)
  assert.equal(status('PROJ-61'), 'To Do')
})

test('rig reopen on a mapped org moves nothing, and its comment says when rig moves the ticket', () => {
  setTracker(JIRA)
  seed('PROJ-61')
  pushed('reopened', '--key', 'PROJ-61')
  assert.equal(rig(['close', '--work', 'reopened', '--abandoned', '--yes']).code, 0)
  const r = rig(['reopen', 'reopened'])
  assert.equal(r.code, 0, r.out)
  assert.doesNotMatch(r.out, /moved PROJ-61/)
  assert.equal(status('PROJ-61'), 'In Progress')
  assert.match(lastComment('PROJ-61'), /^Reopened/)
  assert.match(lastComment('PROJ-61'), /\n\nrig moves this ticket only when a work starts on it, when its pull request opens and when the work lands: move it yourself\.$/)
})

test('rig close of a work whose PR has not merged does not move the ticket, and says when rig would', () => {
  setTracker(JIRA)
  seed('PROJ-70')
  const dest = pushed('unmerged', '--key', 'PROJ-70')
  seedPr({ branch: m.record('unmerged').branch, number: 70, state: 'OPEN', head: gitMust(dest, 'rev-parse', 'HEAD'), url: 'https://github.com/acme/billing/pull/70' })
  const r = rig(['close', '--work', 'unmerged', '--force', '--yes'])
  assert.doesNotMatch(r.out, /moved PROJ-70/)
  assert.equal(status('PROJ-70'), 'In Progress')
  assert.match(lastComment('PROJ-70'), /rig moves this ticket only when a work starts on it, when its pull request opens and when the work lands: move it yourself\.$/)
})

test('an org that maps no landed is told at the close when rig does move its tickets', () => {
  setTracker({ ...JIRA, transitions: { started: 'In Progress' } })
  seed('PROJ-71')
  const dest = pushed('started-only', '--key', 'PROJ-71')
  merged('started-only', dest, 71)
  const r = rig(['close', '--work', 'started-only'])
  assert.equal(r.code, 0, r.out)
  assert.equal(status('PROJ-71'), 'In Progress')
  assert.match(lastComment('PROJ-71'), /\n\nrig moves this ticket only when a work starts on it: move it yourself\.$/)
})

test('a landed ticket another open work carries is not moved, and its comment names that work', () => {
  setTracker(JIRA)
  seed('PROJ-72')
  const dest = pushed('shared-landing', '--key', 'PROJ-72')
  assert.equal(rig(['new', 'shared-other', '--key', 'PROJ-72', '--type', 'feat']).code, 0)
  merged('shared-landing', dest, 72)
  const r = rig(['close', '--work', 'shared-landing'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /not moving PROJ-72: shared-other still carries it/)
  assert.equal(status('PROJ-72'), 'In Progress')
  assert.match(lastComment('PROJ-72'), /\n\nrig did not move this ticket: shared-other still carries it\.$/)
})

test('a ticket that is the work\'s and a landed slice\'s is moved once at the close', () => {
  setTracker(JIRA)
  seed('PROJ-73')
  assert.equal(rig(['new', 'sliced-move', '--key', 'PROJ-73', '--type', 'feat']).code, 0)
  assert.equal(rig(['attach', 'billing', '--work', 'sliced-move']).code, 0)
  const dest = worktree('sliced-move', 'billing')
  const workBranch = m.record('sliced-move').branch
  assert.equal(rig(['stage', 'feat/sliced-move-one', '--delivers', 'the part', '--key', 'PROJ-73', '--cut', '--work', 'sliced-move'], { cwd: dest }).code, 0)
  commitWork(dest, 'the part')
  gitMust(dest, 'checkout', '-q', workBranch)
  gitMust(dest, 'merge', '-q', '--no-ff', '-m', 'merge the part', 'feat/sliced-move-one')
  gitMust(dest, 'push', '-q', '-u', 'origin', 'HEAD')
  seedPr({ branch: 'feat/sliced-move-one', number: 73, state: 'MERGED', base: workBranch, url: 'https://github.com/acme/billing/pull/73', mergedAt: '2026-09-19T10:00:00Z' })
  seedPr({ branch: workBranch, number: 74, state: 'MERGED', base: 'main', head: gitMust(dest, 'rev-parse', 'HEAD'), url: 'https://github.com/acme/billing/pull/74', mergedAt: '2026-09-19T11:00:00Z' })
  const before = twg().issues['PROJ-73'].comments.length
  const r = rig(['close', '--work', 'sliced-move'])
  assert.equal(r.code, 0, r.out)
  assert.equal(r.out.match(/moved PROJ-73/g)?.length, 1, r.out)
  assert.equal(status('PROJ-73'), 'Done')
  assert.equal(twg().issues['PROJ-73'].comments.length, before + 1)
})

test('an org that maps no transitions is commented on and never moved', () => {
  setTracker({ kind: 'jira', project: 'PROJ', type: 'Story' })
  seed('PROJ-80')
  const dest = pushed('unmapped', '--key', 'PROJ-80')
  assert.equal(twg().issues['PROJ-80'].status, undefined)
  merged('unmapped', dest, 80)
  const r = rig(['close', '--work', 'unmapped'])
  assert.equal(r.code, 0, r.out)
  assert.doesNotMatch(r.out, /\bmov(ed|ing)\b/)
  assert.equal(twg().issues['PROJ-80'].status, undefined)
  assert.match(lastComment('PROJ-80'), /\n\nrig does not move this ticket: move it yourself\.$/)
})

test('a Jira map with problems never blocks a ticket: rig new --ticket creates it, and warns instead of moving it', () => {
  setTracker({ ...CREATING, transitions: { shipped: 'Done', started: 'In Progress' } })
  const r = rig(['new', 'bad-map', '--title', 'Bad map', '--type', 'feat', '--ticket'], { input: 'brief' })
  assert.equal(r.code, 0, r.out)
  const key = m.record('bad-map').tickets[0]
  assert.ok(key, 'the ticket was created')
  assert.match(r.out, new RegExp(`not moving ${key}: tracker for acme has transitions\\.shipped in rig\\.json, which is not a moment rig knows`))
  assert.equal(status(key), 'To Do')
  assert.match(rig(['doctor']).out, /! acme: tracker for acme has transitions\.shipped in rig\.json/)
})

test('a GitHub org with transitions is a config problem doctor warns with, and rig new --ticket still creates', () => {
  setTracker({ kind: 'github', repo: 'acme/billing', transitions: { landed: 'Done' } })
  const doctor = rig(['doctor'])
  assert.match(doctor.out, /! acme: tracker for acme is GitHub, and rig moves no GitHub ticket: remove "transitions" from rig\.json/)
  const r = rig(['new', 'gh-mapped', '--title', 'Mapped', '--type', 'feat', '--ticket'], { input: 'brief' })
  assert.equal(r.code, 0, r.out)
  assert.match(m.record('gh-mapped').tickets[0] ?? '', /^acme\/billing#\d+$/)
})

test('an org with no tracker and a transitions map has doctor warn with it', () => {
  setTracker({ kind: 'none', transitions: { landed: 'Done' } })
  const r = rig(['doctor'])
  assert.match(r.out, /! acme: tracker for acme is no tracker, and rig moves no no tracker ticket: remove "transitions" from rig\.json/)
})

test('doctor says the map under the org\'s tracker line', () => {
  setTracker(JIRA)
  const r = rig(['doctor'])
  assert.match(r.out, /acme: transitions started -> To Do > In Progress, prOpened -> In Review, landed -> In Review > Done/)
})

test('a Linear org has its issue moved at new, pr and close, forward only', () => {
  setTracker({ kind: 'linear', team: 'ABC', transitions: MAP })
  seedLinear('ABC-1')
  seedLinear('ABC-2', 'In Review')
  pushed('linear-moves', '--key', 'ABC-1')
  assert.equal(linear().issues['ABC-1'].state, 'In Progress')
  let r = rig(['new', 'linear-past', '--key', 'ABC-2', '--type', 'feat'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /ABC-2 is past In Progress \(In Review\), not moved/)
  assert.equal(linear().issues['ABC-2'].state, 'In Review')
  r = rig(['pr', '--work', 'linear-moves'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /moved ABC-1: In Progress -> In Review/)
  mergeOpened('linear-moves')
  r = rig(['close', '--work', 'linear-moves'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /moved ABC-1: In Review -> Done/)
  assert.equal(linear().issues['ABC-1'].state, 'Done')
  assert.doesNotMatch(linear().issues['ABC-1'].comments.at(-1), /move it yourself/)
})
