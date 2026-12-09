// What `rig doctor` says, over fixtures. Every check is one object literal away from being
// asserted now that the probing is the caller's — which is the whole point of the split: the
// command you run *because* something is already broken used to be the command with no unit
// tests, and the only way to reach a check was to build a real installation that had the
// fault.
//
// The two things these fixtures cannot prove are in `test/installation-update.test.mjs`: that doctor
// *survives* a machine with no git and no free-space probe. Those are properties of the
// probing, and the probing is the half that stays impure.
import test from 'node:test'
import assert from 'node:assert/strict'

import { doctorFindings, problemCount, ISSUES_URL } from '../bin/doctor.mjs'

const checkout = (over = {}) => ({
  repo: 'own', top: null, branch: 'main', upstream: 'origin/main',
  ahead: 0, behind: 0, dirty: 0, modified: 0, ...over,
})

// One data root with nothing wrong with it. Unnamed, because an installation that knows only
// one never says which — the tests that care about the labelling pass a name.
const root = (over = {}) => ({
  name: null, path: 'C:\\rig-data', split: true, exists: true, state: checkout(),
  repoConfig: {
    path: 'C:\\rig-data\\rig.json', exists: true, orgs: 1,
    stamp: { pending: [], writtenBy: '3.4.0', major: 3 },
  },
  orgs: [], drafts: [], ...over,
})

// A machine with nothing wrong with it. Every test below breaks exactly one thing.
const snap = (over = {}) => ({
  setUp: true,
  localFile: 'C:\\Users\\dev\\.rig\\rig.local.json',
  configFileExists: true,
  strayOrgKeys: [],
  node: 'v20.11.0',
  git: 'git version 2.47.0',
  rig: { recordFormat: 3, root: 'C:\\rig', mark: 'v3.4.0' },
  freshness: { behind: 0, upstream: 'origin/main' },
  gh: 'ok',
  gitConfig: { longpaths: 'true', symlinks: 'false' },
  workRoot: { path: 'C:\\w', exists: true, entries: [] },
  mirrorRoot: { path: 'C:\\w\\.mirrors', exists: true },
  dataRoots: [root()],
  works: [],
  disk: { label: 'C:', freeGb: 190 },
  ...over,
})

const says = found => found.map(f => f.says).join(' | ')
const matching = (found, re) => found.filter(f => re.test(f.says))
const only = (found, re) => {
  const hits = matching(found, re)
  assert.equal(hits.length, 1, `expected exactly one finding matching ${re}, got ${hits.length}: ${says(found)}`)
  return hits[0]
}

test('a machine with nothing wrong with it counts nothing', () => {
  assert.equal(problemCount(doctorFindings(snap())), 0, says(doctorFindings(snap())))
})

test('an installation with no config at all says so and asks nothing else', () => {
  const found = doctorFindings({ setUp: false, localFile: 'C:\\x\\rig.local.json' })
  assert.equal(found.length, 1)
  assert.match(found[0].says, /not set up — no C:\\x\\rig.local.json/)
  assert.equal(problemCount(found), 1)
})

test('a work\'s copy of rig with no config says what it needs instead of sending it to setup', () => {
  const needs = 'this is a work\'s copy of rig, in a linked worktree, and it has no machine config of its own (no C:\\x\\rig.local.json) — set RIG_LOCAL_CONFIG to the installed rig\'s rig.local.json'
  const found = doctorFindings({ setUp: false, localFile: 'C:\\x\\rig.local.json', linkedCopyNeeds: needs })
  assert.deepEqual(found.map(f => f.says), [needs])
  assert.equal(problemCount(found), 1)
})

test('the config file check names the file it read', () => {
  assert.match(only(doctorFindings(snap()), /^config file/).dim, /C:\\Users\\dev\\\.rig\\rig\.local\.json/)
})

test('the exit code is the findings that count, not the findings there are', () => {
  const found = doctorFindings(snap({ dataRoots: [root({ drafts: ['billing'] })], gh: 'missing' }))
  assert.ok(found.length > 2)
  assert.equal(problemCount(found), 1, 'a draft entry is not a problem; an absent gh is')
})

test('a key of the org half left in the machine file is named, one line each', () => {
  const found = doctorFindings(snap({ strayOrgKeys: ['orgs', 'tracker'] }))
  assert.match(says(found), /has "orgs" — ignored; it lives in rig\.json/)
  assert.match(says(found), /has "tracker" — ignored/)
  assert.equal(problemCount(found), 2)
})

test('git missing is said, and every check that needs git is dropped rather than failed', () => {
  const found = doctorFindings(snap({ git: null, gitConfig: null, dataRoots: [root({ state: null })] }))
  assert.match(only(found, /^git/).says, /git — not on PATH/)
  assert.equal(matching(found, /core\.longpaths/).length, 0, 'not asked without git')
  assert.equal(matching(found, /data root is a git checkout/).length, 0)
})

