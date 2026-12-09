// Every VCS host against the port's contract (test/host-contract.mjs), twice: over its in-memory
// adapter, and over its real adapter fed canned answers of the shape the real tool gives (the
// shapes test/github.test.mjs pins). Then the registry, the URLs a host writes, and the rule the
// port exists for: bin/rig.mjs calls no host adapter and writes no host's URL.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { hostContract } from './host-contract.mjs'
import { githubViaGh, githubInMemory } from '../bin/github.mjs'
import { make as makeGithub, PR_STATE_WORDS, CHECKS_WORDS, DECISION_WORDS, MERGEABLE_WORDS, cloneUrl, specOf, changelogUrl, prFromUrl as githubPr } from '../bin/hosts/github.mjs'
import { hostPorts, hostOf, hostProblem, hostMapProblems, hostConfigOf, prFromUrl, HOST_KINDS, DEFAULT_HOST } from '../bin/hosts/index.mjs'
import { RigError } from '../bin/errors.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const ORG = 'acme'
const NAME = 'billing'
const SPEC = `${ORG}/${NAME}`
const LABELS = ['release:minor', 'bug']
const SITE = { url: 'https://pages.example.invalid/acme/', public: false, branch: 'gh-pages', path: '/', build: 'legacy' }
const COMMIT = 'abc123'
const NO_COMMIT = 'fff000'

// Where clones land, and the one real repo the in-memory adapter clones from.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-host-contract-'))
after(() => fs.rmSync(scratch, { recursive: true, force: true }))
const SOURCE = path.join(scratch, 'source.git')
const init = spawnSync('git', ['init', '-q', '--bare', SOURCE], { encoding: 'utf8' })
if (init.status !== 0) throw new Error(`git init --bare ${SOURCE}: ${init.stderr}`)
let made = 0
const cloneTarget = () => path.join(scratch, `clone-${++made}`)

// ------------------------------------------------------------------ GitHub

// Every word GitHub says of a pull request, to the rig word it means, and a GitHub word for a
// rig word, for a seed.
const GITHUB_WORDS = { state: PR_STATE_WORDS, checks: CHECKS_WORDS, decision: DECISION_WORDS, mergeable: MERGEABLE_WORDS }
const githubSaid = (kind, word) => Object.keys(GITHUB_WORDS[kind]).find(said => GITHUB_WORDS[kind][said] === word)

// Canned GitHub as the in-memory adapter reads it: one repo, with labels, a Pages site, a commit
// it lacks, and a real repo to clone from.
const inMemoryState = () => ({ repos: { [SPEC]: { visibility: 'private', labels: [...LABELS], prs: [], pages: { ...SITE }, commitsAbsent: [NO_COMMIT], source: SOURCE } } })

hostContract('github over githubInMemory', () => {
  const state = inMemoryState()
  const host = makeGithub({ adapter: () => githubInMemory(state) })
  const prs = () => state.repos[SPEC].prs
  return {
    host,
    org: ORG,
    name: NAME,
    words: GITHUB_WORDS,
    said: githubSaid,
    seedPr ({ branch, base, head, checks, unresolved, firstCommitAt, state = 'OPEN', decision, mergeable }) {
      const number = prs().length + 1
      prs().push({
        number, branch, base, head, state, ...(decision ? { reviewDecision: decision } : {}), ...(mergeable ? { mergeable } : {}), url: `https://github.com/${SPEC}/pull/${number}`, title: branch, body: '',
        ...(checks ? { checks } : {}), reviewThreads: Array.from({ length: unresolved }, () => ({ resolved: false })),
        commits: firstCommitAt ? [firstCommitAt] : [],
      })
      return number
    },
    site: SITE,
    pageWritten: at => (state.repos[SPEC].pageWrites || []).filter(w => w.path === at).at(-1)?.content,
    commit: COMMIT,
    noCommit: NO_COMMIT,
    cloneTarget,
    refusing: () => makeGithub({ adapter: () => githubInMemory({ ...inMemoryState(), auth: 'unauthenticated' }) }),
  }
})

// A spawnSync-shaped answer, as the canned `exec`s in the adapter tests give one.
const answer = r => (typeof r === 'string' ? { status: 0, stdout: r, stderr: '' } : { status: r.code, stdout: r.out || '', stderr: r.err || '' })
// The value after `flag` in an argument list, or undefined where the flag is not given.
const arg = (args, flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined)
// A `-f name=value` or `-F name=value` field of a `gh api graphql` call.
const field = (args, name) => args.find(a => a.startsWith(`${name}=`))?.slice(name.length + 1)
const NOT_FOUND = { code: 1, err: 'gh: Not Found (HTTP 404)' }
const unexpected = args => answer({ code: 1, err: `unexpected gh ${args.join(' ')}` })
// What `gh stack --help` lists, as the extension prints it.
const STACK_HELP = 'Manage stacked pull requests\n\nUsage:\n  gh stack [command]\n\nAvailable Commands:\n  link        Link pull requests into a stack\n  merge       Merge a stack\n'

