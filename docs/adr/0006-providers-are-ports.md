# 0006: Providers are ports

## Status

Accepted, 2026-12-09. Amends ADR 0001's "Not configurable" paragraph: the Jira client stays
`twg`, but Jira is now one provider behind a port that every tracker implements. An org chooses
the Jira adapter, twg or Jira Cloud's REST API, as `via` in its tracker entry (DESIGN.md decision
241). Follows the architecture review in
[docs/architecture/review.md](../architecture/review.md), suggestions 1 and 3.

Amended 2026-12-09 by [ADR 0007](0007-opt-in-ticket-transitions.md): `can.transition` is true for
Jira and Linear, and their providers implement `transition(key, moment, route)`. "`transition` is
false for every tracker today" below describes the port before that ADR.

Extended 2026-12-09 by [The host is a port too](#the-host-is-a-port-too): the VCS host stands
behind a port of its own, beside the tracker port.

## Context

rig talks to three trackers: GitHub Issues, Jira through `twg` (ADR 0001), and Linear through its
GraphQL API (DESIGN.md decision 232). `bin/trackers.mjs` routed a key to its tracker and gave each
kind a small provider object, but only for comment, close and fetch. Everything else a tracker
does branched on the kind inside `bin/rig.mjs`: creating a ticket and its dry run, Jira field
resolution, the `--tracker` flag syntax, the config checks of `rig new --ticket`, the presence
checks in `rig init` and `rig doctor`, and the key parsing in the close, stage and reopen
write-backs. A new tracker cost about a dozen edits in `bin/rig.mjs`, and what a tracker can do
was spread across the code rather than declared. One flag carried a hidden meaning: `closes: true`
was read as "is GitHub", and the write-backs split `owner/repo` out of the key to decide whether a
body may link the context doc, so a second tracker that closes tickets would have broken there.

rig's principle is to wait for the third case before naming a pattern (DESIGN.md's
"Principles"). ADR 0001 held off a seam for Jira because the only second adapter was the
in-memory test double. For trackers the third case has now arrived: GitHub, Jira and Linear all
exist, and all three are in use.

## Decision

**Each tracker is a provider module implementing one port.** `bin/providers/` holds one module
per kind rig.json can name (`github.mjs`, `jira.mjs`, `linear.mjs`, `none.mjs`) and the registry
(`index.mjs`). Each module exports `make({ adapter })`, a factory over a getter for its adapter
in `bin/github.mjs`, `bin/jira.mjs` or `bin/linear.mjs`, so an adapter is still only made for a
tracker some ticket is in, and `RIG_FAKE_*` still swaps in the in-memory adapters. The port:

- `kind`, `label`, and `can`: `{ fetch, create, comment, close, transition, fields, parent }`,
  what the tracker supports, declared rather than inferred from the kind. `transition` is false
  for every tracker today.
- `footer` (optional, present where rig comments and does not close): the line a comment ends with.
- `sameKey(a, b)` (optional): whether two keys the provider owns name one ticket, where that is
  not plain equality (GitHub reads `owner/repo` without case).
- `flagUsage` and `parseFlag(org, arg, via)`: the tracker's part of `rig init --tracker`, where
  `via` is the `+way` the flag named, if any.
- `configProblems(config, org, { create })`: what `tracker.<org>` lacks, as sentences.
- `claims(config)`, `owns(key)`, `placeOf(key)`: the routing facts. A key a provider owns is
  either placed by the prefix an org's config claims (`PROJ-123`) or names its own place
  (`owner/repo#n`).
- `linkScope(key)`: the place whose visibility decides whether a body may link the context doc,
  or null where the link is always written. This replaces every `key.split('#')` in the
  write-backs.
- `previewCreate`, `prepareCreate`, `create` (optional, present where `can.create`): what
  `--dry-run` prints, the create with every lookup made and nothing written until it is sent,
  and the new key.
- `fetch`, `comment`, `close` (optional, each present where `can` says so).
- `vias` (optional): the ways in an org may name with `tracker.<org>.via`, the first being the
  default when `via` is absent. Jira lists `twg` and `rest`.
