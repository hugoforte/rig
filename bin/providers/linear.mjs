// Linear as a tracker, over bin/linear.mjs's GraphQL adapter. An `ABC-123` key is placed by the
// org whose `team` claims its prefix; `team` is optional for comments and reads, and needed to
// create. rig comments on a Linear issue but never moves it. A created issue carries the whole
// brief and always links the context doc, as a Jira ticket does: a Linear workspace's readers
// may have no access to the data root either.
import { RigError, TrackerError } from '../errors.mjs'
import { isProjectKey } from './keys.mjs'

export const kind = 'linear'

// `adapter` is a getter, so the API key is only read for a ticket some command actually reads or writes.
export function make ({ adapter } = {}) {
  let checked
  const draft = ({ config, summary, brief, ticketBody }) =>
    ({ team: config.team, title: summary, description: ticketBody(brief.trim() || summary, { link: true }) })
  const prepareCreate = input => {
    const issue = draft(input)
    return { doing: `Linear issue in team ${issue.team}`, send: () => adapter().createIssue(issue) }
  }
  return {
    kind,
    label: 'Linear',
    can: { fetch: true, create: true, comment: true, close: false, transition: false, fields: false, parent: false },
    footer: 'rig does not move Linear issues: move this one yourself.',
    flagUsage: 'org=linear[:TEAM]',
    parseFlag (org, arg) {
      if (arg !== undefined && !/^[A-Z][A-Z0-9]+$/.test(arg)) throw new RigError(`--tracker: ${org}=linear takes :TEAMKEY (upper case, as in issue keys)`)
      return { kind, ...(arg ? { team: arg } : {}) }
    },
    configProblems: (config, org, { create = false } = {}) => (create && !config.team
      ? [`tracker for ${org} is Linear but has no "team" in rig.json: the team's key, the prefix of its issue keys (ABC in ABC-123)`]
      : []),
    claims: config => config.team || null,
    owns: isProjectKey,
    placeOf: () => null,
    linkScope: () => null,
    ignoredOptions: ({ fields = [], parent } = {}) => [
      ...(fields.length ? ['--field is ignored for a Linear tracker'] : []),
      ...(parent ? ['--parent is ignored for a Linear tracker'] : []),
    ],
    previewCreate (input) {
      const issue = draft(input)
      return [
        `would create a Linear issue in team ${issue.team}:`,
        `  title        ${issue.title}`,
        '  description  (markdown, as sent):',
        ...issue.description.split('\n').map(line => (line ? `    ${line}` : '')),
      ]
    },
    prepareCreate,
    create: input => prepareCreate(input).send(),
    fetch: key => adapter().getIssue(key),
    comment: (key, body) => adapter().commentIssue(key, body),
    via: () => 'the Linear API',
    check: () => (checked ??= checkKey(adapter)),
  }
}

// Whether a Linear call would have a key, and why not: a key file the machine file names and rig
// cannot read is a problem to say, not a crash. The key itself is never in what this answers.
const PLACE = 'set LINEAR_API_KEY, or name a dotenv file holding LINEAR_API_KEY=… in rig.local.json\'s linear.keyFile (a secrets tool on this machine may place that file for you)'
function checkKey (adapter) {
  try {
    return adapter().present()
      ? { ok: true, tool: 'Linear API key', line: 'Linear API key placed' }
      : { ok: false, tool: 'Linear API key', line: 'no Linear API key', fix: `${PLACE}: Linear ticket creation, fetch and write-back need one` }
  } catch (e) {
    if (!(e instanceof TrackerError)) throw e
    return { ok: false, tool: 'Linear API key', line: e.message, fix: 'place the file with this machine\'s secrets tool, or point linear.keyFile in rig.local.json at where it is' }
  }
}
