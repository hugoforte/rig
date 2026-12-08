---
name: rig
description: Cross-repo work harness. Use when a ticket or task spans more than one repo, when asked to set up worktrees for a piece of work, when standing in a rig work folder, when picking up a handoff, or when asked what work is open or to close one.
---

# rig

`rig` assembles one git worktree per repo for a piece of **work**, all on one shared branch, and keeps that work's durable knowledge in a **data root** — a committed checkout holding the repo catalogue, the org docs, the work records and `rig.json`.

rig documents itself, and this skill ships with it. It finds rig and routes you inside it, and restates nothing on purpose: `rig doctor`, `rig help --all` and `AGENTS.md` are always the current answer, and this file is not.

## Step 1: Find rig

`rig <command>` works in every shell on a set-up machine: the npm global install is a link to the checkout, so one `rig update` moves the command. Confirm with `command -v rig`. If it is missing, the checkout is at `RIG_ROOT`, else `C:\rig` or `~/rig`, and `node <root>/bin/rig.mjs <command>` runs it from there.

**No checkout at all:** the README's one-command install — `install.sh` on a POSIX shell, `install.ps1` on PowerShell — clones the tool and installs it globally. It needs Node 18.17+ on the 18 line or 20.3+, `git` and `npm`; `gh` must be authenticated before a private repo can be mirrored. Everything after the clone is `rig prompt setup`'s to ask; do not guess the data root, the email or the orgs.

## Step 2: Orient

```bash
rig doctor
```

One command, and the only place to learn any of it: the version and record format, the work root, every data root this machine knows with its tracker and identity, and every finding. Read it before acting. Nothing about this machine's layout is written into this skill, because the answer differs per machine and `doctor` always has the current one.

`doctor` saying **not set up** means there is no data root with a `rig.json`. Run `rig prompt setup`.

## Step 3: Read the instructions

Read `<root>/AGENTS.md` in full. It is the single source of truth for how rig works — the three roots, the commands, the catalogue, the context doc, the rules. Continue only once you have read it. `rig help --all` lists every command with its flags.

## Step 4: Route

