# Prompt: set rig up on this machine

You are configuring rig for the first time on a machine, or for an org. rig hardcodes
nothing about orgs, trackers or people. The first question decides the rest: **where does
the knowledge live?** Explore, present what you found, confirm, then write.

## Step 1: Explore

Facts, not questions for the user:

- `node <root>/bin/rig.mjs doctor` — what is configured, what it says is missing
- `gh auth status`; `gh api user --jq .login`; `gh api user/orgs --jq '.[].login'`
- **Probe for an existing data repo**: for the user and each org, `gh repo view <owner>/rig-data --json name`.
  `rig-data` is the convention; a hit means the knowledge already exists and this machine
  should join it.
- `git config --global user.email` — the current default identity
- Is `dataRoot` already set in `<root>/rig.local.json`? If so, and it holds a `rig.json`
  with orgs, this is a **change** (adding an org, fixing a tracker), not a setup: say so
  and only ask about the change.

## Step 2: Ask — the first section decides which others apply

Lead each with the recommended answer so the user can accept it in a word.

**A. Where does the knowledge live?**

- **Join an existing private data repo** — recommended whenever step 1 found one, and
  the right answer for a second machine or a teammate. Its `rig.json` already names the
  orgs and trackers; its catalogue is already there. Nothing org-level gets asked.
- **Create a new private data repo** — `owner/rig-data`, under an org when a team will
  share it, under the user otherwise. rig creates it and makes its first commit.
- **Local only** — a directory beside the tool, `git init`ed, no remote. Fine for a solo
  trial; it can be pushed to a private repo later.

The tool checkout itself is never the data root: with the tool public, knowledge inside
its tree is one `git add` from a leak. `doctor` reports that layout as not set up.

**B. Orgs** — *create and local only.* Which GitHub orgs (or users) does work span?
Propose the ones `gh` can see that look like work.

**C. Tracker, per org** — *create and local only.* GitHub Issues (`owner/repo` that holds
them), Jira (project key, upper case), Linear (team key, upper case, the prefix of its issue
keys; rig reaches Linear with a personal API key, from `LINEAR_API_KEY` or the dotenv file
`rig.local.json`'s `linear.keyFile` names), or none.
For a Jira org, also ask how rig should reach Jira; it is the org's `via` in rig.json:
- `twg` (the default): the `twg` CLI, 1.3 or newer, on PATH, moving tickets included; twg keeps
  the site and the login itself. `--tracker org=jira:KEY` or `org=jira+twg:KEY`.
- `rest`: Jira Cloud's REST API, nothing installed. It needs the site (`acme.atlassian.net`,
  `site` in rig.json) and, on each machine, an Atlassian account email and API token (made at
  id.atlassian.com): `JIRA_EMAIL` and `JIRA_API_TOKEN` in the environment, or a dotenv file
  holding both that `rig.local.json`'s `jira.keyFile` names. `--tracker org=jira+rest:KEY@site`.
  A site outside Atlassian Cloud (not `<name>.atlassian.net` or `<name>.jira.com`) gets the
  token only once each machine lists it in `rig.local.json`'s `jira.sites`.
To switch an org that is set up already, run `rig init --tracker` again with the new way in
(`org=jira+rest:KEY@site` or `org=jira+twg:KEY`): it keeps the org's type, fields, board and
transitions. Name `+twg` to go back to twg, since a plain `jira:KEY` keeps the `via` already there.
Never ask for a Linear key or a Jira token in chat: say where it goes and let the user put it
there.
For a Jira or Linear org, also ask whether rig should move its tickets (ADR 0007), and leave
it unset unless the user wants it: with no map, rig only comments. If yes, ask for the org's own
state names at each of rig's moments it wants, and write them as `transitions` in the org's
tracker entry: `started` (a work binds the ticket), `prOpened` (the work's PR opens), `landed`
(every PR merged at `rig close`). rig moves a ticket forward only, so list the states in the
order a ticket passes them. A value is one state, or a list for a workflow that needs hops, each
state named once:
`"transitions": { "started": ["To Do", "In Progress"], "prOpened": "In Review", "landed": "Done" }`.
rig moves a ticket only from a starting state or from a state some path names, so a partial map
leaves the rest alone: with only `landed: "Done"`, a ticket in In Review is never moved. Ask for
the earlier states too, so every state a ticket waits in is on a path. Leave `landed` out where
the tracker's own automation already moves a ticket on merge. `rig doctor` then shows the map
under the org's tracker line.

**D. Identity** — every path. The commit email for org repos, per machine. A personal org
keeps the global default.

**E. Work root** — every path. `D:\w` (or `%USERPROFILE%\w`) unless there is a reason.

**F. Agent sessions** — every path, optional. Where this machine's agent hosts keep their
sessions, so the lesson review can read the conversations that did a work, and `rig close` and
`rig detach` can name a session still at work in a worktree. It goes in `rig.local.json` by
hand, as `sessions`: a list of `{ glob, reader }`. A glob names files from `~` or a drive, a `*`
matching names within one folder level; a reader is the one rig ships for that host, under
`readers/`. rig places each session by what it records — the folder it ran in, its branch, or a
work folder it names — so a glob takes every session the host keeps, and only a work's own are
ever printed. `transcriptSession` names the environment variable that carries the running
session's id, so a session is never warned about itself. Claude Code's and Codex's:

```json
"sessions": [
  { "glob": "~/.claude/projects/*/*.jsonl", "reader": "claude-code" },
  { "glob": "~/.claude/projects/*/*/subagents/*.jsonl", "reader": "claude-code" },
  { "glob": "~/.codex/sessions/*/*/*/*.jsonl", "reader": "codex" }
],
"transcriptSession": "CLAUDE_CODE_SESSION_ID"
```

With none, the lesson review carries on without them, and nothing is named at a close.

## Step 3: Confirm and write

One command, one line. Join:

```
node <root>/bin/rig.mjs init --data-repo acme/rig-data --email you@acme.example [--work-root D:\w]
```

Create (the repo does not exist yet — the same flag creates it) or local:

```
node <root>/bin/rig.mjs init --data-repo acme/rig-data --orgs acme,acme-labs --tracker acme=jira:PROJ,acme-labs=github:acme-labs/platform --email you@acme.example
node <root>/bin/rig.mjs init --data-root ..\rig-data --orgs acme --tracker acme=none --email you@acme.example
```

`--data-repo` clones or creates beside the tool and sets `dataRoot`; `--orgs` adds to and
`--tracker` merges into `rig.json` in the data root; `--email`, `--work-root` and
`--data-root` write `rig.local.json`, filling only what is missing when it exists. Then
`rig doctor` must come back clean — it also reports whether the data root has anything
uncommitted or unpushed. If F was answered, add `sessions` and `transcriptSession` to `rig.local.json` now: `init`
does not write them.

## Step 4: Check the org-level half landed

`init` commits `rig.json` into the data root itself (`rig init: rig.json`), stamped with the
record format it wrote (`writtenBy`), and pushes it when the data root has an upstream; the
last line it prints says which. After **join**,
nothing to commit. Nothing to do by hand unless that line warned.

Re-run this prompt to add an org or change a tracker: `--orgs` adds (never removes),
`--tracker` replaces only the orgs it names, `rig.local.json` gains only what it lacks.
To drop an org, edit `rig.json` by hand.
