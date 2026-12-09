// Which data root's `host.<org>` decides an org's host, with more than one root on the machine:
// the root that holds the org, or the work, never merely the one chosen. A command that needs no
// chosen root, such as a page of a colleague's PR or tidy over every root, still reaches the host.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { makeInstall } from './harness.mjs'

const URL = 'https://github.com/acme/orders/pull/55'
const install = makeInstall({
  prefix: 'rig-host-roots-',
  localConfig: true,
  github: {
    issues: {},
    repos: {
      'acme/orders': { visibility: 'private', prs: [{ number: 55, branch: 'colleague/work', base: 'main', url: URL, state: 'OPEN', title: 'x', body: 'y', head: 'a'.repeat(40), additions: 900, deletions: 40, changedFiles: 12 }] },
    },
  },
})
const { tmp, dataRoot, workRoot, localConfig, rig, cleanup } = install
after(cleanup)
const second = path.join(tmp, 'rig-data-two')

const editJson = (file, edit) => fs.writeFileSync(file, JSON.stringify(edit(JSON.parse(fs.readFileSync(file, 'utf8'))), null, 2))
const setHost = (root, host) => editJson(path.join(root, 'rig.json'), j => ({ ...j, host }))
const noneChosen = () => editJson(localConfig, m => { delete m.current; delete m.dataRoot; return m })

test('two data roots: one holds acme and a closed work with a folder left, the other holds other', () => {
  assert.equal(rig(['init', '--data-root', dataRoot, '--work-root', workRoot, '--orgs', 'acme', '--email', 'a@acme.invalid', '--name', 'one']).code, 0)
  assert.equal(rig(['init', '--data-root', second, '--orgs', 'other', '--email', 'a@acme.invalid', '--name', 'two']).code, 0)
  assert.equal(rig(['use', 'one']).code, 0)
  const made = rig(['new', 'leftover', '--title', 'Left', '--no-ticket'])
  assert.equal(made.code, 0, made.out)
  editJson(path.join(dataRoot, 'work', 'leftover', 'work.json'), w => ({
    ...w,
    closedAt: '2026-12-01T00:00:00Z',
    repos: [{ org: 'acme', repo: 'orders', path: path.join(workRoot, 'leftover', 'orders'), base: 'main', attachedAt: '2026-11-30T00:00:00Z' }],
  }))
})

test('with two data roots and none chosen, a page of a colleague\'s PR is read through the root holding its org', () => {
  noneChosen()
  const r = rig(['page', URL, '--json'])
  assert.equal(r.code, 0, r.out)
  assert.equal(JSON.parse(r.stdout)[0].label, 'acme/orders#55')
})

test('with two data roots and none chosen, tidy reads a closed work\'s PRs through the root holding it', () => {
  noneChosen()
  const r = rig(['tidy', '--dry-run'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /would clear leftover/)
})

test('a page of a PR goes to the host the root holding its org names, not the chosen root\'s', () => {
  assert.equal(rig(['use', 'two']).code, 0)
  setHost(dataRoot, { acme: { kind: 'paper' } })
  const refused = rig(['page', URL, '--json'])
  assert.notEqual(refused.code, 0)
  assert.match(refused.out, /host\.acme in rig\.json names "paper", which is not a host rig knows/)
  setHost(dataRoot, {})
  setHost(second, { acme: { kind: 'paper' } })
  const read = rig(['page', URL, '--json'])
  assert.equal(read.code, 0, read.out)
  setHost(second, {})
})