test('a freshness check this checkout was never going to make is a note, not a problem', () => {
  const found = doctorFindings(snap({ freshness: { skipped: 'the tool is running from a linked worktree' } }))
  assert.equal(only(found, /freshness not checked/).verdict, 'note')
  assert.equal(problemCount(found), 0)
})

test('a fetch that was attempted and failed counts, which is what tells it from one that was skipped', () => {
  const found = doctorFindings(snap({ freshness: { fetchError: 'host unreachable' } }))
  assert.equal(only(found, /freshness not checked/).verdict, 'warn')
  assert.equal(problemCount(found), 1)
})

test('a distance git could not measure is never reported as up to date', () => {
  const found = doctorFindings(snap({ freshness: { behind: null, upstream: 'origin/main' } }))
  assert.match(only(found, /freshness not checked/).says, /could not measure the distance from origin\/main/)
  assert.equal(problemCount(found), 1)
})

test('an installation behind its upstream is told how far and what to run', () => {
  const found = doctorFindings(snap({ freshness: { behind: 3, upstream: 'origin/main' } }))
  assert.match(only(found, /installed rig/).says, /3 commit\(s\) behind origin\/main — run `rig update`/)
  assert.equal(problemCount(found), 1)
})

test('gh absent and gh unauthenticated are different sentences', () => {
  assert.match(only(doctorFindings(snap({ gh: 'missing' })), /gh authenticated/).says, /gh not on PATH/)
  assert.match(only(doctorFindings(snap({ gh: 'unauthenticated' })), /gh authenticated/).says, /PR state and org resolution will not work/)
})

// An org as doctorRoot gathers it, tracking in what `tracker` and `provider` say.
const org = (tracker, provider = null, untracked = null, name = 'acme') =>
  ({ org: name, identity: { email: 'a@b', source: 'rig' }, tracker, provider, untracked, unknownKind: null })
const withOrgs = (...orgs) => snap({ dataRoots: [root({ orgs })] })
const jiraProvider = check => ({ label: 'Jira', via: 'twg', can: ['fetch', 'create', 'comment'], check })
const noTwg = { ok: false, tool: 'twg', line: 'twg not found on PATH', fix: 'install twg: Jira ticket creation, fetch and write-back need it' }

test('a tool two orgs share counts its failure once, every org still naming it', () => {
  const jira = { kind: 'jira', project: 'PROJ' }
  const found = doctorFindings(withOrgs(org(jira, jiraProvider(noTwg)), org(jira, jiraProvider(noTwg), null, 'beta')))
  assert.equal(matching(found, /twg not found/).length, 2)
  assert.equal(problemCount(found), 1)
  const twoRoots = doctorFindings(snap({ dataRoots: [
    root({ name: 'one', orgs: [org(jira, jiraProvider(noTwg))] }),
    root({ name: 'two', orgs: [org(jira, jiraProvider(noTwg), null, 'beta')] }),
  ] }))
  assert.equal(problemCount(twoRoots), 1, 'once per run, across roots too')
})

test('an org tracking in GitHub leaves gh to the host line, said once', () => {
  const gh = { label: 'GitHub', via: 'gh', can: ['create', 'comment', 'close'], check: { ok: false, tool: 'gh', line: 'gh is not authenticated', fix: 'run gh auth login' } }
  const found = doctorFindings(snap({ gh: 'unauthenticated', dataRoots: [root({ orgs: [org({ kind: 'github', repo: 'acme/billing' }, gh)] })] }))
  assert.equal(matching(found, /gh is not authenticated|gh authenticated/).length, 1, says(found))
  assert.equal(problemCount(found), 1)
})

test('an org shows every act its tracker declares, create options included', () => {
  const found = doctorFindings(withOrgs(org({ kind: 'jira', project: 'PROJ' },
    { label: 'Jira', via: 'twg', can: ['fetch', 'create', 'comment', 'fields', 'parent'], check: null })))
  assert.match(only(found, /acme: tracker/).says, /can: fetch, create, comment, fields, parent$/)
})

test('an org that maps transitions has them said under its tracker, and a map with problems warns instead', () => {
  const jira = { label: 'Jira', via: 'twg', can: ['fetch', 'create', 'comment', 'transition'], check: null }
  let found = doctorFindings(withOrgs(org({ kind: 'jira', project: 'PROJ' }, { ...jira, transitions: 'started -> In Progress, landed -> Done', transitionProblems: [] })))
  assert.equal(only(found, /acme: transitions/).says, 'acme: transitions started -> In Progress, landed -> Done')
  assert.equal(problemCount(found), 0)
  found = doctorFindings(withOrgs(org({ kind: 'github', repo: 'acme/billing' },
    { label: 'GitHub', via: 'gh', can: ['create', 'comment', 'close'], check: null, transitions: 'landed -> Done', transitionProblems: ['tracker for acme is GitHub, and rig moves no GitHub ticket: remove "transitions" from rig.json'] })))
  assert.match(only(found, /acme: tracker for acme/).says, /rig moves no GitHub ticket/)
  assert.equal(matching(found, /acme: transitions/).length, 0)
  assert.equal(problemCount(found), 1)
})

