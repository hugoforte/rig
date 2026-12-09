// A canned Jira Cloud site, for the REST adapter's tests: a `request(req, auth)` of bin/http.mjs's
// shape that keeps issues and answers each endpoint bin/jira-rest.mjs calls in the shape
// Atlassian documents for REST API v3 and Agile 1.0. These are documented shapes, not answers
// captured from a live site (DESIGN.md decision 241 says a live check is pending).
//
// `world` seeds it: { issueTypes: [{ id, name }], fields: { typeId: [createmeta field] },
// components: [{ id, name }], sprints: { boardId: [{ id, state }] }, accountId, workflow }.
// Every request is recorded in `calls` as { method, path, body, auth }. An issue's `status` is
// the name of its status, "To Do" when unset.
import { FAKE_WORKFLOW, FAKE_INITIAL } from '../bin/jira.mjs'

const json = (status, body) => ({ status, text: body === undefined ? '' : JSON.stringify(body) })
const notFound = () => json(404, { errorMessages: ['Issue does not exist or you do not have permission to see it.'], errors: {} })

export function cannedJiraSite (world = {}) {
  const issues = {}
  const calls = []
  const request = (req, auth) => {
    const url = new URL(req.url)
    const path = decodeURIComponent(url.pathname)
    calls.push({ method: req.method, path, query: url.search, body: req.body, auth })
    let m
    if (req.method === 'GET' && path === '/rest/api/3/myself') return json(200, { accountId: world.accountId || 'acct-dev-1', displayName: 'Dev' })
    if (req.method === 'POST' && path === '/rest/api/3/issue') {
      const f = req.body.fields
      if (!f?.project?.key || !f.issuetype?.name || !f.summary) return json(400, { errorMessages: [], errors: { summary: 'You must specify a summary of the issue.' } })
      const key = `${f.project.key}-${Object.keys(issues).length + 1}`
      issues[key] = { title: f.summary, body: f.description, fields: f, comments: [] }
      return json(201, { id: '10000', key, self: `${url.origin}/rest/api/3/issue/10000` })
    }
    if ((m = /^\/rest\/api\/3\/issue\/([^/]+)\/comment$/.exec(path)) && req.method === 'POST') {
      if (!issues[m[1]]) return notFound()
      issues[m[1]].comments.push(req.body.body)
      return json(201, { id: '10010', body: req.body.body })
    }
    if ((m = /^\/rest\/api\/3\/issue\/([^/]+)$/.exec(path)) && req.method === 'GET') {
      const found = issues[m[1]]
      if (!found) return notFound()
      const name = found.status ?? 'To Do'
      const category = FAKE_INITIAL.includes(name) ? { key: 'new', name: 'To Do' } : name === 'Done' ? { key: 'done', name: 'Done' } : { key: 'indeterminate', name: 'In Progress' }
      const status = { self: `${url.origin}/rest/api/3/status/3`, name, id: '3', statusCategory: category }
      return json(200, { id: '10000', key: m[1], fields: { summary: found.title, description: found.body, status } })
    }
    // The transitions offered from a ticket's status, by the workflow `world.workflow` (else
    // bin/jira.mjs's FAKE_WORKFLOW), each { id, name, to: { name } }; a POST takes one by id.
    if ((m = /^\/rest\/api\/3\/issue\/([^/]+)\/transitions$/.exec(path))) {
      const found = issues[m[1]]
      if (!found) return notFound()
      const offered = ((world.workflow ?? FAKE_WORKFLOW)[found.status ?? 'To Do'] || [])
        .map((to, i) => ({ id: String(21 + i * 10), name: `Move to ${to}`, to: { name: to, id: String(10000 + i) }, hasScreen: false }))
      if (req.method === 'GET') return json(200, { expand: 'transitions', transitions: offered })
      const t = offered.find(o => o.id === req.body?.transition?.id)
      if (!t) return json(400, { errorMessages: [`Transition id '${req.body?.transition?.id}' is not valid for this issue.`], errors: {} })
      found.status = t.to.name
      return json(204)
    }
    if ((m = /^\/rest\/api\/3\/issue\/createmeta\/([^/]+)\/issuetypes$/.exec(path))) {
      const types = world.issueTypes || [{ id: '10001', name: 'Story' }]
      return json(200, { issueTypes: types, maxResults: 100, startAt: 0, total: types.length })
    }
    if ((m = /^\/rest\/api\/3\/issue\/createmeta\/([^/]+)\/issuetypes\/([^/]+)$/.exec(path))) {
      const fields = world.fields?.[m[2]] || []
      return json(200, { fields, maxResults: 100, startAt: 0, total: fields.length })
    }
    if ((m = /^\/rest\/api\/3\/project\/([^/]+)\/components$/.exec(path))) return json(200, world.components || [])
    if ((m = /^\/rest\/agile\/1\.0\/board\/([^/]+)\/sprint$/.exec(path))) {
      const values = (world.sprints?.[m[1]] || []).filter(s => s.state === url.searchParams.get('state'))
      return json(200, { maxResults: 50, startAt: 0, isLast: true, values })
    }
    return json(404, { errorMessages: [`unexpected ${req.method} ${path}`], errors: {} })
  }
  return { request, issues, calls }
}
