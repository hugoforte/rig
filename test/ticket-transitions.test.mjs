// Opt-in ticket transitions end to end (docs/adr/0007-opt-in-ticket-transitions.md): an org that
// maps rig's moments to its states has its tickets moved at `rig new`, `rig pr` and `rig close`,
// by the transitions its tracker offers, and an org that maps none is only commented on.
//
// acme tracks in the in-memory Jira, whose workflow is bin/jira.mjs's FAKE_WORKFLOW:
// To Do > In Progress > In Review > Done, each back one step, and Done back to To Do.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { readJson } from './harness.mjs'
import { billingInstall } from './billing-install.mjs'
import { FAKE_WORKFLOW } from '../bin/jira.mjs'

const m = billingInstall('rig-transitions-')
const { dataRoot, rig, gitMust, github, commitWork, seedPr, worktree, cleanup } = m

after(cleanup)

const MAPPED = { kind: 'jira', project: 'PROJ', type: 'Story', transitions: { started: ['To Do', 'In Progress'], prOpened: 'In Review', landed: ['In Review', 'Done'] } }
const setTracker = tracker => {
  const file = path.join(dataRoot, 'rig.json')
  fs.writeFileSync(file, JSON.stringify({ ...readJson(file), tracker: { acme: tracker } }, null, 2))
}
const twg = () => readJson(m.twgStateFile)
const editTwg = edit => { const state = twg(); edit(state); fs.writeFileSync(m.twgStateFile, JSON.stringify(state)) }
const seed = (key, status) => editTwg(s => { s.issues[key] = { title: `${key} title`, body: 'b', comments: [], ...(status ? { status } : {}) } })
const status = key => twg().issues[key].status ?? 'To Do'