test('a tracker tool is only asked about when an org actually tracks in it', () => {
  assert.equal(matching(doctorFindings(snap()), /twg/).length, 0)
  const found = doctorFindings(withOrgs(org({ kind: 'jira', project: 'PROJ' }, jiraProvider(
    { ok: false, tool: 'twg', line: 'twg not found on PATH', fix: 'install twg: Jira ticket creation, fetch and write-back need it' }))))
  const missing = only(found, /twg not found/)
  assert.equal(missing.says, 'acme: twg not found on PATH: install twg: Jira ticket creation, fetch and write-back need it')
  assert.equal(missing.verdict, 'warn')
  assert.equal(problemCount(found), 1)
})

test('an org with a tracker says what rig can do there, and through which tool', () => {
  const found = doctorFindings(withOrgs(org({ kind: 'jira', project: 'PROJ' }, jiraProvider({ ok: true, tool: 'twg', line: 'twg 1.3.3' }))))
  assert.equal(only(found, /acme: tracker/).says, 'acme: tracker Jira PROJ via twg, can: fetch, create, comment')
  assert.equal(only(found, /twg 1\.3\.3/).verdict, 'ok')
  assert.equal(problemCount(found), 0)
})

test('a twg too old for the flags rig sends says to update it', () => {
  const found = doctorFindings(withOrgs(org({ kind: 'jira', project: 'PROJ' }, jiraProvider(
    { ok: false, tool: 'twg', line: 'twg 1.1.0 is older than 1.3', fix: 'update twg to 1.3 or later: rig sends flags older versions do not know' }))))
  assert.match(only(found, /twg 1\.1\.0/).says, /: update twg to 1\.3 or later/)
})

test('an org whose tracker is none while its works carry keys is told to set one', () => {
  const found = doctorFindings(withOrgs(org({ kind: 'none' }, null, { count: 2, example: 'ABC-12' })))
  const f = only(found, /tracker is none/)
  assert.equal(f.says, 'acme: tracker is none, but 2 works carry keys like ABC-12: set its tracker in rig.json (`rig prompt setup`)')
  assert.equal(f.verdict, 'warn')
  // Advice, not a fault: doctor and update still exit 0.
  assert.equal(problemCount(found), 0)
  const one = doctorFindings(withOrgs(org({ kind: 'none' }, null, { count: 1, example: 'ABC-12' })))
  assert.match(only(one, /tracker is none/).says, /but 1 work carries keys like ABC-12/)
})

test('an org whose tracker is none and whose works carry no keys is a quiet note', () => {
  const found = doctorFindings(withOrgs(org(null)))
  assert.equal(matching(found, /tracker is none/).length, 0)
  assert.equal(only(found, /acme: no tracker/).verdict, 'note')
  assert.equal(problemCount(found), 0)
})

test('core.longpaths unset is a problem; core.symlinks=false is by design', () => {
  const found = doctorFindings(snap({ gitConfig: { longpaths: '', symlinks: 'false' } }))
  assert.match(only(found, /core\.longpaths/).says, /run `rig init`/)
  assert.equal(only(found, /core\.symlinks/).verdict, 'note')
  assert.equal(problemCount(found), 1)
})

test('a data root inside the tool checkout is not set up, and says why that is not allowed', () => {
  const found = doctorFindings(snap({ dataRoots: [root({ path: 'C:\\rig\\data', split: false, exists: true, state: null })] }))
  assert.match(only(found, /^data root/).says, /is inside the tool checkout — not set up/)
})

test('a data root that is a directory inside another checkout names the checkout it is inside', () => {
  const state = checkout({ repo: 'nested', top: 'C:\\everything' })
  const found = doctorFindings(snap({ dataRoots: [root({ path: 'C:\\everything\\rig-data', split: true, exists: true, state })] }))
  assert.match(only(found, /checkout of its own/).says, /it is a directory inside C:\\everything/)
  assert.equal(problemCount(found), 1)
})

test('an unversioned data root says records written there are not versioned', () => {
  const found = doctorFindings(snap({ dataRoots: [root({ state: checkout({ repo: 'none' }) })] }))
  assert.match(only(found, /checkout of its own/).says, /records written there are not versioned/)
})

