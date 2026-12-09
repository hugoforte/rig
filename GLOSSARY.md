# rig

A harness that assembles one git worktree per repo for a piece of cross-repo work and keeps the durable knowledge about that work in a committed data root.

## Language

**Work**:
One cross-repo unit of effort: a ticket, a multi-ticket change, a migration, or a spike. Identified by a local slug.
_Avoid_: story, task, project

**To rig** (verb):
To set up a piece of work with rig: `rig new` to start the record, then `rig attach` per repo. A work is rigged; a repo is attached to one.
_Avoid_: spin up, bootstrap, onboard

**Catalogue**:
Committed, hand-corrected knowledge about an org's repos, one file per repo.
_Avoid_: inventory, registry

**Org doc**:
What an org is trying to do, in its own words: `orgs/<org>.md` in the data root, under the four headings AGENTS.md's "The org doc" names. Every work reads the docs of its repos' orgs. Absent means no constraints.
_Avoid_: charter, mission statement, org config (it is prose, not settings)

**Mirror**:
A bare clone rig owns, from which worktrees are cut.
_Avoid_: cache, clone

**Data root**:
The committed checkout holding the catalogue, the work records and `rig.json`. Private when the tool is public. An installation may know several — personal, public and employer knowledge are separate repos because they have separate readers — and each answers to a **name**, which selects which knowledge is in hand and never anything else. The name is a name: there is no noun for "a data root and its name together", and `profile` is rejected for it because it reads as settings, which is the one thing a name must not carry.
_Avoid_: knowledge repo, rig-data (that is its conventional name, not the concept), profile, workspace

**Current data root**:
The name in `rig.local.json` that says which data root a command reads when nothing else does, moved by `rig use`. Last in the resolution order, after `--data`, `RIG_DATA_ROOT`, the work the command names or runs in and the repo or data root checkout it is about — so it decides only for the commands that have no work to anchor them, and those say when it did.
_Avoid_: active profile, selected root, default (that is the name of the one-root form)

**Direction**:
Which way a `talks_to` relationship runs, written on the item beside its `how` and named for the answer rather than the arrow: `downstream` means a change in this repo can break that one, `upstream` is the other way, `both` is both. Optional; absent means unstated, which is not the same as both ways. Either end may state it, and rig reads it relative to whichever end is asking.
_Avoid_: in/out (ambiguous on a bus, where the calls and the data run opposite ways), depends_on, arrow

**Observed graph**:
Which repos have been attached to the same work, counted across the work records. Derived from what happened rather than written down, so it cannot be wrong about the past — and it can only ever see repos already worked on together. Read beside the **declared graph** `talks_to` makes; a pair the records keep making with no `talks_to` line between them is an entry missing an edge.
_Avoid_: co-occurrence, implicit graph, inferred dependency

**Disagreement**:
Two catalogue entries making different claims about one relationship's direction. Reported by `rig impact` and never resolved by choosing a side, because which entry is right is not rig's answer.
_Avoid_: conflict, mismatch, error

**Tracker**:
The ticket system an org uses: GitHub Issues, Jira, Linear, or none. Configured per org in `rig.json`, and the only thing that says where a ticket is told.
_Avoid_: issue tracker, Jira (when the kind is not fixed)

**Ticket**:
The record of a work in the org's tracker. A GitHub issue, a Jira work item or a Linear issue. A work has zero or more.
_Avoid_: issue, story, work item (those are tracker-specific names for the same thing)

**Key**:
A ticket's identifier: `PROJ-42` for Jira and Linear alike, `owner/repo#7` for GitHub. The `PROJ-42` shape says nothing about which tracker holds it; the org's tracker does. Only that shape goes in a branch name.
_Avoid_: ticket number, id

**Provider**:
The module that speaks for one kind of tracker, behind the one port every tracker implements (`bin/providers/`, ADR 0006). It declares what the tracker can do (`can`) and does it over its adapter; nothing outside it names the kind.
_Avoid_: plugin, integration, driver

**Host**:
Where an org's repos live and their pull requests are reviewed and merged, behind the one port every host implements (`bin/hosts/`, ADR 0006). GitHub is the only one, and the default when `rig.json` names no `host.<org>`. Not an agent host, which is where agent sessions run.
_Avoid_: forge, remote, platform

