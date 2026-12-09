// Jira through its REST API (bin/jira-rest.mjs), over a canned Jira Cloud site whose answers are
// the shapes Atlassian documents (test/jira-site.mjs), not captured live ones. Then the
// credentials, and the transport, whose token must never reach a command line or a message.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { jiraViaRest, jiraCredentials, isJiraSite } from '../bin/jira-rest.mjs'
import { JiraError } from '../bin/jira.mjs'
import { requestViaNode } from '../bin/http.mjs'
import { markdownToAdf } from '../bin/markdown-adf.mjs'
import { resolveJiraFields } from '../bin/providers/jira.mjs'
import { cannedJiraSite } from './jira-site.mjs'

const TOKEN = 'ATATT_not_a_real_token_9f3c'
const creds = () => ({ email: 'dev@acme.example', token: TOKEN })
const rest = (world, { request } = {}) => {
  const site = cannedJiraSite(world)
  return { ...site, jira: jiraViaRest({ request: request || site.request, site: 'acme.atlassian.net', credentials: creds }) }
}

test('jiraViaRest: getIssue reads the summary and flattens the ADF description', () => {
  const { jira, issues, calls } = rest()
  issues['PROJ-1'] = { title: 'A bug', body: markdownToAdf('Steps:\n\n- open it\n- see it break') }
  assert.deepEqual(jira.getIssue('PROJ-1'), { title: 'A bug', body: 'Steps:\n\n- open it\n- see it break' })
  assert.equal(calls[0].path, '/rest/api/3/issue/PROJ-1')
  assert.equal(calls[0].query, '?fields=summary,description')
  assert.deepEqual(calls[0].auth, { user: 'dev@acme.example', secret: TOKEN })
})

test('jiraViaRest: createIssue sends the fields Jira takes, the description as ADF, me as an account id', () => {
  const { jira, issues } = rest({ accountId: 'acct-123' })
  const key = jira.createIssue({
    project: 'PROJ', type: 'Story', summary: 'Make it resumable', description: 'The brief.\n\nOpened by `rig new x --ticket`.',
    assignee: 'me', parent: 'PROJ-9', fields: { components: ['10001'], customfield_10020: 37, priority: 'High', labels: 'rig' },
  })
  assert.equal(key, 'PROJ-1')
  assert.deepEqual(issues['PROJ-1'].fields, {
    project: { key: 'PROJ' },
    issuetype: { name: 'Story' },
    summary: 'Make it resumable',
    description: markdownToAdf('The brief.\n\nOpened by `rig new x --ticket`.'),
    assignee: { accountId: 'acct-123' },
    parent: { key: 'PROJ-9' },
    components: [{ id: '10001' }],
    customfield_10020: 37,
    priority: { name: 'High' },
    labels: ['rig'],
  })
})

test('jiraViaRest: commentIssue posts the body as ADF', () => {
  const { jira, issues } = rest()
  issues['PROJ-1'] = { title: 't', body: null, comments: [] }
  jira.commentIssue('PROJ-1', '`rig close` ran.\n\n- api: https://example.invalid/pull/1')
  assert.deepEqual(issues['PROJ-1'].comments, [markdownToAdf('`rig close` ran.\n\n- api: https://example.invalid/pull/1')])
})

test('jiraViaRest: field metadata carries system fields, so components resolve without the twg fallback', () => {
  const { jira } = rest({
    issueTypes: [{ id: '10001', name: 'Story' }, { id: '10002', name: 'Bug' }],
    fields: {
      10001: [
        { fieldId: 'components', key: 'components', name: 'Components', allowedValues: [{ id: '10100', name: 'Payments' }] },
        { fieldId: 'customfield_10016', key: 'customfield_10016', name: 'Story Points', allowedValues: [] },
        { fieldId: 'customfield_10030', name: 'Team', allowedValues: [{ id: '20001', value: 'Core' }] },
      ],
    },
  })
  assert.deepEqual(jira.fieldMetadata('PROJ', 'story'), [
    { id: 'components', name: 'Components', allowedValues: [{ id: '10100', name: 'Payments' }] },
    { id: 'customfield_10016', name: 'Story Points', allowedValues: [] },
    { id: 'customfield_10030', name: 'Team', allowedValues: [{ id: '20001', name: 'Core' }] },
  ])
  const t = { org: 'acme', project: 'PROJ', type: 'Story', fields: { components: ['payments'], story_points: 3 } }
  assert.deepEqual(resolveJiraFields(jira, t, [], { systemFallback: false }).fields, { components: ['10100'], customfield_10016: 3 })
  // Spelled as Jira names the field, the value still resolves to the component's id.
  assert.deepEqual(resolveJiraFields(jira, { ...t, fields: {} }, ['Components=payments'], { systemFallback: false }).fields, { components: ['10100'] })
  assert.throws(() => resolveJiraFields(jira, { ...t, fields: { labels: ['x'] } }, [], { systemFallback: false }), /no field named "labels" for PROJ\/Story/)
  assert.throws(() => jira.fieldMetadata('PROJ', 'Epic'), /PROJ has no issue type "Epic" \(it has Story, Bug\)/)
})

