// rig.json's `host.<org>`, end to end: the VCS host an org's repos live on (docs/adr/0006,
// "The host is a port too"). An org that names none is on the default host; one that names a
// host rig does not know is a problem doctor counts, and a refusal at the first call that
// reaches that host.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { billingInstall } from './billing-install.mjs'

const m = billingInstall('rig-host-config-')
const { dataRoot, rig, cleanup } = m
after(cleanup)

const rigJson = path.join(dataRoot, 'rig.json')
const original = fs.readFileSync(rigJson, 'utf8')
const withHost = (host, fn) => {
  fs.writeFileSync(rigJson, JSON.stringify({ ...JSON.parse(original), host }, null, 2))
  try { return fn() } finally { fs.writeFileSync(rigJson, original) }
}

test('an org with no host in rig.json is on GitHub, and doctor says nothing of its host', () => {
  const r = rig(['doctor'])
  assert.doesNotMatch(r.out, /host\.acme/)
  const named = withHost({ acme: { kind: 'github' } }, () => rig(['doctor']))
  assert.doesNotMatch(named.out, /host\.acme/)
})

test('a host kind rig does not know has doctor warn, naming the org and rig.json', () => {
  const r = withHost({ acme: { kind: 'paper' } }, () => rig(['doctor']))
  assert.match(r.out, /! acme: host\.acme in rig\.json names "paper", which is not a host rig knows \(github\)/)
})

test('doctor warns of a host map that is not one, a kind of its own, and an org nobody lists', () => {
  const list = withHost(['github'], () => rig(['doctor']))
  assert.match(list.out, /! host in rig\.json is a list, not a map of org to \{ "kind": … \}/)
  assert.doesNotMatch(list.out, /acme: host in rig\.json/, 'said once for the map, not again for each org')
  const stray = withHost({ kind: 'github', beta: { kind: 'github' } }, () => rig(['doctor']))
  assert.match(stray.out, /! host in rig\.json has a "kind" of its own/)
  assert.match(stray.out, /! host\.beta in rig\.json is for an org rig\.json does not list in "orgs"/)
})

test('host.<org> is read without case: ACME names acme\'s host', () => {
  const r = withHost({ ACME: { kind: 'paper' } }, () => rig(['doctor']))
  assert.match(r.out, /! acme: host\.ACME in rig\.json names "paper", which is not a host rig knows/)
  assert.doesNotMatch(r.out, /does not list in "orgs"/)
})

test('rig pr refuses a work with one org on a host rig does not know before it opens any PR', () => {
  // A second org, beta, with a repo of its own beside acme's billing.
  const ledger = path.join(m.remotesDir, 'beta', 'ledger.git')
  fs.mkdirSync(path.dirname(ledger), { recursive: true })
  m.gitMust(m.tmp, 'clone', '-q', '--bare', m.bare('billing'), ledger)
  const state = m.github()
  state.repos['beta/ledger'] = { language: '', visibility: 'private', prs: [] }
  m.setGithub(state)
  const orgs = JSON.parse(original).orgs
  fs.writeFileSync(rigJson, JSON.stringify({ ...JSON.parse(original), orgs: [...orgs, 'beta'] }, null, 2))
  const plain = fs.readFileSync(rigJson, 'utf8')
  try {
    assert.equal(rig(['new', 'two-orgs', '--type', 'feat', '--no-ticket']).code, 0)
    for (const repo of ['billing', 'beta/ledger']) {
      const r = rig(['attach', repo, '--work', 'two-orgs'])
      assert.equal(r.code, 0, r.out)
      const dest = path.join(m.workRoot, 'two-orgs', repo.split('/').at(-1))
      m.commitWork(dest, `two-orgs: ${repo}`)
      m.gitMust(dest, 'push', '-q', '-u', 'origin', 'HEAD')
    }
    fs.writeFileSync(rigJson, JSON.stringify({ ...JSON.parse(plain), host: { beta: { kind: 'paper' } } }, null, 2))
    const r = rig(['pr', '--work', 'two-orgs'])
    assert.notEqual(r.code, 0)
    assert.match(r.out, /host\.beta in rig\.json names "paper", which is not a host rig knows/)
    assert.deepEqual(m.github().repos['acme/billing'].prs.filter(p => p.branch === 'feat/two-orgs'), [], 'no PR opened on acme either')
  } finally { fs.writeFileSync(rigJson, original) }
})

test('a GitHub Issues ticket\'s repo is asked of GitHub, whatever host rig.json names for its owner', () => {
  // The tickets live in an issue repo of another owner, which rig.json gives a host rig does not
  // know: an issue is on GitHub wherever that owner's code is, so nothing asks that host.
  const state = m.github()
  state.repos['tickets/planning'] = { language: '', visibility: 'private', prs: [], issues: [] }
  m.setGithub(state)
  const r = withHost({ tickets: { kind: 'paper' } }, () => {
    fs.writeFileSync(rigJson, JSON.stringify({ ...JSON.parse(fs.readFileSync(rigJson, 'utf8')), tracker: { acme: { kind: 'github', repo: 'tickets/planning' } } }, null, 2))
    return rig(['new', 'issued', '--title', 'Issued work', '--type', 'feat', '--ticket', '--org', 'acme'], { input: 'The brief.' })
  })
  assert.equal(r.code, 0, r.out)
  assert.doesNotMatch(r.out, /host\.tickets/)
  assert.match(r.out, /ticket tickets\/planning#1/)
})

test('rig attach refuses an org on a host rig does not know before it cuts a worktree or records the repo', () => {
  // A first attach leaves billing mirrored, so the second needs nothing of the host to cut.
  assert.equal(rig(['new', 'mirrored-first', '--type', 'feat', '--no-ticket']).code, 0)
  assert.equal(rig(['attach', 'billing', '--work', 'mirrored-first']).code, 0)
  assert.equal(rig(['new', 'bad-host', '--type', 'feat', '--no-ticket']).code, 0)
  const r = withHost({ acme: { kind: 'paper' } }, () => rig(['attach', 'billing', '--work', 'bad-host']))
  assert.notEqual(r.code, 0)
  assert.match(r.out, /host\.acme in rig\.json names "paper", which is not a host rig knows/)
  assert.ok(!fs.existsSync(path.join(m.workRoot, 'bad-host', 'billing')), 'no worktree cut')
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataRoot, 'work', 'bad-host', 'work.json'), 'utf8')).repos, [])
})

test('a host kind rig does not know is refused at the first call that reaches the org\'s host', () => {
  const r = withHost({ acme: { kind: 'paper' } }, () => rig(['page', 'https://github.com/acme/billing/pull/1']))
  assert.notEqual(r.code, 0)
  assert.match(r.out, /host\.acme in rig\.json names "paper", which is not a host rig knows/)
})