**PR state**:
What a host says of a pull request, in rig's words whichever host said it (DESIGN.md decision 244). Its state is `open` (a draft included: being a draft is a flag of its own), `merged`, or `closed` without merging. Its checks, the head commit's rolled up, are `passing`, `failing`, or `pending` (running, or required and not yet reported), and null where none are set up. Its review decision is `approved`, `changes-requested` or `review-required`, null where no rule asks for one, and whether it merges cleanly is `mergeable`, `conflicting` or `unknown`.
_Avoid_: status, GitHub's own words (`OPEN`, `SUCCESS`) anywhere but its host module

**Way in**:
How rig reaches an org's tracker, named by `via` in `rig.json`: `twg` or `rest` for Jira, the default when `via` is absent being the first the provider lists. The provider picks its adapter by it.
_Avoid_: backend, transport, client

**Transition**:
A move of a ticket to another state in its tracker's workflow. rig makes one only where the org maps one of rig's moments (`started`, `prOpened`, `landed`) to its own state names in `tracker.<org>.transitions` (ADR 0007); otherwise it comments and leaves the state alone.
_Avoid_: status change, workflow step

**Declined ticket**:
The recorded decision that a work in a tracked org deliberately has no ticket. Distinct from a work whose tickets are merely absent.
_Avoid_: ticketless, none

**Gate**:
A decision recorded at a point in a work's life: ticket decided, repos confirmed, design agreed (with the adversarial-review choice), adversarial review done, lessons reviewed, user docs updated, closed. Lessons reviewed and user docs updated may be passed after the close. A gate that has been passed is recorded with its date — the only lifecycle facts stored, because nothing can observe them after the fact. Whether the agent waited for the human at it is the separate question of the **stop**.
_Avoid_: step, checkpoint, phase

**Stop**:
A gate where the agent waits for the human before going on: the ticket decision, the repo set, the design gate, the lesson review and the user-docs edit. A work may choose not to stop at the repo set or the design gate; the agent then decides that gate itself, and the record says it was the agent's. A gate that is not a stop is still a gate.
_Avoid_: checkpoint, pause, approval, gate (the decision, not the waiting)

**Pickup**:
A session taking a work over from the handoff the last one left, trusting the trail rather than redoing it: read the handoff, the context doc and `rig status`, check once only what the next step stands on, and name the resume point. It has begun with its first commit.
_Avoid_: resume (that is the point it names), onboarding, catch-up

**Note**:
One decision a session took along the way, kept as a row of a work's `notes.tsv`: when, the stage, what was chosen or done, why, a pointer at the evidence a reviewer can open, and the result. Appended by `rig note` and never edited. The context doc keeps the decisions that shaped the design; the notes keep every one.
_Avoid_: decision (that is a gate), journal, log (a commit log is something else)

**Transcript**:
The record an agent host keeps of one session: what was said and done in it. A work's are the sessions that ran in its folder, ran on one of its branches in a checkout of one of its repos, or name its folder in what they did, found through the machine's `sessions` and read by a **reader**. Read by the lesson review for the corrections that never reach a commit, and its date is how `rig close`, `rig detach` and `rig tidy` tell a session may still be at work in a worktree.
_Avoid_: log (a commit log is something else), chat, history

**Reader**:
The one module that knows an agent host's session files, under `readers/`: it says where and when a session ran and what it did, and gives the session as rig's events. `bin/` knows no agent host; a machine names a reader for each place its hosts keep sessions.
_Avoid_: adapter, parser, plugin

**Extract**:
One session as a reader can afford to read it: what the user said and what the assistant had just said, interrupts, denials, errors, irreversible commands and gaps, redacted. Printed by `rig sessions --extract`, never stored.
_Avoid_: digest (that explains what landed), summary, log

**Struggle**:
Something that kept going wrong in a session — the user stepping in, a command tried again and again, an assumption put right — kept as a redacted row with the session it was in and the kind of fix it wants. A work's are in its `struggles.tsv`; a session in no work's are in the user's own root, by month and machine. A `read` row says a session was read. What a retro keeps instead of the sessions, which do not last.
_Avoid_: lesson (that has a home), friction, finding

**Retro**:
A look back over a period, a month by default, for the struggles that recur across works, and whether last period's fixes held. Personal over one machine's sessions, company over a data root's struggles. Distinct from the lesson review, which reads one work.
_Avoid_: retrospective meeting, review, post-mortem

**Frontier**:
The lowest stage of a work that has not landed and was not withdrawn: the only stage that matters until it lands. The stages stacked above it are **waiting** on it.
_Avoid_: current stage, active stage, head of the stack

