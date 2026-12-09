// Jira through its own REST API: Jira Cloud's REST API v3, and the Agile API 1.0 for sprints.
// One of the two ways rig reaches Jira (`tracker.<org>.via: "rest"`), beside twg (bin/jira.mjs),
// with the same interface, so the Jira provider takes either.
//
// The site is the org's (`tracker.<org>.site` in rig.json, such as `acme.atlassian.net`, https
// implied). The credentials are the machine's: `JIRA_EMAIL` and `JIRA_API_TOKEN` from the run's
// environment, else the dotenv file `rig.local.json`'s `jira.keyFile` names. A request is made by
// a node child (bin/http.mjs), which gets the email and token in its environment and builds the
// Basic auth header itself: the token is never on a command line, in this process's headers, or
// in anything rig prints.
//
// The answers parsed here follow the shapes Atlassian documents for these endpoints; they have
// not yet been checked against a live site (DESIGN.md decision 241).
//
// The interface (bin/jira.mjs's, bar `version()`):
//   siteProblem()                                why this machine will not send its token to the
//                                                site, or null; every call below refuses with it
//   placed()                                   are an email and a token placed? asks Jira
//                                                nothing; throws JiraError only for a key file
//                                                named and unreadable
//   getIssue(key)                                { title, body }
//   createIssue({ project, type, summary, description, assignee, parent, fields })   the new key
//   commentIssue(key, body)
//   fieldMetadata(project, type)                 [{ id, name, allowedValues }], system fields too
//   projectComponents(project)                   [{ id, name }]
//   activeSprintId(boardId)                      the board's active sprint id, or null
//   status(key)                                  { name, initial } of the status the ticket is
//                                                in, `initial` for Jira's "new" category
//   transitions(key)                             [{ id, to }] the transitions Jira offers from there
//   transition(key, id)                          takes one of them
// Descriptions and comments are given as markdown, as to twg, and sent as ADF
// (bin/markdown-adf.mjs). Every call but placed() throws JiraError when there are no credentials
// or the call fails.
import { JiraError, twgInMemory } from './jira.mjs'
import { dotenvValue, placed } from './http.mjs'
import { markdownToAdf, adfToText, tidyText } from './markdown-adf.mjs'

const fail = msg => { throw new JiraError(msg) }
const firstLine = s => (s || '').trim().split('\n')[0]

// A site as rig.json names it: a host name, no scheme and no path.
export const isJiraSite = s => typeof s === 'string' && /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(s)

// An Atlassian Cloud site: one name under atlassian.net or jira.com, which Atlassian holds.
const isAtlassianSite = s => /^[a-z0-9]([a-z0-9-]*[a-z0-9])?\.(atlassian\.net|jira\.com)$/i.test(s)

// Why this machine will not send its token to `site`, or null. The site is in rig.json, which
// anyone who can push the data root may change, while the token is each machine's: so a site
// outside Atlassian Cloud gets the token only when the machine half lists it (`jira.sites` in
// rig.local.json), never because rig.json says so.
export function siteProblem (site, sites = []) {
  const listed = (Array.isArray(sites) ? sites : []).some(s => String(s).toLowerCase() === String(site).toLowerCase())
  if (isAtlassianSite(site) || listed) return null
  return `Jira site "${site}" is not an Atlassian Cloud site (<name>.atlassian.net or <name>.jira.com), so rig will not send this machine's Jira token there: ` +
    `if it is your Jira, list "${site}" in jira.sites in rig.local.json`
}

const NO_CREDENTIALS = 'no Jira API token: set JIRA_EMAIL and JIRA_API_TOKEN, or name a dotenv file holding both in rig.local.json\'s jira.keyFile'

// The email and token, from the run's environment or else the dotenv file the machine half names,
// each separately: an email in the environment and the token in the file is a working pair.
// Null when either is missing or still the CHANGE_ME placeholder; a file named that cannot be
// read is a mistake in the machine file, and said as one.
export function jiraCredentials ({ env = {}, keyFile, readFile } = {}) {
  let email = placed(env.JIRA_EMAIL)
  let token = placed(env.JIRA_API_TOKEN)
  // Where the token came from, for a refusal to say where a new one goes.
  const from = token ? 'JIRA_API_TOKEN in the environment' : `${keyFile}, which jira.keyFile names`
  if ((!email || !token) && keyFile) {
    let text
    try { text = readFile(keyFile) } catch (e) {
      if (e.code === 'ENOENT') fail(`rig.local.json's jira.keyFile names ${keyFile}, which does not exist`)
      fail(`could not read ${keyFile}, which jira.keyFile names (${e.code || e.message})`)
    }
    email ||= dotenvValue(text, 'JIRA_EMAIL') || ''
    token ||= dotenvValue(text, 'JIRA_API_TOKEN') || ''
  }
  return email && token ? { email, token, from } : null
}