test('jiraViaRest: a system field matches its metadata entry by id, as rig.json spells it in either case', () => {
  const { jira } = rest({
    issueTypes: [{ id: '10001', name: 'Story' }],
    fields: { 10001: [{ fieldId: 'fixVersions', key: 'fixVersions', name: 'Fix versions', allowedValues: [{ id: '30001', name: '2025' }] }] },
  })
  for (const key of ['fix_versions', 'fixVersions']) {
    const t = { org: 'acme', project: 'PROJ', type: 'Story', fields: { [key]: ['2025'] } }
    assert.deepEqual(resolveJiraFields(jira, t, [], { systemFallback: false }).fields, { fixVersions: ['2025'] }, key)
  }
})

test('jiraViaRest: a version or a priority is sent by name, even one made of digits, and components by the id rig resolved', () => {
  const { jira, issues } = rest()
  jira.createIssue({
    project: 'PROJ', type: 'Story', summary: 's', description: 'd',
    fields: { components: ['10001'], fixVersions: ['2025'], versions: '2024', priority: '1' },
  })
  const f = issues['PROJ-1'].fields
  assert.deepEqual([f.components, f.fixVersions, f.versions, f.priority], [[{ id: '10001' }], [{ name: '2025' }], [{ name: '2024' }], { name: '1' }])
})

test('jiraViaRest: a --field value that opens a list, an object or a quoted string reaches Jira as that JSON, and any other is the string it is', () => {
  const { jira } = rest({
    issueTypes: [{ id: '10001', name: 'Story' }],
    fields: { 10001: [{ fieldId: 'customfield_10020', name: 'Sprint' }, { fieldId: 'customfield_10040', name: 'Team' }, { fieldId: 'customfield_10050', name: 'Area' }, { fieldId: 'customfield_10060', name: 'Code' }] },
  })
  const t = { org: 'acme', project: 'PROJ', type: 'Story', fields: {} }
  assert.deepEqual(resolveJiraFields(jira, t, ['sprint=42', 'Team=["Core","Edge"]', 'Area={"value":"North"}', 'Code="007"'], { systemFallback: false, jsonValues: true }).fields,
    { customfield_10020: '42', customfield_10040: ['Core', 'Edge'], customfield_10050: { value: 'North' }, customfield_10060: '007' })
})

test('a --field value stays the string it was typed as on both ways in, so fixVersions=1.10 is never 1.1', () => {
  // twg: field metadata with no system fields, as twg's create-metadata answers.
  const twgClient = { fieldMetadata: () => [] }
  const t = { org: 'acme', project: 'PROJ', type: 'Story', fields: {} }
  assert.deepEqual(resolveJiraFields(twgClient, t, ['fixVersions=1.10', 'labels=2025']).fields, { fixVersions: '1.10', labels: '2025' })
  // REST: the create screen carries the system fields, and the body names the version 1.10.
  const { jira, issues } = rest({
    issueTypes: [{ id: '10001', name: 'Story' }],
    fields: { 10001: [{ fieldId: 'fixVersions', key: 'fixVersions', name: 'Fix versions', allowedValues: [] }, { fieldId: 'labels', key: 'labels', name: 'Labels', allowedValues: [] }] },
  })
  const { fields } = resolveJiraFields(jira, t, ['fixVersions=1.10', 'labels=2025'], { systemFallback: false, jsonValues: true })
  assert.deepEqual(fields, { fixVersions: '1.10', labels: '2025' })
  jira.createIssue({ project: 'PROJ', type: 'Story', summary: 'S', description: 'D', fields })
  const sent = Object.values(issues).at(-1).fields
  assert.deepEqual([sent.fixVersions, sent.labels], [[{ name: '1.10' }], ['2025']])
})