**Stale base**:
A base that has moved past a pull request's branch, named beside a failing check as a possible cause: a failure in code the diff never touched may be the base's, which merging the base in fixes and a fresh run does not. A moved base alone is ordinary, and proves nothing about a failure.
_Avoid_: out of date, behind (that is a count), conflict (that is a merge that cannot be made)

**Verified**:
A repo whose checks last passed at the diff it carries now. `rig check --run` records a pass with the patch it ran at; a diff that changed since makes it **stale**, and a repo with no pass recorded is **not verified**. A fact about a patch, not about a head: a rebase that leaves the diff alone keeps it.
_Avoid_: green, tested, passing (that is the run, not the record)

**Reading page**:
One self-contained HTML file for one big pull request, a work branch's, a stage's, an adopted one's or any other's, written by the `rig-pr-page` skill and published with `rig page --publish` to the data root's Pages site: its parts and connections, its behaviour before and after, and every changed file, linked both ways. A snapshot of one commit, and a companion to the PR's body. Offered, never required.
_Avoid_: review page, PR site, docs (that is the user docs), preview

**Adopted PR**:
A pull request of a work's on a branch that is neither the work branch nor a stage, such as a layer of a stack GitHub holds, checked out outside the work's worktrees, which `rig page <url> --adopt` records as the work's. Its branch is recorded, so a new PR on it is adopted too. For its reading page it is the work's like a stage's; it lands nowhere rig lands anything.
_Avoid_: side PR, imported PR, stage (a stage merges into the work branch)

**Adversarial review**:
A review of a work's pull request by a reviewer told to find what is wrong with it, who fixes what it finds and pushes. Whether a work gets one is decided at the design gate; that it happened is the reviewed gate. Distinct from the review threads already on the PR, which are read off GitHub.
_Avoid_: hardening, second review, audit

**Phase**:
The part of the lifecycle a work is in now: planning, designing, building, reviewing, landing, and the terminal closed or abandoned. Always derived — from the repos attached, the branches, the PRs, and the gates recorded — and never stored, so it cannot go stale. Active phases are present participles; terminal ones are past.
_Avoid_: stage (that is scope), status, step, state

**Abandoned**:
The recorded decision to stop a work without finishing it. Terminal, like closed, unless reopened, and distinct from closed: closed means the work landed. Recorded as a date, and the teardown is the same one — minus the checks that ask whether it landed, and keeping the one that protects uncommitted changes.
_Avoid_: cancelled, dropped (that is a stage withdrawn from the plan), dead, stale

**Reopened**:
A close or an abandon undone because it was a mistake. The work is open again and its phase is derived as before; the close it undid is kept beside the date of the reopen, so the record still says what happened. Not a gate.
_Avoid_: restored (that is a folder rebuilt from the record), revived, unclosed

**Outcome**:
What changed for someone once a work landed, and why that is good, in a sentence or two a person outside the work can read. Recorded with its date, like a gate, because nothing can derive it later; not a gate, since nothing stops for it. Saying it again replaces it.
_Avoid_: summary, result, release note