// A `gh` that keeps its repos, their pull requests, stacks and Pages writes, answering each call
// as gh does after its `--jq`: the adapter's own queries and filters are what pick the shapes, so
// these are the answers those filters give over GitHub's JSON.
function cannedGh () {
  const repos = new Set([SPEC])
  const prs = []
  const stacks = []
  const pages = {}
  const known = spec => [...repos].find(r => r.toLowerCase() === spec.toLowerCase()) || null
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
    if (/isDraft/.test(query)) return answer(JSON.stringify({ draft: false, decision: found.decision ?? null, requested: 0, mergeable: found.mergeable ?? 'MERGEABLE', head: found.head, checks: found.checks ?? null }))
    return answer(`${found.unresolved} ${found.checks ?? 'NONE'}\n`)
  }
  const api = (args, input) => {
    const put = args[1] === '-X'
    const route = put ? args[3] : args[1]
    const [, owner, name, rest] = /^repos\/([^/]+)\/([^/]+?)(?:\/(.+))?$/.exec(route.split('?')[0])
    const spec = known(`${owner}/${name}`)
    if (!spec) return answer(NOT_FOUND)
    if (!rest) return answer(arg(args, '--jq') === '.name' ? `${NAME}\n` : JSON.stringify({ name: NAME, language: null, visibility: 'private' }))
    if (rest === 'labels') return answer(LABELS.join('\n') + '\n')
    if (rest === 'pages') return answer(JSON.stringify(SITE))
    if (rest === 'stacks') {
      const open = n => pr(n)?.state === 'OPEN'
      return answer(stacks.map(s => JSON.stringify({ number: s.number, open: s.prs.some(open), base: s.base, prs: s.prs, openPrs: s.prs.filter(open) })).join('\n'))
    }
    if (rest.startsWith('commits/')) return answer(rest === `commits/${COMMIT}` ? `${COMMIT}\n` : NOT_FOUND)
    if (rest.startsWith('contents/')) {
      const at = rest.slice('contents/'.length)
      if (!put) return answer(pages[at] === undefined ? NOT_FOUND : 'sha1\n')
      pages[at] = Buffer.from(JSON.parse(input).content, 'base64').toString('utf8')
      return answer('commit1\n')
    }
    return unexpected(args)
  }
  const stack = (args, env) => {
    const [, verb] = args
    if (verb === '--help') return answer(STACK_HELP)
    if (!known(env?.GH_REPO || '')) return unexpected(args)
    if (verb === 'link') {
      const numbers = args.slice(4).map(u => Number(/\/pull\/(\d+)$/.exec(u)[1]))
      stacks.push({ number: Math.max(0, ...prs.map(p => p.number), ...stacks.map(s => s.number)) + 1, base: arg(args, '--base'), prs: numbers })
      return answer('')
    }
    if (verb === 'merge') {
      const top = Number(args[2])
      const held = stacks.find(s => s.prs.includes(top))
      if (!held) return answer({ code: 1, err: `#${top} is not in a stack` })
      for (const n of held.prs.slice(0, held.prs.indexOf(top) + 1)) pr(n).state = 'MERGED'
      return answer('')
    }
    return unexpected(args)
  }
  const repo = args => {
    const [, verb, spec] = args
    if (verb === 'create') { repos.add(spec); return answer(`https://github.com/${spec}\n`) }
    if (verb === 'clone') {
      if (!known(spec)) return answer({ code: 1, err: 'GraphQL: Could not resolve to a Repository with the name \'' + spec + '\'. (repository)' })
      fs.mkdirSync(args[3], { recursive: true })
      return answer('')
    }
    return unexpected(args)
  }
  const exec = (args, { env, input } = {}) => {
    const [noun, verb] = args
    if (noun === 'auth') return answer('')
    if (noun === 'api' && verb === 'graphql') return graphql(args)
    if (noun === 'api') return api(args, input)
    if (noun === 'stack') return stack(args, env)
    if (noun === 'repo') return repo(args)
    if (noun !== 'pr' || !known(arg(args, '--repo') || '')) return unexpected(args)
    if (verb === 'create') {
      const number = Math.max(0, ...prs.map(p => p.number), ...stacks.map(s => s.number)) + 1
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
    if (verb === 'view' && arg(args, '--json') === 'commits,reviews') {
      return answer(JSON.stringify({ firstCommitAt: found.firstCommitAt ?? null, firstReviewAt: null, approvedAt: null }))
    }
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
    return unexpected(args)
  }
  return { exec, prs, pages }
}

