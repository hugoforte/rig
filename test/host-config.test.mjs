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

test('a host kind rig does not know is refused at the first call that reaches the org\'s host', () => {
  const r = withHost({ acme: { kind: 'paper' } }, () => rig(['page', 'https://github.com/acme/billing/pull/1']))
  assert.notEqual(r.code, 0)
  assert.match(r.out, /host\.acme in rig\.json names "paper", which is not a host rig knows/)
})