test('an edit made outside rig warns and does not count — it is waiting for `rig save`, not broken', () => {
  const found = doctorFindings(snap({ dataRoots: [root({ state: checkout({ dirty: 2 }) })] }))
  assert.equal(only(found, /uncommitted change/).verdict, 'warn')
  assert.equal(problemCount(found), 0)
})

test('a working tree git could not read is never given the green tick', () => {
  const found = doctorFindings(snap({ dataRoots: [root({ state: checkout({ dirty: null }) })] }))
  assert.match(only(found, /could not read the working tree/).says, /git -C C:\\rig-data status/)
  assert.equal(matching(found, /committed and pushed/).length, 0)
  assert.equal(problemCount(found), 1)
})

test('a data root on a detached HEAD counts, because rig commits there go nowhere', () => {
  const found = doctorFindings(snap({ dataRoots: [root({ state: checkout({ branch: null }) })] }))
  assert.match(only(found, /detached HEAD/).says, /check out main/)
  assert.equal(problemCount(found), 1)
})

test('a local-only data root is a note, and unpushed commits warn without counting', () => {
  const local = doctorFindings(snap({ dataRoots: [root({ state: checkout({ upstream: null }) })] }))
  assert.equal(only(local, /no upstream — local only/).verdict, 'note')
  const ahead = doctorFindings(snap({ dataRoots: [root({ state: checkout({ ahead: 2 }) })] }))
  assert.equal(only(ahead, /2 unpushed commit\(s\)/).verdict, 'warn')
  assert.equal(problemCount(ahead), 0)
})

test('a distance git could not measure from the data root\'s upstream is never given the green tick', () => {
  const found = doctorFindings(snap({ dataRoots: [root({ state: checkout({ ahead: null, behind: null }) })] }))
  assert.match(only(found, /could not measure the distance/).says, /origin\/main/)
  assert.equal(matching(found, /committed and pushed/).length, 0)
  assert.equal(problemCount(found), 1)
})

test('a data root behind its origin counts, and names the command that fast-forwards it', () => {
  const found = doctorFindings(snap({ dataRoots: [root({ state: checkout({ behind: 4 }) })] }))
  assert.match(only(found, /behind origin/).says, /`rig update` fast-forwards it/)
  assert.equal(problemCount(found), 1)
})

test('a rig.json with no orgs is not set up', () => {
  const found = doctorFindings(snap({ dataRoots: [root({ repoConfig: { path: 'C:\\rig-data\\rig.json', exists: true, orgs: 0, stamp: { pending: [], major: 3 } } })] }))
  assert.match(only(found, /no orgs/).says, /run `rig prompt setup`/)
})

test('a stamp no rig wrote is reported as something to fix by hand, never migrated', () => {
  const found = doctorFindings(snap({ dataRoots: [root({ repoConfig: { path: 'p', exists: true, orgs: 1, stamp: { unreadable: true, writtenBy: 42 } } })] }))
  assert.match(only(found, /writtenBy/).says, /which is not a record format any rig wrote/)
  assert.equal(problemCount(found), 1)
})

test('a data root written by a newer rig says the mutating commands are the ones that refuse', () => {
  const found = doctorFindings(snap({ dataRoots: [root({ repoConfig: { path: 'p', exists: true, orgs: 1, stamp: { blocked: true, major: 3, dataMajor: 4 } } })] }))
  assert.match(only(found, /record format 4/).says, /mutating commands refuse until this rig is updated/)
})

test('pending migrations are reported and never run', () => {
  const found = doctorFindings(snap({ dataRoots: [root({ repoConfig: { path: 'p', exists: true, orgs: 1, stamp: { pending: ['stamp the data root', 'phase replaces status'], major: 3 } } })] }))
  assert.match(only(found, /pending migration/).says, /2 pending migration\(s\) — run `rig update`: stamp the data root; phase replaces status/)
  assert.equal(problemCount(found), 1)
})

test('a checkout with no release to name still has a subject in that sentence', () => {
  // The mark is the version now, so with no mark — no git on PATH, or a copy of the tool with
  // no `.git` — the line would read `rig at C:\rig` and have lost what it is about.
  const found = doctorFindings(snap({ rig: { recordFormat: 3, root: 'C:\\rig', mark: null } }))
  assert.match(only(found, /^rig /).says, /^rig record format 3 at /)
})

test('a data root at the format this rig writes is a note, and names the format once', () => {
  // No "stamped by rig X": the stamp is derived from the format now, so naming it would be
  // this line saying one number twice and calling the second one a rig (ADR 0004).
  const found = doctorFindings(snap())
  assert.equal(only(found, /record format 3/).verdict, 'note')
  assert.equal(only(found, /record format 3/).says, 'record format 3')
})

