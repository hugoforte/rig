// Linear, behind one interface, the way bin/jira.mjs is Jira's. rig speaks to Linear's GraphQL
// API directly, with a personal API key; nothing else is installed for it.
//
// The interface:
//   present()                               is there an API key? asks Linear nothing
//   getIssue(key)                           { title, body } of the issue `ABC-123` names
//   createIssue({ team, title, description })   the new issue's key, in the team whose key is `team`
//   commentIssue(key, body)                 a markdown comment on the issue
//   workflow(key)                           { state, type, states: [{ id, name }] }: the state the
//                                           issue is in, its type (backlog, unstarted, started,
//                                           …), and every state of its team
//   setState(key, stateId)                  puts the issue in that state
// Every call but present() throws LinearError when there is no key or the call fails.
//
// rig is synchronous throughout, and `fetch` is not, so a request is posted by a node child
// (`postViaNode`, over bin/http.mjs): the query goes down its stdin and the key in its
// environment, so neither reaches a command line that a process list would show.
import { TrackerError } from './errors.mjs'
import { keyFilePath, dotenvValue, requestViaNode } from './http.mjs'

export class LinearError extends TrackerError {}
const fail = msg => { throw new LinearError(msg) }
const firstLine = s => (s || '').trim().split('\n')[0]

export const LINEAR_API = 'https://api.linear.app/graphql'

const NO_KEY = 'no Linear API key: set LINEAR_API_KEY, or name a file holding it in rig.local.json\'s linear.keyFile'

// The file `linear.keyFile` names, as a path (bin/http.mjs's `keyFilePath`).
export const linearKeyFile = keyFilePath

// The key, from the run's environment or else the dotenv file the machine half names. A file
// still holding a placeholder, or no LINEAR_API_KEY line, is no key; a file named that cannot be
// read is a mistake in the machine file, and said as one.
export function linearApiKey ({ env = {}, keyFile, readFile } = {}) {
  const fromEnv = (env.LINEAR_API_KEY || '').trim()
  if (fromEnv) return fromEnv
  if (!keyFile) return null
  let text
  try { text = readFile(keyFile) } catch (e) {
    if (e.code === 'ENOENT') fail(`rig.local.json's linear.keyFile names ${keyFile}, which does not exist`)
    fail(`could not read ${keyFile}, which linear.keyFile names (${e.code || e.message})`)
  }
  return dotenvValue(text, 'LINEAR_API_KEY')
}

// A `post(payload, key)` over `exec`, which is spawnSync-shaped and runs node. `url` is Linear's
// endpoint; a test names a local server instead. The key is the Authorization header as it is.
export function postViaNode (exec, url = LINEAR_API) {
  const request = requestViaNode(exec)
  return (payload, key) => request({ method: 'POST', url, body: payload }, { header: key })
}

const ISSUE = 'query Issue($id: String!) { issue(id: $id) { id identifier title description } }'
const TEAM = 'query Team($key: String!) { teams(filter: { key: { eq: $key } }) { nodes { id key } } }'
const CREATE = 'mutation Create($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { identifier url } } }'
const COMMENT = 'mutation Comment($input: CommentCreateInput!) { commentCreate(input: $input) { success } }'
const WORKFLOW = 'query Workflow($id: String!) { issue(id: $id) { id state { name type } team { states { nodes { id name } } } } }'
const UPDATE = 'mutation Update($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }'

