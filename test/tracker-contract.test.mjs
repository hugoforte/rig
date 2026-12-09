// Every tracker provider against the port's contract (test/tracker-contract.mjs), twice: over its
// in-memory adapter, and over its real adapter fed canned answers of the shape the real tool
// gives (the shapes test/github.test.mjs, test/jira.test.mjs and test/linear.test.mjs pin). Then
// the rule the port exists for: bin/rig.mjs names no tracker kind and calls no tracker adapter.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { trackerContract } from './tracker-contract.mjs'
import { githubViaGh, githubInMemory } from '../bin/github.mjs'
import { twgViaCli, twgInMemory, FAKE_WORKFLOW, FAKE_INITIAL } from '../bin/jira.mjs'
import { linearViaApi, linearInMemory, FAKE_STATES, FAKE_STATE_TYPES } from '../bin/linear.mjs'
import { make as makeGithub } from '../bin/providers/github.mjs'
import { make as makeJira } from '../bin/providers/jira.mjs'
import { jiraViaRest, jiraRestInMemory } from '../bin/jira-rest.mjs'
import { markdownToAdf } from '../bin/markdown-adf.mjs'
import { cannedJiraSite } from './jira-site.mjs'
import { make as makeLinear } from '../bin/providers/linear.mjs'
import { make as makeNone } from '../bin/providers/none.mjs'
import { trackerProviders, parseTrackerFlag } from '../bin/providers/index.mjs'
import { TrackerError } from '../bin/errors.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// A spawnSync-shaped answer, as the canned `exec`s in the adapter tests give one.
const answer = r => (typeof r === 'string' ? { status: 0, stdout: r, stderr: '' } : { status: r.code, stdout: r.out || '', stderr: r.err || '' })
// The value after `flag` in an argument list.
const arg = (args, flag) => args[args.indexOf(flag) + 1]
// A Jira status's category, as twg and the REST API give it.
const category = status => (FAKE_INITIAL.includes(status) ? { key: 'new', name: 'To Do' }
  : status === 'Done' ? { key: 'done', name: 'Done' } : { key: 'indeterminate', name: 'In Progress' })

// ------------------------------------------------------------------ GitHub

const GH_REPO = 'acme/tracker'
const githubConfig = { kind: 'github', org: 'acme', repo: GH_REPO }

trackerContract('github over githubInMemory', () => {
  const state = { repos: { [GH_REPO]: { visibility: 'private', issues: [] } } }
  const adapter = githubInMemory(state)
  const issues = () => state.repos[GH_REPO].issues
  const find = key => issues().find(i => i.number === Number(key.split('#')[1]))
  return {
    provider: makeGithub({ adapter: () => adapter }),
    config: githubConfig,
    flagArg: GH_REPO,
    seed ({ title, body }) {
      const number = issues().length + 1
      issues().push({ number, title, body, state: 'OPEN', comments: [] })
      return `${GH_REPO}#${number}`
    },
    count: () => issues().length,
    read: key => { const i = find(key); return { title: i.title, body: i.body, comments: i.comments, closed: i.state === 'CLOSED' } },
  }
})

// A `gh` that keeps issues: `issue create` prints the new issue's URL, as gh does.
trackerContract('github over githubViaGh with canned gh answers', () => {
  const issues = []
  const find = n => issues.find(i => i.number === Number(n))
  const exec = args => {
    const [noun, verb, n] = args
    if (noun !== 'issue') return answer({ code: 1, err: `unexpected gh ${args.join(' ')}` })
    if (verb === 'create') {
      const number = issues.length + 1
      issues.push({ number, title: arg(args, '--title'), body: arg(args, '--body'), comments: [], closed: false })
      return answer(`https://github.com/${arg(args, '--repo')}/issues/${number}\n`)
    }
    if (!find(n)) return answer({ code: 1, err: `GraphQL: Could not resolve to an issue or pull request with the number of ${n}. (repository.issue)` })
    if (verb === 'comment') { find(n).comments.push(arg(args, '--body')); return answer('') }
    if (verb === 'close') { find(n).closed = true; return answer('') }
    return answer({ code: 1, err: `unexpected gh ${args.join(' ')}` })
  }
  const adapter = githubViaGh({ exec })
  return {
    provider: makeGithub({ adapter: () => adapter }),
    config: githubConfig,
    flagArg: GH_REPO,
    seed ({ title, body }) {
      issues.push({ number: issues.length + 1, title, body, comments: [], closed: false })
      return `${GH_REPO}#${issues.length}`
    },
    count: () => issues.length,
    read: key => { const { title, body, comments, closed } = find(key.split('#')[1]); return { title, body, comments, closed } },
  }
})

