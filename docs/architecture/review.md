# Architecture review: providers, plugins and per-org setups

Status: proposal, 2026-12-09 (hugoforte/rig#414). Nothing here is built. Each suggestion is a
separate decision; the refactor that follows, if any, goes through its own works and ADRs.

[ARCHITECTURE.md](../../ARCHITECTURE.md) describes rig as it is. This page asks one question of
it: **does rig's way of talking to trackers and hosts hold up when it runs for several orgs that
use different tools?** It answers that, then suggests what to change, in priority order, each with
its why, its cost and its risk, and ends with a migration path in small steps.

## The short answer

rig has no plugin system, and that has been the right call until now. Every integration is an
in-tree module over a tool that is already authenticated on the machine (`gh`, `twg`) or one HTTP
call (Linear). That keeps rig at zero dependencies and keeps credentials out of it.

What does not hold up is the **provider boundary**. `bin/trackers.mjs` routes a ticket to the
right tracker and gives each kind a small provider object, but only for comment, close and fetch.
Everything else a tracker does (create, preview, config, field resolution, presence and auth
checks, link visibility) is a `kind === '…'` branch in `bin/rig.mjs`. The VCS host has no boundary
at all: about 40 direct `github()` calls, and GitHub's PR states stored in the work record. So a
new tracker touches about a dozen places, a new host touches most of the file, and what a tracker
can or cannot do is spread across the code rather than declared.

The rule rig follows (DESIGN.md's principles, ADR 0001) is to wait for the third case before
naming a pattern. For trackers, the third case has arrived: GitHub, Jira and Linear all exist.
That is the main reason to act now.

## How the orgs that use rig differ

rig runs today for at least three kinds of setup. They are described here without naming anyone.

| Setup | Tracker in `rig.json` | What happens in practice |
|---|---|---|
| A personal org on GitHub | `github`, one tracker repo | Works span many repos, public and private. One tracker repo per org means an issue about a private repo is opened by hand in that repo and passed with `--key`, so it does not leak into a public tracker. About a quarter of works decline a ticket. |
| An org on Jira through `twg` | `jira`, one project, a default type and fields | Tickets live in several projects. Transitions are always done by hand, and the workflow's state ids were written down inside one work. A project that requires a field on create broke `rig new --ticket` (hugoforte/rig#45), and a `twg` version that did not know a flag broke `rig new --key`. Release steps (change requests, fix versions, help pages) live in skills, not rig. |
| An org on Linear | `none` | rig has had a Linear provider since decision 232, but this org never turned it on, so every comment and status move is done by hand through another tool. Nothing in `rig doctor` or `rig next` pointed out that a provider was there to use. |

Things all three have in common:

1. **The tracker is per org, but real orgs have several places tickets live**: several repos for
   GitHub, several projects for Jira, several teams for Linear.
2. **Write-back stops at a comment.** Moving the ticket is the step people repeat by hand most.
3. **A tracker's create needs per-project facts** (required fields, types, parents) that rig only
   partly discovers.
4. **External tools drift.** A CLI version or an expired login breaks a command, and rig finds out
   at use time, not in `rig doctor`.
5. **Host conventions live in prose.** Branch prefixes that trigger deploys, PR title rules, merge
   methods, review protocols and commit trailers differ per repo, and rig knows none of them.
6. **Every repo is on GitHub, with GitHub Actions.** A second host is not needed today.

## Suggestions, in priority order

Cost is in rig's own terms: **S** is one PR of under a day of agent time, **M** is two or three
PRs, **L** is a work with stages. Risk is the chance of breaking an org that works today.

### 1. Finish the tracker port

**What.** One interface every tracker module implements in full, and no tracker kind named
outside those modules:

```js
// bin/providers/<kind>.mjs
export default {
  kind: 'jira',
  label: 'Jira',
  configSchema,            // validates tracker.<org> in rig.json; also parses --tracker
  parseKey(key),           // does this key belong to me, and what is its prefix or repo
  claims(config, key),     // the prefix or repo this org's config claims
  can: { fetch, create, comment, close, transition, fields, parent, sprint },
  check(env),              // for doctor and init: present, logged in, version ok, how to fix
  fetch(key),              // title and brief
  previewCreate(input),    // what --dry-run prints
  create(input),
  comment(key, body),
  close?(key),
  transition?(key, to),    // only where `can.transition`; see suggestion 4
  readersCanSee(key, prRepo), // the visibility rule the PR body and close use
}
```

`createTicket()`, the Jira field resolution, `parseTrackerFlag()`, `trackerFor()`'s kind checks,
the `init` and `doctor` presence checks, and every `key.split('#')` move into the provider that
owns them. `trackers.mjs` keeps routing and becomes the registry.

**Why.** The third tracker is here, so the pattern is no longer a guess. Today `closes: true`
quietly means "is GitHub": the close, reopen and stage write-backs parse `owner/repo` out of the
key to decide visibility, and a non-GitHub tracker that closes tickets would break there. A new
tracker costs about twelve edits in `bin/rig.mjs`; after this it costs one module and its tests.

**Cost.** M. Mostly moving code: about 250 lines out of `bin/rig.mjs`.
**Risk.** Low. Behavior stays the same, and `test/trackers.test.mjs`, `test/jira.test.mjs`,
`test/linear.test.mjs` and the close tests already pin it.

### 2. Declare capabilities, and let `doctor` and `next` read them

**What.** Each provider's `can` map, plus a `check()` that probes the tool: is it on PATH, is it
logged in, does it accept the flags rig sends. `rig doctor` prints one line per org: tracker,
capabilities, and what is missing with how to fix it. `rig next` and `rig close` say what rig will
do and what is left for a person ("comment posted; move it yourself" comes from `can.close ===
false`, not from a hard-coded footer).

Doctor also names an org whose tracker is `none` while its works carry keys that look like
tickets: a sign the org has a tracker rig could be told about.

**Why.** A CLI version mismatch and an expired login each broke a command mid-work. The Linear
org above has done every ticket step by hand, with a working provider unused. Both are cheap to see in advance.

**Cost.** S, once suggestion 1 has landed (M without it).
**Risk.** Low. Read-only probes. A slow probe needs a timeout so `doctor` stays fast.

### 3. Contract tests shared by each adapter and its fake

**What.** One test suite per port, run twice: against the in-memory fake, and against the real
adapter fed canned CLI or HTTP answers. A provider is done when its suite passes.

**Why.** Each fake mirrors its adapter's behavior by hand today (`githubInMemory` alone has
`auth`, `lookupFails` and `branchLookupFails` switches), and nothing checks that the two agree. The
first live Jira create failed after the ticket existed, because a parser was built from help text
(decision 150). A shared suite catches that class of drift on the PR that introduces it.

**Cost.** S per port.
**Risk.** None to users; it only adds tests.

### 4. Opt-in ticket transitions, per org

**What.** A provider may support `transition(key, to)`. An org turns it on in `rig.json` with a
map from rig's moments to its own states, for example:

```json
"tracker": { "some-org": { "kind": "jira", "project": "PROJ",
  "transitions": { "started": "In Progress", "prOpened": "In Review" } } }
```

Unset means today's behavior: comment only. `rig close --dry-run` lists transitions with the other
tracker writes. Done-on-merge stays with the tracker's own automation where an org has it.

**Why.** Moving tickets is the manual step repeated most across orgs, and workflow state ids are
being kept in work notes instead of config. ADR 0001 said rig never transitions because a
workflow is the org's, not rig's. A map the org writes keeps it the org's.

**Cost.** M, plus a new ADR that amends ADR 0001.
**Risk.** Medium. It is an outward write into a shared system. Mitigate with opt-in, the dry run,
and never moving a ticket another open work carries (the same rule as decision 234).

### 5. Validate per-org config, and allow more than one place per org

**What.** The provider's `configSchema` checks `tracker.<org>` when `rig.json` loads, and `rig
doctor` reports a problem as a finding with the file and key. Then, two widenings:

- `projects` (Jira) or `teams` (Linear) as a list, so every prefix an org uses routes without
  guessing.
- A catalogue entry may name its own tracker (`tracker: owner/repo` for GitHub), so `rig new
  --ticket` files an issue about a private repo in that repo instead of the org's public tracker.

**Why.** Config is checked today only at the moment it is used, in four places. Two of the three
setups above outgrew one project or repo per org, and the workaround for the private repo case
is a hand-made issue every time.

**Cost.** S for validation; M for the widenings.
**Risk.** Low for validation, as long as unknown keys warn rather than refuse. Medium for the
widenings: routing rules grow, so they need the same "never guess between two" tests
`trackerOfKey` has.

### 6. Split the GitHub module into host and tracker, and speak rig's own PR states

**What.** `bin/github.mjs` becomes `github-host` (repo, visibility, clone URL, PRs, checks,
review threads, merge, stacks, Pages, labels) and `github-issues` (the tracker port). Core reaches
the host through `providerFor(org, 'host')`, never `github()`. PR and check states are mapped
into rig's own words (`open`, `merged`, `closed`; `passing`, `failing`, `pending`) at the adapter,
before they reach `work.json` or the pure modules. `rig.json` gains an optional `host.<org>` that
defaults to `github`.

**Why.** GitHub is two things in one adapter, and its strings are stored in the record and read in
six modules. That makes a second host a rewrite rather than an addition. No org needs a second host
yet, so do the cheap part (the split, the normalized states, the one entry point) and wait on a
second implementation until a real org asks for one.

**Cost.** L if done at once; M for the split and entry point, M for the state mapping, which
needs a record-format migration.
**Risk.** Medium. It touches PR, stage and close logic, the heart of rig. Do it in stages, each
behavior-preserving, with the scenario tests as the safety net.

### 7. Host conventions as catalogue facts

**What.** Optional catalogue keys a repo can set, read by `rig new`, `rig pr` and `rig attach`:
branch prefix rules (and which prefixes trigger a deploy), PR title format, merge method, a
required commit trailer, the default base branch.

**Why.** Each org has repo rules rig breaks without knowing: a `fix/` prefix that deploys to a
test environment on push, a conventional-title check that fails `rig pr`'s title, rebase-only
merges. They are written in prose today, read by an agent, and missed. This fits philosophy
principle 5: facts belong in code.

**Cost.** M, one key at a time; the deploy-prefix warning is S, since `bin/deploys.mjs` already
reads push triggers.
**Risk.** Low. Each key is optional and absent means today's behavior.

### 8. Auth: keep it outside rig, and say where it comes from

**What.** No change to the principle that rig authenticates to nothing but git. Each provider
declares its credential source (`gh auth`, `twg`'s config, a key file path in `rig.local.json`) and
its `check()` names the fix, including the skill or secrets tool the machine uses to place a key.
Setup asks for a key file path, never a key.

**Why.** It already works for `gh` and `twg`. Linear is the one where a key has to be placed by
hand, and the org above never did. A clear check plus a pointer to how keys are placed on that
machine closes the gap without rig ever holding a secret.

**Cost.** S, inside suggestion 2.
**Risk.** Low.

### 9. CI and docs stay thin

**What.** CI is read through the host port (`checks()`), as now. Deploy triggers stay a reader of
`.github/workflows`, registered by CI kind the way `readers/` registers agent hosts, so a second CI
is one file. Docs stay the agent's job through skills; a catalogue `docs:` target may name its kind
(a repo folder, a wiki, a Pages site) so the skill routes without guessing.

**Why.** Neither has caused friction across orgs. Building ports for them now would break the
rule of three.

**Cost.** S. **Risk.** Low.

### 10. Not yet: plugins loaded from outside the tool

**What was considered.** Provider modules loaded from a data root or a path, or `git`-style
external commands (`rig-tracker-<kind>` on PATH, JSON on stdin and stdout).

**Why not now.** A data root would then carry code that runs on every machine that syncs it,
which is a supply-chain risk rig does not have today. In-tree providers keep one test suite, one
release and zero dependencies. If an org ever needs a tracker that should not live in the public
repo, the external-command protocol is the safer of the two, because it needs nothing loaded into
rig's process. Revisit when that happens.

## Migration path

Each step is one PR, releasable on its own, with no behavior change unless it says so.

1. **ADR 0006: providers are ports.** Record that the rule of three is met for trackers, the port
   shape, and what stays out (external plugins). Docs only.
2. **Contract suite for the three tracker adapters**, as they are today. Tests only (suggestion 3).
3. **Move `createTicket` and its dry run into the providers**, behind `create` and
   `previewCreate`. Jira field resolution moves into the Jira provider.
4. **Move config parsing and validation into the providers**: `parseTrackerFlag`, the schema
   check on load, findings in `doctor` (suggestion 5, first half).
5. **Replace `closes` and key splitting with `can` and `readersCanSee`.** After this, no
   `kind === '…'` remains outside `bin/providers/`; a test greps for it.
6. **Provider `check()` in `init` and `doctor`**, with the capability line per org (suggestion 2).
7. **Split `github.mjs`** into host and issues; one `providerFor` entry point; no direct
   `github()` in `bin/rig.mjs` (suggestion 6, first half).
8. **rig's own PR and check states**, with a record-format migration (suggestion 6, second half).
9. **Opt-in transitions**, with its ADR first (suggestion 4). Behavior change, off by default.
10. **Several projects or teams per org, and a repo's own tracker** (suggestion 5, second half).
    Behavior change for orgs that set it.
11. **Host convention keys**, one at a time, starting with the deploy-prefix warning (suggestion 7).

Steps 1 to 6 are the core of the answer to "the provider pattern is not great" and are worth doing
together as one work with stages. Steps 7 and 8 are the host half and can wait for a reason. Steps
9 to 11 change behavior, so each is its own decision.

![Proposed provider ports](proposed-providers.svg)

## What this review did not look at

- The size of `bin/rig.mjs` beyond the provider boundary. It is 8,000 lines with ambient state
  (`current`), and the help text doubles as the flag schema. Both make changes harder, but neither
  is a provider problem, and moving the tracker and host code out (steps 3 to 7) shrinks it anyway.
- Performance, and the release pipeline.
