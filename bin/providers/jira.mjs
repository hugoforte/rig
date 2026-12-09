// Jira as a tracker, over whichever adapter the org's `tracker.<org>.via` names: `twg`
// (bin/jira.mjs, docs/adr/0001-jira-via-twg.md), the default when `via` is absent, or `rest`
// (bin/jira-rest.mjs, Jira Cloud's REST API at the org's `site`). A `PROJ-123` key is placed by
// the org whose `project` claims its prefix. rig comments on a Jira ticket, and moves it only
// where the org maps rig's moments to its own states in `transitions` (ADR 0007), one step at a
// time by the transitions Jira offers. A created ticket carries the whole brief and always links
// the context doc, since its readers may have no access to the data root and the link is no leak
// there.
import { RigError, TrackerError } from '../errors.mjs'
import { fieldValue } from '../jira.mjs'
import { isJiraSite } from '../jira-rest.mjs'
import { isProjectKey } from './keys.mjs'
import { walkTransitions } from './transitions.mjs'

export const kind = 'jira'

// The ways rig reaches Jira, as `tracker.<org>.via` names them; the first is the default.
export const VIAS = ['twg', 'rest']
const viaOf = config => config?.via ?? VIAS[0]
const VIA_LABEL = { twg: 'twg', rest: 'the Jira REST API' }

// What `via` and `site` get wrong, as sentences.
function viaProblems (config, org) {
  const via = viaOf(config)
  if (!VIAS.includes(via)) return [`tracker for ${org} names via "${via}", which is not a way rig reaches Jira: ${VIAS.join(' or ')}`]
  if (via !== 'rest' || isJiraSite(config.site)) return []
  return [config.site === undefined
    ? `tracker for ${org} reaches Jira through its REST API but has no "site" in rig.json (such as acme.atlassian.net)`
    : `tracker for ${org} has site "${config.site}" in rig.json, which is not a host name such as acme.atlassian.net`]
}

const refuse = msg => { throw new RigError(msg) }