// What Jira said was wrong: `errorMessages` and the per-field `errors`. A body in another shape
// is said as the text it was, so a proxy's or an older server's answer still fails as a JiraError.
function jiraSays (body, text) {
  const messages = body?.errorMessages
  const errors = body?.errors
  const said = [
    ...(Array.isArray(messages) ? messages : typeof messages === 'string' ? [messages] : []),
    ...(errors && typeof errors === 'object' && !Array.isArray(errors) ? Object.entries(errors).map(([k, v]) => `${k}: ${v}`) : []),
  ]
  return said.length ? said.join('; ') : firstLine(text) || 'no message'
}

// A value rig resolved for a system field, in the object shape Jira's create takes. Components
// arrive as the ids rig resolved them to; a version or a priority is a name, even one made of
// digits ("2025"). An object passes as it is. Custom fields pass as they are: a sprint id and a
// number of story points are already what Jira takes.
function systemValue (id, value) {
  const ref = as => v => (typeof v === 'object' && v !== null ? v : { [as]: String(v) })
  const many = as => (Array.isArray(value) ? value : [value]).map(ref(as))
  if (id === 'components') return many('id')
  if (id === 'versions' || id === 'fixVersions') return many('name')
  if (id === 'priority') return ref('name')(value)
  if (id === 'labels') return Array.isArray(value) ? value : [value]
  return value
}

