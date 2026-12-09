// Every VCS host against the port's contract (test/host-contract.mjs), twice: over its in-memory
// adapter, and over its real adapter fed canned answers of the shape the real tool gives (the
// shapes test/github.test.mjs pins). Then the registry, the URLs a host writes, and the rule the
// port exists for: bin/rig.mjs calls no host adapter and writes no host's URL.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { hostContract } from './host-contract.mjs'
import { githubViaGh, githubInMemory } from '../bin/github.mjs'
import { make as makeGithub, cloneUrl, specOf, changelogUrl, prFromUrl as githubPr } from '../bin/hosts/github.mjs'
import { hostPorts, hostOf, hostProblem, hostMapProblems, hostConfigOf, prFromUrl, HOST_KINDS, DEFAULT_HOST } from '../bin/hosts/index.mjs'
import { RigError } from '../bin/errors.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const ORG = 'acme'
const NAME = 'billing'
const SPEC = `${ORG}/${NAME}`
const LABELS = ['release:minor', 'bug']

// ------------------------------------------------------------------ GitHub

hostContract('github over githubInMemory', () => {
  const state = { repos: { [SPEC]: { visibility: 'private', labels: [...LABELS], prs: [] } } }
  const host = makeGithub({ adapter: () => githubInMemory(state) })
  const prs = () => state.repos[SPEC].prs
  return {
    host,
    org: ORG,
    name: NAME,
    seedPr ({ branch, base, head, checks, unresolved }) {
      const number = prs().length + 1
      prs().push({
        number, branch, base, head, state: 'OPEN', url: `https://github.com/${SPEC}/pull/${number}`, title: branch, body: '',
        ...(checks ? { checks } : {}), reviewThreads: Array.from({ length: unresolved }, () => ({ resolved: false })),
      })
      return number
    },
  }
})

// A spawnSync-shaped answer, as the canned `exec`s in the adapter tests give one.
const answer = r => (typeof r === 'string' ? { status: 0, stdout: r, stderr: '' } : { status: r.code, stdout: r.out || '', stderr: r.err || '' })
// The value after `flag` in an argument list, or undefined where the flag is not given.
const arg = (args, flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined)
// A `-f name=value` or `-F name=value` field of a `gh api graphql` call.
const field = (args, name) => args.find(a => a.startsWith(`${name}=`))?.slice(name.length + 1)
const NOT_FOUND = { code: 1, err: 'gh: Not Found (HTTP 404)' }