// -------------------------------------------------------------------- Jira

const jiraConfig = { kind: 'jira', org: 'acme', project: 'PROJ', type: 'Story' }

trackerContract('jira over twgInMemory', () => {
  const state = { present: true, issues: {}, fields: {}, components: {}, boards: {} }
  const adapter = twgInMemory(state)
  return {
    provider: makeJira({ adapter: { twg: () => adapter } }),
    config: jiraConfig,
    flagArg: 'PROJ',
    seed ({ title, body, status = 'To Do' }) {
      const key = `PROJ-${Object.keys(state.issues).length + 1}`
      state.issues[key] = { title, body, comments: [], status }
      return key
    },
    count: () => Object.keys(state.issues).length,
    read: key => ({ ...state.issues[key], closed: false }),
  }
})

// A twg that keeps workitems, answering in twg 1.3's apiVersion 2 shapes: a create answers
// `data.issue.key`, and a get an array under `data` with an ADF description. A status, and the
// transitions offered from it, answer as twg 1.4.7 does (read from a real twg): `get --fields
// status` with `data[0].status.name`, and `transitions query` with `data.transitions`
// [{ id, name, toName }]. What a transition answers was not read (rig moved no real ticket), and
// rig reads only its exit code.
trackerContract('jira over twgViaCli with canned twg answers', () => {
  const issues = {}
  const adf = text => ({ type: 'doc', version: 1, content: text.split('\n\n').map(p => ({ type: 'paragraph', content: [{ type: 'text', text: p }] })) })
  const offered = found => (FAKE_WORKFLOW[found.status] || []).map((to, i) => ({ id: String(11 + i * 10), name: `Move to ${to}`, toName: to, category: category(to).name }))
  const exec = args => {
    const [area, noun, verb, sub] = args
    if (area === '--version') return answer('1.3.3')
    if (area !== 'jira' || noun !== 'workitem') return answer({ code: 1, err: `unexpected twg ${args.join(' ')}` })
    if (verb === 'create') {
      const project = arg(args, '--space')
      const key = `${project}-${Object.keys(issues).length + 1}`
      issues[key] = { title: arg(args, '--summary'), body: arg(args, '--description'), comments: [], status: 'To Do' }
      return answer(JSON.stringify({ apiVersion: 'v2', command: 'jira.workitem.create', data: { issue: { id: '10001', key } } }))
    }
    if (verb === 'get') {
      const found = issues[sub]
      if (!found) return answer({ code: 1, err: 'HTTP 404: Issue does not exist or you do not have permission to see it.' })
      if (arg(args, '--fields') === 'status') {
        return answer(JSON.stringify({ apiVersion: 'v2', command: 'jira.workitem.get', data: [{ id: '10001', key: sub, status: { name: found.status, id: '3', statusCategory: category(found.status) } }] }))
      }
      return answer(JSON.stringify({ apiVersion: 'v2', command: 'jira.workitem.get', data: [{ key: sub, summary: found.title, description: adf(found.body) }] }))
    }
    if (verb === 'transitions' && sub === 'query') {
      const found = issues[arg(args, '--id')]
      return answer(JSON.stringify({ apiVersion: 'v2', command: 'jira.workitem.transitions', request: { idOrKey: arg(args, '--id') }, data: { transitions: offered(found) } }))
    }
    if (verb === 'transition') {
      const found = issues[arg(args, '--id')]
      const t = offered(found).find(o => o.id === arg(args, '--transition-id'))
      if (!t) return answer({ code: 1, err: `Transition ${arg(args, '--transition-id')} is not valid for this issue.` })
      found.status = t.toName
      return answer(JSON.stringify({ apiVersion: 'v2', command: 'jira.workitem.transition', data: {} }))
    }
    if (verb === 'comment' && sub === 'create') {
      const found = issues[arg(args, '--issue-id')]
      if (!found) return answer({ code: 1, err: 'HTTP 404: Issue does not exist or you do not have permission to see it.' })
      found.comments.push(arg(args, '--body'))
      return answer(JSON.stringify({ apiVersion: 'v2', data: { id: '20001' } }))
    }
    return answer({ code: 1, err: `unexpected twg ${args.join(' ')}` })
  }
  const adapter = twgViaCli({ exec })
  return {
    provider: makeJira({ adapter: { twg: () => adapter } }),
    config: jiraConfig,
    flagArg: 'PROJ',
    seed ({ title, body, status = 'To Do' }) {
      const key = `PROJ-${Object.keys(issues).length + 1}`
      issues[key] = { title, body, comments: [], status }
      return key
    },
    count: () => Object.keys(issues).length,
    read: key => ({ ...issues[key], closed: false }),
  }
})

