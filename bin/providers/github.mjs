// GitHub Issues as a tracker, over bin/github.mjs's adapter. A key names its repo, so no org's
// config is needed to place it, and the repo's visibility decides whether a body written there
// may link the context doc. The issue is the ticket and the context doc is the design (DESIGN.md
// §7.1): a created issue carries the brief's first paragraph, not the whole brief.
import { RigError } from '../errors.mjs'
import { isGithubKey } from './keys.mjs'

export const kind = 'github'

const repoOf = key => { const [repo, n] = key.split('#'); return { repo, n } }

// `adapter` is a getter, so `gh` is only reached for a ticket some command actually writes.
export function make ({ adapter } = {}) {
  const previewOf = ({ config, summary, brief }) => ({ repo: config.repo, firstParagraph: brief.split(/\n\s*\n/)[0] || summary })
  const prepareCreate = input => {
    const { repo, firstParagraph } = previewOf(input)
    const body = input.ticketBody(firstParagraph, { link: input.linkOrSay(repo) })
    return { doing: `GitHub issue in ${repo}`, send: () => `${repo}#${adapter().createIssue(repo, input.summary, body)}` }
  }
  return {
    kind,
    label: 'GitHub',
    can: { fetch: false, create: true, comment: true, close: true, transition: false, fields: false, parent: false },
    flagUsage: 'org=github:owner/repo',
    parseFlag (org, arg) {
      if (!/^[\w.-]+\/[\w.-]+$/.test(arg || '')) throw new RigError(`--tracker: ${org}=github needs :owner/repo`)
      return { kind, repo: arg }
    },
    configProblems: (config, org) => (config.repo ? [] : [`tracker for ${org} is GitHub but has no "repo" (owner/name) in rig.json`]),
    claims: () => null,
    owns: isGithubKey,
    placeOf: key => (isGithubKey(key) ? repoOf(key).repo : null),
    linkScope: key => repoOf(key).repo,
    // GitHub reads `owner/repo` without case, so `Acme/Billing#7` and `acme/billing#7` are one issue.
    sameKey: (a, b) => a.toLowerCase() === b.toLowerCase(),
    ignoredOptions: ({ fields = [], parent } = {}) => [
      ...(fields.length ? ['--field is ignored for a GitHub tracker (no per-field create options)'] : []),
      ...(parent ? ['--parent is ignored for a GitHub tracker (a GitHub issue has no epic)'] : []),
    ],
    previewCreate (input) {
      const { repo, firstParagraph } = previewOf(input)
      return [`would create a GitHub issue in ${repo}:`, `  title  ${input.summary}`, `  body   ${firstParagraph}`]
    },
    prepareCreate,
    create: input => prepareCreate(input).send(),
    comment (key, body) { const { repo, n } = repoOf(key); adapter().commentIssue(repo, n, body) },
    close (key) { const { repo, n } = repoOf(key); adapter().closeIssue(repo, n) },
  }
}