- `via(config)` and `check(config, org)` (optional, present where the tracker needs a tool or a
  key on the machine): the way in that org's config reaches the tracker through, and
  `{ ok, tool, line, fix }` as data, asked once per run and way in, which `rig init` warns with
  and `rig doctor` prints per org.

**No tracker kind is named outside `bin/providers/`.** `bin/rig.mjs` asks the provider, and a test
reads `bin/rig.mjs` and fails on a kind comparison, a key split or a direct tracker adapter call.
`bin/trackers.mjs` keeps `trackerOfKey`, which routes by what the providers answer.

**Providers return data and throw; printing stays in `bin/rig.mjs`.** A provider throws
`TrackerError` for a tracker reason, which a caller may degrade to a warning, and `RigError` for a
refusal in rig's own words. Lines to show, such as a dry run's, are returned as data. The ticket
body's shape and the decision whether a link may be written stay in `bin/rig.mjs` and are passed
in, so every tracker's ticket has one shape.

**One contract, run against every adapter.** `test/tracker-contract.mjs` holds the cases every
provider passes. Each provider runs them over its in-memory adapter and over its real adapter fed
canned answers of the real tool's shape, so a fake that drifts from the adapter it stands in for
fails on the pull request that drifts it.

**Plugins loaded from outside the tool are rejected.** A provider module read from a data root or
a path would make a synced data root carry code that runs on every machine that syncs it, a
supply-chain risk rig does not have today. In-tree providers keep one test suite and one release.
If a tracker ever needs to live outside the public repo, the external-command protocol in the
review is the safer route, and needs its own decision.

**An org chooses the Jira adapter.** A `via` key on `tracker.<org>` selects the adapter the
provider stands on: `twg` (the default) or `rest`. The provider gets a map of adapters, one per
way in, and picks one per call from the org's config. DESIGN.md decision 241 records the choice.

## Consequences

- A new tracker is one module in `bin/providers/`, its adapter, its entry in `MODULES` in
  `bin/providers/index.mjs`, which is what makes its kind one rig.json can name, and a run of
  the contract suite, rather than edits across `bin/rig.mjs`.
- `closes` is gone. A tracker that closes tickets but has no `owner/repo` keys now works in the
  write-backs, since the link decision asks `linkScope`, not the key's shape.
- Behavior is unchanged with two exceptions, both refusals that now come before the record is
  made rather than after, with the same messages. A `rig new --ticket` that will create a ticket
  asks every tracker's create problems first, as it already did for Linear's missing `team`:
  GitHub's missing `repo`, Jira's missing `project` or `type`, a Jira `sprint: "active"` with no
  `board`, and a `--field` with no `=`. And a tracker kind rig does not know is refused there
  too. So nothing rig can see without asking the tracker leaves a half-made work behind; what
  only the tracker can answer (an unknown field name or component, a board with no active
  sprint) is still found at the create, after the record exists.
- `rig doctor`'s output lines are still written in `bin/doctor.mjs`; only the facts behind them
  come from the providers. The capability line per org (DESIGN.md decision 240), the choice of
  Jira adapter (decision 241) and opt-in transitions (ADR 0007) have since landed. Moving those
  lines and validating `tracker.<org>` when rig.json loads are still later stages of the review's
  migration path.

## The host is a port too

**Context.** The tracker port left the other half of `bin/github.mjs` where it was. Where an
org's repos are cloned from, a repo's visibility, every pull request rig opens, finds, edits,
reviews and merges, stacks, labels, the Pages site a reading page goes to, and the web URLs rig
writes were reached by calling the `gh` adapter straight from `bin/rig.mjs`, about forty call
sites, with `https://github.com/` spelled out in `bin/rig.mjs`, `bin/worktrees.mjs`,
`bin/prpage.mjs` and `bin/release.mjs`. A second host would have been another round of edits
across the core, which is what the tracker port ended for trackers.

**Decision.** The VCS host is a port of its own, built the way the tracker port is, with no second
host built yet:

- `bin/hosts/` holds one module per kind of host (`github.mjs`) and the registry (`index.mjs`).
  Each module exports `make({ adapter })` over a getter for its adapter. GitHub's stands on the
  same `gh` adapter as the GitHub Issues provider: one adapter, two ports, since the split is
  the boundary the core calls through, not a second client.