const jiraRestConfig = { kind: 'jira', org: 'acme', project: 'PROJ', type: 'Story', via: 'rest', site: 'acme.atlassian.net' }

trackerContract('jira over jiraRestInMemory', () => {
  const state = { issues: {}, fields: {}, components: {}, boards: {} }
  const adapter = jiraRestInMemory(state)
  return {
    provider: makeJira({ adapter: { rest: () => adapter } }),
    config: jiraRestConfig,
    flagArg: 'PROJ@acme.atlassian.net',
    flagVia: 'rest',
    seed ({ title, body, status = 'To Do' }) {
      const key = `PROJ-${Object.keys(state.issues).length + 1}`
      state.issues[key] = { title, body, comments: [], status }
      return key
    },
    count: () => Object.keys(state.issues).length,
    read: key => ({ ...state.issues[key], closed: false }),
  }
})

// A Jira Cloud site that keeps issues, answering in the shapes Atlassian documents for REST API
// v3 (issue get, create and comment); documented shapes, not answers captured from a live site.
// It holds what it was sent, ADF included, so the contract sees the ADF a description became.
trackerContract('jira over jiraViaRest with a canned Jira Cloud site', () => {
  const { request, issues } = cannedJiraSite()
  const adapter = jiraViaRest({ request, site: 'acme.atlassian.net', credentials: () => ({ email: 'dev@acme.example', token: 'tok_not_real' }) })
  return {
    provider: makeJira({ adapter: { rest: () => adapter } }),
    config: jiraRestConfig,
    flagArg: 'PROJ@acme.atlassian.net',
    flagVia: 'rest',
    seed ({ title, body, status = 'To Do' }) {
      const key = `PROJ-${Object.keys(issues).length + 1}`
      issues[key] = { title, body: markdownToAdf(body), comments: [], status }
      return key
    },
    count: () => Object.keys(issues).length,
    read: key => ({ ...issues[key], closed: false }),
  }
})

// ------------------------------------------------------------------ Linear

const linearConfig = { kind: 'linear', org: 'acme', team: 'ABC' }

trackerContract('linear over linearInMemory', () => {
  const state = { present: true, teams: ['ABC'], issues: {} }
  const adapter = linearInMemory(state)
  return {
    provider: makeLinear({ adapter: () => adapter }),
    config: linearConfig,
    flagArg: 'ABC',
    seed ({ title, body, status = 'To Do' }) {
      const key = `ABC-${Object.keys(state.issues).length + 1}`
      state.issues[key] = { title, body, comments: [], state: status }
      return key
    },
    count: () => Object.keys(state.issues).length,
    read: key => ({ ...state.issues[key], status: state.issues[key].state, closed: false }),
  }
})