// A `gh` that keeps one repo and its pull requests, answering each call as gh does after its
// `--jq`: the adapter's own queries and filters are what pick the shapes, so these are the
// answers those filters give over GitHub's JSON.
hostContract('github over githubViaGh with canned gh answers', () => {
  const prs = []
  const repoOf = spec => (spec.toLowerCase() === SPEC ? SPEC : null)
  const pr = n => prs.find(p => p.number === Number(n))
  const listed = p => ({
    number: p.number, state: p.state, baseRefName: p.base, headRefOid: p.head, mergeCommit: p.state === 'MERGED' ? { oid: 'merge1' } : null,
    url: p.url, createdAt: '2026-01-02T03:04:05Z', mergedAt: p.state === 'MERGED' ? '2026-01-03T03:04:05Z' : null,
    title: p.title, body: p.body, labels: [], additions: 1, deletions: 1, changedFiles: 1,
  })
  const graphql = args => {
    const query = field(args, 'query')
    const found = pr(field(args, 'number'))
    if (/mergeQueue/.test(query)) return answer('false')
    if (!found) return answer({ code: 1, err: 'GraphQL: Could not resolve to a PullRequest' })
    if (/isDraft/.test(query)) return answer(JSON.stringify({ draft: false, decision: null, requested: 0, mergeable: 'MERGEABLE', head: found.head, checks: found.checks ?? null }))
    return answer(`${found.unresolved} ${found.checks ?? 'NONE'}\n`)
  }
  const exec = args => {
    const [noun, verb] = args
    if (noun === 'auth') return answer('')
    if (noun === 'api' && verb === 'graphql') return graphql(args)
    if (noun === 'api') {
      const [, owner, name, rest] = /^repos\/([^/]+)\/([^/]+)(?:\/(.+))?$/.exec(verb)
      if (!repoOf(`${owner}/${name}`)) return answer(NOT_FOUND)
      if (rest === 'labels') return answer(LABELS.join('\n') + '\n')
      if (arg(args, '--jq') === '.name') return answer(`${NAME}\n`)
      return answer(JSON.stringify({ name: NAME, language: null, visibility: 'private' }))
    }
    if (noun !== 'pr' || !repoOf(arg(args, '--repo') || '')) return answer({ code: 1, err: `unexpected gh ${args.join(' ')}` })
    if (verb === 'create') {
      const number = prs.length + 1
      const url = `https://github.com/${SPEC}/pull/${number}`
      prs.push({ number, branch: arg(args, '--head'), base: arg(args, '--base'), head: `head${number}`, state: 'OPEN', url, title: arg(args, '--title'), body: arg(args, '--body'), unresolved: 0 })
      return answer(`Creating pull request for ${arg(args, '--head')} into ${arg(args, '--base')}\n\n${url}\n`)
    }
    if (verb === 'list' && arg(args, '--head')) {
      const newest = prs.filter(p => p.branch === arg(args, '--head')).sort((a, b) => b.number - a.number).slice(0, 1)
      return answer(JSON.stringify(newest.map(listed)))
    }
    if (verb === 'list') return answer(JSON.stringify(prs.filter(p => p.base === arg(args, '--base') && p.state === 'OPEN').map(p => ({ number: p.number, headRefName: p.branch, url: p.url }))))
    const found = pr(args[2])
    if (!found) return answer({ code: 1, err: `GraphQL: Could not resolve to a PullRequest with the number of ${args[2]}.` })
    if (verb === 'view') {
      return answer(JSON.stringify({ number: found.number, state: found.state, baseRefName: found.base, headRefName: found.branch, headRefOid: found.head, url: found.url, title: found.title, body: found.body, additions: 1, deletions: 1, changedFiles: 1, isCrossRepository: false, headRepositoryOwner: { login: ORG } }))
    }
    if (verb === 'edit') {
      if (arg(args, '--title') !== undefined) found.title = arg(args, '--title')
      found.body = arg(args, '--body')
      return answer('')
    }
    if (verb === 'merge') {
      const head = arg(args, '--match-head-commit')
      if (head && head !== found.head) return answer({ code: 1, err: 'GraphQL: Head branch was modified. Review and try the merge again.' })
      found.state = 'MERGED'
      return answer('')
    }
    return answer({ code: 1, err: `unexpected gh ${args.join(' ')}` })
  }
  const adapter = githubViaGh({ exec })
  return {
    host: makeGithub({ adapter: () => adapter }),
    org: ORG,
    name: NAME,
    seedPr ({ branch, base, head, checks, unresolved }) {
      const number = prs.length + 1
      prs.push({ number, branch, base, head, checks, unresolved, state: 'OPEN', url: `https://github.com/${SPEC}/pull/${number}`, title: branch, body: '' })
      return number
    },
  }
})

// ------------------------------------------------------------ what GitHub writes

test('the GitHub host resolves a repo to its github.com clone URL', () => {
  assert.equal(cloneUrl('acme', 'billing'), 'https://github.com/acme/billing.git')
})

test('a PR by URL gives its org, repo and number, and anything else is refused', () => {
  assert.deepEqual(prFromUrl('https://github.com/acme/billing/pull/12'), { org: 'acme', repo: 'billing', number: 12, url: 'https://github.com/acme/billing/pull/12' })
  assert.deepEqual(prFromUrl('https://github.com/acme/billing/pull/12/files').number, 12)
  assert.equal(prFromUrl('https://gitlab.example.invalid/acme/billing/pull/12'), null)
  assert.equal(prFromUrl('billing'), null)
  assert.deepEqual(githubPr('https://github.com/acme/billing/pull/12'), prFromUrl('https://github.com/acme/billing/pull/12'))
})

test('the GitHub host reads owner/name off a repo page it serves, and nothing off another host', () => {
  assert.equal(specOf('https://github.com/acme/rig-data'), 'acme/rig-data')
  assert.equal(specOf('https://gitlab.example/acme/rig-data'), null)
  assert.equal(specOf(null), null)
})

