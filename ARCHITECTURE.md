# rig architecture

How rig is built today: the parts, how a command runs, how a work moves through its life, and where rig meets the systems outside it. [DESIGN.md](./DESIGN.md) says why each part is shaped the way it is; this page says where it is. Words are used as [GLOSSARY.md](./GLOSSARY.md) defines them.

Line numbers are left out on purpose: they drift with every change. Function names are given instead, so a search finds them.

A review of this architecture, with suggestions for a better provider pattern, is in [docs/architecture/review.md](./docs/architecture/review.md).

## The shape in one paragraph

rig is a zero-dependency Node CLI. One file, `bin/rig.mjs`, holds the dispatcher and all 33 commands. Around it sit small modules of two kinds: **pure modules** that decide (what phase a work is in, whether it can close, which stage sits on which) and **seam modules** that touch the world (git files, the data root checkout, mirrors and worktrees, `gh`, `twg`, the Linear API, agent session files). State lives in three places: the **installation** (the tool), one or more **data roots** (the committed knowledge) and the **work root** (disposable worktrees). Agents drive rig through the shell; rig never calls an agent host.

![Component view](docs/architecture/components.svg)

## The three roots

| Root | What it holds | Committed? |
|---|---|---|
| Installation (`toolRoot`) | `bin/`, `readers/`, `prompts/`, `templates/`, `skills/`, and the gitignored machine file `rig.local.json` | yes, public |
| Data root | `rig.json` (orgs, tracker and host per org, format stamp), `catalog/<org>/<repo>.md`, `orgs/<org>.md`, `work/<id>/` (`work.json`, `context.md`, `notes.tsv`, `struggles.tsv`, `handoff.md`, `qa.md`, rollout plan) | yes, private |
| Work root | `<id>/` with one worktree per repo, a generated `AGENTS.md`, `.rig/id`; `.mirrors/<org>/<repo>.git`; `.rig/` caches | no, rebuildable |

`bin/roots.mjs` owns both config files. `load()` merges the machine half (`rig.local.json`: paths, identities, secrets sources, `linear.keyFile`, `jira.keyFile` and `jira.sites`, session sources, the data root registry) with the org half (`rig.json`: `orgs`, `tracker`, `host`, `freshness`, `personal`, `writtenBy`). Keys are split by `MACHINE_KEYS`, `ORG_KEYS` and `MACHINE_ONLY`, so a secret source never lands in a committed file.