test('jiraViaRest: status and transitions are read, and a transition is posted by id', () => {
  const { jira, issues, calls } = rest()
  issues['PROJ-1'] = { title: 't', body: null, comments: [], status: 'To Do' }
  assert.deepEqual(jira.status('PROJ-1'), { name: 'To Do', initial: true })
  const offered = jira.transitions('PROJ-1')
  assert.deepEqual(offered, [{ id: '21', to: 'In Progress' }])
  jira.transition('PROJ-1', offered[0].id)
  assert.equal(issues['PROJ-1'].status, 'In Progress')
  assert.deepEqual(calls.map(c => `${c.method} ${c.path}${c.query}`), [
    'GET /rest/api/3/issue/PROJ-1?fields=status',
    'GET /rest/api/3/issue/PROJ-1/transitions',
    'POST /rest/api/3/issue/PROJ-1/transitions',
  ])
  assert.deepEqual(calls[2].body, { transition: { id: '21' } })
  assert.deepEqual(jira.status('PROJ-1'), { name: 'In Progress', initial: false })
})

test('jiraViaRest: a transition with no to.name is not taken to lead where its own name says', () => {
  const request = () => ({ status: 200, text: JSON.stringify({ transitions: [{ id: '31', name: 'Done' }] }) })
  const jira = jiraViaRest({ request, site: 'acme.atlassian.net', credentials: creds })
  assert.throws(() => jira.transitions('PROJ-1'), /could not read where transition 31 \(Done\) of PROJ-1 leads, from Jira's answer/)
})

test('jiraViaRest: field metadata follows its pages', () => {
  const pages = []
  const request = req => {
    const url = new URL(req.url)
    pages.push(url.pathname + url.search)
    if (url.pathname.endsWith('/issuetypes')) return { status: 200, text: JSON.stringify({ issueTypes: [{ id: '1', name: 'Story' }], startAt: 0, maxResults: 100, total: 1 }) }
    const startAt = Number(url.searchParams.get('startAt'))
    const fields = startAt === 0 ? [{ fieldId: 'a', name: 'A' }, { fieldId: 'b', name: 'B' }] : [{ fieldId: 'c', name: 'C' }]
    return { status: 200, text: JSON.stringify({ fields, startAt, maxResults: 2, total: 3 }) }
  }
  const jira = jiraViaRest({ request, site: 'acme.atlassian.net', credentials: creds })
  assert.deepEqual(jira.fieldMetadata('PROJ', 'Story').map(f => f.id), ['a', 'b', 'c'])
  assert.equal(pages.length, 3)
})

test('jiraViaRest: components, and the active sprint of a board or none', () => {
  const { jira } = rest({ components: [{ id: 10100, name: 'Payments' }], sprints: { 42: [{ id: 37, state: 'active' }, { id: 38, state: 'future' }] } })
  assert.deepEqual(jira.projectComponents('PROJ'), [{ id: '10100', name: 'Payments' }])
  assert.equal(jira.activeSprintId(42), 37)
  assert.equal(jira.activeSprintId(7), null)
})

test('jiraViaRest: an error never carries the Basic header value either, base64 of email:token', () => {
  const basic = Buffer.from(`dev@acme.example:${TOKEN}`).toString('base64')
  for (const request of [
    () => ({ status: 400, text: JSON.stringify({ errorMessages: [`bad header Authorization: Basic ${basic}`] }) }),
    () => ({ status: 302, redirect: `https://elsewhere.example.invalid/?auth=${basic}` }),
    () => ({ error: `socket hang up sending Basic ${basic}` }),
  ]) {
    assert.throws(() => rest({}, { request }).jira.getIssue('PROJ-1'), e => {
      assert.ok(!e.message.includes(basic), e.message)
      assert.match(e.message, /<the API token>/)
      return true
    })
  }
})

test('jiraViaRest: an error says the HTTP status and what Jira said, never the token', () => {
  const { jira } = rest()
  assert.throws(() => jira.getIssue('PROJ-404'), e => {
    assert.ok(e instanceof JiraError)
    assert.equal(e.message, 'Jira at acme.atlassian.net answered HTTP 404 to GET /rest/api/3/issue/PROJ-404: Issue does not exist or you do not have permission to see it.')
    return true
  })
  const echo = () => ({ status: 400, text: JSON.stringify({ errorMessages: [`bad header Basic ${TOKEN}`], errors: { summary: 'required' } }) })
  assert.throws(() => rest({}, { request: echo }).jira.getIssue('PROJ-1'), e => {
    assert.ok(!e.message.includes(TOKEN), e.message)
    assert.match(e.message, /bad header Basic <the API token>; summary: required/)
    return true
  })
  const refused = () => ({ status: 401, text: '' })
  assert.throws(() => rest({}, { request: refused }).jira.getIssue('PROJ-1'), /refused the email and API token \(HTTP 401\)/)
  const unreachable = () => ({ error: `getaddrinfo ENOTFOUND ${TOKEN}` })
  assert.throws(() => rest({}, { request: unreachable }).jira.getIssue('PROJ-1'), e => !e.message.includes(TOKEN) && /could not reach Jira at acme\.atlassian\.net/.test(e.message))
})

test('jiraViaRest: an error body not in the shape Jira documents is still a JiraError, saying what it can', () => {
  const odd = body => () => ({ status: 400, text: JSON.stringify(body) })
  const says = body => {
    try { rest({}, { request: odd(body) }).jira.getIssue('PROJ-1') } catch (e) {
      assert.ok(e instanceof JiraError, `${e.constructor.name}: ${e.message}`)
      return e.message.replace(/^.*?PROJ-1: /, '')
    }
    assert.fail('no error')
  }
  assert.equal(says({ errorMessages: { summary: 'required' } }), JSON.stringify({ errorMessages: { summary: 'required' } }))
  assert.equal(says({ errorMessages: 'one message' }), 'one message')
  assert.equal(says({ errorMessages: [], errors: 'flat' }), JSON.stringify({ errorMessages: [], errors: 'flat' }))
})

test('jiraViaRest: a 401 names where the token it sent came from', () => {
  const refused = () => ({ status: 401, text: '' })
  const from = where => jiraViaRest({ request: refused, site: 'acme.atlassian.net', credentials: () => ({ ...creds(), from: where }) })
  assert.throws(() => from('JIRA_API_TOKEN in the environment').getIssue('PROJ-1'),
    /refused the email and API token \(HTTP 401\): make a new token and put it in JIRA_API_TOKEN in the environment/)
  assert.throws(() => from('/home/dev/.secrets.env, which jira.keyFile names').getIssue('PROJ-1'),
    /make a new token and put it in \/home\/dev\/\.secrets\.env, which jira\.keyFile names/)
})

test('jiraViaRest: a redirect is refused, naming where it pointed, and a create it answers made nothing', () => {
  const moved = () => ({ status: 302, redirect: 'https://elsewhere.example/login' })
  const jira = rest({}, { request: moved }).jira
  assert.throws(() => jira.getIssue('PROJ-1'),
    /^Error: Jira at acme\.atlassian\.net redirected GET \/rest\/api\/3\/issue\/PROJ-1 to https:\/\/elsewhere\.example\/login: rig follows no redirect, so check site in rig\.json$/)
  assert.throws(() => jira.createIssue({ project: 'PROJ', type: 'Story', summary: 's', description: 'd' }), e => !/may have been created/.test(e.message))
})

test('jiraViaRest: a create whose answer is lost or unreadable says the ticket may exist', () => {
  const input = { project: 'PROJ', type: 'Story', summary: 'Resumable', description: 'b' }
  for (const answer of [{ error: 'socket hang up' }, { status: 502, text: '<html>' }, { status: 201, text: 'not json' }]) {
    assert.throws(() => rest({}, { request: () => answer }).jira.createIssue(input),
      /may have been created\. Search PROJ for "Resumable" before retrying, then record it on this work with `rig ticket <KEY> --work <id>`/)
  }
})

test('jiraViaRest: no credentials is said as where they go, before any request', () => {
  const jira = jiraViaRest({ request: () => assert.fail('no request'), site: 'acme.atlassian.net', credentials: () => null })
  assert.equal(jira.placed(), false)
  assert.throws(() => jira.getIssue('PROJ-1'), /no Jira API token: set JIRA_EMAIL and JIRA_API_TOKEN, or name a dotenv file holding both in rig\.local\.json's jira\.keyFile/)
})

test('jiraCredentials: the environment wins, the key file fills what it lacks, a placeholder is none', () => {
  const file = text => ({ keyFile: 'f', readFile: () => text })
  const fromFile = 'f, which jira.keyFile names'
  assert.deepEqual(jiraCredentials({ env: { JIRA_EMAIL: 'e@x', JIRA_API_TOKEN: 't' }, keyFile: 'f', readFile: () => assert.fail('not read') }), { email: 'e@x', token: 't', from: 'JIRA_API_TOKEN in the environment' })
  assert.deepEqual(jiraCredentials({ env: {}, ...file('JIRA_EMAIL=e@x\nexport JIRA_API_TOKEN="t f"\n') }), { email: 'e@x', token: 't f', from: fromFile })
  assert.deepEqual(jiraCredentials({ env: { JIRA_EMAIL: 'env@x' }, ...file('JIRA_API_TOKEN=t\n') }), { email: 'env@x', token: 't', from: fromFile })
  assert.equal(jiraCredentials({ env: {}, ...file('JIRA_EMAIL=e@x\nJIRA_API_TOKEN=CHANGE_ME\n') }), null)
  assert.equal(jiraCredentials({ env: {} }), null)
  assert.deepEqual(jiraCredentials({ env: { JIRA_EMAIL: 'e@x', JIRA_API_TOKEN: 'CHANGE_ME' }, ...file('JIRA_API_TOKEN=t\n') }), { email: 'e@x', token: 't', from: fromFile })
  assert.equal(jiraCredentials({ env: { JIRA_EMAIL: 'CHANGE_ME', JIRA_API_TOKEN: 't' } }), null)
  const missing = () => { throw Object.assign(new Error('nope'), { code: 'ENOENT' }) }
  assert.throws(() => jiraCredentials({ env: {}, keyFile: '/a/.secrets.env', readFile: missing }), /jira\.keyFile names \/a\/\.secrets\.env, which does not exist/)
})

test('jiraViaRest: a site that is not Atlassian Cloud gets no credentials, unless this machine lists it in jira.sites', () => {
  for (const site of ['evil.example', 'acme.atlassian.net.evil.example', '169.254.169.254', 'acme.xn--atlassan-9za.net', 'atlassian.net', 'acme.atlassian.network']) {
    const jira = jiraViaRest({ request: () => assert.fail(`no request to ${site}`), site, credentials: () => assert.fail('no credentials read'), sites: () => [] })
    assert.equal(jira.siteProblem(), `Jira site "${site}" is not an Atlassian Cloud site (<name>.atlassian.net or <name>.jira.com), so rig will not send this machine's Jira token there: if it is your Jira, list "${site}" in jira.sites in rig.local.json`)
    assert.throws(() => jira.getIssue('PROJ-1'), e => e instanceof JiraError && e.message === jira.siteProblem(), site)
  }
  for (const site of ['acme.atlassian.net', 'ACME.Atlassian.net', 'acme-eu.jira.com']) {
    assert.equal(jiraViaRest({ request: () => ({}), site, credentials: creds }).siteProblem(), null, site)
  }
  const seen = []
  const custom = jiraViaRest({ request: req => { seen.push(req.url); return { status: 200, text: '{"fields":{"summary":"s"}}' } }, site: 'jira.example.com', credentials: creds, sites: () => ['Jira.Example.com'] })
  assert.equal(custom.siteProblem(), null)
  assert.equal(custom.getIssue('PROJ-1').title, 's')
  assert.equal(seen[0], 'https://jira.example.com/rest/api/3/issue/PROJ-1?fields=summary,description')
})

test('isJiraSite: a host name, without a scheme or a path', () => {
  assert.equal(isJiraSite('acme.atlassian.net'), true)
  for (const bad of ['https://acme.atlassian.net', 'acme.atlassian.net/jira', 'acme', '', undefined, 'a b.net']) assert.equal(isJiraSite(bad), false, String(bad))
})

test('requestViaNode: the email and token go in the child\'s environment, never its arguments', () => {
  const seen = []
  const exec = (args, opts) => { seen.push({ args, opts }); return { status: 0, stdout: JSON.stringify({ status: 200, text: '{}' }), stderr: '' } }
  requestViaNode(exec)({ method: 'GET', url: 'https://acme.atlassian.net/rest/api/3/myself' }, { user: 'dev@acme.example', secret: TOKEN })
  assert.ok(!seen[0].args.join(' ').includes(TOKEN))
  assert.ok(!seen[0].opts.input.includes(TOKEN))
  assert.deepEqual(seen[0].opts.env, { RIG_HTTP_SCHEME: 'basic', RIG_HTTP_USER: 'dev@acme.example', RIG_HTTP_SECRET: TOKEN })
})

// The real child against a real server that redirects: the child answers the redirect and never
// follows it, so the credentials go nowhere but the URL rig named.
test('requestViaNode: the child follows no redirect, and answers where it pointed', async () => {
  const server = spawn(process.execPath, ['-e', `
    let hits = 0
    require('http').createServer((req, res) => {
      req.resume()
      if (req.url === '/hits') return res.end(String(hits))
      hits++
      if (req.url === '/moved') { res.statusCode = 302; res.setHeader('location', '/elsewhere'); return res.end() }
      res.end('followed with ' + req.headers.authorization)
    }).listen(0, '127.0.0.1', function () { console.log(this.address().port) })
  `])
  const port = await new Promise((resolve, reject) => {
    server.stdout.once('data', d => resolve(Number(String(d).trim())))
    server.once('error', reject)
  })
  try {
    const exec = (args, opts) => spawnSync(process.execPath, args, { encoding: 'utf8', ...opts, env: { ...process.env, ...opts.env } })
    const request = requestViaNode(exec)
    for (const method of ['GET', 'POST']) {
      const r = request({ method, url: `http://127.0.0.1:${port}/moved`, ...(method === 'POST' ? { body: { a: 1 } } : {}) }, { user: 'dev@acme.example', secret: TOKEN })
      assert.equal(r.status, 302, method)
      assert.equal(r.redirect, '/elsewhere', method)
    }
    const hits = request({ method: 'GET', url: `http://127.0.0.1:${port}/hits` }, { header: 'x' })
    assert.equal(hits.text, '2', 'the server saw the two requests and nothing followed them')
  } finally {
    server.kill()
  }
})

// The real child against a real server in another process: what arrives is Basic auth built
// from the email and token, and the request as described.
test('requestViaNode: the child sends Basic auth built from the email and token', async () => {
  const server = spawn(process.execPath, ['-e', `
    require('http').createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => { res.end(JSON.stringify({ method: req.method, url: req.url, auth: req.headers.authorization, body })); process.exit(0) })
    }).listen(0, '127.0.0.1', function () { console.log(this.address().port) })
  `])
  const port = await new Promise((resolve, reject) => {
    server.stdout.once('data', d => resolve(Number(String(d).trim())))
    server.once('error', reject)
  })
  try {
    const exec = (args, opts) => spawnSync(process.execPath, args, { encoding: 'utf8', ...opts, env: { ...process.env, ...opts.env } })
    const r = requestViaNode(exec)({ method: 'POST', url: `http://127.0.0.1:${port}/rest/api/3/issue`, body: { a: 1 } }, { user: 'dev@acme.example', secret: TOKEN })
    const echoed = JSON.parse(r.text)
    assert.equal(r.status, 200)
    assert.equal(echoed.auth, `Basic ${Buffer.from(`dev@acme.example:${TOKEN}`).toString('base64')}`)
    assert.deepEqual({ method: echoed.method, url: echoed.url, body: JSON.parse(echoed.body) }, { method: 'POST', url: '/rest/api/3/issue', body: { a: 1 } })
  } finally {
    server.kill()
  }
})