test('a data root written before stamping existed says so, rather than showing undefined', () => {
  // The oldest data roots carry no `writtenBy` at all. That is still worth saying — it is a
  // fact about the record, and the only stamp state a derived one cannot account for.
  const found = doctorFindings(snap({
    dataRoots: [root({ repoConfig: { path: 'p', exists: true, orgs: 1, stamp: { pending: [], major: 3 } } })],
  }))
  assert.match(only(found, /record format 3/).says, /from before stamping existed/)
})

test('an org with no mirror yet is a note: there is nothing to ask git about', () => {
  const found = doctorFindings(snap({ dataRoots: [root({ orgs: [{ org: 'acme', identity: { email: null, source: 'unknown' }, tracker: null }] })] }))
  assert.equal(only(found, /identity for acme/).verdict, 'note')
  assert.equal(problemCount(found), 0)
})

test('an org git has no address for cannot commit, and that is the one identity worth a warning', () => {
  const found = doctorFindings(snap({ dataRoots: [root({ orgs: [{ org: 'acme', identity: { email: null, source: 'none' }, tracker: null }] })] }))
  assert.match(only(found, /identity for acme/).says, /git has no user\.email to commit with/)
  assert.equal(problemCount(found), 1)
})

test('an address git resolved says so, so nobody goes looking for it in rig.local.json', () => {
  const found = doctorFindings(snap({ dataRoots: [root({ orgs: [{ org: 'acme', identity: { email: 'dev@acme.example', source: 'git' }, tracker: null }] })] }))
  assert.equal(only(found, /identity for acme/).dim, 'dev@acme.example — from git, not rig')
})

test('the tracker for an org is reported, including when there is none', () => {
  const none = doctorFindings(withOrgs(org(null)))
  assert.equal(only(none, /acme: no tracker/).says, 'acme: no tracker, so `rig new --ticket` is unavailable (rig.json)')
  const github = doctorFindings(withOrgs(org({ kind: 'github', repo: 'acme/billing' },
    { label: 'GitHub', via: 'gh', can: ['create', 'comment', 'close'], check: { ok: true, tool: 'gh', line: 'gh authenticated' } })))
  assert.equal(only(github, /acme: tracker/).says, 'acme: tracker GitHub acme/billing via gh, can: create, comment, close')
  const unknown = doctorFindings(withOrgs({ ...org({ kind: 'paper' }), unknownKind: 'paper' }))
  assert.match(only(unknown, /acme: tracker kind/).says, /"paper" is not one rig knows/)
  assert.equal(problemCount(unknown), 1, 'a tracker rig cannot use counts')
})

test('a host kind rig does not know is a problem doctor counts, named with the org', () => {
  const found = doctorFindings(withOrgs({ ...org(null), hostProblem: 'host.acme in rig.json names "paper", which is not a host rig knows (github)' }))
  assert.equal(only(found, /acme: host/).says, 'acme: host.acme in rig.json names "paper", which is not a host rig knows (github)')
  assert.equal(only(found, /acme: host/).verdict, 'warn')
  assert.equal(problemCount(found), 1)
})

test('what is wrong with a root\'s host map beyond its orgs is said, and counts', () => {
  const found = doctorFindings(snap({ dataRoots: [root({ hostProblems: ['host.beta in rig.json is for an org rig.json does not list in "orgs", so nothing reads it'] })] }))
  assert.equal(only(found, /host\.beta/).verdict, 'warn')
  assert.equal(problemCount(found), 1)
})

test('an installation that knows one root never names it — there is nothing to tell it from', () => {
  const found = doctorFindings(snap({ dataRoots: [root({ name: 'hugoforte' })] }))
  assert.equal(only(found, /^data root$/).dim, 'C:\\rig-data')
  assert.equal(matching(found, /^hugoforte: /).length, 0)
})

test('every configured root is checked in full, and every line says which root it is about', () => {
  const found = doctorFindings(snap({
    dataRoots: [
      root({ name: 'hugoforte' }),
      root({
        name: 'personal',
        path: 'C:\\rig-data-personal',
        state: checkout({ dirty: 3 }),
        drafts: ['notes'],
        repoConfig: {
          path: 'C:\\rig-data-personal\\rig.json', exists: true, orgs: 1,
          stamp: { pending: ['stamp the data root'], major: 3 },
        },
      }),
    ],
  }))
  assert.match(only(found, /uncommitted change/).says, /^personal: data root has 3 uncommitted/)
  assert.match(only(found, /committed and pushed/).says, /^hugoforte: /)
  assert.match(only(found, /pending migration/).says, /^personal: /)
  assert.match(only(found, /draft catalogue/).says, /^personal: /)
  assert.equal(matching(found, /rig\.json/).length, 2, 'each root carries its own')
  assert.equal(matching(found, /^data root/).length, 0, 'and none of it is said unlabelled')
})