// `request` makes one request (bin/http.mjs's `requestViaNode`); `credentials` is asked at each
// call, so a run that never speaks to Jira never reads them. `sites` answers the machine half's
// `jira.sites`, the hosts outside Atlassian Cloud this machine trusts with its token.
export function jiraViaRest ({ request, site, credentials, sites = () => [] }) {
  const untrusted = () => siteProblem(site, sites())
  // `onLost` is said instead of the failure when the request may have taken effect without rig
  // hearing so: a transport failure, or a server error after the request was sent.
  const call = (method, path, body, { onLost } = {}) => {
    const distrust = untrusted()
    if (distrust) fail(distrust)
    const creds = credentials()
    if (!creds) fail(NO_CREDENTIALS)
    // The token, and the Basic header value it travels in (base64 of email:token, as bin/http.mjs
    // encodes it), which a server or proxy echoing the request would say instead.
    const basic = Buffer.from(`${creds.email}:${creds.token}`).toString('base64')
    const scrub = s => String(s).split(basic).join('<the API token>').split(creds.token).join('<the API token>')
    const r = request({ method, url: `https://${site}${path}`, body }, { user: creds.email, secret: creds.token })
    if (r.error) {
      if (onLost) onLost()
      fail(`could not reach Jira at ${site} (${scrub(r.error)})`)
    }
    // Not followed (bin/http.mjs), and nothing was done: a site that redirects is the wrong site.
    if (r.redirect !== undefined) fail(scrub(`Jira at ${site} redirected ${method} ${path.split('?')[0]} to ${r.redirect}: rig follows no redirect, so check site in rig.json`))
    let answer = null
    try { answer = r.text ? JSON.parse(r.text) : null } catch {}
    if (r.status === 401) fail(`Jira at ${site} refused the email and API token (HTTP 401): make a new token and put it in ${creds.from || 'JIRA_API_TOKEN or the file jira.keyFile names'}`)
    if (r.status >= 500 && onLost) onLost()
    if (r.status >= 400) fail(scrub(`Jira at ${site} answered HTTP ${r.status} to ${method} ${path.split('?')[0]}: ${jiraSays(answer, r.text)}`))
    return answer
  }
  const get = path => call('GET', path)
  const enc = encodeURIComponent

  // Every page of a paginated create-metadata answer, whose items are under `field`.
  const pages = (path, field) => {
    const all = []
    for (let startAt = 0; ;) {
      const page = get(`${path}?startAt=${startAt}&maxResults=100`)
      const items = page?.[field] || page?.values
      if (!Array.isArray(items)) fail(`could not read ${field} from Jira's answer to GET ${path}`)
      all.push(...items)
      startAt += items.length
      if (!items.length || page.isLast || startAt >= (page.total ?? startAt)) return all
    }
  }

  return {
    siteProblem: untrusted,
    placed: () => !!credentials(),
    getIssue (key) {
      const issue = get(`/rest/api/3/issue/${enc(key)}?fields=summary,description`)
      const fields = issue?.fields || fail(`could not read summary/description from Jira's answer for ${key}`)
      return { title: tidyText(adfToText(fields.summary)), body: tidyText(adfToText(fields.description)) }
    },
    createIssue ({ project, type, summary, description, assignee, parent, fields = {} }) {
      const f = { project: { key: project }, issuetype: { name: type }, summary, description: markdownToAdf(description) }
      if (assignee) f.assignee = { accountId: assignee === 'me' ? (get('/rest/api/3/myself')?.accountId || fail('Jira did not answer whose account this token is')) : assignee }
      if (parent) f.parent = { key: parent }
      for (const [id, value] of Object.entries(fields)) f[id] = systemValue(id, value)
      // Once the create is sent, an answer rig cannot read leaves the ticket possibly made, and a
      // retry makes a duplicate (DESIGN.md decision 150).
      const mayExist = () => fail(`Jira did not answer the new ticket's key, so it may have been created. Search ${project} for "${summary}" before retrying, ` +
        'then record it on this work with `rig ticket <KEY> --work <id>`.')
      const created = call('POST', '/rest/api/3/issue', { fields: f }, { onLost: mayExist })
      return created?.key || mayExist()
    },
    commentIssue (key, body) {
      call('POST', `/rest/api/3/issue/${enc(key)}/comment`, { body: markdownToAdf(body) })
    },
    // The project's issue type by name, then its create screen's fields. Unlike twg's
    // create-metadata, this answer carries system fields (components, priority, …) with their
    // allowed values, so nothing about them is assumed.
    fieldMetadata (project, type) {
      const types = pages(`/rest/api/3/issue/createmeta/${enc(project)}/issuetypes`, 'issueTypes')
      const it = types.find(t => t.name?.toLowerCase() === type.toLowerCase()) ||
        fail(`${project} has no issue type "${type}" (it has ${types.map(t => t.name).join(', ') || 'none'})`)
      return pages(`/rest/api/3/issue/createmeta/${enc(project)}/issuetypes/${enc(it.id)}`, 'fields').map(f => ({
        id: f.fieldId || f.key,
        name: f.name,
        allowedValues: (f.allowedValues || []).map(v => ({ id: String(v.id), name: v.name ?? v.value })),
      }))
    },
    projectComponents (project) {
      const items = get(`/rest/api/3/project/${enc(project)}/components`)
      if (!Array.isArray(items)) fail(`could not read components from Jira's answer for ${project}`)
      return items.map(c => ({ id: String(c.id), name: c.name }))
    },
    activeSprintId (boardId) {
      const page = get(`/rest/agile/1.0/board/${enc(String(boardId))}/sprint?state=active`)
      if (!Array.isArray(page?.values)) fail(`could not read the sprints of board ${boardId} from Jira's answer`)
      return page.values.find(s => s.state === 'active')?.id ?? null
    },
    status (key) {
      const status = get(`/rest/api/3/issue/${enc(key)}?fields=status`)?.fields?.status
      if (typeof status?.name !== 'string') fail(`could not read ${key}'s status from Jira's answer`)
      return { name: status.name, initial: status.statusCategory?.key === 'new' }
    },
    // A transition's own name is not where it leads, so one without `to.name` is not guessed at.
    transitions (key) {
      const list = get(`/rest/api/3/issue/${enc(key)}/transitions`)?.transitions
      if (!Array.isArray(list)) fail(`could not read ${key}'s transitions from Jira's answer`)
      return list.map(t => typeof t.to?.name === 'string' ? { id: String(t.id), to: t.to.name }
        : fail(`could not read where transition ${t.id} (${t.name}) of ${key} leads, from Jira's answer`))
    },
    transition (key, id) {
      call('POST', `/rest/api/3/issue/${enc(key)}/transitions`, { transition: { id: String(id) } })
    },
  }
}

// Canned Jira reached over REST at `site`, for tests: the in-memory Jira bin/jira.mjs keeps, with
// `placed()` for the credentials (`state.credentials === false` is none) instead of twg's
// version, and the real adapter's refusal of a site this machine does not trust. One store
// serves every site; each call is logged in `state.calls` as `<site> <call> [<key>]`, so a test
// sees which site a ticket was reached at.
export function jiraRestInMemory (state, { site = 'acme.atlassian.net', sites = () => [] } = {}) {
  const placed = () => state.credentials !== false
  const untrusted = () => siteProblem(site, sites())
  const guard = (name, fn) => (...args) => {
    const distrust = untrusted()
    if (distrust) fail(distrust)
    if (!placed()) fail(`${NO_CREDENTIALS} (in-memory Jira REST)`)
    ;(state.calls ??= []).push([site, name, ...(typeof args[0] === 'string' ? [args[0]] : [])].join(' '))
    return fn(...args)
  }
  const jira = { ...twgInMemory(state) }
  delete jira.version
  return { siteProblem: untrusted, placed, ...Object.fromEntries(Object.entries(jira).map(([k, fn]) => [k, guard(k, fn)])) }
}