- The port: `kind`, `label`; the URL members `cloneUrl`, `webRemote`, `specOf`, `prFromUrl`,
  `prUrlShape` and `changelogUrl`, which need no adapter; and the calls `auth`, `repo`,
  `repoExists`, `clone`, `createRepo`, `prForBranch`, `prsOnto`, `prByNumber`, `prTimeline`,
  `createPr`, `editPr`, `prReview`, `prReadiness`, `mergeQueue`, `mergePr`, `mergeStack`,
  `stacks`, `stackTool`, `linkStack`, `labels`, `pagesSite`, `putPage` and `commitExists`, which
  carry the adapter's contract. The registry's header is the list.
- A host answers every pull request state in rig's words, never its own: a PR is `open`,
  `merged` or `closed`, its checks `passing`, `failing` or `pending`, its review decision
  `approved`, `changes-requested` or `review-required`, and its merge `mergeable`, `conflicting` or
  `unknown` (DESIGN.md decision 244). Each host module maps its own words, so the core compares
  against none of GitHub's, which a test that reads the core checks.
- `bin/rig.mjs` reaches the host only through `hostFor(org, config)`, or `host()` for the data
  root's own repo (its visibility, its Pages site, the page written there, its clone and
  creation) and for what belongs to this machine rather than to a repo (whether `gh` is signed
  in, whether the stack tool is installed). `config` is the config of the data root that holds
  the org, and the caller always gives it: a page of a colleague's PR reads the rig.json of the
  root holding the PR's org, and `rig tidy` reads each work's own root, so neither needs a chosen
  root nor reads the wrong one.
- `rig.json` may name an org's host as `host.<org>: { "kind": "github" }`, the org's name read
  without case, and an org it names none for is on GitHub. The data root's host is always the
  default: rig.json is read out of the data root, so it cannot name the host the data root is
  cloned from.
- A `host.<org>` with no kind, or a kind rig does not know, and a `host` that is not a map, are
  problems `rig doctor` counts and a refusal naming rig.json at the first call that reaches the
  host. `rig pr` resolves every repo's host before it opens any PR. A `kind` at the top of the
  map, and an entry for an org rig.json does not list, are doctor warnings.
- `RIG_FAKE_REMOTES` stays a host-agnostic seam in `bin/worktrees.mjs`: a directory of bare
  repos stands in for every host's clone URL.
- `test/host-contract.mjs` holds the cases every host passes, one or more for every call the
  core makes, and a host that will not answer throwing `TrackerError` rather than reading as not
  found. It runs over the in-memory adapter and over `githubViaGh` fed canned `gh` answers. A
  test registers a stub second kind for one org and shows that org's calls land on it, and a
  test reads `bin/rig.mjs` and fails on a `github()` call or a GitHub URL, written or matched.

**Consequences.**

- For a rig.json with no `host` key, the split itself left behavior and output unchanged but for
  one ordering:
  `rig page <url>` of a PR outside any work finds the data root holding the PR's org before it
  asks GitHub about the PR, so a URL whose org no root holds is refused with that sentence even
  where GitHub would also have had no such PR. Every message that says "GitHub" still does:
  those are prose about the only host there is, not routing.
- Answering states in rig's words (DESIGN.md decision 244) did change output, where a line
  printed GitHub's word as it was: `rig status` and `rig restore` say `open`, `merged` or
  `closed`, `rig next` names checks not reported as `pending`, and the `--json` payloads carry
  `pr.state` and `checks` in rig's words. That holds with no `host` key too: `rig list --json
  --quick` gives a recorded PR's `pr.state` as `merged` where it gave `MERGED`, so a script that
  filters on GitHub's word stops matching. `rig dash --from` reads a capture in either.
- `bin/release-gather.mjs` keeps its own `gh` adapter. It runs in rig's release workflow, for
  rig's own repository on GitHub, outside any data root, and `pullsForCommit` is the one call it
  makes; it is not a call the core makes, so it is not on the port.
- A second host is one module in `bin/hosts/`, its adapter, its entry in `MODULES` in
  `bin/hosts/index.mjs`, which is what makes its kind one `host.<org>` can name, and a run of the
  contract suite.
  The states it answers are already rig's words, so its module maps its own and nothing else moves.