test('a root whose directory has gone is one finding, and the roots after it are still checked', () => {
  const found = doctorFindings(snap({
    dataRoots: [
      root({ name: 'gone', path: 'C:\\rig-data-gone', exists: false, state: null }),
      root({ name: 'personal' }),
    ],
  }))
  const one = only(found, /^gone: /)
  assert.match(one.says, /C:\\rig-data-gone missing — check dataRoots\.gone in rig\.local\.json/)
  assert.match(says(found), /personal: data root is committed and pushed/)
})

test('a contradiction is an error, not a warning, and says where to report it', () => {
  const found = doctorFindings(snap({ works: [{ id: 'w', closed: false, contradictions: ['w: closed, but its PR is open'], repos: [] }] }))
  const one = only(found, /closed, but/)
  assert.equal(one.verdict, 'bad')
  assert.match(one.says, new RegExp(`please file an issue at ${ISSUES_URL.replace(/[/.]/g, '\\$&')}`))
  assert.equal(problemCount(found), 1)
})

test('a closed work keeps its contradictions and loses its stray checks — its worktrees are gone on purpose', () => {
  const found = doctorFindings(snap({
    works: [{ id: 'w', closed: true, contradictions: ['w: forced: closed, but'], folderMissing: true, strays: ['junk'], repos: [] }],
  }))
  assert.equal(matching(found, /forced: closed/).length, 1)
  assert.equal(matching(found, /work folder missing|unmanaged entry/).length, 0)
})

test('a closed work whose folder is still on this machine is a finding that counts, and names rig tidy', () => {
  const found = doctorFindings(snap({
    works: [{ id: 'w', closed: true, contradictions: [], folderMissing: false, strays: ['junk'], repos: [], leftover: 'closed on 2026-09-30' }],
  }))
  assert.equal(only(found, /^w:/).says, 'w: closed on 2026-09-30, but its folder is still on this machine — `rig tidy` clears it')
  assert.equal(problemCount(found), 1)
})

test('a work folder that is missing is said once, and nothing under it is guessed at', () => {
  const found = doctorFindings(snap({
    works: [{ id: 'w', closed: false, contradictions: [], folderMissing: true, strays: ['junk'], repos: [{ repo: 'billing', worktreeMissing: true }] }],
  }))
  assert.match(only(found, /^w:/).says, /work folder missing but not closed/)
  assert.equal(problemCount(found), 1)
})