// A work on `key`, attached to billing with one commit pushed.
const pushed = (id, key) => {
  assert.equal(rig(['new', id, '--key', key, '--type', 'feat']).code, 0)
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

test('rig new --key moves the ticket along the started path, and says from where to where', () => {
  setTracker(MAPPED)
  seed('PROJ-1')
  const r = rig(['new', 'started', '--key', 'PROJ-1', '--type', 'feat'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /moved PROJ-1: To Do -> In Progress/)
  assert.equal(status('PROJ-1'), 'In Progress')
})

test('rig new --ticket --dry-run says it would move the new ticket, and creates and moves nothing', () => {
  const before = Object.keys(twg().issues).length
  const r = rig(['new', 'dry', '--title', 'Dry', '--type', 'feat', '--ticket', '--dry-run'], { input: 'brief' })
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /would move it to In Progress, as transitions\.started in rig\.json maps/)
  assert.equal(Object.keys(twg().issues).length, before)
})

test('rig new --ticket creates the ticket and moves it to the started state', () => {
  const r = rig(['new', 'created', '--title', 'Created', '--type', 'feat', '--ticket'], { input: 'brief' })
  assert.equal(r.code, 0, r.out)
  const key = m.record('created').tickets[0]
  assert.match(r.out, new RegExp(`moved ${key}: To Do -> In Progress`))
  assert.equal(status(key), 'In Progress')
})

test('a ticket another open work carries is not moved, and the line says which work', () => {
  seed('PROJ-20', 'In Review')
  assert.equal(rig(['new', 'holder', '--key', 'PROJ-20', '--type', 'feat']).code, 0)
  const r = rig(['new', 'second', '--key', 'PROJ-20', '--type', 'feat'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /not moving PROJ-20: holder still carries it/)
  assert.equal(status('PROJ-20'), 'In Review')
})

test('rig new leaves a ticket a person already took to In Review where it is: rig moves forward only', () => {
  setTracker(MAPPED)
  seed('PROJ-21', 'In Review')
  const r = rig(['new', 'reviewed-already', '--key', 'PROJ-21', '--type', 'feat'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /PROJ-21 is past In Progress \(In Review\), not moved/)
  assert.equal(status('PROJ-21'), 'In Review')
})

test('rig pr leaves a ticket the tracker\'s automation already put in Done where it is', () => {
  setTracker(MAPPED)
  seed('PROJ-22')
  pushed('automated', 'PROJ-22')
  // A workflow that lets Done go back to In Review, so only rig's own rule keeps it there.
  editTwg(s => { s.issues['PROJ-22'].status = 'Done'; s.workflow = { ...FAKE_WORKFLOW, Done: ['In Review', 'To Do'] } })
  try {
    const r = rig(['pr', '--work', 'automated'])
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /PROJ-22 is past In Review \(Done\), not moved/)
  } finally {
    editTwg(s => { delete s.workflow })
  }
  assert.equal(status('PROJ-22'), 'Done')
})

test('a transition the tracker refuses is a warning, and rig new still makes the work', () => {
  seed('PROJ-30')
  editTwg(s => { s.failTransitions = true })
  try {
    const r = rig(['new', 'refused', '--key', 'PROJ-30', '--type', 'feat'])
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /PROJ-30: could not move to In Progress \(PROJ-30: transition "to In Progress" is not valid from "To Do"/)
    assert.ok(fs.existsSync(path.join(dataRoot, 'work', 'refused', 'work.json')))
    assert.equal(status('PROJ-30'), 'To Do')
  } finally {
    editTwg(s => { delete s.failTransitions })
  }
})

test('rig pr moves the ticket to the prOpened state when it opens the PR, and not when the PR is already open', () => {
  seed('PROJ-40')
  pushed('reviewed', 'PROJ-40')
  let r = rig(['pr', '--work', 'reviewed'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /billing: PR #\d+/)
  assert.match(r.out, /moved PROJ-40: In Progress -> In Review/)
  assert.equal(status('PROJ-40'), 'In Review')
  editTwg(s => { s.issues['PROJ-40'].status = 'In Progress' })
  r = rig(['pr', '--work', 'reviewed'])
  assert.equal(r.code, 0, r.out)
  assert.doesNotMatch(r.out, /moved PROJ-40/)
  assert.equal(status('PROJ-40'), 'In Progress')
  assert.ok(github().repos['acme/billing'].prs.some(pr => pr.branch === m.record('reviewed').branch))
})

test('rig close --dry-run lists the move beside the comment, and moves nothing', () => {
  seed('PROJ-50')
  const dest = pushed('landing', 'PROJ-50')
  merged('landing', dest, 50)
  const r = rig(['close', '--work', 'landing', '--dry-run'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /comment on PROJ-50:[\s\S]*move PROJ-50 to Done/)
  assert.doesNotMatch(r.out, /rig does not move this ticket/)
  assert.equal(status('PROJ-50'), 'In Progress')
})

test('rig close of a work whose PRs merged moves the ticket along the landed path, and leaves the footer off', () => {
  const r = rig(['close', '--work', 'landing'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /moved PROJ-50: In Progress -> In Review -> Done/)
  assert.equal(status('PROJ-50'), 'Done')
  const comment = twg().issues['PROJ-50'].comments.at(-1)
  assert.match(comment, /Every attached PR is merged/)
  assert.doesNotMatch(comment, /move it yourself/)
})

test('rig close --abandoned neither moves the ticket nor lists a move', () => {
  seed('PROJ-60')
  pushed('stopped', 'PROJ-60')
  const preview = rig(['close', '--work', 'stopped', '--abandoned', '--dry-run'])
  assert.doesNotMatch(preview.out, /move PROJ-60/)
  const r = rig(['close', '--work', 'stopped', '--abandoned', '--yes'])
  assert.equal(r.code, 0, r.out)
  assert.doesNotMatch(r.out, /moved PROJ-60/)
  assert.equal(status('PROJ-60'), 'In Progress')
})

test('rig close of a work whose PR has not merged does not move the ticket', () => {
  seed('PROJ-70')
  const dest = pushed('unmerged', 'PROJ-70')
  seedPr({ branch: m.record('unmerged').branch, number: 70, state: 'OPEN', head: gitMust(dest, 'rev-parse', 'HEAD'), url: 'https://github.com/acme/billing/pull/70' })
  const r = rig(['close', '--work', 'unmerged', '--force', '--yes'])
  assert.doesNotMatch(r.out, /moved PROJ-70/)
  assert.equal(status('PROJ-70'), 'In Progress')
  assert.match(twg().issues['PROJ-70'].comments.at(-1) ?? '', /move it yourself/)
})

test('an org that maps no transitions is commented on and never moved', () => {
  setTracker({ kind: 'jira', project: 'PROJ', type: 'Story' })
  seed('PROJ-80')
  const r = rig(['new', 'unmapped', '--key', 'PROJ-80', '--type', 'feat'])
  assert.equal(r.code, 0, r.out)
  assert.doesNotMatch(r.out, /mov/)
  assert.equal(twg().issues['PROJ-80'].status, undefined)
})

test('a GitHub org with transitions is a config problem: doctor warns, and rig new --ticket refuses', () => {
  setTracker({ kind: 'github', repo: 'acme/billing', transitions: { landed: 'Done' } })
  const doctor = rig(['doctor'])
  assert.match(doctor.out, /! acme: tracker for acme is GitHub, and rig moves no GitHub ticket: remove "transitions" from rig\.json/)
  const r = rig(['new', 'gh-mapped', '--title', 'Mapped', '--type', 'feat', '--ticket'], { input: 'brief' })
  assert.equal(r.code, 1, r.out)
  assert.match(r.out, /rig moves no GitHub ticket: remove "transitions" from rig\.json/)
  assert.ok(!fs.existsSync(path.join(dataRoot, 'work', 'gh-mapped')), 'refused before the record')
})

test('doctor says the map under the org\'s tracker line', () => {
  setTracker(MAPPED)
  const r = rig(['doctor'])
  assert.match(r.out, /acme: transitions started -> To Do > In Progress, prOpened -> In Review, landed -> In Review > Done/)
})
