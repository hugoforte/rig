// Jira through `twg`, one of the two ways rig reaches Jira (docs/adr/0001-jira-via-twg.md);
// the other is Jira's REST API (bin/jira-rest.mjs), with the same interface, and each org picks
// with `tracker.<org>.via` in rig.json, twg when it names none. Through twg, the site and auth
// come from twg's own config.
//
// Every parser here has been checked against a real twg 1.3.3 answer (apiVersion v2), and
// each has a test of that shape (hugoforte/rig#260). One answer is inferred rather than
// seen: a sprint snapshot of a board with no active sprint. A parser that meets a shape it
// cannot read fails with the raw output rather than guessing.
//
// The interface:
//   version()                                    { text, parts: [major, minor, patch] | null } as
//                                                `twg --version` says it (stdout, else stderr);
//                                                { text: its first stderr line, parts: null,
//                                                failed: true } when it exits non-zero; null when
//                                                twg cannot be spawned. Never throws
//   getIssue(key)                                { title, body }
//   createIssue({ project, type, summary, description, assignee, parent, fields })   the new key
//   commentIssue(key, body)
// Both descriptions and comments are sent as **markdown**: twg's own default is HTML
// (`--description-format`/`--body-format`, `twg --version` 1.1.0), and everything rig
// writes — briefs, PR-link lists, the context-doc line — is markdown.
//   fieldMetadata(project, type)                  [{ id, name }] for `--field` by name
//   projectComponents(project)                    [{ id, name }] the project's components
//   activeSprintId(boardId)                       the board's active sprint id, or null
//   status(key)                                   { name, initial } of the status the ticket
//                                                 is in, `initial` for Jira's "new" category
//   transitions(key)                              [{ id, to }] the transitions Jira offers from
//                                                there, `to` the status each leads to
//   transition(key, id)                           takes one of them
// Every call but version() throws JiraError when twg is missing or the call fails.
import { spawnSync } from 'node:child_process'
import { TrackerError } from './errors.mjs'
import { jsonCliHelpers, cliRunner } from './cli.mjs'
import { adfToText, tidyText } from './markdown-adf.mjs'

export class JiraError extends TrackerError {}
const { fail, parseJson } = jsonCliHelpers(JiraError)

// A field value as `--field id=<value>` carries it, and as `rig new --dry-run` previews it:
// one renderer, so the preview is what twg is sent. twg reads a value as JSON when it
// parses, so a list goes as JSON to arrive as a list — as `components=10001` it would arrive
// as one bare number — and a string goes as it is (DESIGN.md decision 147).
export const fieldValue = value => typeof value === 'string' ? value : JSON.stringify(value)

const spawnTwg = args => spawnSync('twg', args, { encoding: 'utf8' })

// A version as `twg --version` prints it, whatever words surround the number. `parts` is null
// when no number is there to read, and `text` is then the answer's first line.
export function readVersion (answer) {
  const text = String(answer || '').trim()
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(text)
  return m ? { text: m[0], parts: [Number(m[1]), Number(m[2]), Number(m[3] || 0)] } : { text: text.split('\n')[0], parts: null }
}

// Plain JSON on stdout, whoever runs rig. With an agent's variables in the environment
// (CLAUDECODE, AI_AGENT, …) twg 1.3 answers some `-o json` commands, `workitem get` among
// them, with a YAML summary and writes the JSON to a temp file (DESIGN.md decision 149).
const JSON_OUT = ['-o', 'json', '--output-summary', 'none']

// Where a workitem's fields sit in twg's JSON. `jira workitem get` returns `data` as an array
// of workitems carrying their fields directly, in twg 1.3 as in 1.1; the `data.fields`/`fields`
// shapes this module originally guessed at are kept, since nothing has ruled them out. Null
// when no shape has either field — the one case worth failing on, because a workitem with a
// summary and no description is ordinary, not broken (hugoforte/rig#22).
function workitemFields (body) {
  const item = Array.isArray(body.data) ? body.data[0] : body.data
  for (const shape of [item?.fields, item, body.fields]) {
    if (shape && (shape.summary !== undefined || shape.description !== undefined)) return shape
  }
  return null
}

// A description arrives as an ADF node tree; bin/markdown-adf.mjs flattens it.
const tidy = tidyText