test('a context doc is checked whether or not the work folder is here, and only a heading counts', () => {
  const found = doctorFindings(snap({
    works: [{
      id: 'w', closed: false, contradictions: [], folderMissing: true, strays: [], repos: [],
      contextDoc: [
        { text: 'D:\\data\\work\\w\\context.md:12: no "## Problem" heading', counts: true },
        { text: 'D:\\data\\work\\w\\context.md:30: still the template\'s placeholder "_TODO_"', counts: false },
      ],
    }],
  }))
  assert.match(says(found), /w: D:\\data\\work\\w\\context\.md:12: no "## Problem" heading/)
  assert.match(says(found), /w: D:\\data\\work\\w\\context\.md:30: still the template's placeholder/)
  assert.equal(problemCount(found), 2, 'the heading and the missing folder; the placeholder is a chore')
})

test('a missing work folder or worktree names the command that puts it back', () => {
  const found = doctorFindings(snap({
    works: [
      { id: 'gone', closed: false, contradictions: [], folderMissing: true, strays: [], repos: [] },
      { id: 'w', closed: false, contradictions: [], folderMissing: false, strays: [], repos: [{ repo: 'billing', worktreeMissing: true }] },
    ],
  }))
  assert.deepEqual(matching(found, /rig restore/).map(f => f.says.match(/`rig restore \S+`/)[0]), ['`rig restore gone`', '`rig restore w`'])
})

test('a work record that will not read is a problem that counts, and says which and why', () => {
  const found = doctorFindings(snap({ works: [{ id: 'w', unreadable: 'work record for "w" at C:\\rig-data\\work\\w\\work.json could not be read (Unexpected end of JSON input)' }] }))
  const one = only(found, /^w:/)
  assert.equal(one.verdict, 'bad')
  assert.match(one.says, /w: work record .* could not be read \(Unexpected end of JSON input\) — fix it, or bring it back from the data root's history/)
  assert.equal(problemCount(found), 1)
})

test('the folder of a work whose record will not read is still accounted for, not called unmanaged', () => {
  const found = doctorFindings(snap({
    workRoot: { path: 'C:\\w', exists: true, entries: ['w'] },
    works: [{ id: 'w', unreadable: 'work record for "w" could not be read (x)' }],
  }))
  assert.equal(matching(found, /unmanaged entry/).length, 0)
})

test('rig owns the work folder, so anything it did not put there is named', () => {
  const found = doctorFindings(snap({
    works: [{ id: 'w', closed: false, contradictions: [], folderMissing: false, strays: ['notes.md', 'scratch'], repos: [] }],
  }))
  assert.match(says(found), /w: unmanaged entry "notes\.md" under the work root/)
  assert.equal(problemCount(found), 2)
})

test('a work folder is accounted for by whichever root holds its record, not by the current one', () => {
  // The work root is shared, so the question is asked once over every root's records. Asked
  // per root instead, each would report the other's live work folder as junk.
  const work = (id) => ({ id, closed: false, contradictions: [], folderMissing: false, strays: [], repos: [] })
  const found = doctorFindings(snap({
    dataRoots: [root({ name: 'hugoforte' }), root({ name: 'personal', path: 'C:\\rig-data-personal' })],
    workRoot: { path: 'C:\\w', exists: true, entries: ['refunds', 'notes-tidy', 'scratch'] },
    works: [work('refunds'), work('notes-tidy')],
  }))
  assert.match(only(found, /unmanaged entry/).says, /"scratch" in C:\\w — no data root has a work record for it/)
  assert.equal(problemCount(found), 1)
})

// A work, read beside the roots that hold its record.
const held = holders => ({
  id: 'w', closed: false, contradictions: [], folderMissing: false, strays: [], repos: [], holders,
})
const twoRoots = { dataRoots: [root({ name: 'work' }), root({ name: 'personal', path: 'C:\\rig-data-personal' })] }

test('a record held by one root says nothing, and one held by two is named, open or closed', () => {
  assert.equal(matching(doctorFindings(snap({ ...twoRoots, works: [held(['work'])] })), /^w:/).length, 0)
  for (const closed of [false, true]) {
    const found = doctorFindings(snap({ ...twoRoots, works: [{ ...held(['work', 'personal']), closed }] }))
    assert.match(only(found, /^w:/).says, /data roots work, personal each hold its record — delete the copy that is wrong/)
  }
})

// Doctor keeps every copy that will not read beside the one that does (decision 157).
const unreadableCopy = (root, holders = ['work', 'personal']) => ({
  id: 'w', unreadable: `work record for "w" at C:\\${root}\\work\\w\\work.json could not be read (x)`, holders,
})

test('a record in two roots, one copy unreadable, names the broken copy and says both roots hold it, in either order', () => {
  const readable = held(['work', 'personal'])
  for (const works of [[unreadableCopy('rig-data-personal'), readable], [readable, unreadableCopy('rig-data-personal')]]) {
    const found = doctorFindings(snap({ ...twoRoots, works }))
    assert.equal(only(found, /could not be read/).verdict, 'bad')
    assert.match(only(found, /each hold its record/).says, /^w: data roots work, personal each hold its record — delete the copy that is wrong/)
  }
})

test('a record in two roots with both copies unreadable names each, and says both roots hold it once', () => {
  const found = doctorFindings(snap({ ...twoRoots, works: [unreadableCopy('rig-data'), unreadableCopy('rig-data-personal')] }))
  assert.equal(matching(found, /could not be read/).length, 2)
  assert.equal(matching(found, /each hold its record/).length, 1)
})

test('an attached repo whose worktree is gone is named, and so is one whose secrets have no source', () => {
  const found = doctorFindings(snap({
    works: [{
      id: 'w', closed: false, contradictions: [], folderMissing: false, strays: [],
      repos: [{ repo: 'billing', worktreeMissing: true, secretsUnconfigured: false },
              { repo: 'orders', worktreeMissing: false, secretsUnconfigured: true }],
    }],
  }))
  assert.match(says(found), /w: billing is attached but its worktree is gone/)
  assert.match(says(found), /w: orders mentions secrets in its catalogue entry but has no source/)
  assert.equal(problemCount(found), 2)
})

test('a work branch its repo runs workflows on at every push is named, and does not count', () => {
  const found = doctorFindings(snap({
    works: [{
      id: 'w', closed: false, contradictions: [], folderMissing: false, strays: [],
      repos: [{ repo: 'billing', worktreeMissing: false, secretsUnconfigured: false,
        pushTriggers: [{ branch: 'fix/w', label: 'a push runs deploy.yml (fix/**) — `--type feat` would not' }] }],
    }],
  }))
  const one = only(found, /deploy\.yml/)
  assert.equal(one.verdict, 'warn')
  assert.equal(one.says, 'w: billing on fix/w: a push runs deploy.yml (fix/**) — `--type feat` would not')
  assert.equal(problemCount(found), 0, 'a hotfix branch may deploy on purpose, so it is said, never counted')
})

test('draft catalogue entries are an invitation, not a fault: they warn and do not count', () => {
  const found = doctorFindings(snap({ dataRoots: [root({ drafts: ['billing', 'orders'] })] }))
  const one = only(found, /draft catalogue/)
  assert.equal(one.verdict, 'warn')
  assert.match(one.says, /2 draft catalogue entries: billing, orders/)
  assert.equal(problemCount(found), 0)
})

test('one draft entry is singular, because the line is read by a person', () => {
  assert.match(only(doctorFindings(snap({ dataRoots: [root({ drafts: ['billing'] })] })), /draft catalogue/).says, /1 draft catalogue entry: billing/)
})

// One entry's freshness, as the caller measures it: how far the written entry is behind the
// repo it describes. `commits` is null for an entry rig could not measure — no mirror to ask,
// or no commit of its own yet — because decision 54's rule is that a check this machine could
// not make arrives null rather than as a zero nobody can tell from a real one.
const entry = (repo, commits, writtenAt = '2026-07-14') => ({ repo, commits, writtenAt })

test('catalogue entries behind their repos warn and do not count, like drafts', () => {
  const found = doctorFindings(snap({
    dataRoots: [root({ catalogueFreshness: [entry('billing', 88), entry('orders', 12, '2026-09-02')] })],
  }))
  const one = only(found, /catalogue entr.* behind/)
  assert.equal(one.verdict, 'warn')
  assert.equal(problemCount(found), 0, 'an entry that has fallen behind is an invitation, not a fault')
})

test('the line names the number of commits and the date the entry was written', () => {
  const found = doctorFindings(snap({ dataRoots: [root({ catalogueFreshness: [entry('billing', 88)] })] }))
  assert.match(only(found, /catalogue entr.* behind/).says,
    /1 catalogue entry behind its repo: billing \(88 commits since 2026-07-14\)/)
})

test('entries are named worst first, so the list reads as a ranking and not an inventory', () => {
  const found = doctorFindings(snap({
    dataRoots: [root({ catalogueFreshness: [entry('orders', 12), entry('pos', 412), entry('billing', 88)] })],
  }))
  assert.match(only(found, /catalogue entr.* behind/).says, /pos \(412 .*billing \(88 .*orders \(12 /)
})

test('an entry whose repo has not moved since it was written is not reported', () => {
  // The measure is reported, never judged (GLOSSARY.md's Freshness), but zero is not a measure
  // worth a line: it is the answer for every entry anyone has just corrected.
  const found = doctorFindings(snap({ dataRoots: [root({ catalogueFreshness: [entry('billing', 0)] })] }))
  assert.equal(matching(found, /catalogue entr.* behind/).length, 0)
})

test('an entry rig could not measure costs no line and no verdict (decision 54)', () => {
  const found = doctorFindings(snap({ dataRoots: [root({ catalogueFreshness: [entry('billing', null)] })] }))
  assert.equal(matching(found, /catalogue entr.* behind/).length, 0)
  assert.equal(problemCount(found), 0)
})

test('a draft entry is not also reported as behind: it is already an invitation to rewrite it', () => {
  const found = doctorFindings(snap({
    dataRoots: [root({ drafts: ['billing'], catalogueFreshness: [entry('billing', 88), entry('orders', 12)] })],
  }))
  assert.match(only(found, /catalogue entr.* behind/).says, /1 catalogue entry behind its repo: orders/)
})

test('a long list is capped, because the line is read by a person and the tail is the same news', () => {
  const many = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((r, i) => entry(r, 100 - i))
  const says = only(doctorFindings(snap({ dataRoots: [root({ catalogueFreshness: many })] })), /catalogue entr.* behind/).says
  assert.match(says, /^7 catalogue entries behind their repos: /)
  assert.match(says, /e \(96 commits since 2026-07-14\), and 2 more$/)
})

test('free space this machine could not measure costs one line, not the verdict (decision 54)', () => {
  const found = doctorFindings(snap({ disk: null }))
  assert.equal(matching(found, /disk on/).length, 0)
  assert.equal(problemCount(found), 0)
})

test('a nearly full disk counts, and says how little is left', () => {
  const found = doctorFindings(snap({ disk: { label: '/', freeGb: 4 } }))
  assert.match(only(found, /disk on/).says, /only 4 GB free/)
  assert.equal(problemCount(found), 1)
})

test('every finding is one of the four channels, and only a passing check carries a dim detail', () => {
  const found = doctorFindings(snap({
    gh: 'missing',
    dataRoots: [root({ drafts: ['billing'] })],
    works: [{ id: 'w', closed: false, contradictions: ['w: impossible'], repos: [] }],
    freshness: { skipped: 'the tool is not a git checkout' },
  }))
  for (const f of found) {
    assert.ok(['ok', 'warn', 'bad', 'note'].includes(f.verdict), `unknown verdict ${f.verdict}`)
    if (f.dim) assert.equal(f.verdict, 'ok', `a ${f.verdict} folds its detail into the sentence`)
    assert.equal(typeof f.counts, 'boolean')
  }
})