| The request | Start here |
|---|---|
| Start a piece of work | `rig prompt new-work`, then `rig prompt select-repos`; bind the chat to the work, as `AGENTS.md`'s "Binding the chat" says |
| Which repos does it touch | `rig prompt select-repos` |
| First run on this machine | `rig prompt setup` |
| Standing in a work, what now | `rig next` |
| Picking up a work someone else left | `rig prompt pickup`: the handoff, the context doc and `rig status` are the trail, and the trail is authoritative; it binds the chat too |
| A work whose folder is not on this machine | `rig restore <id>` |
| Closed works whose folders are still here | `rig tidy` (`--dry-run` to preview) |
| Where has this work got to | `rig status` |
| What is open, what can close | `rig list` |
| Slice the work into reviewable parts | `rig stage` |
| A planned stage was dropped, or done under another | `rig stage <branch> --dropped "why"`, `rig stage <branch> --replaced-by <stage>`; `rig stage <branch> --planned` puts it back |
| Stage PRs show on GitHub as unrelated | `rig stage --link` |
| Not clear how a stage, or the work branch, should be built: try it more than one way | `rig attempt [<branch>] --n <count>` in the repo's worktree, one agent per `<repo>@<n>` folder; `rig attempt` compares, `--run` checks each, `--keep <n> --why "…"` or `--dropped "why"` ends the set |
| Every stage still to land has passed its review | `rig stage --land`, then hand over at the work branch's PR; stop at a stage instead when its review raised a design question |
| Put it up for review | write the context doc's `## Pull request` section (what the work delivers: Summary, Evidence, Merge Danger), with your PR-body skill if you have one, then `rig pr`; then link the PRs to the chat, as `AGENTS.md`'s "Opening the pull requests" says |
| The PR says what the work used to be | `rig pr --refresh` |
| A big PR, on the work branch, a stage or anyone's by URL: help a reviewer read it, or its page is behind its head | the `rig-pr-page` skill; `rig page [<url>]` says whether one is due and whether the data root has a site for it; `--public` is the person's word only |
| A PR is open: review threads, adversarial review, hand-over | `rig next`; `rig save -m "adversarial review" --reviewed` once that review is done |
| Deploy order, rollout, UAT | `rig plan`, `rig plan --refresh` |
| How is a repo verified, and is it verified at this patch | `rig check [--run]`; `rig status` says each repo's on its `checks` line |
| Context doc edited by hand | `rig save -m "…"` |
| A decision taken along the way, worth a reviewer seeing | `rig note "…" --why "…" --evidence <sha,pr,file:line>` |
| Design agreed with the user | ask whether the PRs get an adversarial review, then `rig save -m "design agreed" --designed --adversarial` or `--no-adversarial` |
| The work's title turned out wrong | `rig save --title "…"` |
| A ticket moved, or was recorded by mistake | `rig ticket <new> --replaces <old>`, `rig ticket --remove <key>` |
| A ticket went to the wrong tracker, or was not told: the org's tracker (GitHub, Jira, Linear or none) decides, not the key | `rig doctor` names each org's tracker; `rig prompt setup` changes one |
| What did this work teach | the `rig-learn` skill, then `rig save -m "lessons reviewed" --learned` |
| What do we keep struggling with, across works; did last month's fixes hold | the `rig-retro` skill |
| Every PR merged: what changed for someone, and why that is good | `rig save --outcome '…'`; the `rig-learn` skill drafts it with the lessons, or the `rig-digest` skill once they are reviewed |
| What landed, explained to someone: a work, a repo, an org or a period | the `rig-digest` skill; `rig dash` for the numbers and the list |
| Landed and verified where it was deployed: the user docs | the `rig-docs` skill, then `rig save -m "user docs updated" --documented` |
| Leaving a work for another session | the `rig-handoff` skill |
| Finished | `rig close`; if it names a session still at work, or ignored files it took, tell the user which. Once it has closed, settle this chat if it is the work's own and offer nothing more, as `AGENTS.md`'s "Closing" says |
| Stopped without finishing | `rig close --abandoned`; when it refuses with ticket comments, show the user each ticket and its text, and run the command it names (with `--yes`) only on their word: it posts the text as it stands when you run it; then as for Finished |
| Closed or abandoned by mistake | `rig reopen <id>`, never a new work on the same ticket |
| A command died with "run `rig update`" | `rig update`, from the installed checkout |
| Whose knowledge is in hand | `rig use` |

**Stop for the user at the work's stops**, listed in `AGENTS.md`'s "Stops" with how a work skips one. `rig new` enforces the ticket decision by refusing without it, and `rig status` shows a work that skips a stop. The interviews — `rig prompt setup`, `new-work` and `select-repos` — end by stopping unless the work skips that stop; do not run past them. `rig prompt pickup` is no interview, and ends by starting.

**When a PR's checks fail, find the cause before you act.** Work the frontier first: `rig next` names the lowest stage still to land and what is waiting on it.

- A moved base can fail code the diff never touched. `rig next` names the base when it has moved; if the failure is in code the diff did not change, merge the base in, then push.
- A flaky or infrastructure failure gets one fresh run, no more.
- The same failure twice is not flaky: read the logs.
- Only a failure in the diff's own code gets a commit.

rig names what it can see and never re-runs or rebases anything itself. It merges only into a work branch, with `rig stage --land`; nothing merges out of one but the human.

**More than one data root is normal** — personal, public and employer knowledge have different readers. A work lives in exactly one, and `rig new --repos a,b` refuses repos catalogued in different roots. `rig use` says which is in hand.

## Two rules before you have read `AGENTS.md`

- **Never `git worktree add` inside the work root.** `rig attach` adds repos; rig owns that tree and `rig doctor` fails on strays. Outside it, do as you like.
- **Never edit a generated file.** Every `AGENTS.md` under the work root is rewritten on each mutating command. Prose lives in the work's `context.md`, which is the only copy.