**Chat**:
A conversation in an agent host that works on a work, recorded on the work by the link the host gives it. A work keeps every chat that took it on, oldest first, and the newest is the current one. rig stores the link and never calls the host.
_Avoid_: thread (a host's word for it), session (the transcript a host keeps on disk)

**Earlier works**:
The works that touched a repo and closed in the 90 days before a work's last mutating command, at most ten, listed under that repo in the generated work file: an index of close date, id, title and outcome, whose context docs and notes the agent reads on demand. Read from the work's own data root only.
_Avoid_: history, prior art, related work

**Digest**:
An explanation of what landed — a work, a repo, an org or a period — written for a reader at the altitude asked for, grouped by theme, every claim linked to the pull request or ticket it rests on. Written from the records each time and never stored, like the dashboard.
_Avoid_: report, changelog, release notes, summary

**User docs**:
How the product works now, written for its users and kept with the product — a repo's docs or a Confluence page — which a work edits once it has landed. The present, where a digest is the history. A repo's catalogue entry names where they live, its **docs target**.
_Avoid_: documentation (too wide), release notes, help (one kind of it)

**QA evidence**:
The steps walked on a deployed environment and what was seen, kept in a work's `qa.md` beside its context doc. A record of what happened, not a plan; the rollout plan's UAT steps are the plan.
_Avoid_: test results, UAT plan, sign-off

**Stage**:
A delivery slice of a work: one coherent piece of scope, carried by a branch and reviewed on its own. Stages are stacked — the first on the work branch, each one after it on the stage before — and merge down into the work branch. A work has no stages until it declares them. A declared stage may be **withdrawn** from the plan — **dropped**, with a reason, or **replaced** by another stage — and is then kept with the date, never deleted. Never used for a gate.
_Avoid_: phase (that is lifecycle), slice, milestone, increment, child work

**Attempt**:
One of several ways of building a stage, or the work branch, tried at the same time: a sibling branch, `<branch>@<n>`, with a worktree of its own, `<repo>@<n>`, beside the repo's. The attempts on one branch are a **set**. A set is open until one attempt is **kept**, which fast-forwards the branch to it, or until all are **dropped**. Either way the rest are discarded and the reason goes in the notes.
_Avoid_: variant, candidate, experiment, spike, fork

**Work branch**:
The branch a work's changes land on, cut from the base branch in every attached repo and sharing one name across them. Stages stack on it; one PR per repo takes it to the base branch at the end.
_Avoid_: feature branch, integration branch, the work's base branch

**Base branch**:
What a branch was cut from and what its PR targets — a relation, not a name for any particular branch. The work branch's base is the repo's default branch; a stage's base is the branch below it in the stack.
_Avoid_: parent branch, target, trunk

**Agreement point**:
The moment a gate is passed. Where rig commits and pushes the data root.
_Avoid_: checkpoint, sync point

**Tool**:
The rig repo itself, as distinct from any checkout of it. The thing a release is a release of.
_Avoid_: rig (when the checkout is meant), binary

**Installation**:
One checkout of the tool on one machine, with its `rig.local.json`. Distinct from the tool (the repo) and from the data root.
_Avoid_: copy, instance

**Finding**:
One thing `rig doctor` has to say about an installation: a verdict, the line it says, and whether it counts toward the exit code. Counting is a separate question from severity — a data root waiting for `rig save` and a draft catalogue entry both warn without counting.
_Avoid_: check (that is the question, not the answer), problem, issue, error

**Work root**:
The disposable tree worktrees are assembled under, with the mirrors and caches beside them. Machine-owned; nothing in it is durable. One per installation, shared by every data root it knows — which is why a work id is unique across all of them, and why the checks `rig doctor` makes of it are asked once against every root's records together.
_Avoid_: workspace, scratch

**Freshness**:
How far something committed is behind what it describes — an installation behind the remote it was cloned from, a catalogue entry behind the repo it names. Measured, cached, and reported — never acted on without asking.
_Avoid_: staleness, drift (those name the problem, not the measure)

**Refresh**:
The detached process a command leaves behind to measure freshness. It writes a cache; the next command reads it. The refresh never speaks.
_Avoid_: check, poll, background job

**Record format**:
The shape of the records in the data root. The major version is this number and nothing else, derived from the migrations list.
_Avoid_: schema, version (when the format is meant)

**Migration**:
A record-format change, carried by a major version and run by `rig update`. Record-only and idempotent: it rewrites the data root and never touches a worktree.
_Avoid_: upgrade, schema change

**Write refusal**:
The refusal that stops a rig writing a record format it has never seen. Mutating commands refuse; read-only ones carry on. Not a gate — nothing is asked, and the only way past it is `rig update`.
_Avoid_: write gate, lock, block, version check

**Save**:
Committing and pushing the data root, including edits made outside rig. `rig save` is the explicit form; every mutating command does it implicitly, unless another command holds the data root lock past the wait.
_Avoid_: check in, sync, snapshot

**Data root lock**:
The file in the data root's git dir that a mutating command holds while it fast-forwards the data root and while it commits and pushes it, so two commands never move it at once. Advisory: taken over when its holder has gone, and gone past when it cannot be made. The one thing in rig called a lock.
_Avoid_: mutex, semaphore

**Release**:
A version of the tool, tagged `v1.2.3` and published with notes assembled from the pull requests it contains. What a checkout is named by when it stands on one.
_Avoid_: version (when the published thing is meant), build, tag (that is how a release is recorded)

**Bump**:
The size of the version move a pull request asks for: minor, patch, or none. Read from the branch prefix, overridden by a `release:` label. The major is never a bump — it is derived from the migrations.
_Avoid_: increment, version change