A machine can know several data roots (`dataRoots` in `rig.local.json`). `chooseRoot()` picks one per command, first hit wins: `--data`, `RIG_DATA_ROOT`, the work in hand (`--work` or the folder's `.rig/id`), the repos named with `--repos` (by catalogue), the folder being inside a data root, the repo at the folder, the current root, the only root. All roots share one work root, so a work id is unique across them.

## How a command runs

1. `bin/rig.mjs` starts, builds an invocation with `invocationOf()` (cwd, env, output sinks, the lock clock, the tracker adapter getters) and calls `run(argv, io)`. `run` swaps the module-level `current` in and out, which is what lets tests run rig in-process.
2. `invoke()` looks the command up in `cmds`, parses flags with `parseArgs()`, and validates them with `flagsOf()`, which reads the command's own help text: the help is the flag schema.
3. A mutating command (`mutates()`) first runs `prepareDataRoot()`: take the data root lock, fetch, fast-forward, then check the record-format write gate (`checkWriteGate()`).
4. The command runs. It reads with `config()`, `where()` and `loadWork()`, writes with `saveWork()` (record, context doc header and the generated `AGENTS.md` together), and marks a commit with `commitAs()`.
5. If a commit is pending, `commitDataRoot()` takes the lock again, commits everything and pushes with a rebase. A failed push warns and does not undo the work.
6. `freshnessEpilogue()` may start a detached child to refresh the freshness cache.

Errors: a `RigError` (from `die()`) is a refusal, printed as one line. A `TrackerError` (and its `GithubError`, `JiraError`, `LinearError` subclasses) is a refusal from outside, and most callers wrap the call in `trackerFailure()` so it becomes a warning. Any other exception is a bug: it propagates and skips the commit.

Every subprocess goes through one `exec()`. Remote git calls carry `NO_PROMPT_ENV` (`bin/remote-env.mjs`), so nothing ever waits on a password prompt.

## The work record and its phases

`work.json` holds what nothing could observe later: id, title, type, branch, tickets (or the declined decision), the stops chosen, repos with their branches and PR facts, stages, attempts, chats, the outcome, and the gate dates (`designedAt`, `reviewedAt`, `learnedAt`, `documentedAt`, `closedAt`, `abandonedAt`). `recordShapeProblem()` checks the shape; `loadWork()` upgrades older shapes on read.

The phase is derived, never stored. `bin/phase.mjs` (`phaseOf()`) reads the gates and the PR facts and answers planning, designing, building, reviewing, landing, or a terminal closed or abandoned. `bin/workstate.mjs` (`workState()`) is the one table that says whether a work is finished and safe to close. `bin/next.mjs` (`nextFor()`) turns the same facts into offers for `rig next`; it never blocks.

The record format is the major version (ADR 0002). `bin/version.mjs` counts the files in `bin/migrations/` to get it; a migration may only change `rig.json`, so work records are upgraded in `loadWork()`.

## The life of a work

![Life of a work](docs/architecture/life-of-a-work.svg)

- **`rig new`** checks the ticket decision (`--key`, `--ticket` or `--no-ticket` whenever any org has a tracker), fetches the brief for a `--key` from its tracker, creates the record and the context doc from `templates/context.md`, creates a ticket for `--ticket` (`createTicket()`), and attaches each `--repos` repo.
- **`rig attach`** fetches the repo's bare mirror and cuts a worktree on the work branch (`bin/worktrees.mjs`). It sets the git identity, copies secrets, drafts a catalogue entry when none exists, and names push-triggered workflows (`bin/deploys.mjs`).
- **`rig stage`** declares slices of the work as stacked branches. `--cut` makes one, `--link` registers open stage PRs as a GitHub stack (`gh stack`), `--land` merges reviewed stage PRs into the work branch, the only merge rig makes. The order of a stack is derived from git (`stackOf()` in `bin/stages.mjs`), never stored.
- **`rig attempt`** cuts sibling branches (`<branch>@n`) to try a change several ways, then keeps one.
- **`rig pr`** opens one PR per repo from the work branch to its base. The body is built by `prBody()`: the context doc's `## Pull request` section, lifted as it is, with ticket lines (`Fixes` only where merging that PR lands the work) and the stage table. `--refresh` rewrites open PRs from the record.
- **`rig next`**, **`rig save`**, **`rig note`** record gates and decisions along the way.
- **`rig close`** reads each repo's state, refuses while anything is unfinished, records the terminal PR facts, removes the worktrees, drops merged branches from the mirrors, and writes back to the tickets (`ticketWrites()`, `stageWrites()`, `writeTickets()`): a comment on each, a close only where the tracker is GitHub, and a move (`plannedMove()`, `moveTicket()`) only where the org maps `landed` in `transitions` and every PR merged, made before the comment so the comment's last line (`footerFor()`) says what it did. `rig new` and `rig ticket` move a ticket they bind where the org maps `started`, and `rig pr` where it maps `prOpened` and the run opened a PR. A ticket another open work carries, or the own ticket of a work that declined one (`--no-ticket`), is never moved, though a ticket `rig stage --key` gives one of its stages still moves at `landed`, a move goes forward only, and a failed move is a warning (ADR 0007).
- **`rig reopen`**, **`rig tidy`**, **`rig restore`** undo a close, clear leftovers, and rebuild a work's folder on another machine.

## Sync

The data root is an ordinary git checkout shared by every work on the machine. `bin/checkouts.mjs` does the mechanics and returns named outcomes: `fetch`, `fastForward`, `commitAll`, `pushRebasing`, and an advisory lock file in the checkout's git directory (30 seconds of waiting, stale after 5 minutes or a dead pid). The lock is held around the fast-forward and around the commit and push, never around the command itself. `bin/gitfs.mjs` reads HEAD and refs from git's files without spawning git. Mirrors are bare clones under the work root, fetched on demand; their remote URL comes from the org's host's `cloneUrl()` (`bin/hosts/`), handed to `bin/worktrees.mjs` by `trees()`.

## Where rig meets the outside

![Provider boundaries](docs/architecture/provider-boundaries.svg)

| System | Module | Reached through | Auth | What rig does |
|---|---|---|---|---|
| Git remotes | `bin/worktrees.mjs`, `bin/checkouts.mjs` | `git` | the machine's git credentials | mirror, fetch, push the data root |
| GitHub (host) | `bin/hosts/github.mjs` over `bin/github.mjs` | `gh` CLI, `gh api` GraphQL | `gh auth` | clone URL, repo lookup and visibility, PRs, checks rollup, merge, stacks, labels, Pages, data repo create, web URLs |
| GitHub Issues (tracker) | `bin/providers/github.mjs` over `bin/github.mjs` | `gh` | `gh auth` | create, comment, close |
| Jira through twg (`via: "twg"`, the default) | `bin/providers/jira.mjs` over `bin/jira.mjs` | `twg` CLI (ADR 0001) | twg's own config | fetch, create (with fields, parent, sprint, components), comment, transition where the org maps it |
| Jira through REST (`via: "rest"`) | `bin/providers/jira.mjs` over `bin/jira-rest.mjs` | Jira Cloud REST API v3 and Agile 1.0 at `tracker.<org>.site`, requested by a `node` child; bodies as ADF (`bin/markdown-adf.mjs`) | `JIRA_EMAIL` and `JIRA_API_TOKEN`, or `jira.keyFile`; sent only to an Atlassian Cloud site or one `jira.sites` lists | the same as through twg |
| Linear | `bin/providers/linear.mjs` over `bin/linear.mjs` | GraphQL, posted by a `node` child | `LINEAR_API_KEY` or `linear.keyFile` | fetch, create, comment, transition where the org maps it |
| CI | `bin/hosts/github.mjs`, `bin/deploys.mjs` | GitHub's check rollup; `.github/workflows` files | as GitHub | read PR checks; name push-triggered deploys |
| Agent hosts | `bin/sessions.mjs`, `readers/*.mjs` | local session files | none | read transcripts for retro, struggles, chats |
| Docs | `skills/rig-docs` | the agent's own tools | the agent's | rig supplies the targets; the skill writes |

**Choosing a tracker.** Each org names one tracker in `rig.json`:

```json
"tracker": {
  "some-org":  { "kind": "github", "repo": "owner/tracker-repo" },
  "other-org": { "kind": "jira", "project": "PROJ", "type": "Story", "fields": { "assignee": "me" }, "board": 12 },
  "rest-org":  { "kind": "jira", "project": "ABC", "type": "Task", "via": "rest", "site": "acme.atlassian.net" },
  "third-org": { "kind": "linear", "team": "TEAM" },
  "fourth-org": { "kind": "none" }
}
```

**The tracker port (ADR 0006).** Each kind rig.json can name is one provider module in `bin/providers/`: `github.mjs`, `jira.mjs`, `linear.mjs` and `none.mjs`, each a `make({ adapter })` factory over a getter for its adapter. `bin/providers/index.mjs` is the registry (`trackerProviders()`) and the header listing every member of the port. A provider declares what its tracker can do in `can` (`fetch`, `create`, `comment`, `close`, `transition`, `fields`, `parent`) and answers the rest: its part of the `--tracker` flag (`parseFlag()`), what its `tracker.<org>` entry lacks (`configProblems()`), the routing facts (`claims()`, `owns()`, `placeOf()`), whose visibility decides a context-doc link (`linkScope()`), the create and its dry run (`previewCreate()`, `prepareCreate()`, `create()`), `fetch()`, `comment()`, `close()`, `transition()` (ADR 0007: forward only along the path an org's `transitions` maps one of rig's moments to, by the transitions the tracker offers, through `planTransition()` and `walkTransitions()` in `bin/providers/transitions.mjs`; Linear sets the last state directly), and its presence check for `rig init` and `rig doctor` (`check()`). Jira field resolution (`resolveJiraFields()`, `JIRA_SYSTEM_FIELDS`, sprint and components) lives in the Jira provider. A provider may offer more than one way in (`vias`): the Jira provider is made over both its adapters and picks the one each org's `via` names, twg when it names none; `via(config)` says which for doctor, and `check(config, org)` checks that one. Providers return data and throw `TrackerError` or `RigError`; `bin/rig.mjs` does the printing, keeps the ticket body's shape (`ticketBody()`) and the link decision (`linkOrSay()`), and names no tracker that holds tickets (`github`, `jira`, `linear`) nor calls a tracker adapter, which `test/tracker-contract.test.mjs` checks by reading it. Its `'none'`, `'ambiguous'` and `'unknown'` checks are routing outcomes `trackerOfKey()` answers.

`trackerOfKey()` in `bin/trackers.mjs` routes a key by what the providers answer: a key that names its own place (`owner/repo#n`) is that provider's; a `PREFIX-n` key goes to the org whose Jira `project` or Linear `team` claims the prefix, else to the one kind the work's orgs keep, else to the one kind the data root keeps. It never guesses between two. `trackerFor()` picks the org for `rig new --ticket`, and `createTicket()` hands the create to that org's provider.

**Checks.** A provider that reaches a tool or a key answers `check()` with `{ ok, tool, line, fix }`: GitHub asks `gh auth status`, Jira through twg reads `twg --version` and flags a twg older than 1.3, Jira through REST asks whether a site is set and an email and token are placed (no request, so doctor stays offline), Linear asks whether a key is placed (`LINEAR_API_KEY` or `linear.keyFile`) and never carries the key. Each is asked once per run. `doctorSnapshot()` puts each org's provider (label, `via`, what it `can`, its check) on the org, and `bin/doctor.mjs` words it, staying pure. `rig init` warns with the same checks.

**The host port (ADR 0006, "The host is a port too").** The VCS host is a port of its own beside the tracker port. `bin/hosts/` holds one module per kind of host (`github.mjs`) and the registry (`index.mjs`, whose header lists every member). A host answers its URLs with no adapter (`cloneUrl()`, `webRemote()`, `specOf()`, `prFromUrl()`, `prUrlShape`, `changelogUrl()`) and passes the rest to its adapter: `auth()`, the repo calls (`repo()`, `repoExists()`, `clone()`, `createRepo()`), the pull request calls (`prForBranch()`, `prsOnto()`, `prByNumber()`, `prTimeline()`, `createPr()`, `editPr()`), review and readiness (`prReview()`, `prReadiness()`, `mergeQueue()`), merges (`mergePr()`, `mergeStack()`), stacks and labels (`stacks()`, `stackTool()`, `linkStack()`, `labels()`) and Pages (`pagesSite()`, `putPage()`, `commitExists()`). GitHub's host and the GitHub Issues provider stand on the one `gh` adapter. `bin/rig.mjs` reaches a host only through `hostFor(org, config)`, which reads `host.<org>` (the org without case; GitHub when absent) from the config of the data root holding the org, always passed by the caller (`pageOutside` reads the root holding the PR's org, `rig tidy` each work's own root), or through `host()` for the data root's own repo (visibility, Pages site, page writes, clone, create) and for what is this machine's (`gh auth status`, `stackTool()`). It calls no `github()` and writes no GitHub URL, which `test/host-contract.test.mjs` checks by reading it. Every pull request state reaches the core in rig's words (`open`, `merged`, `closed`; checks `passing`, `failing`, `pending`; GLOSSARY.md, "PR state"), mapped from GitHub's in `bin/hosts/github.mjs`, and the same test fails on a GitHub state written anywhere in `bin/` but `bin/github.mjs` and `bin/hosts/`. A `host.<org>` with a kind rig does not know, or a `host` that is not a map, is a doctor warning and a refusal at the first call to that host, and `rig pr` resolves every repo's host before it opens any PR; a top-level `kind` and an entry for an org rig.json does not list are doctor warnings. `bin/release-gather.mjs` keeps its own `gh` adapter: it runs in rig's release workflow, outside any data root.

```json
"host": {
  "some-org": { "kind": "github" }
}
```

**Adapters and fakes.** Each external module exports a real adapter and an in-memory one: `githubViaGh` and `githubInMemory`, `twgViaCli` and `twgInMemory`, `jiraViaRest` and `jiraRestInMemory`, `linearViaApi` and `linearInMemory`. `adapterResolver()` picks the fake when `RIG_FAKE_GITHUB`, `RIG_FAKE_TWG`, `RIG_FAKE_JIRA_REST` or `RIG_FAKE_LINEAR` names a JSON state file, and `persistFakeTrackers()` writes the state back. `RIG_FAKE_REMOTES` swaps every host's clone URLs for a folder of bare repos, so git runs for real without a network. Unit tests feed the real adapters a canned `exec` with answers of the shape the real CLI gives. `test/tracker-contract.mjs` holds the cases every tracker provider passes, and `test/tracker-contract.test.mjs` runs them over each provider's in-memory adapter and over its real adapter with canned answers. `test/host-contract.mjs` and `test/host-contract.test.mjs` do the same for every host.

**The other port-shaped seam.** Session readers: `readers/claude-code.mjs` and `readers/codex.mjs` each export `meta` and `events`, `bin/sessions.mjs` registers them by host name, and nothing else in `bin/` knows a host. The tracker and host ports follow the same pattern. None loads code from outside the tool (ADR 0006).

## Prompts, templates and skills

- `prompts/*.md` are printed by `rig prompt <name>`: the setup, new-work, select-repos and pickup interviews. Judgment lives here, facts live in `bin/` (philosophy principle 5).
- `templates/*.md` scaffold the context doc and the rollout plan.
- `skills/*/SKILL.md` ship with the tool and are linked into agent hosts by whatever manages the machine. Outward work rig does not do itself (Confluence pages, ticket transitions an org has not mapped, change requests) is done by the agent through skills like these or the org's own.

## Tests

`node --test`, no dependencies. `test/harness.mjs` (`makeInstall()`) builds a temporary installation with isolated git config and stripped `RIG_*` variables, and runs rig in-process with `run(argv, io)` where it can. Pure modules are tested from object literals. Scenario tests walk one machine through a sequence of commands. Mirrors, worktrees and data roots are real git in temp folders. CI runs the suite on Linux and, in eight shards, on Windows (`bin/shards.mjs`).

## Module map

| Module | Kind | Job |
|---|---|---|
| `rig.mjs` | orchestration | dispatcher, all commands, most policy glue |
| `roots.mjs` | seam | config files, data root registry and choice |
| `checkouts.mjs`, `gitfs.mjs` | seam | data root sync and lock; reading git files |
| `worktrees.mjs`, `remote-env.mjs` | seam | mirrors, worktrees, the remote URL seam, no-prompt env |
| `github.mjs`, `jira.mjs`, `jira-rest.mjs`, `linear.mjs`, `cli.mjs`, `http.mjs` | seam | external adapters, their CLI helpers, and the HTTP child and key files the API adapters share |
| `markdown-adf.mjs` | pure | markdown to ADF for what rig writes to Jira's REST API, and ADF back to text |
| `trackers.mjs` | routing | key to tracker, by what the providers answer |
| `providers/` | seam | the tracker port: one provider per kind, and the registry |
| `hosts/` | seam | the VCS host port: one host per kind, its URLs, and the registry |
| `sessions.mjs`, `extract.mjs`, `redact.mjs` | seam and pure | agent transcripts, extracts, secret redaction |
| `version.mjs`, `migrations/` | seam | record format and `rig.json` migrations |
| `phase.mjs`, `workstate.mjs`, `stages.mjs`, `attempts.mjs`, `next.mjs` | pure | phase, finish state, stacks, attempts, offers |
| `doctor.mjs`, `dash.mjs`, `deploys.mjs`, `prpage.mjs`, `catalog-graph.mjs`, `contextdoc.mjs`, `freshness.mjs` | pure | findings, dashboard, push triggers, reading pages, impact graph, context doc checks, freshness rules |
| `release.mjs`, `release-gather.mjs` | pure and seam | rig's own releases (ADR 0004) |
| `relay.mjs`, `shards.mjs` | tools | catalogue command relay; CI sharding |

`rig.mjs` imports every module; nothing but tests imports `rig.mjs`. The pure modules import almost nothing, which keeps the hard logic testable without the world.