// Resolves an org's `tracker.<org>.fields` (rig.json, e.g. `{ assignee: "me", sprint:
// "active", story_points: 3, components: ["Payments"] }`), merged with `--field
// name=value` overrides, into what `twg jira workitem create --field` wants: a
// usable id for every name. Custom field and allowed-value ids are discovered through
// `field create-metadata`, never hardcoded; see docs/adr/0001-jira-via-twg.md for why no
// site's ids may be pasted in here as a shortcut. System fields are the one thing rig knows
// by heart (JIRA_SYSTEM_FIELDS): their ids are Jira's, not a site's.
// `--field name=value,name2=value2` on top of `t.fields` from rig.json; last write wins. A value is
// the string it was typed as, so `fixVersions=1.10` names version 1.10 and never the number 1.1;
// twg reads it as it does any `--field` (DESIGN.md decision 147). `json` is for the REST API, which
// has no such reading: there a value that opens a list, an object or a quoted string
// (`components=["A","B"]`) is that JSON, and every other value, one that only looks like JSON (`[Core]`)
// included, is still its string.
const JSON_OPENERS = /^[[{"]/
const jsonOr = raw => { try { return JSON.parse(raw) } catch { return raw } }
function mergeFieldOverrides (configuredFields, overrides, { json = false } = {}) {
  const configured = { ...configuredFields }
  for (const o of overrides || []) {
    const eq = o.indexOf('=')
    if (eq < 1) refuse(`--field wants name=value, got "${o}"`)
    const raw = o.slice(eq + 1)
    configured[o.slice(0, eq)] = json && JSON_OPENERS.test(raw) ? jsonOr(raw) : raw
  }
  return configured
}

// `sprint: "active"` (rig.json) resolved through the org's board to a real sprint id.
// Any other `sprint` value (or none) passes through unchanged.
function resolveActiveSprint (jiraClient, t, sprint) {
  if (sprint !== 'active') return sprint
  if (!t.board) refuse(`tracker for ${t.org} has fields.sprint "active" but no "board" in rig.json`)
  const id = jiraClient.activeSprintId(t.board)
  return id ?? refuse(`no active sprint on board ${t.board} (${t.org})`)
}

// Fixed vocabulary -> a field's human name in Jira; anything else is looked up by that
// name directly. A bare `customfield_*` key never reaches this: it passes straight
// through in resolveJiraFields.
const NAMED_JIRA_FIELDS = { sprint: 'Sprint', story_points: 'Story Points', components: 'Components' }

// Jira's system fields, spelled as Jira's own ids: for these the id *is* the name, and it
// is the same on every site. They are a fixed list rather than a discovery because
// `field create-metadata` returns **custom fields only**: for one real project and type it
// answers 31 entries, every one a `customfield_*`, and no system field at all
// (hugoforte/rig#45). So there is nothing to discover them from, and a configured
// `components` used to die on a field that plainly exists on the create screen. Extending the
// list is a one-line change when an org needs one; guessing at unknown names is not (see the
// refusal below).
const JIRA_SYSTEM_FIELDS = ['components', 'labels', 'priority', 'versions', 'fixVersions']

// rig.json's vocabulary is snake_case (`story_points`), Jira's is camelCase, so
// `fix_versions` and `fixVersions` are one field.
const systemFieldId = key => JIRA_SYSTEM_FIELDS.find(id => id.toLowerCase() === key.replace(/_/g, '').toLowerCase())

// Component names -> their ids, against whatever list of allowed values applies. A name
// that matches nothing is refused here: passing it through would let a typo or a
// renamed/removed component reach `twg` unresolved (ADR-0001: fail loudly, don't guess).
function resolveComponentIds (allowed, label, where, value) {
  return (Array.isArray(value) ? value : [value]).map(n => {
    const match = allowed.find(a => a.name.toLowerCase() === String(n).toLowerCase() || a.id === String(n))
    return match ? match.id :
      refuse(`"${n}" is not a value for "${label}" (${where}) — known: ${allowed.map(a => a.name).join(', ') || 'none'}`)
  })
}

// `key`/`value` from `t.fields` (rig.json), translated to the id `twg` wants (a
// `customfield_*` for a custom field, Jira's own name for a system one) and a Jira-ready
// value: `components` resolves each name to an id. Both lookups are fetched at most once
// per create and cached in `cache`.
function resolveJiraField (jiraClient, t, cache, key, value, systemFallback) {
  const name = NAMED_JIRA_FIELDS[key] || key
  const where = `${t.project}/${t.type}`
  cache.metadata ??= jiraClient.fieldMetadata(t.project, t.type)
  // create-metadata wins over JIRA_SYSTEM_FIELDS when both know the name: its entry is
  // this project and type's own (the real id and the real allowed values), where the
  // system list is only rig's site-independent fallback for what that endpoint omits.
  // By name, or by id: `fix_versions` names no field "fix_versions", but its id is fixVersions.
  const ids = [key, systemFieldId(key)].filter(Boolean)
  const field = cache.metadata.find(f => f.name.toLowerCase() === name.toLowerCase() || ids.includes(f.id))
  if (field) {
    // Components by the field rig.json names (a custom field may be called that) or the one matched.
    const components = key.toLowerCase() === 'components' || field.id === 'components'
    return { id: field.id, value: components ? resolveComponentIds(field.allowedValues, field.name, where, value) : value }
  }
  const systemId = (systemFallback && systemFieldId(key)) ||
    refuse(`no field named "${name}" for ${where} — check rig.json or the name in Jira`)
  if (systemId !== 'components') return { id: systemId, value }
  // Allowed values for a system Components field are the project's components, since
  // create-metadata never carried the field to carry them.
  cache.components ??= jiraClient.projectComponents(t.project)
  return { id: systemId, value: resolveComponentIds(cache.components, name, t.project, value) }
}

// Resolves an org's Jira create defaults (rig.json `tracker.<org>.fields`, `--field`
// overrides applied on top) to `{ assignee, fields }`: `fields` maps field ids
// (`customfield_*`, or a system field's own Jira name) to the values `twg jira workitem
// create --field` wants. A single-value field takes a scalar in rig.json: a one-item list
// reaches twg as a list (DESIGN.md decision 147). `systemFallback` is for an adapter whose field
// metadata leaves system fields out (twg's); the REST API's carries them, so a name it lacks is
// refused rather than guessed.
export function resolveJiraFields (jiraClient, t, overrides, { systemFallback = true, jsonValues = false } = {}) {
  const configured = mergeFieldOverrides(t.fields, overrides, { json: jsonValues })
  configured.sprint = resolveActiveSprint(jiraClient, t, configured.sprint)

  let assignee
  const fields = {}
  const cache = {}   // field metadata and components, each fetched at most once
  for (const [key, value] of Object.entries(configured)) {
    if (value === null || value === undefined) continue
    if (key === 'assignee') { assignee = value; continue }
    if (/^customfield_/.test(key)) { fields[key] = value; continue }
    const { id, value: resolved } = resolveJiraField(jiraClient, t, cache, key, value, systemFallback)
    fields[id] = resolved
  }
  return { assignee, fields }
}

// `adapter` holds a getter per way in: `twg()` for bin/jira.mjs's adapter, `rest(site)` for
// bin/jira-rest.mjs's at that site. Getters, so nothing is reached for a ticket no command reads
// or writes.
export function make ({ adapter = {} } = {}) {
  // twg is one tool on PATH. Asked once per run, and said as what to do, since
  // "spawnSync twg ENOENT" names neither Jira nor the fix. `twg --version` is the one spawn both
  // this and `check()` make, so it is made once.
  let twgVersion
  const version = () => (twgVersion === undefined ? (twgVersion = adapter.twg().version()) : twgVersion)
  const checked = new Map()
  // The adapter an org's config names, unchecked: for the reads a create makes.
  const adapterFor = config => (viaOf(config) === 'rest' ? adapter.rest(config.site) : adapter.twg())
  // The adapter a write-back or a fetch goes through, refused as a TrackerError (which a close
  // degrades to a warning) when the org's config cannot name one, or twg is missing.
  const reach = (route, key) => {
    const config = route?.config || {}
    const org = route?.org || 'the org'
    const [problem] = viaProblems(config, org)
    if (problem) throw new TrackerError(problem)
    if (viaOf(config) === 'twg' && !version()) {
      throw new TrackerError(`Jira is reached through twg, and twg is not on PATH: install it, set ${org}'s tracker to reach Jira through its REST API ("via": "rest"), or set it to the one that holds ${key}`)
    }
    return adapterFor(config)
  }
  // What a create sends, field resolution included, so the preview and the create cannot
  // disagree. The whole brief, where GitHub gets one paragraph: a Jira ticket is read by a team
  // that may have no access to the private data root the context link points at, so it has to
  // stand on its own (hugoforte/rig#54). No truncation: Jira's own description limit is 32,767
  // characters, which a piped brief does not reach, and twg's error surfaces loudly if one ever does.
  const draft = ({ config: t, summary, brief, fields: overrides = [], parent, ticketBody }) => {
    const { assignee, fields } = resolveJiraFields(adapterFor(t), t, overrides, { systemFallback: viaOf(t) === 'twg', jsonValues: viaOf(t) === 'rest' })
    const description = ticketBody(brief.trim() || summary, { link: true })
    return { project: t.project, type: t.type, summary, description, assignee, parent, fields }
  }
  const prepareCreate = input => {
    const issue = draft(input)
    return { doing: `Jira ${issue.type} in ${issue.project}`, send: () => adapterFor(input.config).createIssue(issue) }
  }
  return {
    kind,
    label: 'Jira',
    can: { fetch: true, create: true, comment: true, close: false, transition: true, fields: true, parent: true },
    // The comment's last line for an org that maps no transitions; `noun` is what the lines rig
    // writes on a ticket call it.
    footer: 'rig does not move this ticket: move it yourself.',
    noun: 'ticket',
    flagUsage: 'org=jira[+twg|+rest]:KEY[@site]',
    vias: VIAS,
    // `variant` is the `+twg` or `+rest` the flag gave, written as `via`; with none, `via` is left
    // out and reads as twg. `@site` is the REST API's site.
    parseFlag (org, arg, variant) {
      const m = /^([A-Z][A-Z0-9]+)(?:@(.+))?$/.exec(arg || '')
      if (!m) throw new RigError(`--tracker: ${org}=jira needs :PROJECTKEY (upper case, as in ticket keys)`)
      const config = { kind, project: m[1], ...(variant ? { via: variant } : {}), ...(m[2] ? { site: m[2] } : {}) }
      const [problem] = viaProblems(config, org)
      if (problem) throw new RigError(`--tracker: ${problem.replace(' in rig.json', '')}${viaOf(config) === 'rest' ? ` (${org}=jira+rest:${m[1]}@acme.atlassian.net)` : ''}`)
      return config
    },
    // With `create`, also what the create's own `--field` overrides (`fields`) get wrong, and
    // what the fields they make cannot resolve without asking Jira: everything a create would
    // refuse before it reaches Jira.
    configProblems (config, org, { create = false, fields: overrides = [] } = {}) {
      const via = viaProblems(config, org)
      if (via.length) return via
      if (!create) return config.project ? [] : [`tracker for ${org} is Jira but has no "project" in rig.json`]
      if (!config.project || !config.type) return [`tracker for ${org} is Jira but is missing "project" or "type" in rig.json`]
      // A site this machine will not send its token to is known without asking Jira.
      const distrust = viaOf(config) === 'rest' && adapterFor(config).siteProblem()
      if (distrust) return [distrust]
      const malformed = overrides.find(o => o.indexOf('=') < 1)
      if (malformed !== undefined) return [`--field wants name=value, got "${malformed}"`]
      const { sprint } = mergeFieldOverrides(config.fields, overrides)
      return sprint === 'active' && !config.board ? [`tracker for ${org} has fields.sprint "active" but no "board" in rig.json`] : []
    },
    claims: config => config.project || null,
    owns: isProjectKey,
    placeOf: () => null,
    linkScope: () => null,
    ignoredOptions: () => [],
    // Last, and verbatim: the description is many lines, and what is printed is exactly the
    // markdown the real create sends, an indent a reader can strip, not a summary of it.
    previewCreate (input) {
      const issue = draft(input)
      return [
        `would create a ${issue.type} in ${issue.project}:`,
        `  summary      ${issue.summary}`,
        `  assignee     ${issue.assignee || '_none_'}`,
        ...(issue.parent ? [`  parent       ${issue.parent}`] : []),
        ...Object.entries(issue.fields).map(([id, value]) => `  ${id.padEnd(12)} ${fieldValue(value)}`),
        viaOf(input.config) === 'rest' ? '  description  (markdown, sent as ADF):' : '  description  (markdown, as sent):',
        ...issue.description.split('\n').map(line => (line ? `    ${line}` : '')),
      ]
    },
    prepareCreate,
    create: input => prepareCreate(input).send(),
    // `route` is the one `trackerOfKey` answered: its config says which way in, and its org
    // names the fix.
    fetch: (key, route) => reach(route, key).getIssue(key),
    comment: (key, body, route) => reach(route, key).commentIssue(key, body),
    // Along the path the org's map gives `moment` (transitions.mjs), by the transitions Jira
    // offers at each step.
    transition (key, moment, route) {
      const a = reach(route, key)
      return walkTransitions(key, route.config, moment, { status: () => a.status(key), offered: () => a.transitions(key), move: t => a.transition(key, t.id) })
    },
    via: config => VIA_LABEL[viaOf(config)] ?? `"${viaOf(config)}"`,
    // One answer per way in (and per site), asked once per run.
    check (config = {}, org = 'the org') {
      const via = viaOf(config)
      const at = `${via}|${config.site ?? ''}`
      if (!checked.has(at)) checked.set(at, checkVia(config, org, via))
      return checked.get(at)
    },
  }
  function checkVia (config, org, via) {
    const [problem] = viaProblems(config, org)
    if (problem) return { ok: false, tool: `Jira config for ${org}`, line: problem, fix: `set it in rig.json (\`rig prompt setup\`)` }
    if (via === 'twg') return checkTwg(version())
    const rest = adapter.rest(config.site)
    const distrust = rest.siteProblem()
    if (distrust) return { ok: false, tool: `Jira site for ${org}`, line: distrust, fix: 'fix site in rig.json, or list it in jira.sites in rig.local.json if it is your Jira' }
    try {
      return rest.placed()
        ? { ok: true, tool: 'Jira API token', line: `Jira API token placed, for ${config.site}` }
        : { ok: false, tool: 'Jira API token', line: 'no Jira API token', fix: `${PLACE_TOKEN}: Jira ticket creation, fetch and write-back over the REST API need them` }
    } catch (e) {
      if (!(e instanceof TrackerError)) throw e
      return { ok: false, tool: 'Jira API token', line: e.message, fix: 'place the file with this machine\'s secrets tool, or point jira.keyFile in rig.local.json at where it is' }
    }
  }
}

// Where the REST API's credentials go. Never printed, only placed.
const PLACE_TOKEN = 'set JIRA_EMAIL and JIRA_API_TOKEN, or name a dotenv file holding both in rig.local.json\'s jira.keyFile (a secrets tool on this machine may place that file for you; a token is made at id.atlassian.com)'

// The oldest twg whose flags and answers rig is built against (ADR 0001, DESIGN.md decisions
// 148 and 149: `--output-summary none`, apiVersion 2 answers). Transitions need nothing newer:
// `get --fields status`, `transitions query --id` and `transition --transition-id` are in twg 1.1.0
// already (ADR 0007, Consequences).
export const TWG_MIN = [1, 3]

function checkTwg (v) {
  if (!v) return { ok: false, tool: 'twg', line: 'twg not found on PATH', fix: 'install twg: Jira ticket creation, fetch and write-back need it' }
  if (v.failed) return { ok: false, tool: 'twg', line: `twg --version failed: ${v.text}`, fix: 'run twg yourself to see why, and repair or reinstall it: Jira ticket creation, fetch and write-back need it' }
  // A version rig cannot read is not called old: twg ran, and its flags are what decide.
  if (!v.parts) return { ok: true, tool: 'twg', line: `twg on PATH (version not read from "${v.text}")` }
  const [major, minor] = v.parts
  const old = major < TWG_MIN[0] || (major === TWG_MIN[0] && minor < TWG_MIN[1])
  return old
    ? { ok: false, tool: 'twg', line: `twg ${v.text} is older than ${TWG_MIN.join('.')}`, fix: `update twg to ${TWG_MIN.join('.')} or later: rig sends flags older versions do not know` }
    : { ok: true, tool: 'twg', line: `twg ${v.text}` }
}