test('a release links the compare view from the release before, or the tag for a first release', () => {
  assert.equal(changelogUrl('acme/rig', 'v1.0.0', 'v1.1.0'), 'https://github.com/acme/rig/compare/v1.0.0...v1.1.0')
  assert.equal(changelogUrl('acme/rig', null, 'v1.0.0'), 'https://github.com/acme/rig/commits/v1.0.0')
})

// ------------------------------------------------------------------ the registry

test('the host registry holds one host per kind, each under its own kind, GitHub the default', () => {
  const ports = hostPorts({})
  assert.deepEqual(Object.keys(ports), HOST_KINDS)
  for (const [kind, port] of Object.entries(ports)) assert.equal(port.kind, kind)
  assert.ok(HOST_KINDS.includes(DEFAULT_HOST.kind))
  assert.deepEqual(hostConfigOf({}, 'acme'), DEFAULT_HOST)
  assert.deepEqual(hostConfigOf(undefined, 'acme'), DEFAULT_HOST)
})

test('an org with no host in rig.json is on the default host, and one naming a host rig does not know is refused', () => {
  const ports = hostPorts({})
  assert.equal(hostOf(ports, undefined, 'acme'), ports[DEFAULT_HOST.kind])
  assert.equal(hostOf(ports, { acme: { kind: DEFAULT_HOST.kind } }, 'acme'), ports[DEFAULT_HOST.kind])
  assert.equal(hostProblem({ acme: { kind: DEFAULT_HOST.kind } }, 'acme'), null)
  assert.equal(hostProblem({ other: { kind: 'paper' } }, 'acme'), null)
  assert.match(hostProblem({ acme: { kind: 'paper' } }, 'acme'), /^host\.acme in rig\.json names "paper", which is not a host rig knows/)
  assert.match(hostProblem({ acme: 'paper' }, 'acme'), /^host\.acme in rig\.json has no "kind"/)
  assert.throws(() => hostOf(ports, { acme: { kind: 'paper' } }, 'acme'), e => e instanceof RigError && /"paper"/.test(e.message))
})

test('host.<org> is read without case, as org names are', () => {
  const ports = hostPorts({})
  assert.deepEqual(hostConfigOf({ ACME: { kind: 'paper' } }, 'acme'), { kind: 'paper' })
  assert.match(hostProblem({ ACME: { kind: 'paper' } }, 'acme'), /^host\.ACME in rig\.json names "paper"/)
  assert.throws(() => hostOf(ports, { Acme: { kind: 'paper' } }, 'acme'), /"paper"/)
})

test('a host map that is not a map of org to kind is refused, and says what it is instead', () => {
  const ports = hostPorts({})
  for (const [hosts, said] of [[[], 'a list'], ['github', 'a string'], [null, 'null']]) {
    assert.equal(hostProblem(hosts, 'acme'), `host in rig.json is ${said}, not a map of org to { "kind": … }`)
    assert.deepEqual(hostMapProblems(hosts, ['acme']), [hostProblem(hosts, 'acme')])
    assert.throws(() => hostOf(ports, hosts, 'acme'), e => e instanceof RigError)
  }
})

test('a host map names its problems beyond the listed orgs: a kind of its own, and orgs nobody lists', () => {
  assert.deepEqual(hostMapProblems(undefined, ['acme']), [])
  assert.deepEqual(hostMapProblems({ ACME: { kind: 'github' } }, ['acme']), [])
  assert.deepEqual(hostMapProblems({ kind: 'github', beta: { kind: 'github' } }, ['acme']), [
    'host in rig.json has a "kind" of its own: it maps each org to its host, as host.<org>: { "kind": … }',
    'host.beta in rig.json is for an org rig.json does not list in "orgs", so nothing reads it',
  ])
})

test('bin/rig.mjs calls no host adapter and writes no host URL: the host port does', () => {
  const source = fs.readFileSync(path.join(ROOT, 'bin', 'rig.mjs'), 'utf8')
  const banned = [
    /\bgithub\(\)/, // the adapter called around its host
    /https:\/\/github\.com/, // a host URL written out
    /github\\\.com/, // a host URL matched
  ]
  const hits = source.split('\n').flatMap((line, i) => banned.some(re => re.test(line)) ? [`${i + 1}: ${line.trim()}`] : [])
  assert.deepEqual(hits, [], 'host knowledge belongs in bin/hosts/ (docs/adr/0006-providers-are-ports.md)')
})