export function twgViaCli ({ exec = spawnTwg } = {}) {
  const { must } = cliRunner('twg', exec, fail)

  return {
    version () {
      const r = exec(['--version'])
      if (r.error) return null
      if (r.status !== 0) return { text: String(r.stderr || r.stdout || `exit ${r.status}`).trim().split('\n')[0], parts: null, failed: true }
      return readVersion(r.stdout || r.stderr)
    },
    getIssue (key) {
      const out = must(['jira', 'workitem', 'get', key, ...JSON_OUT, '--fields', 'summary,description'])
      const fields = workitemFields(parseJson(out, 'twg jira workitem'))
      if (!fields) fail(`could not read summary/description from twg's JSON:\n${out}`)
      return { title: tidy(adfToText(fields.summary)), body: tidy(adfToText(fields.description)) }
    },
    // `--description-format markdown` because twg's default is HTML: without it a brief's
    // blank lines collapse into one run-on paragraph and anything angle-bracketed is eaten
    // as a tag (hugoforte/rig#54). It is fixed, not a parameter — rig writes markdown and
    // nothing else.
    // `parent` goes by twg's own `--parent`, which sends `fields.parent = { key }`; as a
    // `--field` it would reach Jira as a bare string (hugoforte/rig#220).
    createIssue ({ project, type, summary, description, assignee, parent, fields = {} }) {
      const args = ['jira', 'workitem', 'create', '--space', project, '--type', type,
        '--summary', summary, '--description', description, '--description-format', 'markdown']
      if (assignee) args.push('--assignee', assignee)
      if (parent) args.push('--parent', parent)
      for (const [id, value] of Object.entries(fields)) args.push('--field', `${id}=${fieldValue(value)}`)
      args.push(...JSON_OUT, '-y')
      const out = must(args)
      // twg exited 0, so the ticket exists whether or not its answer can be read, and a retry
      // makes a duplicate (DESIGN.md decision 150). twg 1.3 answers
      // `{ apiVersion: 'v2', data: { issue: { key } } }`; earlier ones `{ data: { key } }`.
      let body = null
      try { body = JSON.parse(out) } catch {}
      const key = body?.data?.issue?.key || body?.data?.key || body?.key
      if (!key) {
        fail(`twg exited 0 but rig could not read the new key from its answer, so the ticket may have been created. ` +
          `Search ${project} for "${summary}" before retrying, ` +
          `then record it on this work with \`rig ticket <KEY> --work <id>\`.\ntwg's answer:\n${out}`)
      }
      return key
    },
    commentIssue (key, body) {
      must(['jira', 'workitem', 'comment', 'create', '--issue-id', key, '--body', body, '--body-format', 'markdown'])
    },
    fieldMetadata (project, type) {
      const out = must(['jira', 'workitem', 'field', 'create-metadata', '--space', project, '--type', type, ...JSON_OUT])
      const body = parseJson(out, 'twg jira workitem field create-metadata')
      const fields = body.data?.fields || body.fields
      if (!Array.isArray(fields)) fail(`could not read fields from twg's JSON:\n${out}`)
      return fields.map(f => ({ id: f.id, name: f.name, allowedValues: f.allowedValues || [] }))
    },
    // Components come from the REST passthrough because `field create-metadata` returns
    // custom fields only, so Components — a system field — is never in it, allowed values
    // and all (hugoforte/rig#45). The paginated `/component` variant answers `{ values }`;
    // this unpaginated one answers a bare array. Both shapes are read.
    projectComponents (project) {
      const out = must(['api', `jira:/rest/api/3/project/${project}/components`])
      const body = parseJson(out, 'twg api project components')
      const items = Array.isArray(body) ? body : body.values || body.components || body.data
      if (!Array.isArray(items)) fail(`could not read components from twg's JSON:\n${out}`)
      return items.map(c => ({ id: String(c.id), name: c.name }))
    },
    // twg 1.3 answers one `data.sprint`: twg's pick when several are active, whose id is also
    // `activeSprints.selectedId`. A snapshot (it carries `activeSprints`) with no `sprint`, or
    // a total of 0, is a board with none active. Anything else is a shape rig does not know,
    // and "no active sprint" would be a guess about it (DESIGN.md decision 148).
    activeSprintId (boardId) {
      const out = must(['jira', 'sprint', 'snapshot', '--board-id', String(boardId), ...JSON_OUT])
      const data = parseJson(out, 'twg jira sprint snapshot')?.data
      if (data?.sprint?.state === 'active' && data.sprint.id != null) return data.sprint.id
      if (data?.activeSprints && (!data.sprint || data.activeSprints.total === 0)) return null
      fail(`could not read the active sprint from twg's JSON:\n${out}`)
    },
    // `get --fields status` answers the status under the workitem itself, as summary is
    // (`data[0].status`, with `statusCategory.key` "new" for a status not yet started, read from
    // twg 1.4.7).
    status (key) {
      const out = must(['jira', 'workitem', 'get', key, ...JSON_OUT, '--fields', 'status'])
      const body = parseJson(out, 'twg jira workitem get')
      const item = Array.isArray(body.data) ? body.data[0] : body.data
      const status = item?.status ?? item?.fields?.status
      if (typeof status?.name !== 'string') fail(`could not read ${key}'s status from twg's JSON:\n${out}`)
      return { name: status.name, initial: status.statusCategory?.key === 'new' }
    },
    // `transitions query` answers `data.transitions` as [{ id, name, toName }], `toName` the
    // status a transition leads to (read from twg 1.4.7). A transition's own name is not where
    // it leads, so one without `toName` is not guessed at.
    transitions (key) {
      const out = must(['jira', 'workitem', 'transitions', 'query', '--id', key, ...JSON_OUT])
      const list = parseJson(out, 'twg jira workitem transitions query')?.data?.transitions
      if (!Array.isArray(list)) fail(`could not read ${key}'s transitions from twg's JSON:\n${out}`)
      return list.map(t => typeof t.toName === 'string' ? { id: String(t.id), to: t.toName }
        : fail(`could not read where transition ${t.id} (${t.name}) of ${key} leads, from twg's JSON:\n${out}`))
    },
    // By id, which twg takes as `--transition-id`; its answer is not read, since exiting 0 is
    // the move made.
    transition (key, id) {
      must(['jira', 'workitem', 'transition', '--id', key, '--transition-id', String(id), ...JSON_OUT])
    },
  }
}