// `post` answers one request; `apiKey` is asked at each call, so a key added mid-run is used and
// a run that never speaks to Linear never reads one.
export function linearViaApi ({ post, apiKey }) {
  // `onLost` is said instead of the failure when the request may have taken effect without rig
  // hearing so: a timeout, or a server error after the request was sent.
  const request = (query, variables, { onLost } = {}) => {
    const key = apiKey()
    if (!key) fail(NO_KEY)
    // A header value is printable ASCII on one line; fetch's own refusal of one repeats it.
    if (!/^[\x21-\x7e]+$/.test(key)) fail('the Linear API key has a character no HTTP header can carry, such as a line break or a space: store it on one line')
    const r = post({ query, variables }, key)
    if (r.error) {
      if (onLost) onLost()
      fail(`could not reach Linear (${String(r.error).split(key).join('<the API key>')})`)
    }
    // Not followed (bin/http.mjs), and nothing was done.
    if (r.redirect !== undefined) fail(`Linear's API redirected to ${r.redirect}: rig follows no redirect`)
    let body = null
    try { body = JSON.parse(r.text) } catch {}
    const refused = r.status === 401 || r.status === 403 ||
      body?.errors?.some(e => /AUTHENTICATION/i.test(e.extensions?.code || '') || /authentication/i.test(e.extensions?.type || ''))
    if (refused) fail(`Linear refused the API key (HTTP ${r.status}); make a new one and store it where linear.keyFile points`)
    if (r.status >= 500 && onLost) onLost()
    if (!body) fail(`Linear answered HTTP ${r.status} with no JSON: ${firstLine(r.text)}`)
    if (body.errors?.length) fail(`Linear: ${body.errors.map(e => e.message).join('; ')}`)
    if (r.status >= 400 || !body.data) fail(`Linear answered HTTP ${r.status} with no data`)
    return body.data
  }
  const issue = key => request(ISSUE, { id: key }).issue || fail(`${key}: Linear has no such issue`)

  return {
    present: () => !!apiKey(),
    getIssue (key) {
      const { title, description } = issue(key)
      return { title: title || '', body: description || '' }
    },
    createIssue ({ team, title, description }) {
      const teamId = request(TEAM, { key: team }).teams?.nodes?.[0]?.id || fail(`no Linear team has the key ${team}`)
      // Once the create is sent, an answer rig cannot read leaves the issue possibly made, and a
      // retry makes a duplicate (as DESIGN.md decision 150 says for Jira).
      const mayExist = () => fail(`Linear did not answer the new issue's key, so it may have been created. Search team ${team} for "${title}" before retrying, ` +
        'then record it on this work with `rig ticket <KEY> --work <id>`.')
      const created = request(CREATE, { input: { teamId, title, description } }, { onLost: mayExist }).issueCreate
      if (!created?.success || !created.issue?.identifier) mayExist()
      return created.issue.identifier
    },
    commentIssue (key, body) {
      const { id } = issue(key)
      if (!request(COMMENT, { input: { issueId: id, body } }).commentCreate?.success) fail(`Linear did not create the comment on ${key}`)
    },
    workflow (key) {
      const found = request(WORKFLOW, { id: key }).issue || fail(`${key}: Linear has no such issue`)
      const states = found.team?.states?.nodes
      if (typeof found.state?.name !== 'string' || !Array.isArray(states)) fail(`could not read ${key}'s state and its team's states from Linear's answer`)
      return { state: found.state.name, type: found.state.type, states: states.map(s => ({ id: s.id, name: s.name })) }
    },
    setState (key, stateId) {
      const { id } = issue(key)
      if (!request(UPDATE, { id, input: { stateId } }).issueUpdate?.success) fail(`Linear did not move ${key}`)
    },
  }
}

// The workflow states an in-memory Linear team has when a test gives none.
export const FAKE_STATES = ['To Do', 'In Progress', 'In Review', 'Done']
// The type Linear gives each of those, and a Backlog state a test may add; any other is started.
export const FAKE_STATE_TYPES = { Backlog: 'backlog', 'To Do': 'unstarted', 'In Progress': 'started', 'In Review': 'started', Done: 'completed' }

// Canned Linear for tests. `state` is mutated in place: { present, teams: ['ABC'],
// issues: { KEY: { title, body, comments, state } }, states: [name], failTransitions }. An issue
// with no state is in "To Do"; with no `states`, the team has FAKE_STATES.
export function linearInMemory (state) {
  const guard = () => { if (state.present === false) fail(`${NO_KEY} (in-memory Linear)`) }
  const issue = key => state.issues?.[key] || fail(`${key}: no such issue (in-memory Linear)`)
  return {
    present: () => state.present !== false,
    getIssue (key) {
      guard()
      const { title, body } = issue(key)
      return { title, body }
    },
    createIssue ({ team, title, description }) {
      guard()
      if (!(state.teams || []).includes(team)) fail(`no Linear team has the key ${team} (in-memory Linear)`)
      state.issues ??= {}
      const numbers = Object.keys(state.issues).filter(k => k.startsWith(`${team}-`)).map(k => Number(k.slice(team.length + 1)))
      const key = `${team}-${Math.max(0, ...numbers) + 1}`
      state.issues[key] = { title, body: description, comments: [] }
      return key
    },
    commentIssue (key, body) {
      guard()
      issue(key).comments.push(body)
    },
    workflow (key) {
      guard()
      const at = issue(key).state ?? 'To Do'
      return { state: at, type: FAKE_STATE_TYPES[at] ?? 'started', states: (state.states ?? FAKE_STATES).map(name => ({ id: `state ${name}`, name })) }
    },
    setState (key, stateId) {
      guard()
      const name = (state.states ?? FAKE_STATES).find(s => `state ${s}` === stateId)
      if (!name || state.failTransitions) fail(`${key}: no state ${stateId} (in-memory Linear)`)
      issue(key).state = name
    },
  }
}