hostContract('github over githubViaGh with canned gh answers', () => {
  const gh = cannedGh()
  const adapter = githubViaGh({ exec: gh.exec })
  // A signed-out gh: every call exits non-zero with GitHub's refusal, `auth status` included.
  const refusal = githubViaGh({ exec: () => answer({ code: 1, err: 'gh: Bad credentials (HTTP 401)' }) })
  return {
    host: makeGithub({ adapter: () => adapter }),
    org: ORG,
    name: NAME,
    words: GITHUB_WORDS,
    said: githubSaid,
    seedPr ({ branch, base, head, checks, unresolved, firstCommitAt, state = 'OPEN', decision, mergeable }) {
      const number = gh.prs.length + 1
      gh.prs.push({ number, branch, base, head, checks, unresolved, firstCommitAt, state, decision, mergeable, url: `https://github.com/${SPEC}/pull/${number}`, title: branch, body: '' })
      return number
    },
    site: SITE,
    pageWritten: at => gh.pages[at],
    commit: COMMIT,
    noCommit: NO_COMMIT,
    cloneTarget,
    refusing: () => makeGithub({ adapter: () => refusal }),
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

test('an org whose host.<org> names a second kind has its calls land on that host, and every other org stays on the default', () => {
  const calls = []
  const stub = { kind: 'stub', prForBranch: (...args) => { calls.push(['prForBranch', ...args]); return null }, repo: (...args) => { calls.push(['repo', ...args]); return null } }
  const asked = []
  const github = hostPorts({ github: () => ({ prForBranch: (...args) => { asked.push(args); return null } }) })
  const ports = { ...github, stub }
  const hosts = { beta: { kind: 'stub' } }
  hostOf(ports, hosts, 'beta').prForBranch('beta', 'ledger', 'feat/x')
  hostOf(ports, hosts, 'Beta').repo('beta', 'ledger')
  hostOf(ports, hosts, 'acme').prForBranch('acme', 'billing', 'feat/x')
  assert.deepEqual(calls, [['prForBranch', 'beta', 'ledger', 'feat/x'], ['repo', 'beta', 'ledger']])
  assert.deepEqual(asked, [['acme', 'billing', 'feat/x']])
  assert.equal(hostProblem(hosts, 'beta'), 'host.beta in rig.json names "stub", which is not a host rig knows (github)', 'rig itself knows no stub')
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

// The contract reads its cases off these maps, so a wrong entry would pass it: each is pinned here.
test('GitHub\'s words map to rig\'s as written down, word for word', () => {
  assert.deepEqual(PR_STATE_WORDS, { OPEN: 'open', MERGED: 'merged', CLOSED: 'closed' })
  assert.deepEqual(CHECKS_WORDS, { SUCCESS: 'passing', FAILURE: 'failing', ERROR: 'failing', PENDING: 'pending', EXPECTED: 'pending' })
  assert.deepEqual(DECISION_WORDS, { APPROVED: 'approved', CHANGES_REQUESTED: 'changes-requested', REVIEW_REQUIRED: 'review-required' })
  assert.deepEqual(MERGEABLE_WORDS, { MERGEABLE: 'mergeable', CONFLICTING: 'conflicting', UNKNOWN: 'unknown' })
})

// Every module a module loads, by relative import, transitively: the files a command pays for.
function loads (file, seen = new Set()) {
  if (seen.has(file)) return seen
  seen.add(file)
  const source = fs.readFileSync(file, 'utf8')
  for (const [, spec] of source.matchAll(/^\s*(?:import|export)\b[^'"]*?from\s+['"](\.{1,2}\/[^'"]+)['"]/gm)) {
    loads(path.resolve(path.dirname(file), spec), seen)
  }
  return seen
}

test('the host modules load no host adapter, so bin/release.mjs writes its changelog link with no gh in the process', () => {
  const adapter = path.join(ROOT, 'bin', 'github.mjs')
  for (const from of ['release.mjs', path.join('hosts', 'index.mjs')]) {
    assert.ok(!loads(path.join(ROOT, 'bin', from)).has(adapter), `bin/${from} loads bin/github.mjs`)
  }
})

test('nothing in bin/ but the GitHub adapter and bin/hosts/ names a GitHub state, the rest reads rig words', () => {
  // Every word GitHub's PullRequestState, StatusState, CheckConclusionState,
  // PullRequestReviewDecision, PullRequestReviewState, MergeableState and MergeStateStatus say,
  // quoted however a comparison or a comment would quote it.
  const github = /['"`](OPEN|MERGED|CLOSED|SUCCESS|FAILURE|ERROR|PENDING|EXPECTED|NEUTRAL|SKIPPED|CANCELLED|TIMED_OUT|ACTION_REQUIRED|STALE|STARTUP_FAILURE|APPROVED|CHANGES_REQUESTED|REVIEW_REQUIRED|COMMENTED|DISMISSED|MERGEABLE|CONFLICTING|UNKNOWN|CLEAN|DIRTY|BLOCKED|BEHIND|UNSTABLE|HAS_HOOKS|DRAFT)['"`]/
  const bin = path.join(ROOT, 'bin')
  const mapped = file => file === 'github.mjs' || file.startsWith('hosts/')
  const files = fs.readdirSync(bin, { recursive: true }).map(f => f.split(path.sep).join('/')).filter(f => f.endsWith('.mjs') && !mapped(f))
  assert.ok(files.includes('rig.mjs') && files.includes('providers/github.mjs'), 'the scan reaches bin/ and the folders under it')
  const hits = files.flatMap(file => fs.readFileSync(path.join(bin, file), 'utf8').split('\n')
    .flatMap((line, i) => github.test(line) ? [`${file}:${i + 1}: ${line.trim()}`] : []))
  assert.deepEqual(hits, [], 'a host\'s words are mapped to rig\'s in bin/hosts/ (DESIGN.md decision 244)')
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