// The workflow the in-memory Jiras follow when a test gives none: each status, and the statuses
// a transition from it leads to.
export const FAKE_WORKFLOW = {
  'To Do': ['In Progress'],
  'In Progress': ['In Review', 'To Do'],
  'In Review': ['Done', 'In Progress'],
  Done: ['To Do'],
}
// The statuses the in-memory Jiras count as not started, Jira's "new" category.
export const FAKE_INITIAL = ['To Do', 'Backlog']

// Canned Jira for tests. `state` is mutated in place: { present, version, issues: { KEY: {
// title, body, comments, assignee, parent, fields, status } }, fields: { project: { type: [{ id,
// name, allowedValues }] } }, components: { project: [{ id, name }] },
// boards: { boardId: activeSprintId | null }, workflow: { status: [status it can go to] },
// failTransitions }. A ticket with no status is in "To Do"; with no workflow, FAKE_WORKFLOW holds.
export function twgInMemory (state) {
  const guard = () => { if (state.present === false) fail('twg not found on PATH (in-memory Jira)') }
  const issue = key => state.issues[key] || fail(`${key}: no such issue (in-memory Jira)`)

  return {
    // `version` is what `twg --version` would print; a twg rig's flags need, when unset.
    version: () => (state.present === false ? null : readVersion(state.version ?? 'twg version 1.3.3')),
    getIssue (key) {
      guard()
      const { title, body } = issue(key)
      return { title, body }
    },
    createIssue ({ project, type, summary, description, assignee, parent, fields = {} }) {
      guard()
      const numbers = Object.keys(state.issues)
        .filter(k => k.startsWith(`${project}-`))
        .map(k => Number(k.slice(project.length + 1)))
      const key = `${project}-${Math.max(0, ...numbers) + 1}`
      state.issues[key] = { title: summary, body: description, ...(assignee ? { assignee } : {}), ...(parent ? { parent } : {}), fields, comments: [] }
      return key
    },
    commentIssue (key, body) {
      guard()
      issue(key).comments.push(body)
    },
    fieldMetadata (project, type) {
      guard()
      return state.fields?.[project]?.[type] || []
    },
    projectComponents (project) {
      guard()
      return state.components?.[project] || []
    },
    activeSprintId (boardId) {
      guard()
      return state.boards?.[boardId] ?? null
    },
    status (key) {
      guard()
      const name = issue(key).status ?? 'To Do'
      return { name, initial: FAKE_INITIAL.includes(name) }
    },
    transitions (key) {
      guard()
      const from = issue(key).status ?? 'To Do'
      return ((state.workflow ?? FAKE_WORKFLOW)[from] || []).map(to => ({ id: `to ${to}`, to }))
    },
    transition (key, id) {
      guard()
      const from = issue(key).status ?? 'To Do'
      const to = ((state.workflow ?? FAKE_WORKFLOW)[from] || []).find(s => `to ${s}` === id)
      if (!to || state.failTransitions) fail(`${key}: transition "${id}" is not valid from "${from}" (in-memory Jira)`)
      issue(key).status = to
    },
  }
}
