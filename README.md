# rig

A change rarely stays in one repo. A feature touches a service, the API in front of it and the UI that calls it. Getting set up means finding each repo, cutting a branch in each with the same name, and keeping the picture of how they fit together in your head. Do that by hand for long enough and you have worktrees scattered in different places, clones you forgot about, and branches nobody remembers the reason for.

rig is a cross-repo work harness: name a piece of work, attach the repos it touches, and rig gives you one folder with a worktree per repo, all on one shared branch. What is durable about that work — which repos, why, what was decided — lives in a committed **data root** beside the tool, and every command that changes a work commits it at that moment.

```powershell
irm https://raw.githubusercontent.com/hugoforte/rig/main/install.ps1 | iex
```

```bash
curl -fsSL https://raw.githubusercontent.com/hugoforte/rig/main/install.sh | sh
```

Then one command starts a work:

```powershell
rig new search-filters --title "Add filters to search" --key PROJ-42
```

From there: `rig attach api` adds a repo, once per repo; `rig status` shows every worktree live; `rig next` says what is available now; `rig close` takes the worktrees away and keeps the record. Before the first work, `rig init` sets rig up once — see [Setting up](#setting-up) — and `rig doctor` checks the rest for you.

rig is developed with rig: every piece of work behind the commits in this repo has a record in a rig data root.

## You, or your agent

rig is built to be driven by an AI coding agent. The agent runs the commands and writes the work's notes; rig stops it at the decisions that are yours — whether there is a ticket, which repos, whether the design is agreed, and later what the work taught and what the user docs should say — and `rig next` tells either of you what is available from where the work stands.

- **On your own:** run the commands in [Setting up](#setting-up). Every one works by hand, and nothing below needs an agent.
- **With an agent:** link rig's skills into your agent host — symlink each folder under `skills/` into its skills directory (`~/.claude/skills` for Claude Code) — and ask it to set rig up. It runs `rig prompt setup`, asks you a few questions, and ends in one `rig init`. Then start your agent inside a work's folder: rig writes an `AGENTS.md` there that tells it the rest.

## How it fits together

Three things are worth a minute before you go further: where rig puts what, how a work moves, and what the branches look like.

### The three roots

```mermaid
flowchart LR
  subgraph tool["the tool — committed, generic, public, but for one file"]
    A["rig.local.json<br/>gitignored: the roots,<br/>identities, secrets sources"]
  end
  subgraph data["the data root — committed, private"]
    B["rig.json<br/>orgs, trackers,<br/>freshness policy"]
    C["catalog/org/repo.md<br/>what each repo is,<br/>and what it talks to"]
    G["orgs/org.md<br/>what the org<br/>is trying to do"]
    D["work/id/context.md<br/>the only copy<br/>of the prose"]
  end
  subgraph work["the work root — disposable, reconstructible"]
    E[".mirrors/org/repo.git<br/>the bare clones<br/>worktrees are cut from"]
    F["work-id/repo/<br/>worktrees, all on<br/>one shared branch"]
  end
  tool -->|names it| data
  data -->|assembles it| work
```

Everything committed is worth keeping. Everything under the work root can be deleted tonight. That split is the whole design; [DESIGN.md](./DESIGN.md) says why, and its §3 has the layout path by path.

rig reads its config from two files and no others: `rig.json` in the data root is the org half, committed and shared (orgs, trackers, each org's VCS host (GitHub unless it names one), the freshness policy, the record-format stamp); `rig.local.json` beside the tool is the machine half, gitignored (the roots, identities, secrets sources, a per-machine freshness override, where the agent hosts keep their sessions). The data root is never the tool's own checkout — knowledge inside a public tree is one `git add` from a leak, and `rig doctor` reports that layout as not set up.

### A work's life

```mermaid
stateDiagram-v2
  direction LR
  [*] --> planning
  planning --> designing: repos attached
  designing --> building: design gate passed
  building --> reviewing: a PR is open
  reviewing --> landing: every PR merged
  landing --> closed: rig close
  building --> abandoned: stopped without finishing
  closed --> [*]
  abandoned --> [*]
```

That is the **phase** — where a work is now. It is always derived, from the repos attached, the branches, the PRs and the gates recorded, and never stored, so it cannot go stale. Active phases are present participles and the two terminal ones are past, so the word itself tells you whether the work is still moving. Any phase can end in `abandoned`: the recorded decision to stop a work without finishing it, terminal like `closed` and deliberately distinct from it.

What rig writes down are the decisions nothing could observe afterwards — the design agreed, the lessons reviewed — each a **gate** with its date. You don't need the list up front: `rig next` offers each one when the work reaches it. [AGENTS.md](./AGENTS.md)'s "Stops" and [GLOSSARY.md](./GLOSSARY.md) have them all.

### Branches and stages

Most works need none of this section: a work with no stages is one folder of worktrees on one branch.

A work cuts one **work branch**, sharing a name across every attached repo, and lands in the **base branch** in one shot: one PR per repo, at the end.

```mermaid
gitGraph
  commit id: "base"
  branch work
  commit id: "work branch"
  branch stage-1
  commit id: "stage 1"
  branch stage-2
  commit id: "stage 2"
  checkout work
  merge stage-1
  merge stage-2
  checkout main
  merge work tag: "one PR per repo"
```

A **stage** is a delivery slice of a work: one coherent piece of scope, carried by a branch and reviewed on its own. Stages stack — the first on the work branch, each one after it on the stage before — and merge down into the work branch. Scope, never lifecycle: a stage is not a gate.

Base is a relation, not a name for any particular branch. `rig status` reads each branch's base off its own PR, so a branch stacked on another one reads as `base main → feat/other-work` rather than still claiming `main`.

### rig and the Home Repo Pattern

The [Home Repo Pattern](https://aihero.dev/the-home-repo-pattern) keeps one repo for running agents across many: the shared skills, the agent instructions, a line per repo saying where its clone sits, and the docs that span repos. rig splits that repo three ways, by who should read each part. The skills and instructions every session needs stay where your agent host already loads them, from its skills folder or a dotfiles repo; rig ships its own under `skills/`. The pointers and the wiki are the data root: its catalogue says what each repo is and what it talks to, its org docs what each org is for, its work records what each work decided, and `rig.json` which orgs and trackers it serves. Public, personal and employer knowledge each get a data root of their own, so they never share a repo. The tooling is rig.

What rig leaves out is the clone's path. rig's predecessor had the same shape: a coordination repo with a `repos.json`, abandoned because nothing kept that list true ([DESIGN.md §1.1](./DESIGN.md#11-v1-exists-and-it-failed)). rig stores only what stays true, works out the rest when asked, and clones a repo when a work first attaches it. A session starts in the work's folder, whose generated `AGENTS.md` names each repo's own instructions and skills.

## Setting up

Ten minutes to a first work with two worktrees on disk. This path keeps everything on your machine and asks nothing about tickets.

```powershell
rig init --data-root C:\rig-data --work-root C:\w --orgs your-org --tracker your-org=none --email you@example.com
rig doctor
```

`init` creates the data root as a git checkout with a first commit, writes `rig.local.json` in the clone beside `package.json` (gitignored: the paths, your identity per org), creates the work root, and sets `core.longpaths` so deep `node_modules` paths do not break. `your-org` is a GitHub org or user; `--tracker your-org=none` means no ticket system yet. A Jira org is `your-org=jira:PROJ` (through twg) or `your-org=jira+rest:PROJ@acme.atlassian.net` (through Jira Cloud's REST API; see the prerequisites for its token). Re-running `init` is safe: `--orgs` only adds, and `--tracker` changes only what the flag says for an org, keeping its `type`, `fields`, `board` and `transitions`, so `your-org=jira+rest:PROJ@acme.atlassian.net` or `your-org=jira+twg:PROJ` switches the way in and nothing else. A different kind (`your-org=github:owner/repo`) starts that org's entry afresh. `doctor` should come back clean. Without `--work-root`, `init` picks `D:\w` when a D: drive exists and `~\w` otherwise.

```powershell
rig new my-first-work --title "Trying rig"     # no prompt; a brief may be piped in
cd C:\w\my-first-work
rig attach some-repo                           # any repo in your org
rig attach your-org/another-repo               # or say the org, when two of yours share a name
rig status
```

`new` records the work in the data root and makes `C:\w\my-first-work`. Commands that act on a work find it from the folder you are in, or take `--work my-first-work` from anywhere. Each `attach` finds the repo in your org through `gh`, clones a bare mirror once, cuts a worktree on the work's branch, and for a repo it has not seen drafts a catalogue entry, asking with a `!` that you correct it while the repo is fresh in your head; `rig prompt catalogue-entry` tells your agent how, from the repo's own evidence. A first run can come back to that. `status` shows every worktree, its branch, and how far it is from its base — all derived live, none of it written down.

The work's prose lives in one place, `C:\rig-data\work\my-first-work\context.md`. Edit it, then `rig save -m "…"` commits it; `rig save --designed --adversarial` (or `--no-adversarial`) passes the design gate. A title that turned out wrong is corrected with `rig save --title "…"`, which leaves the branch and the id alone. Each save checks the doc against its template and prints any problem as `path:line: problem` — a scaffolded heading lost or out of order, or, once the design is agreed, a placeholder still standing — and `rig doctor` lists them too; neither refuses. The smaller decisions taken along the way go in the work's notes, one row each with why and a pointer at the evidence: `rig note "…" --why "…" --evidence abc1234`. When the PRs are merged, `rig list` says so and `rig close` removes the worktrees and the merged branches, keeping the record.

## Going deeper

- [docs/philosophy.md](./docs/philosophy.md) — what the frictions behind that growth taught: the principles rig is built on, and how they grow.
- [AGENTS.md](./AGENTS.md) — for agents driving rig: the commands, the rules and the gates, in the order an agent meets them.
- [ARCHITECTURE.md](./ARCHITECTURE.md): how the code is laid out today, with diagrams of the components, the life of a work and the boundaries to trackers and hosts.
- [DESIGN.md](./DESIGN.md) — why it is shaped this way, with the decision log and the post-mortem of the tool this one replaced.
- [GLOSSARY.md](./GLOSSARY.md) — what the words mean: one definition each, with the synonyms it displaces.
- [docs/adr/](./docs/adr/) — the decisions that were hard to reverse.
- [docs/timeline.md](./docs/timeline.md) — how rig grew, in eight phases, each named by the capacity it added.

## Reference

Everything from here down is detail. Nothing above needs it.

### Prerequisites

- Node 18.17 or newer on the 18 line, or 20.3 or newer (DESIGN.md decision 122 says why those).
- `git` 2.38 or newer, for `git merge-tree --write-tree` and `git rebase --update-refs`. The install scripts refuse an older one.
- `gh`, logged in (`gh auth login`). rig uses it to find repos, read PR state and open issues.
- For an org whose tickets live in Jira, one of two ways in, chosen per org as `via` in `rig.json`:
  - `twg` 1.3 or newer on PATH (the default, `"via": "twg"` or no `via`), which keeps the site and login itself; moving tickets (`transitions`) needs no newer twg;
  - or Jira Cloud's REST API (`"via": "rest"`, with `"site": "acme.atlassian.net"`), nothing installed: an Atlassian account email and API token, as `JIRA_EMAIL` and `JIRA_API_TOKEN` in the environment, or `"jira": { "keyFile": "<path>" }` in `rig.local.json` naming a dotenv file with both lines. The token stays on the machine and is never printed. rig sends it only to an Atlassian Cloud site (`<name>.atlassian.net` or `<name>.jira.com`), or to a host this machine lists in `"jira": { "sites": ["jira.example.com"] }` in `rig.local.json`, since anyone who can push the data root can change `site` in `rig.json`.

  GitHub-only setups need neither.
- A Linear personal API key, only for an org whose tickets live in Linear: `LINEAR_API_KEY` in the environment, or `"linear": { "keyFile": "<path>" }` in `rig.local.json`, naming a dotenv file with a `LINEAR_API_KEY=` line. rig talks to Linear's GraphQL API itself, so nothing is installed for it.

No need to verify them by hand: `rig doctor` checks all of these once rig is installed. It says each org's tracker, what rig can do there and whether its tool or key is here, one line each (`acme: tracker Jira PROJ via twg, can: fetch, create, comment, transition, fields, parent`, then `✓ acme: twg 1.3.3`, or the fix, and `acme: transitions started -> In Progress, landed -> Done` where the org maps them). Windows is the first-class platform; Linux and macOS run the same code and the same tests.

### Install, in full

The one-line script clones rig — `C:\rig` on Windows, `~/rig` elsewhere — runs `npm install -g` on the clone, and ends with `rig help` so you can see it worked. Run it again over a checkout that already exists and it changes nothing: no fetch, no reset, no `rig update`. It never runs `rig init` — setting rig up is a deliberate step of its own. To install somewhere else, save the script instead of piping it, and pass the path: `.\install.ps1 D:\rig`, `sh install.sh /opt/rig`.

Or the three commands it runs, by hand:

```powershell
gh repo clone hugoforte/rig C:\rig
npm install -g C:\rig
rig help
```

`npm install -g` links the checkout rather than copying it, so the command always runs whatever is in `C:\rig`. That is what lets `rig update` bring it forward later. In Git Bash, Linux or macOS the same three lines work with a forward-slash path of your choosing, and `rig` is on PATH there too.

`rig help` lists the commands a first work needs and `rig help --all` lists every one. `rig <command> --help` prints that command's lines and runs nothing. A flag the command does not take is refused with the same lines, before anything is written.

`RIG_LOCAL_CONFIG` names `rig.local.json` somewhere other than beside the tool — for a second installation sharing one checkout, or for a test — and a relative `dataRoot` inside it is read against that file's own directory. A key belonging to the org half is ignored in the machine file, and `rig doctor` says so. There is no override for the tool checkout: freshness and `rig update` measure the code that is running, and one that could say otherwise would point `update` at someone else's clone.

### Through a work's life

**What now.** `rig next` answers it, by reading live state rather than a remembered plan: nothing attached yet, the design gate not recorded, commits not pushed, a branch waiting for a pull request, a PR with review threads unresolved, the adversarial review its design chose, a PR ready to hand to a human reviewer, three repos that want a rollout plan, a PR up and its lessons not yet reviewed, everything merged and ready to close. It **only ever offers** — it never warns, never blocks and never says you should have; warnings live in `rig doctor`, for contradictions and for what has drifted. And it speaks only when asked: a command you run, not a hook. How much ceremony a work carries is derived from what it contains, never declared — there is no `--track`, because a declaration made at `rig new` is a prediction and predictions rot.

**Slicing a work up.** A big work is delivered in stages: `rig stage feat/schema --delivers "the write path"` declares one, and `rig stage` reads the stack back in the order the branches are actually stacked. What is stored is the branch and that one line; whether a stage has started, is up for review or has landed, which repos carry it and where it sits in the stack are all derived from the branches and the PRs every time you ask. rig does not cut the branch — you do, where branches are made — and declaring it is what joins those branches into one slice across repos. A work with no stages behaves exactly as it always did, which is most works. Once two stage PRs are open in a repo, each on the one below, `rig stage --link` registers them as a GitHub stack on the work branch, through the `gh stack` extension, and `rig next` offers it until they are one. Once every stage still to land is up for review, `rig stage --land` merges them into the work branch with a merge commit, as one stack, and never past it: the work branch's own PR stays yours to merge. `rig stage <branch> --land` lands that stage and the ones below it. It checks every repo before it merges anything, and refuses while a stage PR is a draft, conflicts, its checks have not passed, it has changes requested or needs an approval, or a review someone asked for has not been given.

**Trying a slice more than one way.** When it is not clear how a stage should be built, or the work branch in a work with no stages, `rig attempt <branch> --n 3` in a repo's worktree cuts three attempts beside it. Each is a branch `<branch>@<n>` in a folder `<repo>@<n>`, one for each agent. `rig attempt <branch>` compares them: each one's commits, its diff, and whether its checks passed at the diff it carries now (`--run` runs them). `--keep <n> --why "…"` fast-forwards the branch to the one that won, in every repo that carries it, and discards the rest. `--dropped "why"` keeps none. The record keeps that the set existed and how it ended, and the reason goes in the notes. `rig close` refuses while a set is open, and `--abandoned` or `--force` records it as dropped with the work.

**Opening the pull requests.** `rig pr` opens one per repo, work branch to the base it was cut from. The body is assembled from what the record already holds — the title, the tickets, the context doc's `## Pull request` section lifted verbatim, and the stage table rendered from the stack — so the deploy-order table stops being something anyone types. The Pull request section says what the work delivers, for the reviewer: a Summary with the smallest view of the change, before-and-after Evidence, and the Merge Danger. A doc without one has its Direction lifted instead, which is the design and reads as a build plan, so `rig next` asks for the section beside its offer to open the PR. Either is published with the PR, so write it for whoever can read the repo. The link back to the context doc is written only where the repo is no more visible than the data root, so a public repo never names a private one; the same rule holds for `rig close`'s ticket comments and the issue `rig new --ticket` opens. The `Tickets:` line names a ticket only where the PR's readers are likely to read it too (the PR's own repo's, a public repo's, one of the same owner at least as visible as the PR's repo, or a Jira or Linear key on a private repo's PR whose owner keeps that tracker), and `rig pr` says which it left off. Owner and visibility are a proxy: GitHub grants access per repo, so two private repos of one owner can still have different readers. In a work of one repo, each of the work's GitHub tickets in that repo gets a `Fixes` line, because merging that PR is the work landing, unless another open work in the data root carries it too, since `rig close` leaves such a ticket open. On a repo that releases by `release:` labels, as rig does, `rig pr` and `rig next` say which release the PR asks for and why. Before opening each PR, `rig pr` fetches the base and says how far it moved and which files would conflict, then opens the PR anyway. It is not a gate, and it is idempotent: a repo that already has an open PR is reported, not duplicated. When the record moves on — a ticket added, the Direction rewritten, the title corrected — `rig pr --refresh` rewrites each open PR's title and body from it, replacing any edit made on GitHub, and `rig next` offers that when an open PR says something the record no longer does. A worktree still on a stage that has landed is named, with the commands that move it to the work branch; `rig next` names it too, once every stage is in.

**A reading page for a big PR.** At 500 changed lines or 20 changed files, `rig pr`, before it opens the PR, and `rig next` say so, for the work branch's PR and each open stage PR, and `rig page <url>` does the same for any PR. A page is a single linked HTML file for reviewing the PR by clicking through it, written by the shipped `rig-pr-page` skill, with its parts and connections, how it behaves before and after, its decisions, tests and risks, and every changed file. `pr_page_lines` and `pr_page_files` in a catalogue entry, or `prPage.<org>` in `rig.json`, move the size. `rig page --publish` puts it on the data root's GitHub Pages site and nowhere else, judged at the write. A site GitHub says is private must reach no further than the code. A public site takes a public repo's page with a warning, and refuses any other repo's unless the person passes `--public`, because a published page cannot be taken back; on a personal account, Pages is public. A private site's random address names nothing, so a public PR can carry the link; an address that names the data root stays out of a more visible PR and is printed instead. With no site there is no page, and one line says how to turn one on. `rig pr --refresh` links a work branch's page near the top of its PR's body, `--publish` writes a stage's into a marked region of its PR, and a PR outside any work gets the link printed for you to post. A PR of the work's on a branch of its own, such as a layer of a GitHub stack checked out elsewhere, becomes the work's with `rig page <url> --adopt`, and is then offered, recorded and linked as a stage's is. A page is a snapshot of one commit, it says so with a link to what has changed since, and `rig next` says when the PR's head has passed it. It is an offer, never a gate.

**The rollout plan.** For a work spanning enough repos that deploy order matters, `rig plan` writes one — part generated, part prose. The deploy-order table lives between markers and is rendered from the stage list with live PR state; `rig plan --refresh` rewrites it when the stack moves, and touches nothing around it. The rest is yours, and it is the half that earns the document: why the order is mandatory, the rejection window between deploys, the per-tenant prerequisites, the rollback. `rig next` compares the table to the stack and offers the refresh when they disagree — because an artifact nothing reads back is one that quietly goes wrong.

**Another machine.** The record travels with the data root and the worktrees do not. `rig restore <id>` rebuilds a work's folder from its record: each missing worktree on the top of its repo's stack, with the identity and secrets `rig attach` would give it. It writes nothing into the record and never recreates a branch. One the remote has lost, never pushed or deleted with a closed PR, is named with its PR's state and left alone. Pull requests stacked on top that rig does not know are named, and `--tip` checks out the top of them. `rig next` offers the restore while a worktree that could come back is missing.

The other way round, a work closed on one machine leaves its folder on every other machine that had one, because a close can only tear down its own disk. `rig doctor` names each of those leftovers and `rig tidy` clears them. On such a work, `rig close` clears that one. Either way only this machine's copy goes: the worktrees, the folder and the mirror's copies of branches that landed. The record, the tickets and the remote were settled by the close that ran elsewhere and are not touched again. A leftover with work that may exist only on this machine — uncommitted changes, commits no branch or remote holds, and files in the work folder that are not one of its repos — is refused by `close` and skipped by `tidy`, and `rig close --force` discards it. `rig tidy --dry-run` lists what it would clear and skip.

Files git ignores in a worktree, such as a `.env`, a sign-in state or scratch notes, are not seen by `git status`, so they refuse nothing. Before a close or a tidy removes a worktree, it names them, ten at most and a count of the rest, and carries on. An ignored folder a setup or a build makes again, such as `node_modules/` or `dist/`, is left out, and so is a secrets file still the same as its source. `rig close --dry-run` and `rig tidy --dry-run` name them too, and so does a `tidy` that skips a work, so copy out what you need first.

**Stopping a work you did not finish.** `rig close --abandoned` is the honest exit. It runs the same teardown and drops only the checks that ask whether the work landed — an unmerged PR and unpushed commits are what being abandoned looks like — while uncommitted changes, and anything in the work folder rig did not put there, still refuse, because unsaved work is the one thing a teardown can destroy. The ticket is told and left open, and open PRs are named and left alone. Because that comment is posted as you, the abandon first refuses when it would post a comment, and prints each ticket with the text it would get; `--yes` posts them, as the text stands when you run it. A ticket another open work still carries gets no comment at all. `rig close --dry-run` lists every tracker write a close would make and changes nothing.

**Closed or abandoned by mistake.** `rig reopen <id>` undoes the close: the record is open again, with the close kept in its history, the worktrees come back the way `rig restore` puts them back, and every ticket is told the work is open again. A work that landed, with every PR merged and a close that was neither forced nor abandoned, is refused, since that close closed its tickets, or left one open for another work that carries it, and deleted its branches; start a new work on the ticket instead.

### Tickets

Point an org at its tracker and `rig new` insists on a ticket decision: `--key PROJ-42` or `--key owner/repo#7` records an existing one, `--ticket` creates one (`--dry-run` previews it), `--no-ticket` records that you declined. Jira and Linear briefs are fetched for you; GitHub briefs arrive on stdin.

```powershell
rig init --tracker your-org=github:your-org/planning     # or your-org=jira:PROJ, your-org=linear:ABC, your-org=none
```

A ticket is told in the tracker its org keeps, never the one its key looks like: `ABC-123` is a Jira key and a Linear key alike. A key whose prefix an org claims (a Jira `project`, a Linear `team`) goes to that org's tracker (where two orgs claim it, to the one of them the work is in, and otherwise to neither); any other `ABC-123` key goes to the one kind of tracker the work's orgs keep; an `owner/repo#7` key is always GitHub's. An org whose tracker is `none` has its tickets passed over at `rig close` in one line, and nothing is sent.

rig comments on a ticket and leaves its state alone, unless the org asks it to move tickets. A Jira or Linear org opts in with `transitions` in its `rig.json` tracker entry, mapping rig's moments to its own state names: `started` when `rig new` or `rig ticket` binds a ticket to an open work, `prOpened` when `rig pr` opens a pull request, `landed` when `rig close` finds every PR merged (not an abandoned close, nor one forced past an unmerged PR). A value is a state, or a list of states walked in order where the workflow has no direct step:

```json
"transitions": { "started": ["To Do", "In Progress"], "prOpened": "In Review", "landed": "Done" }
```

In Jira, rig finds each step by the next state's name among those the tracker offers, so a list is walked state by state; Linear has no transition graph, so rig sets a path's last state directly and never enters the states before it. rig stores no ids and says what moved (`moved PROJ-1: To Do -> In Progress`). It moves forward only: a ticket someone already took further is left where it is. It moves a ticket only from a starting state (To Do, Backlog) or from a state one of the paths names, so a partial map leaves the rest alone: with only `"landed": "Done"`, a ticket in In Review is never moved. Map the earlier states too (`"prOpened": "In Review"`) for rig to move a ticket on from them. A ticket another open work carries is not moved, a move that fails is a warning and the command goes on, and `--dry-run` lists the moves it would make. Where rig did not move a ticket at the close, its comment's last line says why, or when rig does move that org's tickets. A map with a problem never blocks a ticket: `rig doctor` warns with it. Leave `landed` out where the tracker's own automation closes tickets on merge. See [ADR 0007](docs/adr/0007-opt-in-ticket-transitions.md).

### Joining a team

When a private data repo already exists, one flag replaces the org questions: its `rig.json` names the orgs and trackers, and its catalogue comes along.

```powershell
rig init --data-repo your-org/rig-data --email you@work.example
```

The same flag creates the repo when it does not exist yet, with `--orgs` and `--tracker` for the org-level half.

### More than one data root

Personal, open-source and employer knowledge belong in separate data roots, because a data root is a repo that gets pushed and each of those has different people entitled to read it. One installation knows them all by name — one `rig update`, one freshness answer, one `rig` on PATH.

**Add one.** `--name` is what registers it; the root you just set up becomes the current one.

```powershell
rig init --data-repo you/rig-data --name personal --email you@home.example
rig init --data-root D:\employer\rig-data --name employer --email you@work.example
```

**See where you are, and switch.**

```powershell
rig use                  # every root this machine knows; * marks the one in hand
rig use employer         # switch to it
```

`rig use` checks before it moves anything: the directory is there, it has a `rig.json`, and its record format is one this rig can write. If not, it says which and refuses — better than switching and hitting the write refusal on your next `rig save`.

**Use another root without switching.**

```powershell
rig list --data personal            # one command
$env:RIG_DATA_ROOT = 'personal'     # a whole shell, until you close it
```

**Mostly you never say which root.** A repo belongs to a data root from the first time you attach it — that is what the catalogue entry `rig attach` drafts *is* — and rig reads that binding back:

```powershell
rig new search-filters --repos api   # goes in whichever root catalogues api
cd D:\code\api; rig list             # answers for that repo's root, wherever you cd'd from
```

**Which root a command reads**, first one that answers:

1. `--data <name>` on the command
2. `RIG_DATA_ROOT` in the environment
3. **the work the command is about** — named by `--work`, `rig restore <id>` or `rig reopen <id>`, else the work folder you are standing in, by its `.rig/id`. The root holding that work's record answers: the one holding it open, whatever closed copies another keeps, else the one holding it at all; with two to choose between, the command asks for `--data`
4. **the repo the command is about** — named by `--repos`, or the checkout you are standing in, looked up in each root's catalogue. A checkout is matched by its remote's org as well as its name. A data root's own checkout answers for that root, after `--repos` and before the repo checkout
5. `current`, moved by `rig use`

Rules 3 and 4 are why this stays out of your way: inside a work folder, or inside a repo you have used before, you never pass a flag and never think about which root is current. The commands that fall through to `current` — `new`, `list`, `catalog`, `dash` — print which root chose for them, so a switch you forgot about is visible rather than silent.

**One work lives in one data root.** Its record is a single `work.json` and a single `context.md`, and the two roots have different readers, so a work cannot span them. rig says so rather than half-doing it: `rig new --repos a,b` refuses when `a` and `b` are catalogued in different roots, and `rig attach` refuses a repo belonging to another root — which is what stops an employer's repo name being drafted into a personal catalogue. Two related works, one per root, is the answer.

**What to know, all of it on purpose:**

- **One work root serves every data root**, so a work id is unique across all of them. `rig new` refuses an id another root already holds, or whose folder already exists, and names the root that owns it. Renaming a folder another root's records point at would break that work, so the id is what gives.
- **A repo catalogued in two roots is ambiguous**, and rig asks rather than guesses: pass `--data <name>` once, and the work folder remembers it from then on.
- **`rig update` brings every configured root forward**, not just the current one. The write refusal is per data root, so migrating one and leaving the others means the next `rig save` in another root refuses, mid-work. It needs no root in hand to do it: on a machine with two roots and none current it still updates the tool and every root, and the doctor checks it ends in report the missing selection.
- **`rig doctor` checks every configured root**, each line named for the root it is about. On a machine with two roots and neither current it still reports everything it can, while `list`, `status`, `catalog` and `next` refuse when nothing earlier in the list above picks a root (DESIGN.md decision 84).
- **A record held by two roots is named.** A command about that work reads the one root holding it open, and asks for `--data` when two hold it open, or two hold it closed and none open; delete the copy that is wrong.

**A commit identity per root.** `identities` on a root entry beats the machine-wide map, which is what you want the first time the same org name means a different person in two roots:

```json
{
  "dataRoots": {
    "personal": { "path": "D:\\rig-data" },
    "employer": { "path": "D:\\employer\\rig-data", "identities": { "acme": "you@work.example" } }
  },
  "identities": { "acme": "you@home.example" },
  "current": "personal"
}
```

**Already set up with one root?** Nothing to do. A machine file with a single `dataRoot` still reads, as a registry of one called `default`; `rig init` rewrites it into `dataRoots` the first time it writes. That is a normalisation and not a migration — the machine half is gitignored, so no other machine has to hear about it.

A name selects which knowledge is in hand and nothing else: there are no per-root flags and no per-root defaults. Why it is shaped this way is DESIGN.md decision 82.

### Checking a repo

A catalogue entry carries a `check` beside its `setup` — the commands that verify that repo: its test run, its lint, its build. `rig check` prints them for every repo attached to the work, and `rig check <repo> --run` runs them in that repo's worktree and exits non-zero when one fails. A run that passes is recorded in the work's record, pinned to the patch it ran at, and `rig status` reads it back on each repo's `checks` line: verified while the diff is the same, stale once it changed. So `--run` commits and pushes the data root, as `rig save` does; a failure clears the pass. Printed rather than run is the default for the same reason it is for `setup`: a check in a worktree nothing has installed yet fails for a reason that is not the code's. The catalogue holds the command and never the result, so there is nothing in it that can go stale — and a repo with no `check` yet is told which file to write one in. Both run under POSIX `sh` on every machine, so one entry serves them all; on Windows that is the `sh` on PATH or Git for Windows' own.

A catalogue entry may also say where the repo's user documentation lives, in `docs`: a path in the repo or a page such as a Confluence one. Once a work's PRs have merged, `rig next` offers the `rig-docs` skill to edit that page so it says how the product works now, reading the work's QA evidence (`qa.md` beside its context doc: what was walked on a deployed environment and what was seen); `rig save -m "user docs updated" --documented` records it.

```powershell
rig check                    # every attached repo, printed
rig check api --run          # run api's
```

### What a change reaches

The catalogue's `talks_to` is a graph, and `rig impact <repo>` walks it: the repos one hop and
two hops away, what each end wrote about the relationship, and — beside each one — how far
behind that entry is, because an edge asserted by an entry the repo has moved on from is a
weaker claim.

```powershell
rig impact api
```

An item in `talks_to` can carry a `direction` beside its `how`. `downstream` means a change
here can break that one, `upstream` is the other way, `both` is both, and leaving it out means
unstated — which is not the same as both ways. Either end can say it and rig reads it from
whichever end is asking, so `downstream` in one entry and `upstream` in the other are the same
claim made twice. Two entries that make *different* claims are reported as a disagreement and
never resolved by picking a side. It offers and never blocks, and `rig impact` is the only place
a disagreement is reported — `rig doctor` does not look for them.

Underneath, `rig impact` prints a second graph rig has always held and never read: which repos
have been attached to the **same work**, and how often. That one comes out of the records, so
it cannot be wrong about what happened — though it only ever sees repos already worked on
together. Where the two graphs disagree is the useful part: a pair that keeps recurring with
nothing in `talks_to` to explain it is an entry missing an edge, and rig names the file.

The same traversal reaches the two commands that can act on it. `rig attach` names the repos
that talk to the one you just attached and are not attached themselves — rule 5's fourth repo,
offered rather than waited for — and `rig next` keeps offering them through planning, designing
and building, then goes quiet once a pull request is open.

### Reading the works back out

`rig list` orders every work by when it was last touched, least recent first, so the last thing printed is the work in hand. `rig list --json` prints the same works as one JSON document — the records, plus the live fields a consumer cannot derive: each repo's PR with its `openedAt`, `firstReviewAt`, `approvedAt` and `mergedAt`, and the `firstCommitAt` that starts the clock. `closedAt` is when `rig close` ran, not when anything merged; measure from `firstCommitAt` to `mergedAt`. `--quick` skips every git and GitHub lookup and leaves those fields out entirely — except a merged PR that has been recorded (below), which is read straight out of `work.json` and carries `recorded: true`, live or `--quick` alike. Each work also carries `chats`, every agent-host chat recorded on it with `rig chat`, oldest first, and `chat`, the current one's link or `null`, with `--quick` too, so a tool can find a work's chat from rig.

**Filling in the past.** A merged PR's `openedAt`, `firstCommitAt`, `firstReviewAt`, `approvedAt` and `mergedAt` are never going to be anything else, so `rig close` stores them in `work.json` as it closes, and `rig backfill [--work <id>] [--force]` fills in what closed before that field existed. After that, `rig list --json` — `--quick` included — and `rig dash` need no `gh` call for that repo ever again. Backfill only touches entries with no stored PR (`--force` refreshes what is already there), commits and pushes once at the end like every other mutating command, and prints separately what it filled and what GitHub would not answer for — nothing is cached as permanently unknown, because a rate limit is transient and a "never" written into a record is worse than asking again later.

**Showing the work.** `rig dash` renders the same payload as one self-contained HTML page — merged per week, cycle time by type, where the time went, repos per work, and what landed: org, then repo, then each landed work with its outcome, tickets, cycle time and pull requests, folded until opened — writes it to a temp file and opens it. Dark by default, with a light variant when the machine asks for one. It is never committed and never written to the data root: it is a rendering of state that was true a moment ago, and it says at the top when that moment was. Orgs are never summed into one figure, every statistic carries its `n`, and the page says "since rig" rather than claiming a before-and-after it has no data for. `--from payload.json` renders a capture instead of looking everything up again — and when that capture is a `--quick` one carrying backfilled PRs, the header says so ("read from the records, which cannot change") rather than claiming nothing in it is live.

```powershell
rig list --json > payload.json   # once
rig dash --from payload.json --org your-org --since 30d
```

### Driving rig with an agent

[AGENTS.md](./AGENTS.md) is the agent's manual, and the interviews rig expects an agent to run are printed by `rig prompt setup`, `rig prompt new-work` and `rig prompt select-repos`; `rig prompt pickup` picks a work up from the handoff another session left, and `rig prompt catalogue-entry` fills in a catalogue entry from the repo's own evidence. The checkout also ships seven agent skills under `skills/`: `rig`, which finds rig and routes a request to the command that answers it, `rig-handoff`, which commits and pushes the work's branches and then writes a handoff into the work's record for the next session to pick up, `rig-learn`, which reviews what a work taught before it closes and drafts its outcome, `rig-digest`, which explains what landed — a work, a repo, an org or a period — grouped by theme, with every claim linked to the pull request it rests on, `rig-docs`, which edits the product's user docs to say how it works now once a work has landed, and publishes only on your go, `rig-pr-page`, which writes a big pull request's linked reading page, and `rig-retro`, which looks back over a month for what keeps going wrong across works and checks whether last month's fixes held. rig links none of them into any agent host; [You, or your agent](#you-or-your-agent) says how to.

### Staying up to date

Nothing pulls a checkout for you, so rig measures its own freshness — how far the checkout is behind its remote — and prints one dim line when it is behind. `rig doctor` fetches and reports; `rig update` fast-forwards the tool and the data root, runs pending record migrations, and never merges or rebases. The major version is the record format, so an older rig refuses to write into a data root a newer one has migrated, and still reads it — see [ADR 0002](docs/adr/0002-the-major-version-is-the-record-format.md).

`rig doctor` also names the release a checkout stands on, and the distance past it when it is past one. That mark *is* the version, so it is said once and no number is repeated beside it:

```
· rig v1.1.0 at C:\rig
· rig 3 past v1.1.0, abc1234 at C:\rig
```

### Releases

**You never write a version number.** A pull request names a *bump*; the release works out the version from the bumps it contains.

| the pull request | the bump |
|---|---|
| a `feat/…` branch — what `rig new --type feat` writes | minor |
| a `fix/…` or `perf/…` branch | patch |
| a `docs/`, `chore/`, `test/`, `ci/` or `refactor/` branch | none |
| a `release:minor`, `release:patch` or `release:none` label | overrides the branch |
| a PR that adds a migration | `MAJOR.0.0`, whatever the PR asked for |

So branching the way `rig new` already branches is the whole contribution: `rig new --type` takes only a prefix this table lists, and refuses any other by naming them. The label is for the PR whose prefix lies — docs on a `feat/` branch. A branch the table does not list fails the check, which names the options: a bump is never assumed for you.

**The check asks one question, about your PR alone: does it name a bump?** Nothing another pull request does can change that answer, so a merge elsewhere never turns your check red and never sends you back to rebase. That is the rule the whole design obeys: a pull request is only ever gated on questions about itself.

**Every merge to `main` is a release, or says why it is not.** The merge workflow collects the pull requests since the previous tag, reads a bump from each, takes the strongest, and applies it to that tag. Then it tags the commit and publishes the notes, which are those pull requests' descriptions.

`main` requires a branch to be up to date before it merges, so with more than one pull request open you may be asked to update yours and wait for its checks again. A merge queue would keep that rule without the wait; this repository doesn't have one yet because it is owned by a user account, and [ADR 0005](docs/adr/0005-a-merge-queue-replaces-the-up-to-date-rule.md) has the reasoning and what it would take.

The version therefore exists in exactly one place — the tag — and is worked out at the one moment the whole set of changes is known. `package.json` reads `0.0.0-development` and is not a version; a checkout names itself from the tag, which is what `rig doctor` prints.

The major is never asked for; it is the record format ([ADR 0002](docs/adr/0002-the-major-version-is-the-record-format.md)). Why the version is worked out at the release rather than carried by the branch is [ADR 0004](docs/adr/0004-the-pr-carries-a-bump-not-a-version.md). It reverses one decision in [ADR 0003](docs/adr/0003-the-pr-carries-its-own-version.md) — where the version is computed — and leaves the rest of it standing: the bump signal, the notes, and the major.

```
node bin/release.mjs check --branch feat/x --labels release:none
```

### Contributing

```
node --test
```

Unit tests for the helpers, the roots and config module, the ticket routing, and the GitHub, Jira and Linear adapters, an installation suite for freshness and updates, and one smoke test that copies the tool to a temp directory and runs it end to end with its config (`RIG_LOCAL_CONFIG`) and in-memory `gh` and `twg` (`RIG_FAKE_GITHUB`, `RIG_FAKE_TWG`) in that directory too; like most CLI tests it opts in (`inProcess: true`) to running rig in the test process through `run(argv, io)`, and a test whose subject is the process itself still starts one (DESIGN.md decision 99; `test/harness.mjs` says which tests do). Mirrors and worktrees are tested against real git: `RIG_FAKE_REMOTES` names a directory of bare repos, so `attach`, `detach`, `close` and `status` run on real clones, fetches and worktrees without a network. On top of those, `test/scenarios.test.mjs` walks one temp machine through a *sequence* of commands with nothing restored between the steps, because what those suites cannot see is the second command against a machine that already had state; one of its journeys clones the tool at a release tag and drives that older rig against a machine file this code just wrote, which is the window every machine is in between an `init` and the `rig update` that follows it — so CI checks the whole history out, for the tags. CI runs the whole suite on Linux and on Windows. On Windows, where a process costs more to start and the suite is mostly processes, it runs as eight jobs at once, the files dealt by weight (`node bin/shards.mjs 3/8` runs the third; `--print` names its files), each on Node 22 with its temp directory on the runner's own disk, behind one gate job carrying the check name the ruleset requires. [DESIGN.md](./DESIGN.md) holds the reasoning and the decision log, including the post-mortem of the tool this one replaced.