// A GraphQL server in a function that keeps issues, answering each query in the shape Linear's
// API documents, as test/linear.test.mjs's canned `post` does.
trackerContract('linear over linearViaApi with a canned GraphQL server', () => {
  const issues = {}
  const byId = id => Object.values(issues).find(i => i.id === id)
  const post = ({ query, variables }) => {
    const data = d => ({ status: 200, text: JSON.stringify({ data: d }) })
    if (/teams\(/.test(query)) return data({ teams: { nodes: variables.key === 'ABC' ? [{ id: 'team-uuid', key: 'ABC' }] : [] } })
    if (/issueCreate/.test(query)) {
      const identifier = `ABC-${Object.keys(issues).length + 1}`
      issues[identifier] = { id: `${identifier}-uuid`, title: variables.input.title, body: variables.input.description, comments: [] }
      return data({ issueCreate: { success: true, issue: { identifier, url: `https://linear.app/acme/issue/${identifier}` } } })
    }
    if (/commentCreate/.test(query)) {
      const found = byId(variables.input.issueId)
      if (!found) return data({ commentCreate: { success: false } })
      found.comments.push(variables.input.body)
      return data({ commentCreate: { success: true } })
    }
    if (/issueUpdate/.test(query)) {
      const found = byId(variables.id)
      const target = FAKE_STATES.find(s => `state-${s}-uuid` === variables.input.stateId)
      if (!found || !target) return data({ issueUpdate: { success: false } })
      found.state = target
      return data({ issueUpdate: { success: true } })
    }
    if (/issue\(id/.test(query)) {
      const found = issues[variables.id]
      if (!found) return { status: 200, text: JSON.stringify({ errors: [{ message: 'Entity not found: Issue' }] }) }
      if (/team \{ states/.test(query)) {
        return data({ issue: { id: found.id, state: { name: found.state, type: FAKE_STATE_TYPES[found.state] ?? 'started' }, team: { states: { nodes: FAKE_STATES.map(s => ({ id: `state-${s}-uuid`, name: s })) } } } })
      }
      return data({ issue: { id: found.id, identifier: variables.id, title: found.title, description: found.body } })
    }
    return { status: 400, text: JSON.stringify({ errors: [{ message: `unexpected query ${query}` }] }) }
  }
  const adapter = linearViaApi({ post, apiKey: () => 'lin_api_test_not_a_real_key' })
  return {
    provider: makeLinear({ adapter: () => adapter }),
    config: linearConfig,
    flagArg: 'ABC',
    seed ({ title, body, status = 'To Do' }) {
      const key = `ABC-${Object.keys(issues).length + 1}`
      issues[key] = { id: `${key}-uuid`, title, body, comments: [], state: status }
      return key
    },
    count: () => Object.keys(issues).length,
    read: key => { const { title, body, comments, state } = issues[key]; return { title, body, comments, closed: false, status: state } },
  }
})

// -------------------------------------------------------------------- none

trackerContract('none', () => ({
  provider: makeNone(),
  config: { kind: 'none', org: 'acme' },
  flagArg: undefined,
  seed: () => { throw new Error('a none tracker holds no ticket') },
  count: () => 0,
  read: () => { throw new Error('a none tracker holds no ticket') },
}))

// ------------------------------------------------------------ the checks

test('the Jira check finds twg missing, and says to install it', () => {
  const check = makeJira({ adapter: { twg: () => twgViaCli({ exec: () => ({ error: new Error('spawnSync twg ENOENT') }) }) } }).check()
  assert.deepEqual(check, { ok: false, tool: 'twg', line: 'twg not found on PATH', fix: 'install twg: Jira ticket creation, fetch and write-back need it' })
})

test('the Jira check finds a twg older than 1.3, and says to update it', () => {
  const check = makeJira({ adapter: { twg: () => twgViaCli({ exec: () => answer('twg version 1.2.9\n') }) } }).check()
  assert.equal(check.ok, false)
  assert.equal(check.line, 'twg 1.2.9 is older than 1.3')
  assert.match(check.fix, /^update twg to 1\.3 or later/)
})

test('the Jira check fails a twg whose --version exits non-zero, saying its first stderr line', () => {
  const check = makeJira({ adapter: { twg: () => twgViaCli({ exec: () => answer({ code: 1, err: 'twg: config file is corrupt\n' }) }) } }).check()
  assert.equal(check.ok, false)
  assert.equal(check.line, 'twg --version failed: twg: config file is corrupt')
  assert.match(check.fix, /\S/)
})

test('the Jira check passes twg 1.3 and later, and asks twg once however often it is asked', () => {
  let spawns = 0
  const jira = makeJira({ adapter: { twg: () => twgViaCli({ exec: () => { spawns++; return answer('2.0.1') } }) } })
  assert.deepEqual(jira.check(), { ok: true, tool: 'twg', line: 'twg 2.0.1' })
  jira.check()
  assert.equal(spawns, 1)
})

test('the Linear check finds no key, and says where one goes', () => {
  const check = makeLinear({ adapter: () => linearViaApi({ post: () => assert.fail('no request'), apiKey: () => null }) }).check()
  assert.equal(check.ok, false)
  assert.equal(check.line, 'no Linear API key')
  assert.match(check.fix, /LINEAR_API_KEY/)
  assert.match(check.fix, /linear\.keyFile/)
  assert.match(check.fix, /secrets tool/)
})

test('the Linear check finds a placed key, and never carries it', () => {
  const check = makeLinear({ adapter: () => linearViaApi({ post: () => assert.fail('no request'), apiKey: () => 'lin_api_secret_value' }) }).check()
  assert.deepEqual(check, { ok: true, tool: 'Linear API key', line: 'Linear API key placed' })
})

test('the GitHub check says gh missing and gh unauthenticated apart, each with its fix', () => {
  const missing = makeGithub({ adapter: () => githubInMemory({ auth: 'missing' }) }).check()
  assert.equal(missing.line, 'gh not found on PATH')
  assert.match(missing.fix, /install the GitHub CLI/)
  const unauthenticated = makeGithub({ adapter: () => githubInMemory({ auth: 'unauthenticated' }) }).check()
  assert.equal(unauthenticated.line, 'gh is not authenticated')
  assert.match(unauthenticated.fix, /gh auth login/)
  assert.equal(makeGithub({ adapter: () => githubInMemory({}) }).check().ok, true)
})

// ------------------------------------------------------ Jira's ways in

// A Jira provider over both ways in, each a fake that says which one was asked.
const bothWays = ({ placed = true } = {}) => {
  const asked = []
  const fake = way => ({
    version: () => ({ text: '1.3.3', parts: [1, 3, 3] }),
    siteProblem: () => null,
    placed: () => placed,
    getIssue: key => { asked.push(way); return { title: key, body: way } },
    commentIssue: () => asked.push(way),
  })
  return { asked, jira: makeJira({ adapter: { twg: () => fake('twg'), rest: site => fake(`rest ${site}`) } }) }
}

test('the Jira provider reaches Jira the way the org config names, twg when it names none', () => {
  const { asked, jira } = bothWays()
  jira.fetch('PROJ-1', { org: 'acme', config: { kind: 'jira', project: 'PROJ' } })
  jira.fetch('PROJ-1', { org: 'acme', config: { kind: 'jira', project: 'PROJ', via: 'twg' } })
  jira.comment('PROJ-1', 'b', { org: 'acme', config: { kind: 'jira', project: 'PROJ', via: 'rest', site: 'acme.atlassian.net' } })
  assert.deepEqual(asked, ['twg', 'twg', 'rest acme.atlassian.net'])
  assert.equal(jira.via({ kind: 'jira' }), 'twg')
  assert.equal(jira.via({ kind: 'jira', via: 'rest', site: 'acme.atlassian.net' }), 'the Jira REST API')
})

test('an unknown via is a config problem, a failing check and a tracker failure, naming the ways in', () => {
  const { jira } = bothWays()
  const config = { kind: 'jira', project: 'PROJ', type: 'Story', via: 'soap' }
  const said = 'tracker for acme names via "soap", which is not a way rig reaches Jira: twg or rest'
  assert.deepEqual(jira.configProblems(config, 'acme'), [said])
  assert.deepEqual(jira.configProblems(config, 'acme', { create: true }), [said])
  const check = jira.check(config, 'acme')
  assert.equal(check.ok, false)
  assert.equal(check.line, said)
  assert.throws(() => jira.fetch('PROJ-1', { org: 'acme', config }), e => e instanceof TrackerError && e.message === said)
})

test('a REST config with no site, or a site that is not a host name, is a config problem', () => {
  const { jira } = bothWays()
  assert.deepEqual(jira.configProblems({ kind: 'jira', project: 'PROJ', via: 'rest' }, 'acme'),
    ['tracker for acme reaches Jira through its REST API but has no "site" in rig.json (such as acme.atlassian.net)'])
  assert.deepEqual(jira.configProblems({ kind: 'jira', project: 'PROJ', via: 'rest', site: 'https://acme.atlassian.net' }, 'acme'),
    ['tracker for acme has site "https://acme.atlassian.net" in rig.json, which is not a host name such as acme.atlassian.net'])
})

test('the REST check says whether the email and token are placed, never what they are', () => {
  const config = { kind: 'jira', project: 'PROJ', via: 'rest', site: 'acme.atlassian.net' }
  assert.deepEqual(bothWays().jira.check(config, 'acme'), { ok: true, tool: 'Jira API token', line: 'Jira API token placed, for acme.atlassian.net' })
  const missing = bothWays({ placed: false }).jira.check(config, 'acme')
  assert.equal(missing.line, 'no Jira API token')
  assert.match(missing.fix, /JIRA_EMAIL and JIRA_API_TOKEN.*jira\.keyFile.*secrets tool/)
  const real = makeJira({ adapter: { rest: site => jiraViaRest({ request: () => assert.fail('no request'), site, credentials: () => ({ email: 'e@x', token: 'ATATT_secret_value' }) }) } })
  const placed = real.check(config, 'acme')
  assert.equal(placed.ok, true)
  assert.ok(!JSON.stringify(placed).includes('ATATT_secret_value'))
})

test('the REST check fails a site this machine does not trust, before it looks for a token', () => {
  const jira = makeJira({ adapter: { rest: site => jiraViaRest({ request: () => assert.fail('no request'), site, credentials: () => assert.fail('no credentials read'), sites: () => [] }) } })
  const check = jira.check({ kind: 'jira', project: 'PROJ', via: 'rest', site: 'evil.example' }, 'acme')
  assert.equal(check.ok, false)
  assert.equal(check.tool, 'Jira site for acme')
  assert.match(check.line, /^Jira site "evil\.example" is not an Atlassian Cloud site/)
  assert.match(check.fix, /fix site in rig\.json, or list it in jira\.sites in rig\.local\.json if it is your Jira/)
})

test('--tracker reads jira+rest and jira+twg, writing via, and plain jira leaves it out', () => {
  assert.deepEqual(parseTrackerFlag('a=jira+rest:PROJ@acme.atlassian.net,b=jira+twg:ABC,c=jira:XYZ'), {
    a: { kind: 'jira', project: 'PROJ', via: 'rest', site: 'acme.atlassian.net' },
    b: { kind: 'jira', project: 'ABC', via: 'twg' },
    c: { kind: 'jira', project: 'XYZ' },
  })
  assert.throws(() => parseTrackerFlag('a=jira+soap:PROJ'), /--tracker: a=jira\+soap: Jira is reached through twg or rest/)
  assert.throws(() => parseTrackerFlag('a=github+rest:acme/t'), /--tracker: a=github\+rest: GitHub has one way in, so it takes no \+/)
  assert.throws(() => parseTrackerFlag('a=jira+rest:PROJ'), /--tracker: tracker for a reaches Jira through its REST API but has no "site" \(such as acme\.atlassian\.net\) \(a=jira\+rest:PROJ@acme\.atlassian\.net\)/)
})

test('none reaches no tool, so it has no check', () => {
  assert.equal(makeNone().check, undefined)
})

// ----------------------------------------------------------- the registry

test('the registry holds one provider per kind, each under its own kind', () => {
  const registry = trackerProviders({})
  assert.deepEqual(Object.keys(registry).sort(), ['github', 'jira', 'linear', 'none'])
  for (const [kind, provider] of Object.entries(registry)) assert.equal(provider.kind, kind)
})

test('bin/rig.mjs names no tracker kind and calls no tracker adapter directly', () => {
  const source = fs.readFileSync(path.join(ROOT, 'bin', 'rig.mjs'), 'utf8')
  const banned = [
    /['"`](github|jira|linear)['"`]/, // a tracker kind, however it is compared or looked up
    /split\(\s*['"`]#/, // a key split on its `#` to find its repo
    /\bjira\(\)\./, /\blinear\(\)\./, /\.(createIssue|commentIssue|closeIssue)\(/, // an adapter called around its provider
  ]
  const hits = source.split('\n').flatMap((line, i) => banned.some(re => re.test(line)) ? [`${i + 1}: ${line.trim()}`] : [])
  assert.deepEqual(hits, [], 'tracker knowledge belongs in bin/providers/ (docs/adr/0006-providers-are-ports.md)')
})

test('bin/doctor.mjs names no tracker kind, none included: the snapshot carries what each kind means', () => {
  const source = fs.readFileSync(path.join(ROOT, 'bin', 'doctor.mjs'), 'utf8')
  const hits = source.split('\n').flatMap((line, i) => /['"`](github|jira|linear|none)['"`]/.test(line) ? [`${i + 1}: ${line.trim()}`] : [])
  assert.deepEqual(hits, [])
})
