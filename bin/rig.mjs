#!/usr/bin/env node
// rig — cross-repo work harness. Zero dependencies by design; see DESIGN.md §2.
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { RigError, TrackerError } from './errors.mjs'
import { githubViaGh, githubInMemory } from './github.mjs'
import { twgViaCli, twgInMemory } from './jira.mjs'
import { linearViaApi, linearInMemory, linearApiKey, linearKeyFile, postViaNode } from './linear.mjs'
import { jiraViaRest, jiraRestInMemory, jiraCredentials } from './jira-rest.mjs'
import { keyFilePath, requestViaNode } from './http.mjs'
import { trackerOfKey, untrackedKeys, isProjectKey, isGithubKey } from './trackers.mjs'
import { trackerProviders as providerRegistry, isTicketKey, placeOfKey, routesByOrg, sameTicket, holdsTickets, parseTrackerFlag, mergeTrackerEntry, transitionPath, describeTransitions, transitionProblems, movesWhen } from './providers/index.mjs'
import { hostPorts, hostOf, hostProblem, hostMapProblems, hostMapReadable, webUrlOf, prFromUrl } from './hosts/index.mjs'
import { worktrees, remotesInDirectory } from './worktrees.mjs'
import { checkouts, unreadable, REAL_MACHINE, LOCK_STALE_MS } from './checkouts.mjs'
import { NO_PROMPT_ENV, signIn } from './remote-env.mjs'
import { discover, notARepository, refSha, symref } from './gitfs.mjs'
import { MAJOR, FORMAT_STAMP, dataMajor, stampUnreadable, pendingMigrations, writesBlocked, applyMigrations } from './version.mjs'
import { REFRESH_COMMAND, skipReason, dueForRefresh, staleLine, announces } from './freshness.mjs'
import { impact, unattached, earlierWorks, EARLIER_CAP } from './catalog-graph.mjs'
import { releaseMark, BRANCH_PREFIXES, bumpFor, releasesByBump } from './release.mjs'
import { renderDash, fromCapture } from './dash.mjs'
import { workState } from './workstate.mjs'
import { phaseOf, phaseLabel, statusLine, gatesOf, contradictions, STOPPABLE, STOP_WORDS } from './phase.mjs'
import { nextFor } from './next.mjs'
import { pageThreshold, pageSize, pageDue, pageSite, pageAddress, pageMetas, pageLine, pageLinkable, pageRegion, pageRegionRemoved, pageMoved, pageSaying, pageSourceAllowed, sizeWords } from './prpage.mjs'
import { attemptBranch, attemptFolder, isOpen, openSet, openSets, attemptsOf, attemptsShapeProblem, attemptNumber, countIn } from './attempts.mjs'
import { READERS, SESSIONS_EXAMPLE, readSessions, sessionFiles, sessionsBetween, sessionsFor, sourcesProblem } from './sessions.mjs'
import { extractOf } from './extract.mjs'
import { redact } from './redact.mjs'
import { contextDocProblems, sectionOf, promoteHeadings } from './contextdoc.mjs'
import { doctorFindings, problemCount, ISSUES_URL, RIG_URL } from './doctor.mjs'
import { pushTriggers, quieterPrefixes, pushTriggersLabel } from './deploys.mjs'
import { stackOf, stageOrder, nextStage, unknownStages, stageBranchProblem, stageTable, renderPlanRegion, refreshedPlan, planIsStale, adriftNote, onLandedStage, backToWorkBranch, escapeRe, withdrawalOf, withdrawnLabel, stackState } from './stages.mjs'
import { locate, withDataRoot, load, readOrg, readMachine, writeMachine, writeOrg, strayOrgKeys, sameDir, insideDir, registry, workIdAt, rootHoldingWork, rootsCataloguing, DEFAULT_ROOT_NAME, LOCAL_CONFIG_ENV } from './roots.mjs'

// The tool checkout this file is part of, and the installation a run is a run *of* unless
// it is told otherwise: a test drives this code against a throwaway installation in a temp
// directory, and `rig.local.json`, `prompts/`, `templates/` and every freshness reading have
// to be that one's rather than this checkout's.
const MODULE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// ---------------------------------------------------------------- primitives

const C = {
  dim: s => `\x1b[2m${s}\x1b[0m`,
  bold: s => `\x1b[1m${s}\x1b[0m`,
  red: s => `\x1b[31m${s}\x1b[0m`,
  green: s => `\x1b[32m${s}\x1b[0m`,
  yellow: s => `\x1b[33m${s}\x1b[0m`,
  cyan: s => `\x1b[36m${s}\x1b[0m`,
}

// ------------------------------------------------------------- an invocation

// One run of rig, and everything about it that is not code: the installation it is a run of,
// where it is standing, what it may read of the machine, where its words go, and the state it
// collects on the way. `run` at the bottom builds one, makes it current for the length of the
// call and puts back what was there, so nothing a run accumulates can reach the next one —
// which is what lets a test drive rig in its own process instead of paying for one.
//
// Ambient rather than a parameter, and that is the trade this makes: threading one argument
// through every function in this file would *be* the change, and what a second run in one
// process needed was the state's **lifetime**, not the plumbing. What used to end when the
// process ended — the five module-level bindings, the two memoised tracker adapters, the PATH
// answers — now ends when the invocation does. One run at a time in a process, which is what
// the CLI has by construction and what `node --test` gives: files run in parallel processes
// and a file's tests in sequence.
//
// It starts as the process, because two of the helpers in the export block —
// `branchFirstCommitAt` and `prTiming` — are exported for their logic and reach git and
// GitHub to apply it, and a test calls those without ever starting a run.
let current = invocationOf({})

const toolRoot = () => current.toolRoot
// Where the run is standing, for the commands that need to know. A run handed none is standing
// where the process is, and the process is asked only now: a shell left in a folder `rig close`
// deleted has no cwd to give, and `rig help` from there has no use for one.
const cwd = () => current.cwd ?? process.cwd()

// Whether the run is standing in `dir`, asked before removing it. A directory the process can
// no longer report — the shell a `rig close` left in a folder that is gone — is standing in
// nothing about to be removed, and a command pinned by `--work` never needed it at all.
const standingIn = dir => { try { return insideDir(cwd(), dir) } catch { return false } }
const env = () => current.env
// Windows refuses to remove a directory that is some process's cwd, so `rig close` and
// `rig detach` move out of the one they are standing in. Where the *run* is standing always
// moves; whether the process moves with it is the caller's answer, because an in-process run
// does not own the process.
const chdir = dir => { current.cwd = dir; current.chdir(dir) }
// Raw writers: what a command has to say, with nothing added. The six sinks below add the
// line and the glyph; `cmds.catalog` and `cmds.prompt` write a file through `out` unchanged,
// which is what keeps a piped entry byte-for-byte the file it came from.
const out = s => current.out(s)
const err = s => current.err(s)

// Six sinks and one writer behind each pair, so that "where does rig's output go" is a
// property of the run rather than of the process. Line-ending is theirs and not the writer's:
// `cmds.prompt` and `cmds.catalog` write a file through the same stdout with no line added.
const say = s => out(`${s}\n`)
// For what rig says beside a command's answer rather than as part of it — the freshness line,
// a note about records it left out — so it never lands in a pipe someone reads the answer from.
const aside = s => err(`${s}\n`)
const step = s => out(`${C.cyan('·')} ${s}\n`)
const warn = s => out(`${C.yellow('!')} ${s}\n`)
const ok = s => out(`${C.green('✓')} ${s}\n`)
// A rung above `warn`, and `doctor` is the only caller: `!` is something for you to deal
// with, `✗` is something that should not be possible. Keeping them apart is what stops the
// one report that means "rig has a bug" reading like the eleven that mean "push your data
// root".
const bad = s => out(`${C.red('✗')} ${s}\n`)

const die = msg => { throw new RigError(msg) }

// `windowsHide` belongs to one run and not to all of them. `CREATE_NO_WINDOW` does not
// suppress a console — it gives the child its own *hidden* one, which is a `conhost.exe` per
// spawn: a second process creation stacked on the one actually being asked for, and on
// Windows a process creation is around seventeen milliseconds. Set on every spawn, it was
// doubling the cost of every `git` call rig makes, to hide a console an ordinary command
// already has and its children happily inherit.
//
// The freshness refresh is the child it was for, and there it is load-bearing. That one is
// spawned DETACHED_PROCESS, so it has no console to inherit and every `git` it runs would
// allocate a *visible* one — seconds each, a refresh that never finishes inside its deadline,
// and an orphan window per command burying the desktop.
//
// So the run that is that child hides its spawns and no other run does. Taking the command
// rather than reading it keeps this assertable without standing up a run, which matters
// because the only symptom of getting it wrong is cost.
//
// That rests on an assumption: that rig's own process has a console. Every ordinary way of
// starting it gives it one — a terminal; the npm shim, which is cmd.exe or PowerShell starting
// node plainly, so node is given a console even when the shim was launched detached; or any
// parent with a console, hidden or not. A host that starts `node bin/rig.mjs` itself with
// DETACHED_PROCESS, or calls `run()` from a process with no console, breaks it, and gets a
// visible window for every git call.
const spawnDefaults = command => ({ encoding: 'utf8', windowsHide: command === REFRESH_COMMAND })

// Every subprocess rig starts, and the one place a run's cwd and environment reach one.
// Without them a child inherits the *process's*, which for a run that is not the process is
// somebody else's: an isolated run's `GIT_CONFIG_GLOBAL` lost to the machine's real git
// config, and `git rev-parse --show-toplevel` answering for a directory the run never named.
// A run handed no cwd is the process's own, so its children inherit that one without anything
// having to read it first.
//
// `opts.env` is additions to the run's environment rather than a replacement, because that is
// what its callers mean by it — `NO_PROMPT_ENV` goes on top of what is already there, and a
// replacement would drop everything an isolated run depends on.
function exec (cmd, args, { env: extra, ...opts } = {}) {
  const options = { ...spawnDefaults(current.command), cwd: current.cwd, env: extra ? { ...env(), ...extra } : env(), ...opts }
  const r = spawnSync(cmd === 'git' ? gitProgram() : cmd, args, options)
  if (r.error) die(spawnFailure(cmd, args, r.error, options.cwd))
  return { code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() }
}

// Why a subprocess never ran, worded so that nobody goes looking at PATH for the wrong reason.
// Node answers ENOENT both for a program PATH cannot find and for a directory to start in that
// is not there, so the directory is looked at before PATH is blamed. Any other code — an
// output past spawnSync's buffer, say — is neither, and the command and Node's reason are
// all there is to say.
const spawnFailure = (cmd, args, error, dir) => {
  if (error.code !== 'ENOENT') return `${cmd} ${args.join(' ')} failed (${error.message})`
  if (dir && !exists(dir)) return `${cmd} could not start in ${dir}, which no longer exists`
  return `${cmd} not found on PATH (${error.message})`
}

// Git for Windows puts a **launcher** on PATH: `cmd\git.exe` is 46KB and starts
// `mingw64\bin\git.exe`, which is the 4.4MB one that does the work. So every `git` rig runs is
// two process creations, and on Windows the process creation *is* the expensive part of a git
// call — measured on this machine, 60ms through the launcher against 32ms straight to the
// binary. Across a suite that makes thousands of them it is a quarter of the runtime.
//
// The launcher does more than launch, and the rest of what it does is why MSYSTEM decides
// this. It sets MSYSTEM and puts Git's own `mingw64\bin` and `usr\bin` at the front of PATH,
// which is where git finds the `sh` every hook and `!` alias runs through, its credential
// helper and its own ssh. The binary does the same for itself only when MSYSTEM is unset or
// empty; with it set — an MSYS2 shell, a non-login bash, a variable set for the whole user — it
// assumes a PATH that is not there, and every one of those fails to start. So with MSYSTEM set
// the launcher is kept. Without it the two differ in one thing, taken knowingly: the binary
// puts `~\bin` ahead of Git's own directories rather than after them, which is the order Git
// Bash's own login shell gives it.
//
// **Only that launcher is stepped past.** Somebody's own `git` on PATH — a corporate wrapper,
// a credential shim — is a program they put there on purpose, and going around it would be
// rig deciding it knew better. So the launcher has to be recognised rather than assumed: the
// file PATH resolves to must sit in a Git for Windows layout (`cmd\` or `bin\`) *and* have the
// real binary as a sibling under `mingw64`. A shim anywhere else looks like nothing of the
// sort and is left alone, which is the answer for every case this cannot positively identify.
// Cached against PATH and MSYSTEM rather than per process, for `onPath`'s reason below: a run
// owns neither, so one run's answer is the next run's for as long as they are handed the same
// two.
const gitPrograms = new Map()
function gitProgram () {
  const searchPath = pickEnv('PATH')
  const msystem = pickEnv('MSYSTEM')
  const key = `${searchPath}\u0000${msystem}`
  if (!gitPrograms.has(key)) gitPrograms.set(key, realGitFor(searchPath, msystem))
  return gitPrograms.get(key)
}

const GIT_LAUNCHER_DIRS = ['cmd', 'bin']
function realGitFor (searchPath, msystem = '') {
  if (process.platform !== 'win32' || msystem) return 'git'
  const launcher = programPath('git', searchPath)
  if (!launcher) return 'git'
  const dir = path.dirname(launcher)
  if (!GIT_LAUNCHER_DIRS.includes(path.basename(dir).toLowerCase())) return 'git'
  const real = path.join(path.dirname(dir), 'mingw64', 'bin', 'git.exe')
  return exists(real) ? real : 'git'
}

// Where a spawn on Windows finds a program, without starting one to find out — or null where
// that cannot be said for sure, which `realGitFor` answers as plain `git`. The search is
// libuv's, because that is what Node's spawn runs: each PATH entry in turn, less one pair of
// surrounding quotes, trying `<name>.com` and then `<name>.exe`. PATHEXT plays no part in it.
//
// An entry this cannot read the way libuv does ends the search rather than being walked past:
// the program there may be the one the spawn runs, and the next layout along would then be
// somebody else's git. That is an entry that leans on a cwd to say where it points, which
// libuv would read against the run's; and one with a quote left once the surrounding pair is
// gone, which is how a quoted entry holding a `;` arrives, split in two. A directory with an
// apostrophe in its name goes with them, and costs only the saving.
//
// So does an entry stat refuses with anything but "no such file": a link the session may not
// traverse, an untrusted mount point, whatever else Windows has that libuv calls UNKNOWN. libuv
// asks `GetFileAttributesW` and walks on when that fails, but stat is a different call, which
// opens the file, so its refusal does not say the spawn was refused too. Plain `git` is right
// whichever it was, and walking on is right only if the two agreed.
//
// A directory called `git.exe` is no program to the spawn, which walks on past it, and so
// does this.
//
// One difference is kept on purpose: the libuv some Node releases still ship looks in the
// child's cwd before PATH, and this does not. The answer is cached against PATH, which the cwd
// is no part of, and a git.exe that happens to sit where a run is standing is not one worth
// preferring.
const QUOTED = /^(["'])(.*)\1$/
const FULLY_QUALIFIED = /^([a-z]:[\\/]|[\\/]{2})/i
function programPath (name, searchPath) {
  for (const entry of searchPath.split(';').filter(Boolean)) {
    const dir = entry.replace(QUOTED, '$2')
    if (/["']/.test(dir) || !FULLY_QUALIFIED.test(dir)) return null
    for (const ext of ['.com', '.exe']) {
      const candidate = path.join(dir, name + ext)
      let stat
      try { stat = fs.statSync(candidate, { throwIfNoEntry: false }) } catch { return null }
      if (stat?.isFile()) return candidate
    }
  }
  return null
}

// What a child of this run would be handed for `name`. On Windows the case of a name is no
// part of it — PATH is `Path` about as often as not — and a copied environment keeps whichever
// case it was given, so `{ ...env, PATH }` can hold two spellings of one variable. Node's spawn
// hands the child whichever key sorts first, so that is the one read here: reading the other
// answers for an environment no child of the run ever sees. Everywhere else a name is exactly
// itself, because that is how a child there reads it.
const pickEnv = name => {
  const e = env()
  const key = process.platform === 'win32'
    ? Object.keys(e).sort().find(k => k.toUpperCase() === name.toUpperCase())
    : name
  return key === undefined ? '' : e[key] ?? ''
}

// Is the command on PATH at all? `exec` dies when it is not, which is right for every caller
// that needs it — except the ones whose whole job is to report that it is missing.
//
// Asked once per command name per PATH, because the answer was being bought again every
// time: a tenth of every process rig starts across the test suite was `git --version`, asked
// to be told what the last one had already said.
//
// The cache outlives the invocation and PATH is part of its key, which is the pair that makes
// it safe. A run does not own PATH — the machine does — so one run's answer is the next
// run's too for as long as they are handed the same one; keying on it is what stops a run
// given a crippled PATH being told what a run with a whole one found. The probe takes `env`
// and no `cwd` for the same reason: what it asks about is PATH, and a `--version` cannot care
// where it runs — where a run is standing may be a directory `rig close` has just removed.
const onPathAnswers = new Map()
const onPath = cmd => {
  const key = `${pickEnv('PATH')}\u0000${cmd}`
  if (!onPathAnswers.has(key)) {
    onPathAnswers.set(key, !spawnSync(cmd, ['--version'], { ...spawnDefaults(current.command), env: env() }).error)
  }
  return onPathAnswers.get(key)
}

// `df -Pk`: a header line, then one line per filesystem — Filesystem, 1024-blocks, Used,
// Available, Capacity, Mounted on. POSIX guarantees `-P` keeps each entry on a single line,
// which is the whole reason for the flag; the mount point is the rest of the line, because
// it is the one field allowed to contain spaces.
function parseDf (out) {
  const row = out.trim().split('\n').slice(1).pop()
  const cols = row ? row.trim().split(/\s+/) : []
  if (cols.length < 6) return null
  const kb = Number(cols[3])
  if (!Number.isFinite(kb)) return null
  return { label: cols.slice(5).join(' '), bytes: kb * 1024 }
}

// Free space where rig puts worktrees: asked of the runtime on Windows and of `df` everywhere
// else. On Windows `fs.statfsSync` answers without starting a process — the only other probe
// there is a PowerShell, the dearest process rig could start (decision 54) — and libuv counts
// the free blocks there in the `bsize` it reports, so their product is bytes. Linux counts
// them in `f_frsize`, which Node does not report, and on a FUSE mount the two differ: Docker
// Desktop's virtiofs has a 2MiB `bsize` over 16KiB blocks (nodejs/node#62495), which reads as
// 128 times the free space and turns a nearly full disk into a pass. `df` asks in the right
// unit, and off Windows it costs about a millisecond.
//
// Decision 54: a check rig cannot make is dropped, never fatal. So this answers null when the
// probe is missing — no `df` on PATH, or a Node without `fs.statfsSync` — and when the path
// cannot be answered for: a work root on a disconnected share, or one that is not there yet.
//
// `label` names the volume the number is about: on Windows the drive, or the share a UNC path
// is on; anywhere else the mount point `df` found the work root on. On Windows it is read off
// the resolved path, because statfs follows a junction or a symlink and the path as written
// would name the drive the link sits on — a work root moved off a full system drive by a
// junction would report the other drive's space under the full one's letter. A mapped drive
// resolves the same way, to the share behind it, so it is named by the share.
const volumeOf = dir => {
  let real
  try { real = fs.realpathSync.native(dir) } catch { real = dir }
  return path.parse(real).root.replace(/[\\/]+$/, '') || dir
}

// The blocks this user may write, in bytes. Windows is the one place this runs, and libuv fills
// `bavail` and `bfree` there with the same free-cluster count, so `bavail` is chosen for what it
// means rather than for a difference it makes.
const bytesFree = s => s.bavail * s.bsize

function freeSpace (dir) {
  if (process.platform === 'win32') {
    try {
      const bytes = bytesFree(fs.statfsSync(dir))
      if (!Number.isFinite(bytes)) return null
      return { label: volumeOf(dir), bytes }
    } catch { return null }
  }
  if (!onPath('df')) return null
  const r = exec('df', ['-Pk', dir])
  return r.code === 0 ? parseDf(r.out) : null
}

function must (cmd, args, opts = {}) {
  const r = exec(cmd, args, opts)
  if (r.code !== 0) die(`${cmd} ${args.join(' ')}\n${r.err || r.out}`)
  return r.out
}

const git = (dir, ...args) => exec('git', ['-C', dir, ...args])
const gitMust = (dir, ...args) => must('git', ['-C', dir, ...args])

// The two checkouts an installation owns — the data root and the tool itself. Reading one
// and moving one is `checkouts.mjs`'s; what to warn about and when to refuse is the policy
// below, which is the only part that differs between them.
const co = checkouts({ run: exec, env, machine: () => current.machine })

// Asked for at the moment a command wants it rather than when the run starts: reading fd 0
// blocks, and `rig help` must not wait on a terminal nobody is piping into.
const readStdin = () => current.stdin()

const exists = p => fs.existsSync(p)

// Two ref questions read from the files where `gitfs` places the repository and asked of
// git where it does not (hugoforte/rig#153): whether a ref resolves, and what HEAD is.
function refLives (dir, ref, place = discover(dir, env())) {
  const read = refSha(place, ref)
  if (read) return read.sha !== null
  return git(dir, 'rev-parse', '--verify', '--quiet', ref).code === 0
}
function headSha (dir, place = discover(dir, env())) {
  const read = refSha(place, 'HEAD')
  if (read) return read.sha
  const head = git(dir, 'rev-parse', 'HEAD')
  return head.code === 0 ? head.out : null
}
// A byte-order mark is how PowerShell 5.1 saves UTF-8, and a file saved that way is not damaged.
const readJson = p => JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''))
const writeJson = (p, v) => writeText(p, JSON.stringify(v, null, 2) + '\n')
const readText = p => fs.readFileSync(p, 'utf8')
// Writes only when the content differs: the record, its doc header and its folder are
// rewritten together on every command, and an unchanged file must not churn — not its
// mtime under `git add -A`, and not an editor that has it open.
const writeText = (p, v) => {
  if (exists(p) && fs.readFileSync(p, 'utf8') === v) return
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, v)
}

// ------------------------------------------------------------------- config

// The repo the command is standing in, for the one step of the resolution order that needs to
// ask git. Named by its remote rather than its folder, because a clone can be called anything
// and the catalogue is keyed by the repo's real name; by its folder only when there is no
// origin to go by. Null for anywhere that is not a checkout, or is one git will not open —
// both of which simply mean this step has no answer.
// The repo a remote URL names, as the catalogue files it: `org/repo` when the remote is hosted
// and its path is exactly two segments, which is what matches a repo to its own org's entry
// (`rootsCataloguing`). Anything else names the repo alone — a path on disk, whose parent
// folder is no org, and a host with a deeper path.
function repoOfRemote (url) {
  const u = url.replace(/\/+$/, '').replace(/\.git$/i, '')
  const hosted = /^(?!file:)[a-z][a-z0-9+.-]*:\/\/[^/]+\/(.+)$/i.exec(u) ?? /^(?:[^/\\@]+@)?[^/\\:]{2,}:(?!\/\/)(.+)$/.exec(u)
  const segments = (hosted ? hosted[1] : u).split(/[/\\]/).filter(Boolean)
  return (hosted && segments.length === 2 ? segments.join('/') : segments.pop()) || null
}

function repoAtCwd () {
  // Where the checkout is comes from the filesystem (`gitfs.discover`), which is what git
  // would walk anyway — so the answer this step gives most often, that the cwd is not a
  // checkout at all, costs no subprocess and does not even need git on PATH. A layout
  // `gitfs` declines to commit to answers null, and git is asked about those.
  const place = discover(cwd(), env())
  if (place && !place.top) return null
  // `exec` dies when the command is not there, and this is ambient work on behalf of whatever
  // the user actually asked for — `rig doctor` on a machine with no git has to live long
  // enough to say so, which it cannot if resolving the data root killed it first.
  if (!onPath('git')) return null
  let top = place?.top
  if (!top) {
    const asked = exec('git', ['rev-parse', '--show-toplevel'])
    if (asked.code !== 0) return null
    top = asked.out
  }
  // The remote's URL stays git's: `url.<base>.insteadOf` rewrites it, and a config file read
  // that skipped the rewrite would name the wrong repo on exactly the machines that set one.
  const url = exec('git', ['remote', 'get-url', 'origin'])
  if (url.code === 0 && url.out) return repoOfRemote(url.out)
  // git fails this for a repository it refuses to open — another user's, or one with an
  // extension it does not know — as well as for one with no origin, and the filesystem walk
  // sees neither refusal. The folder is the name only for a checkout git will open, and where
  // the walk placed it git has not been asked that yet.
  if (place && exec('git', ['rev-parse', '--show-toplevel']).code !== 0) return null
  return path.basename(top)
}

// Where config lives, resolved on first use rather than when the run starts: `help` and
// `prompt` never read config, and a broken rig.local.json should fail inside a command with
// the file named, not before one has run. `cmds.init` is the one thing that reassigns
// `current.location`, at its top, when the data root is moving in the command that is running
// — bin/roots.mjs owns everything else about the two files.
//
// `requestedData`, `requestedWork` and `requestedRepos` are what the command line said, read
// before anything reads config. They sit on the invocation rather than being parameters of
// `where`, because every caller of `where` wants the same answer and threading it through all
// of them would be a second way to be wrong about which knowledge is in hand.
const where = () => (current.location ??= locate(toolRoot(), env(), {
  data: current.requestedData, work: current.requestedWork, repos: current.requestedRepos, repoAt: repoAtCwd, cwd: current.cwd,
}))

// `current` chose this root, and no flag, shell or work folder did. Said by the commands
// that have no work folder to anchor them, and only when there is more than one root to
// have chosen between — a pointer that could only point one way is not invisible state.
// `dataRoot` is what a rig from before named roots reads, and it is the only thing it can
// read. One exists on any machine that has not updated yet — including this one, between an
// `init` that names the roots and the `rig update` that brings the installed copy forward — so
// it is kept pointed at whatever is current rather than deleted. Code that knows about
// `dataRoots` ignores it entirely, which is what stops it being a second answer.
const mirrorLegacyDataRoot = machine => {
  const current = machine.dataRoots?.[machine.current]?.path
  if (current) machine.dataRoot = current
  return machine
}

const CHOSE_QUIETLY = { current: 'current', repo: 'the repo it is about' }
// Beside the answer rather than in it, so `rig list --json` piped somewhere is the payload alone.
function sayCurrentRoot () {
  const w = where()
  if (CHOSE_QUIETLY[w.source] && Object.keys(w.roots).length > 1) {
    aside(C.dim(`· data root: ${w.name} (${CHOSE_QUIETLY[w.source]})`))
  }
}
const dataRoot = () => where().dataRoot
const localConfigFile = () => where().localFile
const repoConfigFile = () => where().orgFile

// The tracker clients, each resolved on first use. Production shells to the real CLI.
// With the matching RIG_FAKE_* env var naming a JSON file, the in-memory adapter runs
// instead, loaded from that file and written back when the command ends, so a
// subprocess test sees the issues and comments rig made — one mechanism for both.
// One per run, not one per process: the resolved client and the fake's state are a run's, and
// a second run in the same process that found the first one's issues already in memory would
// be reading a file nobody wrote.
function adapterResolver (envVar, viaCli, inMemory) {
  let resolved, fake
  return {
    get () {
      if (resolved) return resolved
      const file = env()[envVar]
      if (!file) {
        // `env` is additions to the run's; anything else an adapter asks for, stdin above all, reaches
        // the spawn as it was asked.
        const spawnCli = (args, { env: extra, ...opts } = {}) =>
          spawnSync(CLI_FOR[envVar], args, { ...spawnDefaults(current.command), cwd: current.cwd, env: { ...env(), ...extra }, ...opts })
        return (resolved = viaCli({ exec: spawnCli }))
      }
      fake = { file, state: exists(file) ? readJson(file) : {} }
      return (resolved = inMemory(fake.state, { env: env() }))
    },
    persist () { if (fake) writeJson(fake.file, fake.state) },
  }
}
// The real CLI behind each adapter. Spawned here rather than inside the tracker module, so
// the run's environment reaches `gh` and `twg` the way it reaches `git`. Linear has no CLI:
// its requests are posted by a node child (bin/linear.mjs says why).
const CLI_FOR = { RIG_FAKE_GITHUB: 'gh', RIG_FAKE_TWG: 'twg', RIG_FAKE_JIRA_REST: process.execPath, RIG_FAKE_LINEAR: process.execPath }
const github = () => current.github.get()
const jira = () => current.jira.get()
// Jira's REST API at one site: the resolver answers a factory by site.
const jiraRest = site => current.jiraRest.get()(site)
const linear = () => current.linear.get()
const persistFakeTrackers = () => { current.github.persist(); current.jira.persist(); current.jiraRest.persist(); current.linear.persist() }
// One provider per kind of tracker, by kind, over the adapters above (bin/providers/). Jira's
// provider takes both of its ways in and picks the one each org's config names.
const trackerProviders = () => (current.providers ??= providerRegistry({ github, jira: { twg: jira, rest: jiraRest }, linear }))
// The VCS host behind an org's repos (bin/hosts/): `host.<org>` in the rig.json of the data root
// that holds the org, or the default. `config` is that root's config, merged or as rig.json
// holds it, and is always the caller's to give: the root a command stands in is not always the
// one that holds the org (a page of a colleague's PR, tidy over every root), and with several
// roots and none chosen there is no root to fall back on.
// Everything rig asks of a repo, its pull requests and its web URLs goes through one of these.
const hostRegistry = () => (current.hosts ??= hostPorts({ github }))
function hostFor (org, config) {
  if (!config || typeof config !== 'object') throw new Error(`hostFor(${org}): no config to read host.${org} from — pass the config of the data root that holds ${org}`)
  return hostOf(hostRegistry(), config.host, org)
}
// The data root's own repo's host, which rig.json cannot name, being read out of that repo; and
// the host of what belongs to no repo but this machine: whether its CLI is signed in, and
// whether its stack tool is installed.
const host = () => hostOf(hostRegistry(), {}, null)
// The check of each tracker with a tool or key of its own (twg on PATH, an API key) for the orgs
// `trackers` (rig.json's `tracker` map) name: one `{ ok, tool, line, fix }` per way in, for init
// to say before any call.
function trackerChecks (trackers) {
  const providers = trackerProviders()
  const results = Object.entries(trackers || {})
    .filter(([, t]) => t?.kind && Object.hasOwn(providers, t.kind) && providers[t.kind].check)
    .map(([org, t]) => providers[t.kind].check(t, org))
  return [...new Set(results)]
}

// The Linear API key, read at the call that needs it: from LINEAR_API_KEY, else the dotenv file
// the machine half's `linear.keyFile` names. Read off the machine file itself, which needs no
// data root in hand: doctor asks on a machine whose root it cannot select.
function linearKeyOfRun () {
  const { localFile } = registry(toolRoot(), env())
  const keyFile = linearKeyFile(readMachine({ localFile })?.linear?.keyFile,
    { home: env().USERPROFILE || env().HOME || os.homedir(), dir: path.dirname(localFile) })
  return linearApiKey({ env: env(), keyFile, readFile: f => fs.readFileSync(f, 'utf8') })
}
// A declaration, not a const: the first invocation is made before this line is reached.
function linearViaNode ({ exec }) { return linearViaApi({ post: postViaNode(exec), apiKey: linearKeyOfRun }) }

// The Jira REST API's email and token, read at the call that needs them, as the Linear key is:
// from JIRA_EMAIL and JIRA_API_TOKEN, else the dotenv file the machine half's `jira.keyFile` names.
function jiraCredentialsOfRun () {
  const { localFile } = registry(toolRoot(), env())
  const keyFile = keyFilePath(readMachine({ localFile })?.jira?.keyFile,
    { home: env().USERPROFILE || env().HOME || os.homedir(), dir: path.dirname(localFile) })
  return jiraCredentials({ env: env(), keyFile, readFile: f => fs.readFileSync(f, 'utf8') })
}
// The hosts outside Atlassian Cloud this machine trusts with its Jira token: the machine half's
// `jira.sites`, never rig.json, which anyone who can push the data root may change.
function jiraSitesOfRun () {
  const { localFile } = registry(toolRoot(), env())
  const sites = readMachine({ localFile })?.jira?.sites
  return Array.isArray(sites) ? sites : []
}
// A factory by site, each site's adapter made once.
function jiraRestViaNode ({ exec }) {
  const request = requestViaNode(exec)
  const made = new Map()
  return site => {
    if (!made.has(site)) made.set(site, jiraViaRest({ request, site, credentials: jiraCredentialsOfRun, sites: jiraSitesOfRun }))
    return made.get(site)
  }
}
function jiraRestFake (state) {
  const made = new Map()
  return site => {
    if (!made.has(site)) made.set(site, jiraRestInMemory(state, { site, sites: jiraSitesOfRun }))
    return made.get(site)
  }
}

// Runs a tracker call the caller can carry on without, and answers why it failed, or
// nothing when it didn't. Anything but a tracker failure is a bug and propagates.
function trackerFailure (call) {
  try { call() } catch (e) {
    if (e instanceof TrackerError) return e.message
    throw e
  }
}

const config = () => load(where())

const workDir = (cfg, id) => path.join(cfg.workRoot, id)
// The data root is the current one unless a caller names another. `doctor` is the only one
// that does: every other command works in the root it resolved, and one that reached past it
// would be writing a work's records somewhere its work folder does not point.
const recordDir = (id, root = dataRoot()) => path.join(root, 'work', id)
const recordFile = (id, root = dataRoot()) => path.join(recordDir(id, root), 'work.json')
const contextFile = id => path.join(recordDir(id), 'context.md')
const planFile = id => path.join(recordDir(id), 'rollout-testing-plan.md')

// ----------------------------------------------- record format & freshness

// rig.json as it sits on disk. `config()` merges it with the machine's file; the record
// format is a property of the data root alone, so the gate reads it unmerged.
const repoConfigJson = () => readOrg(where()) ?? {}

// What the tool checkout is, as far as freshness goes; freshness.mjs decides what that
// means. The reading is `checkouts.mjs`'s; the one thing here is the guard in front of it.
function toolState () {
  // Ambient work on behalf of a command that has already run: no environment problem found
  // here is this function's to report. So the probe must not be `exec`, which dies when git is
  // absent — doctor calls this before it reaches its own `git` check, and has to live long
  // enough to make it.
  if (!onPath('git')) return unreadable()
  return co.identify(toolRoot())
}

// Disposable state, so it lives with the other disposable state rather than in the config
// file the user owns: rig must not rewrite rig.local.json on a schedule, and a half-written
// config is a worse failure than a missing cache.
const cacheFile = (cfg, name) => path.join(cfg.workRoot, '.rig', name)
const readCache = (cfg, name) => {
  try { return readJson(cacheFile(cfg, name)) } catch { return null }   // absent or half-written: measure again
}
// Written through a temp file and renamed: two commands can end at once, and a half-written
// cache reads as due, which would put the refresh back in a loop. A cache nobody asked for
// must not turn every command into a complaint on a machine whose work root is read-only, so
// a failed write is dropped and the next run measures again — and it never creates the work
// root, which is a thing `rig doctor` checks for and `rig init` makes. Returns whether the
// cache landed, because a caller that cannot cache must not arm work it would repeat forever.
const writeCache = (cfg, name, value) => {
  if (!exists(cfg.workRoot)) return false
  const file = cacheFile(cfg, name)
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n')
    fs.renameSync(tmp, file)
    return true
  } catch {
    try { fs.rmSync(tmp, { force: true }) } catch { /* nothing left to try */ }
    return false
  }
}

const readFreshness = cfg => readCache(cfg, 'freshness.json')
const writeFreshness = (cfg, measured) => writeCache(cfg, 'freshness.json', measured)

// Distance from the upstream *as last fetched* — the caller decides whether to fetch first.
// `behind: null` means unmeasurable, and reads as "nothing to say" everywhere downstream.
const measureFreshness = state => ({
  sha: state.head,
  remote: state.upstream,
  behind: co.countCommits(toolRoot(), 'HEAD..@{u}'),
  checkedAt: new Date().toISOString(),
})

// Spawns the refresh and returns: the fetch outlives this process, writes the cache, and the
// *next* command reads it. Detached with no stdio of its own — inheriting the parent's would
// keep a piped `rig prompt` from ever closing. The child never arms another (see
// `freshnessEpilogue`); an unreachable remote is the ordinary case, and a chain of detached
// processes retrying it forever is not something a user would ever see to stop.
//
// `cwd` is the tool root, which is the only tree the child touches: a process's cwd is an
// open directory handle on Windows, so a child left sitting in the caller's worktree is one
// `rig close` cannot remove. `windowsHide` on every `git` call the child makes is what keeps
// it usable — `detached` means DETACHED_PROCESS, so the child has no console to hand on, and
// every git call it makes would otherwise open a visible window of its own, at a cost of
// seconds each under load.
// Nothing on this spawn can tell the child that: beside DETACHED_PROCESS Windows ignores the
// CREATE_NO_WINDOW that `windowsHide` asks for, and no spawn's options reach the spawns its
// child makes. The child hides its own, in `spawnDefaults`, because `refreshArgv` hands it the
// command that asks for that.
// Asserted by a test rather than left to a comment: every field is load-bearing, and each
// failure it prevents is invisible until it is expensive. `detached` lets the fetch outlive
// the command; `stdio: 'ignore'` stops a piped `rig prompt` hanging on a child holding the
// pipe; `cwd` keeps the child out of a worktree `rig close` must remove.
const refreshSpawn = (root, environment) =>
  ({ cwd: root, env: environment, detached: true, stdio: 'ignore' })
const refreshArgv = root => [path.join(root, 'bin', 'rig.mjs'), REFRESH_COMMAND]

// The installation's own copy and not this file, which for a run driven in another process's
// memory are two different rigs: what is being measured is the checkout the run is a run of.
function refreshFreshnessInBackground () {
  try {
    spawn(process.execPath, refreshArgv(toolRoot()), refreshSpawn(toolRoot(), env())).unref()
  } catch { /* a refresh that will not spawn is not worth a word to the user */ }
}

// The end of every command: one dim line read from the cache — never a fetch, so it cannot
// add latency — and then, at most once per configured interval, the refresh that makes the
// next run's line true. Runs outside the command's own error handling, so nothing in here may
// throw: a freshness check has no business turning a command that worked into a stack trace.
function freshnessEpilogue (command) {
  // The refresh is the check. If it armed another, a remote nobody can reach would spawn a
  // chain of detached processes with no one to stop it.
  if (command === REFRESH_COMMAND) return
  try {
    const cfg = config()
    if (!cfg.freshness.enabled) return
    // Cheap first: most runs have nothing to say and nothing to do, and `toolState` costs
    // four git spawns, or eight in a layout `gitfs` hands back to git (test/checkouts-read.test.mjs
    // pins the four). The free half of that is decided from the cache alone, and it is
    // decided before the reading below — a cache written inside its interval by an
    // installation that was up to date is the ordinary run, and it was paying a spawn to be
    // told what it already held.
    const cache = readFreshness(cfg)
    const due = dueForRefresh(cache, cfg.freshness.everyHours)
    const speaks = announces(command, { enabled: cfg.freshness.enabled })
    if (!due && !(speaks && cache?.behind)) return
    // A tool copy that is no checkout — an install from a tarball, the suite's own copies — has
    // no HEAD to ask about, and the filesystem says so without a spawn. A layout `gitfs` hands
    // back is still git's to answer.
    const place = discover(toolRoot(), env())
    if (notARepository(place)) return
    const sha = headSha(toolRoot(), place)
    if (!sha) return
    const line = speaks ? staleLine(cache, sha) : null
    if (!due && !line) return
    if (skipReason(toolState())) return
    if (line) aside(C.dim(`· ${line}`))
    // Only arm a refresh whose cache can land. With no work root there is nowhere to write
    // one, so every command would find the check due and spawn another fetch that nobody
    // reads — one orphan per command, for as long as the work root is missing.
    if (due && exists(cfg.workRoot)) refreshFreshnessInBackground()
  } catch { /* ambient: a command that has already finished must not fail because of this */ }
}

// Commands that write records. The distinction drives the write refusal — an old rig must not
// write a record format it has never seen — and the sync below.
const MUTATING = new Set(['new', 'ticket', 'attach', 'detach', 'restore', 'reopen', 'plan', 'save', 'note', 'struggle', 'close', 'backfill'])
// `rig check` prints and writes nothing; `rig check --run` records what passed. `rig page` reports;
// `rig page --publish` records the page, unless it names by URL a PR of no work in hand, which is in
// no record, and `--adopt` and `--disown` record whether a PR is the work's.
// `rig attempt` compares and writes nothing; cutting, running, keeping and dropping each write the
// record. `rig chat` lists and writes nothing; with a link, or `--remove`, it writes the record.
const mutates = (name, flags, positional = []) => MUTATING.has(name) || (name === 'check' && !!flags.run) ||
  (name === 'chat' && (positional.length > 0 || flags.remove !== undefined)) ||
  (name === 'page' && (flags.adopt !== undefined || flags.disown !== undefined ||
    (flags.publish !== undefined && (!isUrl(positional[0]) || !!workInHand())))) ||
  (name === 'attempt' && ['n', 'run', 'keep', 'dropped'].some(f => flags[f] !== undefined))

// Before a mutating command reads anything. rig pushes the data root but never pulled it, so
// a second machine read stale records and wrote on top of them. Fast-forward only: a data
// root with commits of its own is left for `commitDataRoot`'s rebase at the end. Then the
// gate, which holds whether or not there is a remote to sync with.
//
// With several roots, every one is brought forward before the root is chosen, since which root
// holds a work is read from all of their records, and the choice is made again afterwards. A
// stale root stops the command only where it could matter (decision 192 says where).
//
// Answers the half of the chosen root's reading `commitDataRoot` may have at the end of the
// command, or null when there was nothing here to read.
function prepareDataRoot () {
  const all = doctorRootLocations(null).filter(r => r.name)
  const { loc: guess } = selection()
  const cfg = load(guess)
  const roots = all.length > 1 ? all.map(r => ({ label: `data root ${r.name}`, loc: r.loc })) : [{ label: 'data root', loc: guess }]
  const synced = roots.map(({ label, loc }) => ({ label, loc, ...syncDataRoot(label, loc, cfg, loc.dataRoot === guess.dataRoot) }))
  current.location = null
  const chosen = synced.find(r => r.loc.dataRoot === dataRoot())
  const work = synced.length > 1 && workInHand()
  const settled = !work || (chosen && !chosen.stale &&
    rootHoldingWork(where().roots, work).holders.some(h => h.open && h.name === where().name))
  const stopped = chosen?.stale === 'busy' ? chosen : !settled && synced.find(r => r.stale === 'busy')
  if (stopped) die(`${lockBusy(stopped.held, stopped.label)}; nothing was done. Run this again once it finishes. ${lockEscape(stopped.held)}`)
  const stale = settled ? [] : synced.filter(r => r.stale)
  if (stale.length) warn(`${stale.map(r => r.label).join(', ')} could not be brought forward, so data root "${where().name}" was chosen from this machine's records`)
  checkWriteGate()
  return chosen?.state ? stillTrueAtTheEnd(chosen.state) : null
}

// One root's reading (null for no data root this command could commit into) once it is brought
// forward, and why it is stale if it is: `busy`, `unfetched`, `diverged`, `blocked` or `failed`.
function syncDataRoot (label, loc, cfg, mine) {
  const root = loc.dataRoot
  if (!exists(root) || !loc.split) return { state: null }
  // The full reading, for three fields: what it costs over the identity questions is one
  // `status`, whose branch header carries the distance, and the network fetch dwarfs it.
  const before = co.describe(root)
  // `tracks` without `upstream` is an upstream whose ref is not here yet — a clone of an
  // empty remote that another machine has since pushed to — and only a fetch can say
  // whether it exists.
  if (before.repo !== 'own' || !before.branch || !before.tracks || !dataFetchDue(cfg, root)) return { state: before }
  // Held from the fetch to the fast-forward. A busy one is for `prepareDataRoot` to stop on or
  // go past, once it knows which root the command is about (decisions 161 and 192).
  const held = lockDataRoot(root, 'fast-forward', label, mine ? undefined : 0)
  if (held.outcome === 'busy') {
    say(C.dim(`· ${lockBusy(held, label)} — working from what is here`))
    return { state: before, stale: 'busy', held }
  }
  // `rig save` commits the work in hand, which is in another root when this one is not `mine`.
  const clear = mine ? 'run `rig save`' : `commit or stash the changes in ${root}`
  try {
    const fetched = co.fetch(root)
    noteDataFetch(cfg, root, fetched.ok)
    if (!fetched.ok) {
      say(C.dim(`· ${label}: could not fetch (${fetched.error})${signIn(fetched.error)} — working from what is here`))
      return { state: before, stale: 'unfetched' }
    }
    const { outcome, state, error } = co.fastForward(root)
    // Everything but these four is a data root with nothing to do, and a command about
    // to run is the wrong moment to be told about it.
    if (outcome === 'diverged') {
      warn(`${label}: ${state.behind} behind and ${state.ahead} ahead of origin — left alone; it is rebased when a command commits into it`)
    } else if (outcome === 'blocked') {
      warn(`${label}: ${state.behind} commit(s) behind origin with uncommitted changes — ${clear}, then it will fast-forward`)
    } else if (outcome === 'failed') {
      warn(`${label}: could not fast-forward (${error})`)
    } else if (outcome === 'moved') {
      say(C.dim(`· ${label}: fast-forwarded ${state.behind} commit(s) from origin`))
    }
    // The upstream the fetch found is the one the commit at the end pushes to. `state` is the
    // reading the fast-forward decided from, after the fetch, which is all the commit reads.
    return { state: before.upstream ? before : state, stale: ['diverged', 'blocked', 'failed'].includes(outcome) ? outcome : null }
  } finally { co.unlock(held.lock) }
}

// The half of a data root's reading that the command running between the two readings cannot
// change: what kind of checkout it is, which branch it is on, what that branch tracks, and
// whether anything was already waiting to be pushed. A command writes records into the data
// root and never commits into it, moves its branch or changes its upstream; the fast-forward
// above runs only with nothing ahead and leaves nothing ahead. So `commitDataRoot` reads these
// five rather than buying `describe`'s `git status` a second time — which was the whole cost
// of `rig save` on a data root with nothing new in it.
//
// The tree is the half that *did* change, and it comes back null, because a reading that does
// not answer for the tree must not be read as a clean one (decision 80).
const stillTrueAtTheEnd = state => ({ ...state, head: null, behind: null, dirty: null, modified: null })

// An unreachable remote is retried once an interval rather than at the start of every
// command: a fetch against a remote that is not there costs a full connect timeout — twenty
// seconds, measured — and paying that on every `save` is what makes a tool unusable on a
// plane. Short enough that a second machine is never working from stale records for long. Kept
// per root, by path: one root's remote out of reach is no reason to stop fetching another's.
const DATA_FETCH_RETRY_MS = 15 * 60_000
const DATA_FETCH_CACHE = 'datafetch-roots.json'
const dataFetchDue = (cfg, root) => {
  const at = Date.parse(readCache(cfg, DATA_FETCH_CACHE)?.[root] ?? '')
  if (Number.isNaN(at)) return true
  return Date.now() - at >= DATA_FETCH_RETRY_MS || at > Date.now()
}
const noteDataFetch = (cfg, root, ok) => {
  const cached = readCache(cfg, DATA_FETCH_CACHE)
  const failed = isObject(cached) ? cached : {}
  if (ok && !(root in failed)) return
  if (ok) delete failed[root]
  else failed[root] = new Date().toISOString()
  writeCache(cfg, DATA_FETCH_CACHE, failed)
}

// The record format the data root is in has to be readable, and not ahead of what this rig
// knows how to write. Every command that writes a record runs this — `prepareDataRoot` for
// the mutating set, and `rig init` for itself, since it hand-writes the one file the gate
// is about.
function checkWriteGate () {
  const root = dataRoot()
  const cfgJson = repoConfigJson()
  if (stampUnreadable(cfgJson)) {
    die(`${repoConfigFile()} records writtenBy ${JSON.stringify(cfgJson.writtenBy)}, which is not a record format any rig wrote — fix it by hand; rig will not guess.`)
  }
  if (writesBlocked(cfgJson)) {
    die(`this rig writes record format ${MAJOR}, but ${root} is at ${dataMajor(cfgJson)} — run \`rig update\`. Read-only commands (list, status, catalog, doctor) still work.`)
  }
  if (exists(repoConfigFile())) {
    const pending = pendingMigrations(cfgJson)
    if (pending.length) {
      warn(`${root} is at record format ${dataMajor(cfgJson)}, this rig writes ${MAJOR} — run \`rig update\` to migrate (${pending.length} pending)`)
    }
  }
}

// Runs the pending migrations over rig.json and writes the result. The one place a
// migration lands on disk, through the same writer as every other rig.json.
function writeOrgMigrations (loc = where()) {
  let ran = []
  writeOrg(loc, prev => {
    const result = applyMigrations(prev ?? {}, FORMAT_STAMP)
    ran = result.ran
    return result.config
  })
  return { ran }
}

// --------------------------------------------------------------- work lookup

// The work id is anchored by D:\w\<id>\.rig\id — a marker, not a duplicated fact.
// The authoritative record lives in the rig repo (DESIGN.md §7.1).
function findWorkId (cfg, explicit) {
  return explicit || workIdAt(cwd()) || die('not inside a work (no .rig/id found). Pass --work <id> or cd into one.')
}

// What a record must be for every command to read it, or why it is not. Only what is iterated
// or dereferenced whatever the work's state, and every field may be absent, so a record written
// before stages, before `tickets` or before the phase still reads (decision 155).
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const isList = v => v === undefined || Array.isArray(v)
function recordShapeProblem (w) {
  if (!isObject(w)) return 'it is not an object'
  // The commands that read many records name and find each work by the `id` inside it.
  if (typeof w.id !== 'string' || !w.id) return 'it has no `id`'
  for (const field of ['repos', 'stages', 'tickets', 'jiraKeys']) {
    if (!isList(w[field])) return `\`${field}\` is not a list`
  }
  for (const [i, r] of (w.repos || []).entries()) {
    if (!isObject(r) || typeof r.repo !== 'string' || !r.repo) return `repo ${i + 1} has no \`repo\``
    if (!isList(r.branches) || !(r.branches || []).every(isObject)) return `\`branches\` of ${r.repo} is not a list of branches`
    for (const b of r.branches || []) {
      if (b.verified !== undefined && !(isObject(b.verified) && ['branch', 'head', 'base', 'patchId', 'at'].every(k => typeof b.verified[k] === 'string'))) {
        return `\`verified\` of ${r.repo} is not a pass with its branch, head, base, patch-id and date`
      }
      if (b.page !== undefined && !(isObject(b.page) && ['url', 'head', 'at'].every(k => typeof b.page[k] === 'string') && Number.isInteger(b.page.number))) {
        return `\`page\` of ${r.repo} is not a reading page with its url, head, PR number and date`
      }
    }
  }
  for (const [i, s] of (w.stages || []).entries()) {
    if (!isObject(s) || typeof s.branch !== 'string' || !s.branch) return `stage ${i + 1} has no \`branch\``
    if (!isList(s.tickets)) return `\`tickets\` of stage ${s.branch} is not a list`
  }
  const attempts = attemptsShapeProblem(w.attempts)
  if (attempts) return attempts
  if (w.outcome !== undefined && w.outcome !== null &&
    !(isObject(w.outcome) && typeof w.outcome.text === 'string' && typeof w.outcome.at === 'string')) {
    return '`outcome` is not a statement with its date'
  }
  if (!isList(w.reopened) || !(w.reopened || []).every(r => isObject(r) && typeof r.at === 'string' && typeof r.closedAt === 'string')) {
    return '`reopened` is not a list of reopenings, each with its date and the close it undid'
  }
  if (!isList(w.chats) || !(w.chats || []).every(c => isObject(c) && typeof c.link === 'string' && typeof c.at === 'string')) {
    return '`chats` is not a list of chats, each with its link and date'
  }
  for (const field of ['stops', 'agentDecided']) {
    // Null is absent, as it is for `outcome`, and is the shape `rig list --json` gives it. The
    // shape and not the names: a later rig may let another gate stop being a stop, and reading
    // its record must not need a major (ADR 0002). A name this rig does not know is passed over.
    if (w[field] !== undefined && w[field] !== null && !(Array.isArray(w[field]) && w[field].every(n => typeof n === 'string'))) {
      return `\`${field}\` is not a list of gate names`
    }
  }
  return null
}

// A work's record as it is on disk, or the sentence saying why it cannot be read: one that will
// not parse and one of the wrong shape alike (decisions 137 and 155). The reason is the error's
// `cause`, which is what the commands that leave a record out name it by (`readRecords`).
function readRecord (id, root = dataRoot()) {
  const file = recordFile(id, root)
  const unreadable = cause => new RigError(`work record for "${id}" at ${file} could not be read (${cause.message})`, { cause })
  let w
  try { w = readJson(file) } catch (e) { throw unreadable(e) }
  const shape = recordShapeProblem(w)
  if (shape) throw unreadable(new Error(shape))
  return w
}

function loadWork (cfg, id, root = dataRoot()) {
  if (!exists(recordFile(id, root))) {
    // A work id is unique across every root on the machine, so the one that has it is worth
    // naming: on a second machine the work in hand is often not in the current root.
    const { name, candidates } = rootHoldingWork(where().roots, id)
    const hint = name ? ` — data root "${name}" has it: add \`--data ${name}\``
      : candidates.length ? ` — data roots ${candidates.map(h => h.name).join(', ')} each hold it: add \`--data <name>\`` : ''
    die(`no work record for "${id}" at ${recordFile(id, root)}${hint}`)
  }
  const w = readRecord(id, root)
  // Records written before the field was renamed carry `jiraKeys`.
  if (w.tickets === undefined) { w.tickets = w.jiraKeys || []; delete w.jiraKeys }
  w.repos = w.repos || []
  // Records written before the phase replaced `status` carry the field instead of the gate.
  // Three of its four values were observable facts written down — `planning` and
  // `in-progress` are `repos.length`, and `closed` is `closedAt` — so `phaseOf` reproduces
  // them exactly and they are simply dropped. Only `designed` said something no lookup can
  // recover, and that one becomes the gate it always meant.
  //
  // Its date was never recorded, so the record's last activity stands in: the tightest bound
  // the record itself can offer. Approximate for records written before this major and exact
  // for every one after it, which is the trade for not losing nine live design gates to a
  // field rename. There is no migration mechanism for `work/*/work.json` (see
  // `unrunnableHook` in version.mjs), so the read path is where this has to happen.
  if (w.status === 'designed' && !w.designedAt && !w.closedAt) w.designedAt = activityAt(w)
  delete w.status
  w.stages = w.stages || []
  for (const r of w.repos) {
    // A worktree's path is derived from this machine's work root, never stored:
    // the same record must work on every machine that shares the data root.
    r.path = path.join(workDir(cfg, id), r.repo)
    // Records written before stages carry one implicit branch — the work's — as a `base`
    // beside a single `pr`. Both become the first entry of `branches[]`, which is where a
    // base and a merged PR live now that a repo can carry more than one branch of this work.
    // Additive on the way in and lossless: nothing about a pre-stage record is discarded.
    if (!Array.isArray(r.branches)) {
      r.branches = [{ branch: w.branch, base: r.base, ...(r.pr ? { pr: r.pr } : {}) }]
    }
    delete r.pr
    // Derived on load and stripped on save, exactly like `path` above: every caller that says
    // `entry.base` means the base of this repo's *work* branch, and there is no reason to make
    // all of them walk the list for it.
    r.base = workBranch(r, w)?.base ?? r.base
  }
  return w
}

// This repo's record of one branch of this work, or of the work branch itself. Made on demand
// by `branchRecord`, because a branch nobody has cut has nothing to record yet.
const branchRecord = (entry, branch) => (entry.branches ||= []).find(b => b.branch === branch)
const workBranch = (entry, work) => branchRecord(entry, work.branch)

function ensureBranchRecord (entry, branch, base) {
  const found = branchRecord(entry, branch)
  if (found) return found
  const made = { branch, base }
  entry.branches.push(made)
  return made
}

// The current work — `--work <id>`, else the folder the command runs in — as a record.
const openWork = (cfg, flags) => loadWork(cfg, findWorkId(cfg, flags.work))

// Committing a work: the record, the context doc header and the generated work folder
// are three views of one fact, written together so no caller can forget one (AGENTS.md
// rule 2). `repos[].path` is derived by `loadWork` and stripped here — it never reaches
// disk (DESIGN.md decision 37).
function saveWork (cfg, work) {
  // `path` and `base` are both derived in `loadWork` and neither is stored: the path is this
  // machine's (decision 37), and the base now lives on the branch it belongs to.
  writeJson(recordFile(work.id), {
    ...work,
    repos: (work.repos || []).map(({ path: _machine, base: _onItsBranch, ...r }) => r),
  })
  syncDocHeader(work.id, work)
  if (exists(workDir(cfg, work.id))) regenerate(cfg, work)
  else if (!work.closedAt) warn(`${work.id}: work folder ${workDir(cfg, work.id)} is missing — its AGENTS.md was not regenerated`)
}

function listWorkIds (dataRootPath = dataRoot()) {
  const root = path.join(dataRootPath, 'work')
  if (!exists(root)) return []
  return fs.readdirSync(root, { withFileTypes: true })
    .filter(d => d.isDirectory() && exists(recordFile(d.name, dataRootPath)))
    .map(d => d.name)
}

// Every work record in a root that reads, and for each one that does not, its id and why. For
// the commands that read many records to answer one question: the observed graph behind
// `rig impact`, the offer `rig attach` makes, and the works `list` and `dash` show. One
// unreadable record must not cost those their answer, and for `attach` it must not cost the
// command it follows: the offer runs after the worktree is cut and the record saved, and a throw
// there would skip the commit and leave the data root half-written. So a record that will not
// read is left out and named with the error it raised (its cause, when `loadWork` has wrapped it
// in a sentence that already names the record), never swallowed.
function readRecords (root, read = id => readRecord(id, root)) {
  const works = []
  const unreadable = []
  for (const id of listWorkIds(root)) {
    try { works.push(read(id)) } catch (e) { unreadable.push(`${id} (${(e.cause ?? e).message})`) }
  }
  return { works, unreadable }
}

// Said on stdout, or through `tell` when the caller's stdout is a payload.
const sayUnreadable = (records, tell = say) => {
  if (records.length) tell(C.dim(`· ${records.length} work record${records.length === 1 ? '' : 's'} could not be read and ${records.length === 1 ? 'was' : 'were'} left out: ${records.join(', ')}`))
}

// ---------------------------------------------------------------- catalogue

const catalogFile = (org, repo) => path.join(dataRoot(),'catalog', org, `${repo}.md`)

// Minimal purpose-built frontmatter reader. Handles scalars and the one list
// shape the catalogue uses (`talks_to:` / `setup:` / `check:` / `docs:`). Not a general YAML parser.
function parseFrontmatter (text) {
  // PowerShell 5.1 writes UTF-8 with a byte-order mark, which would hide the opening `---`.
  text = text.replace(/^﻿/, '')
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
  if (!m) return { data: {}, body: text }
  const data = {}
  let key = null
  let item = null
  for (const raw of m[1].split(/\r?\n/)) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue
    const listItem = /^\s*-\s+(.*)$/.exec(raw)
    if (listItem && key) {
      // A key is followed by a space or the end of the line, as YAML has it, so a docs target
      // like `https://…` stays a string rather than becoming the key `https`.
      const kv = /^([A-Za-z_][\w-]*):(?:\s+(.*))?$/.exec(listItem[1])
      if (kv) { item = { [kv[1]]: strip(kv[2] ?? '') }; data[key].push(item) }
      else { data[key].push(strip(listItem[1])); item = null }
      continue
    }
    const nested = /^\s{4,}([A-Za-z_][\w-]*):\s*(.*)$/.exec(raw)
    if (nested && item) { item[nested[1]] = strip(nested[2]); continue }
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(raw)
    if (kv) {
      key = kv[1]; item = null
      const v = strip(kv[2])
      if (v === '' || v === '[]') data[key] = []
      else { data[key] = v; key = null }
    }
  }
  return { data, body: m[2] }
}

const strip = s => s.trim().replace(/^["'](.*)["']$/, '$1')

// ----------------------------------------------------------------- org docs

// What an org is trying to do, in its own words (hugoforte/rig#184). Absent means no
// constraints: nothing reads a missing doc as a problem, and nothing offers to write one
// except the lesson review.
const orgDocFile = org => path.join(dataRoot(), 'orgs', `${org}.md`)

// The orgs a work touches are its repos' orgs, in the order they were attached.
const orgsOf = work => [...new Set(work.repos.map(r => r.org))]

// The org's doc, or null when it has none. A file with nothing under its frontmatter says
// nothing, so it counts as none, and the lesson review still asks for one.
function readOrgDoc (org) {
  const file = orgDocFile(org)
  if (!exists(file)) return null
  const body = parseFrontmatter(readText(file)).body.trim()
  return body ? { file, body } : null
}

// An org doc's body as it sits under its org's `##`: every heading moved so the shallowest
// lands at `###`, capped at the `######` Markdown stops at. A line inside a fenced block is
// code rather than a heading, a fence closes only on its own kind, and one the doc leaves
// open is closed here, so it cannot swallow the rest of the generated file.
function nestedOrgDoc (body) {
  const lines = body.split(/\r?\n/)
  let fence = null
  const levels = lines.map(line => {
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line)
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = null
      return 0
    }
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line)
    if (open) { fence = open[1]; return 0 }
    return /^ {0,3}(#{1,6})(\s|$)/.exec(line)?.[1].length ?? 0
  })
  const shift = 3 - Math.min(...levels.filter(Boolean))
  const nested = lines.map((line, i) => levels[i]
    ? '#'.repeat(Math.min(6, levels[i] + shift)) + line.trimStart().slice(levels[i])
    : line)
  if (fence) nested.push(fence)
  return nested.join('\n')
}

const scalar = v => (typeof v === 'string' ? v : undefined)

// An entry is a draft while `rig attach`'s DRAFT line stands, or while it still carries one of
// the unconfirmed markers `rig prompt catalogue-entry` writes: `❓ UNCONFIRMED` in the prose, or a
// `# unconfirmed` comment in the frontmatter, which only the raw text still has once it is parsed.
// Both are matched exactly as the prompt spells them, so the word in a sentence or a heading in
// the prose is not one.
function isDraftEntry (text, body) {
  const front = text.replace(/^﻿/, '').match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] || ''
  return /DRAFT: unreviewed/.test(body) || /❓ UNCONFIRMED/.test(body) || /(^|\s)# unconfirmed\b/m.test(front)
}

function loadCatalog (dataRootPath = dataRoot()) {
  const root = path.join(dataRootPath, 'catalog')
  if (!exists(root)) return []
  const entries = []
  for (const org of fs.readdirSync(root)) {
    const dir = path.join(root, org)
    if (!fs.statSync(dir).isDirectory()) continue
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.md')) continue
      const text = readText(path.join(dir, f))
      const { data, body } = parseFrontmatter(text)
      entries.push({
        repo: data.repo || f.replace(/\.md$/, ''),
        org: data.org || org,
        role: data.role || '',
        stack: data.stack || '',
        talks_to: Array.isArray(data.talks_to) ? data.talks_to : [],
        setup: Array.isArray(data.setup) ? data.setup : (data.setup ? [data.setup] : []),
        check: Array.isArray(data.check) ? data.check : (data.check ? [data.check] : []),
        docs: (Array.isArray(data.docs) ? data.docs : (data.docs ? [data.docs] : [])).map(docsAddress),
        // The size at which this repo's PRs are offered a reading page; absent says nothing.
        prPage: { lines: scalar(data.pr_page_lines), files: scalar(data.pr_page_files) },
        draft: isDraftEntry(text, body),
        body: body.trim(),
        file: path.join(dir, f),
      })
    }
  }
  return entries
}

const findCatalog = (name, dataRootPath = dataRoot()) =>
  loadCatalog(dataRootPath).find(e => e.repo.toLowerCase() === name.toLowerCase())

// This work's attached repos whose catalogue entry `rig attach` drafted and nobody has
// corrected. The repos of the work in hand rather than the whole root, because both readers
// are about *now*: `rig next` offers the correction while the worktrees are still on disk, and
// `rig close` makes the last call on the way out.
//
// One scan, not one per repo. `findCatalog` re-reads and re-parses every entry in the root each
// time it is called, so asking it per attached repo paid the whole catalogue over again for each
// one — and a work with no drafts at all paid it anyway.
// A docs target is an address. Written with a label, `- Help centre: https://…`, the address
// is what follows the label: a one-key object when the label is one word, a string otherwise.
// An address's own colon is never followed by a space, so a bare one is left alone.
const docsAddress = d => typeof d === 'string'
  ? d.replace(/^[^:]*:\s+/, '')
  : Object.values(d).find(v => typeof v === 'string') || ''

// A work's repo in the catalogue: the same org and repo, however the case of either was written.
const catalogEntryFor = (catalog, r) =>
  catalog.find(e => e.org.toLowerCase() === r.org.toLowerCase() && e.repo.toLowerCase() === r.repo.toLowerCase())

function draftEntries (work) {
  const attached = work?.repos || []
  if (!attached.length) return []
  const drafts = loadCatalog().filter(e => e.draft)
  return drafts.length ? attached.filter(r => catalogEntryFor(drafts, r)).map(r => r.repo) : []
}

// Which org a repo belongs to: the catalogue first, then GitHub, org by org. The language
// comes along from GitHub for the catalogue stub `rig attach` drafts on first sight. Only "no
// such repo" moves on to the next org: one GitHub would not answer for may have the repo, and
// taking a later org's repo of the same name would be a confident wrong answer.
function resolveOrg (cfg, { owner, name: repo }) {
  if (owner) return resolveInOrg(cfg, owner, repo)
  const cat = findCatalog(repo)
  if (cat) return { org: cat.org, repo: cat.repo }
  for (const org of cfg.orgs) {
    let found = null
    const error = trackerFailure(() => { found = hostFor(org, cfg).repo(org, repo) })
    if (error) {
      die(`cannot resolve "${repo}": could not ask GitHub whether ${org}/${repo} exists (${error}) — ` +
        `authorise gh's token for ${org} (SAML SSO, for one), catalogue the repo, or list ${org} after the org that has it in \`orgs\``)
    }
    if (found) return { org, repo: found.name, language: found.language }
  }
  die(`cannot resolve "${repo}" in any of: ${cfg.orgs.join(', ')}`)
}

// A repo the command line named as `owner/repo`. The owner is the org, never a hint: same-named
// repos in different orgs are normal, and the owner is how the user said which one, so no other
// org is asked. It must be one of the data root's orgs, because the org is what gives a worktree
// its identity, its tracker and its catalogue folder (DESIGN.md decision 217).
function resolveInOrg (cfg, owner, repo) {
  const named = `${owner}/${repo}`
  const org = orgNamed(cfg, owner, named)
  const cat = catalogEntryFor(loadCatalog(), { org, repo })
  if (cat) return { org, repo: cat.repo }
  let found = null
  const error = trackerFailure(() => { found = hostFor(org, cfg).repo(org, repo) })
  if (error) {
    die(`cannot resolve "${named}": could not ask GitHub whether ${org}/${repo} exists (${error}) — ` +
      `authorise gh's token for ${org} (SAML SSO, for one), or catalogue the repo`)
  }
  if (!found) die(`cannot resolve "${named}": ${org} has no repo ${repo}`)
  return { org, repo: found.name, language: found.language }
}

// The data root's org an `owner/repo`'s owner names, spelled as configured, or a refusal.
function orgNamed (cfg, owner, named) {
  const org = cfg.orgs.find(o => o.toLowerCase() === owner.toLowerCase())
  if (org) return org
  die(`"${named}": ${owner} is not one of this data root's orgs (${cfg.orgs.join(', ') || 'none configured'}) — ` +
    'add it to `orgs` in rig.json, or name a repo in one of them')
}

// A repo as `rig attach`, `rig new --repos`, `rig detach` and `rig setup` take it: a bare
// name, or `owner/repo`.
function repoArgument (arg) {
  const parts = String(arg).split('/')
  if (parts.length === 1 && parts[0]) return { owner: null, name: parts[0] }
  if (parts.length === 2 && parts[0] && parts[1]) return { owner: parts[0], name: parts[1] }
  die(`"${arg}" is neither a repo name nor owner/repo`)
}

// Whether an argument names a repo of the work: by name, and by org as well when it says one.
function namesRepo (arg, r) {
  const { owner, name } = repoArgument(arg)
  return name.toLowerCase() === r.repo.toLowerCase() && (!owner || owner.toLowerCase() === r.org?.toLowerCase())
}

function draftCatalogEntry (org, repo, stack) {
  const f = catalogFile(org, repo)
  if (exists(f)) return false
  writeText(f, `---
repo: ${repo}
org: ${org}
stack: ${stack || 'unknown'}
role: TODO — one line: what this repo is, in this org's terms
talks_to: []
# One item per repo this one talks to. direction: downstream means a change here can break
# that repo, upstream the other way round, both either way; leave it out if you do not know.
# talks_to:
#   - repo: some-other-repo
#     how: one line — what actually passes between them
#     direction: downstream
# How this repo is made ready, and how it is verified: commands run in its worktree, POSIX sh
# on every machine, Windows included, so ./scripts/check.sh is written the same everywhere.
setup: []
check: []
# Where this repo's user documentation lives: a path in the repo, or a page elsewhere.
# docs:
#   - docs/guide.md
#   - https://example.atlassian.net/wiki/spaces/HELP/pages/1
docs: []
---

<!-- DRAFT: unreviewed — drafted by \`rig attach\`. Correct this while the repo is
     loaded in your head; that is where the catalogue's value comes from.
     \`rig prompt catalogue-entry\` says how. -->

TODO: what this repo actually is, its gotchas, and the expensive-to-rediscover facts.
`)
  return true
}

// ------------------------------------------------- mirrors and worktrees

// bin/worktrees.mjs owns the whole mirror and worktree lifecycle; rig only chooses where a
// repo's remote lives. Production is the org's host's clone URL; RIG_FAKE_REMOTES names a
// directory of bare repos instead, which is how the tests attach a real repo with no network —
// the same hook shape as RIG_FAKE_GITHUB and RIG_FAKE_TWG. Built per call rather than memoised:
// it is a handful of closures over `cfg`, and `effectiveIdentity` is asked about configs that
// are not this machine's.
const trees = cfg => worktrees({
  mirrorRoot: cfg.mirrorRoot,
  remotes: env().RIG_FAKE_REMOTES ? remotesInDirectory(env().RIG_FAKE_REMOTES) : { url: (org, repo) => hostFor(org, cfg).cloneUrl(org, repo) },
  run: exec,
  step,
  warn,
  env,
})

// ------------------------------------------------------------------ helpers

const slug = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48)

// Flags that never take a value, so `rig new --ticket my-id` keeps its positional.
const BOOL_FLAGS = new Set(['ticket', 'no-ticket', 'dry-run', 'yes', 'designed', 'adversarial', 'no-adversarial', 'reviewed', 'learned', 'documented', 'abandoned', 'setup', 'cut', 'force', 'run', 'refresh', 'quick', 'verbose', 'help', 'restarted', 'json', 'no-open', 'tip', 'planned', 'link', 'land', 'by-agent', 'transcripts', 'all', 'public', 'adopt', 'disown'])

// The short flags rig accepts, each an alias of the long name commands read.
const SHORT_FLAGS = { m: 'message', h: 'help' }
const isFlag = a => a.startsWith('--') || /^-[a-z]$/.test(a)

function parseArgs (argv) {
  const flags = {}
  const positional = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    // `--` ends the flags, as it does for git: a note may begin with a dash.
    if (a === '--') { positional.push(...argv.slice(i + 1)); break }
    if (!isFlag(a)) { positional.push(a); continue }
    // `--flag`, `--flag=value`, `--flag value`; `-m value` is `--message value`.
    // Split at the first `=` only: a value may carry its own, as a title or a message can.
    const [raw, ...rest] = a.replace(/^-+/, '').split('=')
    const v = rest.length ? rest.join('=') : undefined
    const k = a.startsWith('--') ? raw : (SHORT_FLAGS[raw] || die(`unknown flag ${a} — try \`rig help --all\``))
    if (v !== undefined) flags[k] = v
    else if (!BOOL_FLAGS.has(k) && argv[i + 1] && !isFlag(argv[i + 1])) flags[k] = argv[++i]
    else flags[k] = true
  }
  return { flags, positional }
}

function identityFor (cfg, org) {
  return cfg.identities?.[org] || null
}

// The address rig will actually commit with for an org, and where it comes from. rig cannot
// know which address is *correct* for an org — only which one git will use — so callers report
// this rather than warning about it. The one state worth a warning is git having no answer.
//
//   rig      `identities` in rig.local.json; rig writes it onto the worktree itself
//   git      git's own resolution, which a conditional include can make org-specific
//   none     git has no user.email anywhere — nothing can commit
//   unknown  no mirror for this org yet, so there is nothing to ask git about
function effectiveIdentity (cfg, org) {
  const configured = identityFor(cfg, org)
  if (configured) return { email: configured, source: 'rig' }
  const mirror = trees(cfg).anyMirror(org)
  if (!mirror) return { email: null, source: 'unknown' }
  const r = git(mirror, 'config', 'user.email')
  return r.code === 0 && r.out ? { email: r.out, source: 'git' } : { email: null, source: 'none' }
}

// The secrets files `rig.local.json` has `attach` copy into a repo's worktree: each source, and
// the path in the worktree it is copied to.
function secretsOf (cfg, repo) {
  const spec = cfg.secrets?.[repo]
  if (!spec) return null
  return (Array.isArray(spec) ? spec : [spec]).map(it => typeof it === 'string'
    ? { from: it, to: path.basename(it) }
    : { from: it.from, to: it.to || path.basename(it.from) })
}

function copySecrets (cfg, repo, dest) {
  const items = secretsOf(cfg, repo)
  if (!items) return { copied: 0, registered: false }
  let copied = 0
  for (const { from, to } of items) {
    if (!exists(from)) { warn(`secrets source missing: ${from}`); continue }
    const target = path.join(dest, to)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.copyFileSync(from, target)
    copied++
  }
  return { copied, registered: true }
}

// ------------------------------------------------------------------ tickets

// Which org's tracker a new work belongs to: --org, else the only org that has one.
function trackerFor (cfg, orgFlag) {
  const live = ([org, t]) => holdsTickets(t) ? { org, ...t } : null
  if (orgFlag) {
    return live([orgFlag, cfg.tracker?.[orgFlag]]) ||
      die(`no tracker configured for org "${orgFlag}" in rig.json`)
  }
  const configured = Object.entries(cfg.tracker || {}).map(live).filter(Boolean)
  if (configured.length === 1) return configured[0]
  if (!configured.length) die('no tracker configured — add `tracker` to rig.json (see `rig prompt new-work`)')
  die(`several orgs have trackers (${configured.map(t => t.org).join(', ')}) — pass --org <org>`)
}

// Does any org have a tracker that can actually hold a ticket? If none do, a work has
// no way to get one, so the ticket-decision gate at `rig new` does not apply.
const anyTrackerConfigured = cfg => Object.values(cfg.tracker || {}).some(holdsTickets)

// The orgs a work's tickets are read against: its repos' orgs, or every org in the data root
// while it has no repo.
const workOrgs = (cfg, work) => {
  const orgs = [...new Set((work.repos || []).map(r => r.org).filter(Boolean))]
  return orgs.length ? orgs : (cfg.orgs?.length ? cfg.orgs : Object.keys(cfg.tracker || {}))
}
// The tracker one of a work's tickets is in (bin/trackers.mjs), from the org's tracker in rig.json.
const routeTicket = (cfg, work, key) => trackerOfKey(cfg.tracker, key, workOrgs(cfg, work))
// Whether a routed ticket can be told anything, saying why not when it cannot: a ticket no
// tracker holds is one quiet line, a ticket rig cannot place is a warning.
function tellable (key, route) {
  const untold = untoldBecause(key, route)
  if (untold) (untold.warn ? warn : step)(untold.skip)
  return !untold
}
// `tellable`'s answer without saying it: null for a ticket that can be told, else the line that
// says why not, and whether that line is a warning.
function untoldBecause (key, route) {
  if (route.kind === 'none') return { skip: `${key}: not told, ${route.reason}`, warn: false }
  if (route.kind === 'unknown') return { skip: `ticket "${key}" is neither PROJ-123 nor owner/repo#n — skipped`, warn: true }
  if (route.kind === 'ambiguous') return { skip: `${key}: skipped, ${route.reason}`, warn: true }
  return null
}

// The context doc header's two rendered facts.
const ticketsLabel = work =>
  work.tickets?.length ? work.tickets.join(', ') : (work.ticketsDeclined ? 'none (declined)' : '_none_')
// The context doc header, rewritten from the record's tickets and gates in one place. The
// word `Status:` survives — it is what a reader of a document expects to find — but what
// follows it is computed from the record every time it is written, never stored.
function syncDocHeader (id, work) {
  const f = contextFile(id)
  if (!exists(f)) return
  writeText(f, readText(f).replace(/^Tickets: .*? · Status: .*$/m,
    `Tickets: ${ticketsLabel(work)} · Status: ${statusLine(work)}`))
}

// The context doc's heading, as `rig new` scaffolded it: `# <id> — <title>`. Rewritten only
// when the title is corrected, and never by every save the way the header line is: a heading
// someone edited by hand is theirs until they ask for the title to change.
function retitleDoc (id, title) {
  const f = contextFile(id)
  if (!exists(f)) return
  const heading = new RegExp(`^# ${escapeRe(id)}(?: — .*)?$`, 'm')
  const text = readText(f)
  if (!heading.test(text)) return warn(`${f} has no \`# ${id} — …\` heading — the record has the new title, the doc does not`)
  writeText(f, text.replace(heading, () => `# ${id} — ${title}`))
}

// Where the work records live on GitHub, for linking issues back to context docs.
function dataRemoteUrl (root = dataRoot()) {
  const r = git(root, 'remote', 'get-url', 'origin')
  return r.code !== 0 || !r.out ? null : webUrlOf(r.out)
}

// A file of a work's record on the data root's remote, or null when it has none.
const recordUrl = (id, file) => {
  const remote = dataRemoteUrl()
  return remote ? `${remote}/blob/main/work/${id}/${file}` : null
}

// A relative reference when the data root has no remote: a machine path in an
// issue body would leak into a tracker that may be public.
const contextDocRef = id => recordUrl(id, 'context.md') || `work/${id}/context.md in the rig data root`

// How widely a GitHub repo can be read, narrowest first.
const REACH = ['private', 'internal', 'public']

// A repo's visibility on the host `on` names, or null when the host would not say.
function visibilityOn (on, spec) {
  const key = `${on.kind}:${spec.toLowerCase()}`
  if (!current.visibilities.has(key)) {
    const [org, name] = spec.split('/')
    let found = null
    trackerFailure(() => { found = on.repo(org, name)?.visibility })
    current.visibilities.set(key, REACH.includes(found) ? found : null)
  }
  return current.visibilities.get(key)
}

// An org's repo's visibility, on the host the config of the data root holding the org names.
const visibilityOf = (cfg, spec) => visibilityOn(hostFor(spec.split('/')[0], cfg), spec)

// The host a tracker's repo is on. The one tracker that names a repo is GitHub Issues, and an
// issue is on GitHub wherever its owner's code is, so it is the default host, never
// `host.<owner>`: the owner may be no org of rig.json's at all.
const issueHost = () => host()

// A data root with no remote is private: nobody but this machine can read it. One GitHub does
// not host answers `elsewhere`, since nothing says who can read it. The data root's own repo is
// on the default host, whatever rig.json says of its owner as an org.
function dataRootVisibility (root = dataRoot()) {
  if (!dataRemoteUrl(root)) return 'private'
  const spec = dataRootSpec(root)
  return spec ? visibilityOn(host(), spec) : 'elsewhere'
}

// The data root's `owner/name` on its host, or null with no remote or one its host does not serve.
const dataRootSpec = (root = dataRoot()) => host().specOf(dataRemoteUrl(root))

// May text written into `spec`'s repo link the context doc? Only when that repo is no more
// visible than the data root (hugoforte/rig#202): the link names the private repo and the work's
// path in it, and GitHub keeps a body's edit history, so a link published cannot be taken back.
// A data root hosted elsewhere is never linked. Null when GitHub would not say for either side,
// which callers treat as no.
// `on` is the host `spec` is on, where it is not its owner's (a tracker's repo: `issueHost`).
function mayLink (cfg, spec, dataRootDir = dataRoot(), on = null) {
  const [here, root] = [on ? visibilityOn(on, spec) : visibilityOf(cfg, spec), dataRootVisibility(dataRootDir)]
  if (root === 'elsewhere') return false
  return here && root ? REACH.indexOf(here) <= REACH.indexOf(root) : null
}

// `mayLink` for text about to be written, saying once, of whichever side GitHub would not answer
// for, that the link is left out: a link left out costs a click.
function linkOrSay (cfg, spec, on = null) {
  const may = mayLink(cfg, spec, dataRoot(), on)
  if (may !== null) return may
  // Named for the side GitHub would not answer for: the data root once, whatever the target.
  const rootUnknown = dataRootVisibility() === null
  const key = rootUnknown ? '' : spec.toLowerCase()
  if (!current.linkLeftOut.has(key)) {
    current.linkLeftOut.add(key)
    say(C.dim(`· context-doc link left out: GitHub would not say ${rootUnknown ? 'how visible the data root is' : `whether ${spec} is more visible than the data root`}`))
  }
  return false
}

// Why one of `work`'s tickets may not be named on the PR into `spec`, or null when it may
// (hugoforte/rig#344). A key names its repo and number, and GitHub keeps a body's edit history,
// so a ticket is named only where the PR's readers can read it too. A GitHub ticket: one in
// `spec` itself, one in a public repo, or one in a repo of `spec`'s owner at least as visible as
// `spec`, since a private or internal repo's readers are its owner's people. A key in a tracker
// outside GitHub only on a private repo's PR, whose readers are its owner's people, and only
// when that owner's tracker holds the key (`routeTicket`): an internal or public repo's readers,
// or another org's, may not be its readers. A visibility GitHub would not say, for either side,
// leaves any other ticket off, as `mayLink` leaves the link, and says so in `unknown`.
function ticketOffPr (cfg, work, key, spec) {
  const owner = spec.split('/')[0].toLowerCase()
  const unsaid = s => ({ why: `GitHub would not say how visible ${s} is`, unknown: true })
  const repo = placeOfKey(key)
  if (!repo) {
    const here = visibilityOf(cfg, spec)
    if (!here) return unsaid(spec)
    if (here !== 'private') return { why: 'its tracker is not GitHub, so the PR\'s readers may not be its readers' }
    const org = routeTicket(cfg, work, key).org
    if (!org) return { why: 'rig cannot tell which org\'s tracker holds it' }
    return org.toLowerCase() === owner ? null : { why: `its tracker is ${org}'s, not ${spec.split('/')[0]}'s` }
  }
  if (repo.toLowerCase() === spec.toLowerCase()) return null
  const there = visibilityOn(issueHost(), repo)
  if (there === 'public') return null
  if (!there) return unsaid(repo)
  if (repo.split('/')[0].toLowerCase() !== owner) return { why: `it is ${there} to another owner` }
  const here = visibilityOf(cfg, spec)
  if (!here) return unsaid(spec)
  return REACH.indexOf(there) >= REACH.indexOf(here) ? null : { why: 'it is less visible than the PR' }
}

// The context-doc line and the blank line above it, as lines to spread into a body.
const contextDocLines = (id, link) => (link ? ['', `Context doc: ${contextDocRef(id)}`] : [])

// A ticket body: the prose, then where the design lives, then what opened it. One shape
// for every tracker: the context reference is `contextDocRef`'s and nobody invents a
// second format (hugoforte/rig#54). `link` is false where the ticket is more visible than
// the data root (`mayLink`); a Jira or Linear ticket always has it.
const ticketBody = (work, prose, { link }) => [
  prose, ...(link ? ['', `The design lives in the work record: ${contextDocRef(work.id)}`] : []),
  '', `Opened by \`rig new ${work.id} --ticket\`.`,
].join('\n')

// Whether a body written on `key` may link the context doc: as the place the tracker says
// governs that answers (`linkScope`), and always where no place does.
const mayLinkOn = (cfg, tracker, key) => {
  const scope = tracker.linkScope(key)
  return scope ? linkOrSay(cfg, scope, issueHost()) : true
}

// What `tracker.<org>` lacks for `rig new --ticket` to create in it, and what the create's
// `--field` overrides get wrong, refused in the provider's words. Asked before the record exists,
// so nothing rig can see without asking the tracker leaves a half-made work; what only the
// tracker can answer (a field name, a component, an active sprint) is still found at the create.
function trackerToCreateIn (cfg, orgFlag, fields = []) {
  const t = trackerFor(cfg, orgFlag)
  const tracker = trackerProviders()[t.kind]
  if (!tracker) die(`unknown tracker kind "${t.kind}" for ${t.org}`)
  if (!tracker.can.create) die(`rig cannot create tickets in ${tracker.label}, the tracker for ${t.org} in rig.json`)
  const [problem] = tracker.configProblems(t, t.org, { create: true, fields })
  if (problem) die(problem)
  return { t, tracker }
}

// Creates a ticket in the org's tracker, or previews it: `dryRun` prints what would be
// created and returns null without calling out. What each tracker is sent is its provider's
// (bin/providers/): a GitHub issue is the brief's first paragraph with a link back to the
// context doc, which is the design (DESIGN.md §7.1); Jira (docs/adr/0001-jira-via-twg.md)
// and Linear get the whole brief.
function createTicket (cfg, work, brief, orgFlag, { dryRun = false, fields = [], parent } = {}) {
  const { t, tracker } = trackerToCreateIn(cfg, orgFlag, fields)
  for (const line of tracker.ignoredOptions({ fields, parent })) warn(line)
  const input = {
    config: t, summary: work.title || work.id, brief, fields, parent,
    ticketBody: (prose, opts) => ticketBody(work, prose, opts), linkOrSay: spec => linkOrSay(cfg, spec, issueHost()),
  }
  if (dryRun) {
    for (const line of tracker.previewCreate(input)) say(line)
    // A map with problems moves nothing, and the real run warns with them.
    const started = tracker.can.transition && !transitionProblems(t, t.org, { can: true, label: tracker.label }).length ? transitionPath(t, 'started') : null
    if (started) say(`would move it to ${started.at(-1)}, as transitions.started in rig.json maps`)
    return null
  }
  const { doing, send } = tracker.prepareCreate(input)
  step(`creating ${doing}`)
  const key = send()
  ok(`ticket ${key}`)
  return key
}

// The tickets a work carries: its own and its stages', bar a withdrawn stage's, which is no
// longer going to deliver anything (`closedByPr` passes over the same ones).
const ticketsCarried = w => [
  ...(w.tickets || []),
  ...(w.stages || []).filter(st => !withdrawalOf(st)).flatMap(st => st.tickets || []),
]

// Which other works in this work's data root still carry a ticket. A ticket two works carry is
// delivered when the last of them lands, not the first (hugoforte/rig#393), so a close asks this
// before it closes one, and `rig pr` before it writes a `Fixes` line. Answers a lookup, key to
// `{ ids, unknown }`: `ids` are the works with neither `closedAt` nor `abandonedAt` that carry the
// key, and `unknown` the works whose record would not read, which may. Both sorted. The records
// are read once, on the first question, and `onUnreadable` hears the ones that would not read
// then, once, rather than once per ticket.
function carriedElsewhere (cfg, work, { onUnreadable = () => {} } = {}) {
  let read = null
  const load = () => {
    const unknown = []
    const { works, unreadable } = readRecords(dataRoot(), id => {
      try { return loadWork(cfg, id) } catch (e) { if (id !== work.id) unknown.push(id); throw e }
    })
    if (unreadable.length) onUnreadable(unreadable)
    return { open: works.filter(w => w.id !== work.id && !w.closedAt && !w.abandonedAt), unknown: unknown.sort() }
  }
  return key => {
    read ||= load()
    const ids = read.open.filter(w => ticketsCarried(w).some(k => sameTicket(k, key))).map(w => w.id).sort()
    return { ids, unknown: read.unknown }
  }
}

// Whether a ticket is kept open for another work: one that carries it, or one whose record would
// not read and so may. Failing safe is the point: a ticket closed under an open work has to be
// reopened by hand, and one left open is closed by that work's own close.
const keptOpen = ({ ids, unknown }) => ids.length > 0 || unknown.length > 0
const stillCarry = ids => `${ids.join(', ')} still ${ids.length === 1 ? 'carries' : 'carry'} it`
// What the ticket is told. The works are named only where the context doc may be (`link`, from
// `mayLink`): a work's id is the data root's to show, and a public repo's issue is no place for it.
const keptClause = ({ ids }, link) => ` The issue stays open, because ${
  !ids.length ? 'rig could not tell whether another open work still carries it'
    : link ? stillCarry(ids)
      : ids.length === 1 ? 'another open work still carries it' : 'other open works still carry it'}.`
// The clause for works whose record would not read.
const mayCarry = unknown => `could not tell whether ${unknown.join(', ')} ${unknown.length === 1 ? 'carries' : 'carry'} it`
// What the close says, which always names them: it is said to the data root's own operator. A
// write's `said` line, and whether it is a warning.
const keptSaid = (key, { ids, unknown }, suffix = '') => ids.length
  ? { said: `left ${key} open: ${stillCarry(ids)}${suffix}`, saidWarn: false }
  : { said: `left ${key} open: ${mayCarry(unknown)}${suffix}`, saidWarn: true }
// The close's one line for the records the lookup could not read.
const closeCarriers = (cfg, work) => carriedElsewhere(cfg, work, {
  onUnreadable: records => warn(`${records.length} work record${records.length === 1 ? '' : 's'} could not be read, so whether ${records.length === 1 ? 'it carries' : 'they carry'} this work's tickets is unknown, and its GitHub tickets stay open and none is moved: ${records.join(', ')}`),
})

// What an abandon writes on a ticket another open work still carries, or may, its record not
// reading: nothing. To everyone watching it, a comment would read as the work on that ticket
// having stopped, when another work is still on it (hugoforte/rig#395).
const notOnShared = (key, { ids, unknown }) => ids.length
  ? { key, skip: `not commenting on ${key}: ${stillCarry(ids)}`, warn: false }
  : { key, skip: `not commenting on ${key}: ${mayCarry(unknown)}`, warn: true }

// A comment's body with its last line, where it has one.
const withFooter = (body, footer) => (footer ? `${body}\n\n${footer}` : body)

// Makes the writes `ticketWrites` worked out, in order, and says each. A ticket's move, where its
// org maps `landed`, is made before its comment, so that the comment's last line says what the
// move did (`moveTicket`): none where the ticket moved or was already there.
function writeTickets (writes) {
  for (const w of writes) {
    if (w.skip) { (w.warn ? warn : step)(w.skip); continue }
    const footer = w.move ? moveTicket(w.move) : w.footer
    const notCommented = trackerFailure(() => w.tracker.comment(w.key, withFooter(w.body, footer), w.route))
    const said = () => (w.saidWarn ? warn : step)(w.said)
    if (notCommented) warn(`${w.key}: could not comment (${notCommented})`)
    else if (!w.close) said()
    else {
      const notClosed = trackerFailure(() => w.tracker.close(w.key))
      if (notClosed) warn(`${w.key}: commented, but could not close (${notClosed})`)
      else said()
    }
  }
}

// The list, as the dry run and the abandon's preview show it: each ticket with the text it would
// be sent, indented under it, and each one left alone with the reason. A ticket rig would move
// is shown without the last line a failed move would add.
function sayTicketWrites (writes) {
  for (const w of writes) {
    if (w.skip) { say(`  ${w.skip}`); continue }
    say(`  comment on ${w.key}:`)
    say(withFooter(w.body, w.move ? w.move.footer : w.footer).split('\n').map(l => (l ? `    ${l}` : '')).join('\n'))
    if (w.close) say(`  close ${w.key}`)
    if (w.move) sayMoves([w.move])
  }
}

// ------------------------------------------------ ticket transitions (ADR 0007)

// A comment's last line where rig does not move the ticket at that write: the provider's own for
// an org that maps no transitions, and for one that does, when rig moves it.
function footerFor (tracker, config) {
  const fine = !transitionProblems(config, '', { can: true, label: tracker.label }).length
  const when = fine && movesWhen(config)
  return when ? `rig moves this ${tracker.noun} only ${when}: move it yourself.` : tracker.footer
}

// The move `moment` asks of one routed ticket: none where its org maps nothing for the moment or
// its tracker moves nothing, `{ key, route, tracker, moment }` to move it, and
// `{ key, skip, warn, footer }` where it is not moved: `skip` says why (a map rig cannot read, or
// another open work that carries the ticket, or may: `carriers`, decision 234's rule) and
// `footer` is the comment's last line that says so.
function plannedMove (key, route, tracker, moment, carriers) {
  if (!route.config || !tracker?.can.transition) return null
  const [problem] = transitionProblems(route.config, route.org, { can: true, label: tracker.label })
  if (problem) return { key, skip: `not moving ${key}: ${problem}`, warn: true, footer: tracker.footer }
  if (!transitionPath(route.config, moment)) return null
  const found = carriers(key)
  if (keptOpen(found)) {
    const why = found.ids.length ? stillCarry(found.ids) : mayCarry(found.unknown)
    return { key, skip: `not moving ${key}: ${why}`, warn: !found.ids.length, footer: `rig did not move this ${tracker.noun}: ${found.ids.length ? why : `it ${why}`}.` }
  }
  return { key, route, tracker, moment }
}

// The moves `moment` asks of a work's tickets (`keys`, the work's own by default). A work that
// declined a ticket moves none, whatever key its id holds. `routes` gives the route of a key rig
// knows better than its prefix does, such as one it just opened in a named org's tracker.
function plannedMoves (cfg, work, moment, keys = work.tickets || [], { routes = {} } = {}) {
  if (work.ticketsDeclined) return []
  let carriers = null
  const lookup = key => (carriers ??= carriedElsewhere(cfg, work, {
    onUnreadable: records => warn(`${records.length} work record${records.length === 1 ? '' : 's'} could not be read, so whether ${records.length === 1 ? 'it carries' : 'they carry'} this work's tickets is unknown, and those are not moved: ${records.join(', ')}`),
  }))(key)
  return keys.flatMap(key => {
    const route = routes[key] ?? routeTicket(cfg, work, key)
    if (untoldBecause(key, route)) return []
    const move = plannedMove(key, route, trackerProviders()[route.kind], moment, lookup)
    return move ? [move] : []
  })
}

// The state a planned move ends in.
const moveTarget = m => transitionPath(m.route.config, m.moment).at(-1)

// Makes one move and says what it did. A tracker failure is a warning: a move is a write-back,
// never a reason for the command to stop. Answers the last line a comment written with it ends
// with: none where the ticket moved or was already there, and otherwise why rig did not move it.
function moveTicket (m) {
  if (m.skip) { (m.warn ? warn : step)(m.skip); return m.footer }
  const target = moveTarget(m)
  let moved = null
  const failed = trackerFailure(() => { moved = m.tracker.transition(m.key, m.moment, m.route) })
  if (failed) {
    warn(`${m.key}: could not move to ${target} (${failed})`)
    return `rig could not move this ${m.tracker.noun} to ${target}: move it yourself.`
  }
  if (moved.stays) {
    step(moved.stays)
    return `rig left this ${m.tracker.noun} in ${moved.to}: move it yourself if it belongs in ${target}.`
  }
  if (!moved.hops.length) step(`${m.key} is already in ${moved.to}`)
  else step(`moved ${m.key}: ${[moved.from, ...moved.hops].join(' -> ')}`)
  return null
}

const moveTickets = moves => { for (const m of moves) moveTicket(m) }

// A move as a dry run says it.
const describeMove = m => m.skip || `move ${m.key} to ${moveTarget(m)}`
const sayMoves = moves => { for (const m of moves) say(`  ${describeMove(m)}`) }

// On close, every ticket gets a comment with the PR links, in the tracker its org keeps
// (`routeTicket`). GitHub tickets also close when every PR is merged, unless another open work
// still carries the ticket (`carriedElsewhere`). Jira and Linear tickets never close: their
// workflow is the org's, and rig moves one only where the org maps `landed` to its own states
// (ADR 0007), when every PR merged and no other open work carries it. An abandon writes nothing
// on a ticket another open work carries, in any tracker. `states` covers every attached repo, missing worktrees included, and what it
// *means* is `workState`'s to say (decision 62): a ticket left open and a `close` that refused
// now answer for the same reason, instead of each deriving "merged" its own way.
//
// The writes are worked out here and made by `writeTickets` after the teardown, so the dry run,
// the abandon's preview and the close itself read one list and cannot disagree about it. Each
// entry is a ticket: `{ key, route, tracker, body, footer, move, close, said, saidWarn }` comments
// `body`, closes the ticket too when `close`, and says `said` once done (as a warning when
// `saidWarn`). Where there is a `move` (`plannedMove`), it is made first and decides the
// comment's last line; otherwise `footer` is that line, where there is one.
// `{ key, skip, warn }` writes nothing, and `skip` is the line that says why. Working the list
// out writes to no tracker, though it reads GitHub for a repo's visibility and the data root for
// the other works that carry a ticket.
function ticketWrites (cfg, work, states, { abandoned = false, stages = [] } = {}) {
  const keys = work.tickets || []
  // A ticket a slice also holds is left to `stageWrites`, which says why.
  const sliceKeys = new Set(stages.flatMap(st => st.tickets || []))
  const untold = []
  const told = []
  for (const key of keys.filter(k => !sliceKeys.has(k))) {
    const route = routeTicket(cfg, work, key)
    const why = untoldBecause(key, route)
    if (why) untold.push({ key, ...why })
    else told.push({ key, route, tracker: trackerProviders()[route.kind] })
  }
  // Read once for every ticket this close tells, the work's and its stages' alike.
  const carriers = closeCarriers(cfg, work)

  // The same stack `close` refused on, so the comment that explains a forced close can name
  // the slice that never landed. Without it `workState` reached a second, kinder verdict here
  // than the one the operator just forced past, and `reasonFor`'s slice line was unreachable.
  const { done: merged, reason, repos } = workState(work, states, { stages })
  const prs = repos.filter(v => v.pr).map(v => `- ${v.repo}: ${v.pr.url}`)
  // A work that declined a ticket can still have slices that carry one, so the stages are
  // written back either way, and told whether the work landed, which moves a slice's ticket.
  if (!keys.length) return stageWrites(cfg, work, stages, { abandoned, landing: { done: merged, reason, prs }, carriers })
  // `forcedAt` records the decision where only rig can read it (decision 77), and the ticket
  // is what someone who was not the operator reads. A close that tore down past an open pull
  // request must not be indistinguishable there from one that had nothing to get past — that
  // is the state `rig status` would otherwise call a bug.
  const ranCmd = `rig close${work.forcedAt ? ' --force' : ''}`
  const overridden = work.forcedAt ? ' The blockers were overridden deliberately.' : ''
  // An abandoned work never closes its ticket, whatever the PRs say: stopping is a decision
  // about this attempt, and whether the *problem* is still worth solving is not rig's to
  // answer. A slice that did land is still listed — it is on the base branch either way.
  const opening = abandoned
    ? 'Abandoned — `rig close --abandoned` ran. The work was stopped without finishing; the issue stays open.'
    : `Closed by \`${ranCmd}\`.${overridden}${merged ? '' : ` ${reason} The issue stays open.`}`

  // Per ticket, because whether the context doc may be linked is a question about the repo the
  // ticket is in (`mayLink`), and whether another work still carries it is a question about the key.
  const closingBody = (link, kept) => [
    `${opening}${kept ? keptClause(kept, link) : ''}`,
    ...(prs.length ? ['', ...prs] : []),
    ...contextDocLines(work.id, link),
  ].join('\n')
  const writes = [...untold]
  for (const { key, route, tracker } of told.filter(t => t.tracker.can.close)) {
    // Asked of a ticket this close would otherwise close, and of every ticket an abandon would tell.
    const found = abandoned || merged ? carriers(key) : null
    if (abandoned && keptOpen(found)) { writes.push(notOnShared(key, found)); continue }
    const link = mayLinkOn(cfg, tracker, key)
    const kept = !abandoned && found && keptOpen(found) ? found : null
    const { said, saidWarn } = abandoned ? { said: `commented on ${key} (left open: abandoned)` }
      : !merged ? { said: `commented on ${key} (left open: ${reason})` }
        : kept ? keptSaid(key, kept)
          : { said: `closed ${key}` }
    writes.push({ key, route, tracker, body: closingBody(link, kept), close: !abandoned && merged && !kept, said, saidWarn })
  }

  // A reader of a tracker rig does not close in (Jira, Linear) may have no access to the data
  // root, but the link is no leak there: neither is public the way a GitHub repo can be.
  const projectBody = [
    abandoned
      ? '`rig close --abandoned` ran. The work was stopped without finishing.'
      : `\`${ranCmd}\` ran.${overridden}${merged ? ' Every attached PR is merged.' : ` ${reason}`}`,
    ...(prs.length ? ['', ...prs] : []),
    ...contextDocLines(work.id, true),
  ].join('\n')
  for (const { key, route, tracker } of told.filter(t => !t.tracker.can.close)) {
    const found = abandoned ? carriers(key) : null
    if (found && keptOpen(found)) { writes.push(notOnShared(key, found)); continue }
    // Moved where the org maps `landed` and the work did land.
    const move = !abandoned && merged ? plannedMove(key, route, tracker, 'landed', carriers) : null
    writes.push({ key, route, tracker, body: projectBody, footer: footerFor(tracker, route.config), close: false, said: `commented on ${key}`, ...(move ? { move } : {}) })
  }

  return [...writes, ...stageWrites(cfg, work, stages, { abandoned, landing: { done: merged, reason, prs }, carriers })]
}

// A stage's own tickets, told what became of the slice they were opened for.
//
// A stage's ticket is written back here, at the close, with every other, rather than the moment
// its pull requests merge: one outward-facing act, not a new rule about when rig speaks. A slice
// that landed closes its ticket; one that did not is commented on and left open, because whether
// the slice is still wanted is not rig's answer any more than an abandoned work's is. In a tracker
// rig does not close in, a slice's ticket moves where the org maps `landed` (ADR 0007), once the
// slice and the work have both landed; it is never moved at `started` or `prOpened`, which are
// the work's own tickets' moments.
//
// **One comment per ticket, whatever roles it holds** (hugoforte/rig#229). A key two slices
// carry is told about both, and a key that is also one of the work's tickets is told here
// rather than by `ticketWrites` as well, with the work's PRs beside the slice's. It closes
// only when every role would close it: each slice landed, and, for a work ticket, the work did
// too (`landing`, the verdict `ticketWrites` reached). Otherwise the first thing that kept
// it open is what the comment says. One that would close is still left open, and told why, while
// another open work carries it (`carriers`, the lookup `ticketWrites` read); an abandon says
// nothing on one another open work carries. Answers the writes, as `ticketWrites` does.
function stageWrites (cfg, work, stages, { abandoned, landing = null, carriers }) {
  const writes = []
  const slicesOf = new Map()
  for (const st of stages) {
    for (const key of st.tickets || []) {
      if (!slicesOf.has(key)) slicesOf.set(key, [])
      slicesOf.get(key).push(st)
    }
  }
  // A forced close says so here as it does on the work's tickets (decision 77).
  const forced = work.forcedAt && !abandoned
  const ran = `\`rig close${abandoned ? ' --abandoned' : forced ? ' --force' : ''}\` ran on ${work.id}.${forced ? ' The blockers were overridden deliberately.' : ''}`
  for (const [key, slices] of slicesOf) {
    const asWork = landing && (work.tickets || []).includes(key)
    const stuck = slices.find(st => !st.landed)
    const closes = !abandoned && !stuck && (!asWork || landing.done)
    const names = slices.map(st => st.branch).join(', ')
    const slice = slices.length > 1 ? `The slice \`${stuck?.branch}\`` : 'This slice'
    const landed = `The slice${slices.length > 1 ? 's' : ''} this was opened for landed in \`${work.branch}\``
    let outcome
    if (closes) outcome = `${landed}, and ${ran}`
    else if (stuck?.withdrawn) outcome = `${ran} ${slice} was ${withdrawnLabel(stuck.withdrawn, b => `\`${b}\``)}. The issue stays open.`
    else if (stuck?.prUnknown) outcome = `${ran} GitHub would not say whether ${slices.length > 1 ? `the slice \`${stuck.branch}\`` : 'this slice'} landed, so the issue stays open.`
    else if (stuck) outcome = `${ran} ${slice} did not land, so the issue stays open.`
    else if (abandoned) outcome = `${ran} The work was stopped without finishing, so the issue stays open.`
    else outcome = `${ran} ${landed}, but the work has not: ${landing.reason} The issue stays open.`
    const prs = [...new Set([...slices.flatMap(st => st.prs.map(pr => `- ${pr.repo}: ${pr.url}`)), ...(asWork ? landing.prs : [])])]
    const body = (link, kept = null) => [
      `${outcome}${kept ? keptClause(kept, link) : ''}`,
      '', ...slices.map(st => `Stage: \`${st.branch}\`${st.delivers ? ` — ${st.delivers}` : ''}`),
      ...(prs.length ? ['', ...prs] : []),
      ...contextDocLines(work.id, link),
    ].join('\n')

    const route = routeTicket(cfg, work, key)
    const untold = untoldBecause(key, route)
    if (untold) { writes.push({ key, ...untold }); continue }
    const tracker = trackerProviders()[route.kind]
    // A slice that landed closes its ticket only when no other open work carries it either, and
    // an abandon says nothing on one another open work carries.
    const found = abandoned || (closes && tracker.can.close) ? carriers(key) : null
    if (abandoned && keptOpen(found)) { writes.push(notOnShared(key, found)); continue }
    if (!tracker.can.close) {
      // Moved where it would close, and only once the work landed too, as a work's own ticket is.
      const move = closes && landing?.done ? plannedMove(key, route, tracker, 'landed', carriers) : null
      writes.push({ key, route, tracker, body: body(true), footer: footerFor(tracker, route.config), close: false, said: `commented on ${key} (stage ${names})`, ...(move ? { move } : {}) })
      continue
    }
    const kept = closes && keptOpen(found) ? found : null
    const why = stuck?.prUnknown && !stuck.withdrawn ? `GitHub would not say whether stage ${stuck.branch} landed`
      : stuck ? `stage ${stuck.branch} did not land` : abandoned ? 'abandoned' : landing?.reason
    const { said, saidWarn } = kept ? keptSaid(key, kept, ` (stage ${names})`)
      : closes ? { said: `closed ${key} (stage ${names} landed)` }
        : { said: `commented on ${key} (left open: ${why})` }
    writes.push({ key, route, tracker, body: body(mayLinkOn(cfg, tracker, key), kept), close: closes && !kept, said, saidWarn })
  }
  return writes
}

// ------------------------------------------------- generated work AGENTS.md

// What rig itself puts directly under a work folder; everything else there is a stray.
const WORK_FOLDER = { agents: 'AGENTS.md', claude: 'CLAUDE.md', marker: '.rig' }
const WORK_FOLDER_ENTRIES = Object.values(WORK_FOLDER)
// The tool's AGENTS.md quotes this word for word, and a test holds the two together.
const REPLY_RULE = 'Open every reply with a **TL;DR**: a few lines with what happened or the answer, then the ' +
  'action items the user must take, if any — or "Nothing for you to do." Everything else follows below it, ' +
  'for whoever wants to read on. A skill or prompt that sets its reply\'s shape keeps it: its opening lines ' +
  'are the TL;DR, and they name the user\'s action items.'

// What a repo tells an agent itself: its instruction files, and the skills it keeps where an
// agent host looks for them, each relative to the repo's folder. Read off the worktree every time
// the work file is written and never stored, so it cannot go stale beyond the next mutating
// command; a worktree not on this machine has none. A session starts in the work folder, above
// every repo: Claude Code loads a repo's `.claude/skills` only once the session touches a file in
// it, and Codex reads AGENTS.md only from the root down to where it started (hugoforte/rig#376).
//
// What a repo holds is the repo's, so nothing in it may stop the command or write into this file:
// a path that cannot be read (a folder no one may list, a link that loops) is left out and named
// in `unreadable`, a folder whose name is no skill name is passed over, and a skill name found in
// both folders, or a second folder that is the first one linked, is named once.
const REPO_INSTRUCTIONS = ['AGENTS.md', 'CLAUDE.md']
const REPO_SKILL_DIRS = ['.claude/skills', '.agents/skills']
const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function repoGuidance (dir) {
  const unreadable = []
  const absent = e => e.code === 'ENOENT' || e.code === 'ENOTDIR'
  const read = (rel, fn, none) => {
    try { return fn(path.join(dir, rel)) } catch (e) { if (!absent(e)) unreadable.push(rel); return none }
  }
  const isFile = rel => read(rel, p => fs.statSync(p).isFile(), false)
  const instructions = REPO_INSTRUCTIONS.filter(isFile)
  const skills = []
  const seenFolders = new Set()
  const seenNames = new Set()
  for (const d of REPO_SKILL_DIRS) {
    const real = read(d, p => fs.statSync(p).isDirectory() ? fs.realpathSync(p) : null, null)
    if (!real || seenFolders.has(real)) continue
    seenFolders.add(real)
    const names = read(d, p => fs.readdirSync(p), [])
      .filter(n => SKILL_NAME.test(n) && !seenNames.has(n) && isFile(`${d}/${n}/SKILL.md`))
      .sort()
    for (const n of names) seenNames.add(n)
    if (names.length) skills.push({ folder: d, names })
  }
  return { instructions, skills, unreadable }
}

// The repo's GitHub Actions workflows as the worktree has them, [{ file, text }], read every time
// and never stored. What a repo holds is the repo's, as in `repoGuidance`: a file or folder that
// will not read is passed over, and a worktree not on this machine has none.
const WORKFLOW_DIR = '.github/workflows'
function workflowsIn (dir) {
  let names = []
  try { names = fs.readdirSync(path.join(dir, WORKFLOW_DIR)) } catch { return [] }
  return names.filter(n => /\.ya?ml$/i.test(n)).sort().flatMap(file => {
    try { return [{ file, text: fs.readFileSync(path.join(dir, WORKFLOW_DIR, file), 'utf8') }] } catch { return [] }
  })
}

// The prefixes offered instead of one a repo deploys from, the two that mean "not a fix" first.
const QUIET_FIRST = ['feat', 'chore', ...BRANCH_PREFIXES.filter(p => p !== 'feat' && p !== 'chore')]

// Each of these branches a push of which runs one of the repo's workflows, as [{ branch, label }]
// (hugoforte/rig#386). Read off the worktree's workflow files, which are the branch's own as far
// as the work has changed them.
function pushTriggersIn (dir, branches) {
  const workflows = workflowsIn(dir)
  if (!workflows.length) return []
  return [...new Set(branches)].flatMap(branch => {
    const hits = pushTriggers(workflows, branch)
    return hits.length ? [{ branch, label: pushTriggersLabel(hits, quieterPrefixes(workflows, branch, QUIET_FIRST)) }] : []
  })
}

// The work's branches a repo may yet push: the work branch and each stage still in the plan.
const branchesInPlay = work => [work.branch, ...(work.stages || []).filter(s => !withdrawalOf(s)).map(s => s.branch)]

// A repo's earlier works, for its block in the generated file: an index whose bodies the agent
// opens on demand (decision 229). The lead line gives the window's start as a date and no "last
// 90 days", since the file is read days after it was written, and the totals inside and before
// it as of that regenerate, so the reader knows what the list leaves out. Records that would not
// read are counted there, since any of them may be one of this repo's. A repo nothing has closed
// on gets no line.
function earlierWorksLines (answer, unreadable = 0) {
  if (!answer?.total) return []
  const window = `closed on ${answer.repo} since ${answer.since}`
  const before = answer.total - answer.recent
  const shown = !answer.recent ? `none ${window}`
    : answer.recent > EARLIER_CAP ? `the ${EARLIER_CAP} newest of the ${answer.recent} ${window}`
      : `the ${answer.recent} ${window}, newest first`
  const unread = unreadable
    ? `; ${unreadable} work record${unreadable === 1 ? '' : 's'} could not be read and may belong here (\`rig doctor\` names ${unreadable === 1 ? 'it' : 'them'})`
    : ''
  const where = `\`${path.join(dataRoot(), 'work')}${path.sep}<id>${path.sep}\``
  const lines = [`- Earlier works: ${shown}; ${before ? `${before} closed before` : 'none closed before'}${unread}. ` +
    `Each one's \`context.md\` and \`notes.tsv\` are in ${where}; read the ones whose title bears on this work.`]
  for (const w of answer.works) {
    const title = w.title ? ` — ${w.title}${w.abandoned ? ' (abandoned)' : ''}` : (w.abandoned ? ' (abandoned)' : '')
    const outcome = w.outcome ? `${/[.!?]$/.test(title) ? '' : '.'} Outcome: ${w.outcome}` : ''
    lines.push(`  - ${String(w.closedAt).slice(0, 10)} \`${w.id}\`${title}${outcome}`)
  }
  return lines
}

function regenerate (cfg, work) {
  const wd = workDir(cfg, work.id)
  const cat = loadCatalog()
  const lines = []
  let anyGuidance = false
  lines.push('<!-- GENERATED by rig — do not edit. Source of truth: the context doc and any org doc named below. -->')
  lines.push('')
  lines.push(`# ${work.id}${work.title ? ` — ${work.title}` : ''}`)
  lines.push('')
  if (work.title) lines.push(work.title)
  lines.push(`Tickets: ${ticketsLabel(work)} · Status: ${statusLine(work)}`)
  lines.push('')
  lines.push(`**Context doc (the only copy, edit it there):** \`${contextFile(work.id)}\``)
  if (exists(planFile(work.id))) lines.push(`**Rollout plan:** \`${planFile(work.id)}\``)
  lines.push('')
  lines.push(`**Branch (shared across every repo here):** \`${work.branch}\``)
  lines.push('')
  lines.push('## Repos in this work')
  lines.push('')
  if (!work.repos.length) lines.push('_None attached yet — `rig attach <repo>`._')
  // Read once for every repo. A record that will not read is left out of the list and counted on
  // each lead line, whose totals would otherwise claim to be complete; this runs at the end of
  // every mutating command, so it is not said on stdout, and `rig doctor` names each one.
  const records = work.repos.length ? readRecords(dataRoot()) : { works: [], unreadable: [] }
  const earlier = earlierWorks(records.works, work.repos, { exclude: work.id })
  for (const [i, r] of work.repos.entries()) {
    const c = catalogEntryFor(cat, r)
    lines.push(`### ${r.repo}`)
    lines.push('')
    lines.push(`- Path: \`${r.path}\``)
    lines.push(`- Role: ${r.role || c?.role || '_not yet described in the catalogue_'}`)
    // One `gh pr list` per repo, which is the price of this file not still saying `main`
    // after a PR is repointed. It is the only GitHub call a plain `rig save` makes, and a
    // refusal costs a label, never the file.
    lines.push(`- Base: \`${baseLabel(prAndBase(cfg, r, work.branch))}\`${c?.stack ? ` · Stack: ${c.stack}` : ''}`)
    if (c?.setup?.length) lines.push(`- Setup: ${c.setup.map(s => `\`${s}\``).join(' · ')}`)
    if (c?.check?.length) lines.push(`- Check: ${c.check.map(s => `\`${s}\``).join(' · ')}`)
    if (c?.docs?.length) lines.push(`- Docs: ${c.docs.map(s => `\`${s}\``).join(' · ')}`)
    const guidance = repoGuidance(r.path)
    if (guidance.instructions.length) lines.push(`- Instructions: ${guidance.instructions.map(f => `\`${f}\``).join(' · ')}`)
    if (guidance.skills.length) {
      lines.push(`- Skills: ${guidance.skills.map(s => `${s.names.map(n => `\`${n}\``).join(' · ')} in \`${s.folder}\``).join('; ')}`)
    }
    for (const rel of guidance.unreadable) warn(`${r.repo}: could not read \`${rel}\` — left out of the work's AGENTS.md`)
    anyGuidance ||= guidance.instructions.length > 0 || guidance.skills.length > 0
    // An agent dropped into one of these folders reads this file to learn what it is in.
    for (const a of attemptFoldersHere(cfg, work).filter(a => a.repo === r.repo)) {
      lines.push(`- Attempt ${a.n} at \`${a.set.branch}\`: \`${a.dir}\` on \`${a.branch}\` — one way of ${a.set.count}; \`rig attempt ${a.set.branch}\` compares them, and \`--run\` checks them`)
    }
    lines.push(...earlierWorksLines(earlier[i], records.unreadable.length))
    lines.push('')
  }
  // Inlined in full rather than linked, because a link is what an agent skips, and the doc
  // is only worth writing if every session starts knowing it.
  for (const org of orgsOf(work)) {
    const doc = readOrgDoc(org)
    if (!doc) continue
    lines.push(`## ${org}`)
    lines.push('')
    lines.push(`What this org is trying to do. **Org doc (the only copy, edit it there):** \`${doc.file}\``)
    lines.push('')
    lines.push(nestedOrgDoc(doc.body))
    lines.push('')
  }
  lines.push('## Replying to the user')
  lines.push('')
  lines.push(REPLY_RULE)
  lines.push('')
  lines.push('## Rules in this folder')
  lines.push('')
  lines.push('- Add a repo with `rig attach <repo>` — **never** `git worktree add`.')
  lines.push('  Everything under the work root is rig-managed; `rig doctor` fails on strays.')
  lines.push('- Try a branch more than one way with `rig attempt <branch> --n <count>`, never by hand.')
  if (anyGuidance) {
    lines.push('- A repo with `Instructions` or `Skills` above has its own instructions and skills, in its folder: read its')
    lines.push('  instructions before changing it, and look in its skills for one that covers the task before doing it by hand.')
  }
  lines.push('- Everything here is disposable. Durable knowledge goes in the context doc.')
  lines.push('- This file is regenerated on every mutating rig command. Edits are lost.')
  lines.push('')
  writeText(path.join(wd, WORK_FOLDER.agents), lines.join('\n'))
  writeText(path.join(wd, WORK_FOLDER.claude), `See [${WORK_FOLDER.agents}](./${WORK_FOLDER.agents}).\n`)
  writeText(path.join(wd, WORK_FOLDER.marker, 'id'), work.id + '\n')
}

// ------------------------------------------------------ data root commits

// The work a command is about, for the lock's holder: the id `rig new`, `rig restore` and `rig reopen`
// are given, `--work`, or the work folder it runs in. Null for a command about no work — `init`,
// which locks only its commit, or `backfill` over every work — and for a run whose folder has gone from under it:
// the holder's work is a label, and no answer to it is worth failing a command for.
function workInHand () {
  const { flags = {}, positional = [] } = current.args ?? {}
  if (['new', 'restore', 'reopen'].includes(current.command) && positional[0]) return positional[0]
  if (typeof flags.work === 'string') return flags.work
  try { return findWorkId() } catch { return null }
}

// The data root's lock, for one of the two sections that move its git state (decisions
// 160–162): `fast-forward` or `commit and push`, which is how a waiter is told what it waits on.
// A lock that could not be taken at all is said and gone past, because the lock is advisory and
// rig without it is rig as it was. Answers the lock to let go of, or the busy outcome.
function lockDataRoot (root, section, label = 'data root', waitMs) {
  const r = co.lock(root, { command: `rig ${current.command}`, work: workInHand(), section }, { waitMs })
  if (r.outcome === 'failed') warn(`${label}: could not take its lock (${r.error}) — going on without it`)
  if (r.outcome === 'taken-over') {
    const why = {
      gone: 'which is no longer running',
      old: `after more than ${LOCK_STALE_MS / 60_000} minutes`,
      unreadable: 'which could not be read',
    }[r.stale.why]
    say(C.dim(`· ${label}: took over the lock held by ${lockHolder(r.stale.holder)}, ${why}`))
  }
  return r
}

const lockHolder = h => h ? `\`${h.command}\`${h.work ? ` for ${h.work}` : ''} (pid ${h.pid})` : 'another rig'

// The first half of a busy lock's refusal, about `subject` — `data root`, or `rig update`'s
// label for one of several; each section says what happens next.
const lockBusy = (r, subject = 'data root') =>
  `${subject} busy — ${lockHolder(r.holder)} has held it for ${Math.round(r.heldFor / 1000)} s${r.holder?.section ? ` to ${r.holder.section} it` : ''}`
const lockEscape = r => `If no rig is running, delete ${r.file}.`

// Every mutating command ends here — see `main`, which runs it once the command has
// registered what it is committing as (`commitAs`), whether the command then succeeded
// or reported a failure, so a record written before a later step died is committed under
// its own message rather than swept into the next command's. The whole data root goes in
// (catalogue corrections made in passing included), then it is pushed if it has an
// upstream — event-based, no timer, no hook (DESIGN.md decision 20). Silent but
// announced: one line, never a prompt. Nothing here dies: the work is already done, so a
// git failure warns and leaves the change for the next command. Before pushing, others'
// commits are fetched and rebased under ours; a conflict aborts the rebase and says so,
// so the data root is never left mid-rebase.
//
// `known` is `prepareDataRoot`'s reading of this same directory, handed over by `main` for the
// mutating commands that made one — everything below reads only the fields a command cannot
// change while it runs (`stillTrueAtTheEnd`). `rig init` and `rig update` commit without one
// and pay for the reading here; `init` is also the one command that moves the location, which
// is why it is not among those that hand one over.
function commitDataRoot (message, loc = where(), known = null) {
  const root = loc.dataRoot
  if (!loc.split) { warn(`data root ${root} is inside the tool checkout — not committing knowledge into it`); return }
  const state = known ?? co.describe(root)
  if (state.repo === 'none') { say(C.dim(`· data root ${root} is not a git checkout — nothing committed`)); return }
  if (state.repo === 'nested') { warn(`data root ${root} is a directory inside another checkout (${state.top}) — not committing, that would stage all of it`); return }

  // Held from the stage to the push. A busy lock warns rather than dies, like everything here:
  // the command's work is done and its records are written, and they wait in the tree.
  const held = lockDataRoot(root, 'commit and push')
  if (held.outcome === 'busy') {
    warn(`${lockBusy(held)}; anything this command wrote waits in the tree for the next command, or \`rig save\` once it finishes. ${lockEscape(held)}`)
    return
  }
  try { commitHeld(root, message, state) } finally { co.unlock(held.lock) }
}

// The commit and push `commitDataRoot` makes once it holds the lock.
function commitHeld (root, message, state) {
  const commit = co.commitAll(root, message)
  if (commit.outcome === 'stage-failed') { warn(`data root: could not stage (${commit.error}) — commit it by hand`); return }
  if (commit.outcome === 'commit-failed') { warn(`data root: could not commit (${commit.error}) — the change waits for the next command`); return }
  const staged = commit.outcome === 'committed'
  const committed = staged ? `committed ${commit.hash ?? '(unborn)'}` : 'nothing to commit'
  if (!state.branch) { warn(`data root: ${committed} on a detached HEAD — check out a branch and cherry-pick it`); return }
  if (!state.upstream) {
    if (staged) ok(`data root: ${committed} (no upstream — not pushed)`)
    else say(C.dim(`· data root: ${committed}`))
    return
  }
  if (!staged && !state.ahead) { say(C.dim('· data root: nothing to commit, nothing to push')); return }

  const sent = co.pushRebasing(root)
  if (sent.outcome === 'fetch-failed') { warn(`data root: ${committed}, but could not fetch from origin (${sent.error})${signIn(sent.error)} — nothing pushed`); return }
  // Someone's rebase, and not rig's to finish or to throw away.
  if (sent.outcome === 'underway') { warn(`data root: ${committed}, but a rebase is already in progress in ${root} — finish or abort it, then \`rig save\`; nothing pushed`); return }
  if (sent.outcome === 'refused') { warn(`data root: ${committed}, but the rebase onto origin would not start (${sent.error}) — nothing pushed, nothing changed`); return }
  if (sent.outcome === 'conflict-stuck') { warn(`data root: ${committed}, but rebasing onto origin hit a conflict and the abort failed — sort ${root} out by hand (git status)`); return }
  if (sent.outcome === 'conflict') { warn(`data root: ${committed}, but rebasing onto origin hit a conflict — rebase aborted, tree left clean; pull, resolve and push by hand in ${root}`); return }
  // `sent.hash` is HEAD as the rebase left it, which is not what was committed above.
  if (sent.outcome === 'push-failed') { warn(`data root: ${committed} as ${sent.hash}, but the push failed (${sent.error})${signIn(sent.error)} — push it by hand`); return }
  ok(`data root: ${staged ? `committed ${sent.hash}` : `pushed ${sent.hash}, committed earlier`} and pushed`)
}

// A mutating command's registration of what it is committing as. Called as soon as the
// command has written anything worth committing; `invoke` does the rest.
const commitAs = (subject, detail) =>
  { current.pendingCommit = `rig ${current.command}${subject ? ` ${subject}` : ''}${detail ? `: ${detail}` : ''}` }

// ----------------------------------------------------------------- commands

const cmds = {}

// A data root needs a first commit before anything else works: `main` must exist for
// issue links (blob/main/...), and rig.json must exist for `init --orgs` to merge into.
// Idempotent: does nothing when HEAD already exists.
function ensureFirstCommit (target, name) {
  if (refLives(target, 'HEAD')) return false
  if (!exists(path.join(target, 'README.md'))) {
    writeText(path.join(target, 'README.md'), `# ${name}

The data root for [rig](${RIG_URL}): the repo catalogue, the org docs, the work records and \`rig.json\`. Private — this is everything rig knows about these orgs.

rig finds this checkout through \`dataRoot\` in its \`rig.local.json\`. Records commit straight to \`main\`; rig reads the working tree, so a record on a branch is invisible until merged.
`)
  }
  // Stamped at birth: a data root this rig just created is in this rig's record format, and
  // must not greet its owner with a pending migration. Written through the same module as
  // every other rig.json, at a location pointed at the target rather than at ours.
  writeOrg(withDataRoot(where(), target), prev => prev ?? { orgs: [], tracker: {}, writtenBy: FORMAT_STAMP })
  // Every mutating command will `git add -A` here and push, so the hard guards against
  // a secret landing beside a context doc go in before the first commit.
  if (!exists(path.join(target, '.gitignore'))) {
    writeText(path.join(target, '.gitignore'), `# Hard guards: rig commits and pushes this whole tree after every command.
*.env
.env.*
!*.env.example
!*.env.sample
*.secrets.env
*.local.json
*.pem
*.key
*.pfx
`)
  }
  const first = co.commitAll(target, 'Initialise rig data root')
  if (first.outcome !== 'committed') die(`could not make the first commit in ${target}: ${first.error || 'there was nothing to commit'}`)
  return true
}

// Make `target` a git checkout with a first commit. Refuses to `git init` a directory
// that already has unrelated content — the wrong --data-root must not turn a home
// directory into a repo.
function ensureDataRootCheckout (target) {
  if (!exists(target)) fs.mkdirSync(target, { recursive: true })
  if (!exists(path.join(target, '.git'))) {
    if (fs.readdirSync(target).length) die(`${target} is not a git checkout and is not empty — pick an empty or already-cloned directory`)
    must('git', ['init', '-q', '-b', 'main', target])
  }
  if (ensureFirstCommit(target, path.basename(target))) step(`first commit in ${target}`)
}

// `init --data-repo owner/name`: join the data repo if it exists on GitHub, create it
// (private) if not. Either way it ends up cloned beside the tool, with a first commit,
// and becomes the data root. Returns the local path.
function joinOrCreateDataRepo (spec, named) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(spec) || /\/\.\.?$/.test(spec)) die(`--data-repo wants owner/name, got "${spec}"`)
  const [owner, name] = spec.split('/')
  // Every data repo is called `rig-data` by convention, so the repo's own name cannot place
  // the second one — both would land on the same directory. A named root is put in a
  // directory named for it; the unnamed first root keeps the path it has always had.
  const target = path.join(path.dirname(toolRoot()), named ? `${name}-${named}` : name)

  // Already pointed somewhere else? Switching data roots is deliberate, not a side effect of
  // joining a repo — but `--name` *is* that deliberate act, and refusing it would make the
  // documented way to add a second root impossible.
  if (!named && where().split && !sameDir(dataRoot(), target)) {
    die(`dataRoot is already ${dataRoot()}. Switching data roots is deliberate: use --data-root, or --name to add a second.`)
  }

  if (exists(target)) {
    if (!exists(path.join(target, '.git'))) die(`${target} exists and is not a git checkout`)
    const origin = git(target, 'remote', 'get-url', 'origin').out
    if (origin && !origin.toLowerCase().includes(`/${spec.toLowerCase()}`)) {
      die(`${target} is a checkout of ${origin}, not ${spec}`)
    }
    say(`using the existing checkout at ${target}`)
    if (ensureFirstCommit(target, name) && origin) pushFirstCommit(target)
    return target
  }

  // Everything from here asks GitHub. A lookup gh could not answer throws rather than reading
  // as "does not exist", which would send an existing repo down the create path.
  let existing = false
  const unasked = trackerFailure(() => { existing = host().repoExists(spec) })
  if (unasked) die(`could not ask GitHub whether ${spec} exists (${unasked}) — joining or creating a data repo needs it`)

  if (existing) {
    step(`joining ${spec}: cloning to ${target}`)
    host().clone(spec, target)
    // A repo with no commits clones fine and is useless; give it its first commit.
    if (ensureFirstCommit(target, name)) {
      pushFirstCommit(target)
      ok(`${spec} was empty — pushed its first commit`)
    }
    return target
  }

  // Create: the local checkout first, so a failure leaves nothing on GitHub; then gh
  // creates the repo from it and pushes with its own credentials.
  step(`${spec} does not exist: creating it, private`)
  ensureDataRootCheckout(target)
  const notCreated = trackerFailure(() => host().createRepo(spec, { source: target, description: 'rig data root: repo catalogue and work records' }))
  if (notCreated) {
    fs.rmSync(target, { recursive: true, force: true })
    die(`could not create ${spec}: ${notCreated}\n` +
      `  No permission to create repos in "${owner}"? Use --data-root <dir> for a local data root instead.`)
  }
  ok(`created ${spec} and pushed its first commit`)
  return target
}

// A data root's first commit, pushed; a push refused for want of credentials names the fix.
function pushFirstCommit (target) {
  const r = exec('git', ['-C', target, 'push', '-q', '-u', 'origin', 'main'], { env: NO_PROMPT_ENV })
  const detail = r.err || r.out
  if (r.code !== 0) die(`could not push the first commit of ${target}${signIn(detail)}\n${detail}`)
}

cmds.init = ({ flags }) => {
  if (flags['data-repo'] === true) die('--data-repo wants owner/name')
  if (typeof flags['data-repo'] === 'string') {
    if (flags['data-root']) die('--data-repo and --data-root are alternatives; pass one')
    if (flags.name === true) die('--name wants a name for the data root')
    flags['data-root'] = joinOrCreateDataRepo(flags['data-repo'],
      typeof flags.name === 'string' && flags.name ? flags.name : null)
  }
  // The data root is decided here, before anything reads config, and the location every
  // helper below resolves against moves with it. This is the only reassignment there is:
  // `init` used to poke the resolved root half-way through itself, which left everything
  // after that line depending on a line you had to read the whole command to find.
  const previousRoot = dataRoot()
  if (flags['data-root']) current.location = withDataRoot(where(), path.resolve(toolRoot(), flags['data-root']))
  const targetDataRoot = dataRoot()
  const isSplit = where().split
  // A separate data root is always a git checkout with a first commit (local or not).
  if (isSplit) ensureDataRootCheckout(targetDataRoot)

  // rig.json is org-level and lives in the data root; --orgs adds, --tracker merges.
  let repoJson = readOrg(where())
  if (typeof flags.orgs === 'string' || typeof flags.tracker === 'string') {
    // `init` is the one writer outside the mutating set, and it hand-writes the very file
    // the gate is about — so it runs the gate itself. Not when it is creating the data root:
    // there is nothing to judge, and the first commit stamps what this rig writes.
    if (repoJson) checkWriteGate()
    repoJson = writeOrg(where(), prev => {
      const next = prev || { orgs: [], tracker: {}, writtenBy: FORMAT_STAMP }
      if (typeof flags.orgs === 'string') {
        const added = flags.orgs.split(',').map(s => s.trim()).filter(Boolean)
        next.orgs = [...new Set([...(next.orgs || []), ...added])]
      }
      if (typeof flags.tracker === 'string') {
        const parsed = parseTrackerFlag(flags.tracker)
        const unknown = Object.keys(parsed).filter(o => !next.orgs.includes(o))
        if (unknown.length) die(`--tracker names orgs not in --orgs / rig.json: ${unknown.join(', ')}`)
        const was = next.tracker || {}
        next.tracker = { ...was, ...Object.fromEntries(Object.entries(parsed).map(([org, entry]) => [org, mergeTrackerEntry(was[org], entry)])) }
      }
      return next
    })
    ok(`wrote ${repoConfigFile()}`)
    commitAs('', 'rig.json')
  }
  const orgs = repoJson?.orgs || []
  const email = typeof flags.email === 'string' ? flags.email : ''
  if (flags.name === true) die('--name wants a name for the data root')
  const named = typeof flags.name === 'string' && flags.name ? flags.name : null
  const knownRoots = registry(toolRoot(), env()).roots
  if (named && !flags['data-root'] && !knownRoots[named]) {
    die(`--name ${named} names a data root this machine does not configure — pass --data-root <dir> or --data-repo owner/name to say where it is`)
  }

  // Only the machine-level half goes in rig.local.json: the roots, and an identity per org.
  // An existing file is merged into — a new data root, and identities for orgs that have
  // none yet — and nothing already set is touched.
  let created = false
  const changes = []
  writeMachine(where(), prev => {
    if (!prev) {
      created = true
      const name = named || DEFAULT_ROOT_NAME
      return mirrorLegacyDataRoot({
        workRoot: flags['work-root'] ? path.resolve(flags['work-root']) : config().workRoot,
        ...(isSplit ? { dataRoots: { [name]: { path: targetDataRoot } }, current: name } : {}),
        identities: Object.fromEntries(orgs.map(o => [o, email])),
        secrets: {},
      })
    }
    const next = { ...prev }
    // The one-root form becomes a registry of one, the first time init writes. The machine
    // half is gitignored, so this is a normalisation and never a migration — nothing else on
    // any machine has to be told, and `rootsOf` reads both forms either way.
    if (next.dataRoot && !next.dataRoots) {
      next.dataRoots = { [DEFAULT_ROOT_NAME]: { path: next.dataRoot } }
      next.current = next.current || DEFAULT_ROOT_NAME
      changes.push('dataRoots')
    }
    if (flags['data-root']) {
      const name = named || next.current || DEFAULT_ROOT_NAME
      next.dataRoots = { ...(next.dataRoots || {}) }
      // A name given for a path another entry already holds is a **rename**, not a second
      // entry. Two names for one data root would make `rig use` a coin toss and the name a
      // work folder records meaningless. This is the path that names the one-root form:
      // normalisation above called it `default`, and `--name` is how it stops being that.
      for (const [n, e] of Object.entries(next.dataRoots)) {
        if (n === name || !e?.path) continue
        if (sameDir(path.resolve(path.dirname(localConfigFile()), e.path), targetDataRoot)) {
          delete next.dataRoots[n]
          changes.push(`renamed ${n} to ${name}`)
        }
      }
      next.dataRoots[name] = { ...(next.dataRoots[name] || {}), path: targetDataRoot }
      if (next.current !== name) changes.push(`current = ${name}`)
      next.current = name
      if (!changes.some(c => c.startsWith('renamed'))) changes.push(`dataRoots.${name}`)
    } else if (named && next.current !== named) { next.current = named; changes.push(`current = ${named}`) }
    if (email) {
      next.identities = { ...next.identities }
      for (const o of orgs) if (!next.identities[o]) { next.identities[o] = email; changes.push(`identity for ${o}`) }
    }
    return mirrorLegacyDataRoot(next)
  })
  if (created) ok(`wrote ${localConfigFile()}`)
  else if (changes.length) ok(`updated ${localConfigFile()}: ${changes.join(', ')}`)
  else say(`${localConfigFile()} already exists — nothing to change`)

  const cfg = config()
  for (const d of [cfg.workRoot, cfg.mirrorRoot, path.join(targetDataRoot, 'work')]) {
    fs.mkdirSync(d, { recursive: true })
  }
  ok(`work root ${cfg.workRoot}`)
  ok(`mirror root ${cfg.mirrorRoot}`)
  if (isSplit) ok(`data root ${targetDataRoot}`)
  else warn(`data root is the tool checkout — knowledge must not live inside a public tool's tree; run \`rig prompt setup\``)
  if (!repoJson) {
    warn(`no rig.json in ${targetDataRoot} — orgs and trackers are unknown until it exists`)
  }

  const lp = exec('git', ['config', '--global', 'core.longpaths'])
  if (lp.out !== 'true') {
    must('git', ['config', '--global', 'core.longpaths', 'true'])
    ok('set core.longpaths=true (MAX_PATH would otherwise break deep node_modules)')
  }
  // git is already required above; gh is optional until something needs GitHub.
  const auth = host().auth()
  if (auth === 'missing') warn('gh not found on PATH — org resolution, PR state and --ticket need it')
  else if (auth === 'unauthenticated') warn('gh is not authenticated — org resolution and PR state need it (gh auth login)')
  // A tracker's own tool or key only matters to orgs tracked in it: twg is irrelevant to a
  // GitHub-only setup. gh, already said above as the host's, is not said twice.
  for (const result of trackerChecks(cfg.tracker)) {
    if (!result.ok && !(result.tool === 'gh' && auth !== 'ok')) warn(`${result.line}: ${result.fix}`)
  }

  say('')
  if (!orgs.length) {
    say('Not set up yet: no orgs in rig.json. Run the setup interview — `rig prompt setup` —')
    say('or `rig init --orgs a,b --tracker a=github:owner/repo,b=jira:KEY,c=linear:TEAM` directly.')
    say('')
  }
  const missing = orgs.filter(o => !effectiveIdentity(cfg, o).email)
  if (missing.length) {
    say(`Still to do in ${localConfigFile()}:`)
    say(`  identities — commit email for ${missing.join(', ')} (or re-run \`rig init --email you@work\`)`)
    say('  secrets    — per-repo .env sources, when a repo needs them')
    say('')
  }
  say('Then: `rig doctor`, then `rig new <id> --title "..."`.')
}

// Moves `current`, and nothing else. It never creates, joins or repairs a data root —
// `rig init` does that — so the only question it answers is whether the one being switched
// to can be worked in, asked before the switch rather than at the next mutating command's
// write refusal. Reads the registry directly rather than through `where`, because a
// `current` naming a root that has gone is exactly what this command is for and resolving
// it would die first.
cmds.use = ({ positional }) => {
  const reg = registry(toolRoot(), env())
  const names = Object.keys(reg.roots)
  const name = positional[0]
  if (!name) {
    if (!names.length) die(`no data roots configured in ${reg.localFile} — run \`rig prompt setup\``)
    say('Data roots on this machine:')
    // What is marked is the root that would be resolved, not literally what `current` says:
    // the one-root form has no pointer and never needed one, and a listing that marked
    // nothing would read as "none of these".
    const inHand = reg.current ?? (names.length === 1 ? names[0] : null)
    for (const n of names) {
      const mark = n === inHand ? C.green('*') : ' '
      say(`  ${mark} ${n}  ${C.dim(reg.roots[n].path)}`)
    }
    return
  }
  const entry = reg.roots[name]
  if (!entry) die(`no data root "${name}" in ${reg.localFile}${names.length ? ` — it has ${names.join(', ')}` : ''}`)
  if (!exists(entry.path)) die(`data root "${name}" is ${entry.path}, which is not there — fix dataRoots.${name} in ${reg.localFile}`)
  const loc = withDataRoot({ toolRoot: toolRoot(), localFile: reg.localFile, roots: reg.roots }, entry.path)
  if (!loc.split) die(`data root "${name}" is inside the tool checkout — knowledge must not live in a public tool's tree; run \`rig prompt setup\``)
  if (!exists(loc.orgFile)) die(`data root "${name}" has no rig.json at ${loc.orgFile} — \`rig init --data-root ${entry.path}\` makes one`)
  const cfgJson = readOrg(loc) ?? {}
  if (stampUnreadable(cfgJson)) {
    die(`data root "${name}" records writtenBy ${JSON.stringify(cfgJson.writtenBy)}, which is not a record format any rig wrote — fix it by hand; rig will not guess.`)
  }
  if (writesBlocked(cfgJson)) {
    die(`data root "${name}" is at record format ${dataMajor(cfgJson)} and this rig writes ${MAJOR} — run \`rig update\` before switching to it.`)
  }
  // Written even when the name is not moving: the legacy pointer this keeps in step may be
  // missing or stale, and `rig use <the one you are on>` is the obvious way to ask for it back.
  // An unchanged file is not rewritten, so there is nothing to churn.
  writeMachine({ localFile: reg.localFile }, prev => mirrorLegacyDataRoot({ ...(prev ?? {}), current: name }))
  if (reg.current === name) { ok(`already on data root ${name} ${C.dim(entry.path)}`) }
  else ok(`data root ${name} ${C.dim(entry.path)}${reg.current ? C.dim(` (was ${reg.current})`) : ''}`)
  const pending = pendingMigrations(cfgJson)
  if (pending.length) warn(`${name} is at record format ${dataMajor(cfgJson)}, this rig writes ${MAJOR} — run \`rig update\` to migrate (${pending.length} pending)`)
}

// `--stops design`, `--stops repos,design` or `--stops none`: the gates the agent waits at for the
// human. Absent is undefined, which leaves the record's choice, or the default, as it was.
function stopsFlag (flags) {
  const v = flags.stops
  if (v === undefined) return undefined
  const named = typeof v === 'string' ? v.split(',').map(s => s.trim()).filter(Boolean) : []
  if (!named.length) die(`--stops wants the gates to wait at: ${STOPPABLE.join(', ')}, or none`)
  if (named.includes('none')) {
    if (named.length > 1) die('--stops: none stands alone — it waits at neither gate')
    return []
  }
  const unknown = named.filter(n => !STOPPABLE.includes(n))
  if (unknown.length) die(`--stops: ${unknown.join(', ')} cannot stop being a stop — only ${STOPPABLE.join(' and ')} (or none)`)
  return STOPPABLE.filter(n => named.includes(n))
}

// `--by-agent`: the agent decided the gate this command records. The flag is the answer, so a
// value on it is refused, for the reason `--adversarial` refuses one: `--by-agent=false` would
// otherwise read as a yes.
function byAgentFlag (flags) {
  if (typeof flags['by-agent'] === 'string') die('--by-agent takes no value — the flag is the answer')
  return !!flags['by-agent']
}

cmds.new = ({ flags, positional }) => {
  sayCurrentRoot()
  const cfg = config()
  const id = positional[0] || die(`rig new wants a work id\n${usageOf('new')}`)

  const keys = (flags.key || '').toString().split(',').map(s => s.trim()).filter(Boolean)
  for (const k of keys) {
    if (!isTicketKey(k)) die(`--key "${k}" is neither PROJ-123 nor owner/repo#n`)
  }
  // The branch prefix is the release check's bump (ADR 0004), so a type it does not know is
  // refused here, when the branch is named, rather than on the pull request.
  const type = flags.type || 'feat'
  if (!BRANCH_PREFIXES.includes(type)) {
    die(`--type wants a branch prefix the release check knows: ${BRANCH_PREFIXES.join(', ')}${typeof type === 'string' ? ` — not "${type}"` : ''}`)
  }
  const noTicket = !!flags['no-ticket']
  const dryRun = !!flags['dry-run']
  if (dryRun && !flags.ticket) die('--dry-run only makes sense with --ticket')
  if (keys.length && noTicket) die('--key and --no-ticket are alternatives; pass one')
  if (flags.ticket && noTicket) die('--ticket and --no-ticket are alternatives; pass one')
  // Checked here, before the record exists, so a typo never leaves a half-made work behind.
  const parent = flags.parent
  if (parent !== undefined) {
    if (!flags.ticket) die('--parent only makes sense with --ticket')
    if (typeof parent !== 'string' || !routesByOrg(parent)) {
      die(`--parent wants a Jira key like PROJ-123${typeof parent === 'string' ? ` — not "${parent}"` : ''}`)
    }
  }
  const stops = stopsFlag(flags)
  const chat = chatFlag(flags)
  const byAgent = byAgentFlag(flags)
  if (byAgent && !flags.repos) die('--by-agent says the agent chose the repo set — pass it with --repos')
  // What can be checked of the repos without GitHub is checked before the record exists, for
  // the reason --parent is.
  const repos = (flags.repos || '').toString().split(',').map(s => s.trim()).filter(Boolean)
  for (const r of repos) {
    const { owner } = repoArgument(r)
    if (owner) orgNamed(cfg, owner, r)
  }
  const fieldOverrides = (flags.field || '').toString().split(',').map(s => s.trim()).filter(Boolean)
  // A parent is this one ticket's, never a field, however Jira or rig.json spells it
  // (DESIGN.md decision 146).
  const isParent = name => name.trim().toLowerCase() === 'parent'
  if (fieldOverrides.some(o => isParent(o.split('=')[0]))) die('--field parent is not a field rig sets — pass --parent <key> instead')
  // A key in the id is the work's ticket as surely as one passed with --key.
  const idKey = /^([A-Z][A-Z0-9]+-\d+)/.exec(id)?.[1] ?? ''
  if (flags.ticket) {
    const t = trackerFor(cfg, flags.org)
    if (Object.keys(t.fields || {}).some(isParent)) {
      die(`"parent" in ${t.org}'s rig.json fields is not a field rig sets — remove it, and pass --parent <key> to rig new`)
    }
    // Only where a ticket will be created: a work that already has one ignores --ticket below,
    // and a dry run is checked by the preview, after it knows whether the work has one.
    if (!dryRun && !keys.length && !idKey) trackerToCreateIn(cfg, flags.org, fieldOverrides)
  }
  // The ticket decision must be explicit whenever it could matter (DESIGN direction:
  // "gates, not stages"). A data root with no live tracker anywhere has no decision to make.
  if (!keys.length && !flags.ticket && !noTicket && anyTrackerConfigured(cfg)) {
    die('a tracker is configured — pass --key <key>, --ticket, or --no-ticket (see `rig prompt new-work`)')
  }

  const brief = readStdin()
  // Read the real record, if one already exists, so `--dry-run` doesn't preview a ticket
  // the real run would just warn-and-skip (an id that already has one).
  let existing = null
  if (exists(recordFile(id))) {
    try { existing = readRecord(id) } catch (e) { die(`work "${id}" already exists: ${e.message}`) }
  }
  // A work id is unique across the roots, folder or not, since another root's folder is one
  // `rig restore` away; asked before the preview, which would otherwise preview a refusal.
  const owner = rootHoldingWork(where().roots, id).holders.find(h => h.name !== where().name)?.name
  if (owner) die(`work "${id}" belongs to data root "${owner}" — pick another id`)
  if (dryRun) {
    if (existing?.tickets?.length) { warn(`${id} already has a ticket (${existing.tickets.join(', ')}) — nothing to preview`); return }
    // The real run binds these and ignores --ticket, so it is their moves that are previewed.
    const has = keys.length ? keys : idKey ? [idKey] : []
    if (has.length) {
      warn(`--ticket would be ignored: the work would have ${has.join(', ')}`)
      for (const m of plannedMoves(cfg, { id, tickets: has, repos: [] }, 'started')) {
        say(m.skip || `would move ${m.key} to ${moveTarget(m)}, as transitions.started in rig.json maps`)
      }
      return
    }
    createTicket(cfg, { id, title: flags.title || existing?.title || '' }, brief, flags.org, { dryRun: true, fields: fieldOverrides, parent })
    return
  }

  if (existing) die(`work "${id}" already exists (${recordFile(id)})`)

  // One work root, shared by every data root on this machine, so two roots can want the same
  // folder. Renaming a folder another root's records point at would break that work, so the
  // id is refused. This is the whole cost of not giving every data root a work root of its
  // own, and it is paid at the one moment a name is being chosen anyway.
  const folder = workDir(cfg, id)
  if (exists(folder)) die(`${folder} already exists — pick another id`)

  // A Jira or Linear `--key` needs no piped brief: rig fetches its title and description from
  // the tracker the org keeps, used wherever `--title`/stdin didn't already supply one. The
  // work has no repos yet, so every org in the data root is asked which tracker holds it.
  let fetched = null
  const projectKey = keys.find(routesByOrg)
  const route = projectKey ? trackerOfKey(cfg.tracker, projectKey, cfg.orgs || []) : null
  if (route?.kind === 'ambiguous') warn(`${projectKey}: not fetched, ${route.reason}`)
  const reader = route && trackerProviders()[route.kind]
  if (reader?.can.fetch) {
    try { fetched = reader.fetch(projectKey, route) } catch (e) {
      if (!(e instanceof TrackerError)) throw e
      warn(`could not fetch ${projectKey} from ${reader.label}: ${e.message}`)
    }
  }
  const title = flags.title || fetched?.title || ''

  // Only a PROJ-123 key goes in the branch name. GitHub keys carry `#` and `/`, and the
  // PR body names those instead: `Fixes` where its merge is the work landing (`closedByPr`),
  // and otherwise `Tickets:` on each PR whose readers can read the ticket (`ticketOffPr`).
  const branchKey = keys.find(routesByOrg) || idKey
  const branchSlug = flags.slug || slug(title || id.replace(/^[A-Z][A-Z0-9]+-\d+-?/, '') || id)
  const branch = flags.branch ||
    `${type}/${branchKey ? branchKey + '-' : ''}${branchSlug}`.replace(/-$/, '')

  const work = {
    id,
    title,
    tickets: keys.length ? keys : (idKey ? [idKey] : []),
    ...(noTicket ? { ticketsDeclined: true } : {}),
    ...(stops ? { stops } : {}),
    type,
    branch,
    repos: [],
    createdAt: new Date().toISOString(),
  }

  // The complete record first — a work with no ticket is a valid, but now explicit,
  // state — then the ticket. If gh/twg fails, `rig ticket <key>` attaches one later;
  // nothing is half-built and no issue is orphaned.
  fs.mkdirSync(workDir(cfg, id), { recursive: true })
  commitAs(id)
  // Context doc — scaffolded minimal, not eleven empty sections (DESIGN.md §7.2). The
  // header line it carries is then rewritten by saveWork, which owns it from here on.
  const tpl = readText(path.join(toolRoot(), 'templates', 'context.md'))
  writeText(contextFile(id), tpl
    .replace(/\{\{ID\}\}/g, id)
    .replace(/\{\{TITLE\}\}/g, title || id)
    .replace(/\{\{KEYS\}\}/g, work.tickets.join(', ') || '_none_')
    .replace(/\{\{DATE\}\}/g, new Date().toISOString().slice(0, 10))
    .replace(/\{\{BRIEF\}\}/g, brief || fetched?.body || '_TODO: one line, then the narrative. State scope explicitly._'))
  // With the record itself, so a ticket or a repo that refuses below leaves the work bound to
  // the chat that made it.
  if (chat) recordChat(work, chat)
  saveWork(cfg, work)

  const routes = {}
  if (flags.ticket && work.tickets.length) {
    warn(`--ticket${parent ? ' and --parent' : ''} ignored: the work already has ${work.tickets.join(', ')}`)
  } else if (flags.ticket) {
    const created = createTicket(cfg, work, brief || fetched?.body || '', flags.org, { fields: fieldOverrides, parent })
    if (created) {
      work.tickets.push(created)
      saveWork(cfg, work)
      // Moved where it was opened, which its prefix alone may not say when two orgs claim it.
      const { org } = trackerFor(cfg, flags.org)
      routes[created] = { kind: cfg.tracker[org].kind, org, config: cfg.tracker[org] }
    }
  }
  // The ticket is bound, so the work has started on it, where the org maps `started`; a work
  // that declined one moves nothing (`plannedMoves`).
  moveTickets(plannedMoves(cfg, work, 'started', undefined, { routes }))

  ok(`created work ${C.bold(id)}`)
  say(`  record   ${recordFile(id)}`)
  say(`  context  ${contextFile(id)}`)
  say(`  folder   ${workDir(cfg, id)}`)
  say(`  branch   ${branch}`)
  say(`  tickets  ${ticketsLabel(work)}`)
  if (chat) say(`  chat     ${chat}`)
  say('')

  if (repos.length) {
    for (const r of repos) attachRepo(cfg, work, r, { setup: !!flags.setup, byAgent })
  } else {
    say('No repos attached yet:')
    say(`  ${C.dim(`rig attach <repo> --work ${id}`)}   add one, once per repo`)
    say(`  ${C.dim('rig prompt select-repos')}   or have your agent choose them with you`)
  }
}

// Attaches to the record it is given — `rig new --repos a,b` passes the one it just built.
// Answers the repo's name when it joined the work, and false otherwise, which is what decides
// whether its neighbours are worth naming: a repo already in the record joined it some other day.
function attachRepo (cfg, work, repoName, { setup = false, byAgent = false } = {}) {
  const wanted = repoArgument(repoName)
  const recorded = work.repos.find(r => r.repo.toLowerCase() === wanted.name.toLowerCase())
  // The worktree folder is the repo's name, so a work holds one repo of a name whatever its org.
  if (recorded && wanted.owner && recorded.org?.toLowerCase() !== wanted.owner.toLowerCase()) {
    die(`${work.id} already holds ${recorded.org}/${recorded.repo}, and a work holds one repo of a name — ` +
      `open a separate work for ${repoName}`)
  }
  if (recorded) {
    // The record is not the territory: a repo attached on another machine, or whose folder
    // was deleted, is put back rather than declared done (hugoforte/rig#99). Through the
    // restore, never a fresh cut, so the branch is the one the work carries and `attachedAt`
    // still says when the repo joined.
    if (exists(recorded.path)) say(`${repoName} already attached — nothing to do`)
    else if (restoreRepo(cfg, work, recorded, { setup })) regenerate(cfg, work)
    else current.exitCode = 1
    return false
  }
  // The other side of a repo naming its data root. A work lives in exactly one root — one
  // `work.json`, one `context.md` — so a repo catalogued in a different one cannot join it.
  // Without this, `attach` would draft an entry for an employer's repo into a personal
  // catalogue: the leak the separation exists to stop, arriving by the back door.
  const here = where().name
  const elsewhere = here ? rootsCataloguing(where().roots, repoName).filter(n => n !== here) : []
  if (elsewhere.length) {
    die(`"${repoName}" is catalogued in data root ${elsewhere.map(n => `"${n}"`).join(' and ')}, ` +
      `and ${work.id} is in "${here}" — one work cannot span two data roots. ` +
      `Open a separate work there (\`rig new <id> --data ${elsewhere[0]}\`), or move this one.`)
  }
  const { org, repo, language } = resolveOrg(cfg, wanted)
  // Asked before the cut: a host rig does not know would otherwise refuse only at the regenerate
  // after the record is saved, leaving a worktree and a record behind.
  hostFor(org, cfg)
  const dest = path.join(workDir(cfg, work.id), repo)
  const { base } = trees(cfg).cut({ org, repo, branch: work.branch, dest })
  prepareWorktree(cfg, org, repo, dest)

  // Draft only for a repo the catalogue does not know: a hit means its file exists, or
  // that its frontmatter names a different path — a misconfiguration, not a gap to fill.
  // Matched by org as well as name, so another org's entry of the same name is not this one's.
  const entry = () => catalogEntryFor(loadCatalog(), { org, repo })
  const known = entry()
  if (!known && draftCatalogEntry(org, repo, language)) {
    warn(`drafted catalogue entry ${catalogFile(org, repo)} — correct it while this is fresh: \`rig prompt catalogue-entry\` says how`)
  }

  const cat = known || entry()
  // The base belongs to the branch it was cut from, not to the repo: a repo carries several
  // branches of one work once it has stages, each landing somewhere different.
  work.repos.push({
    repo, org, path: dest, base, role: cat?.role || '',
    attachedAt: new Date().toISOString(),
    branches: [{ branch: work.branch, base }],
  })
  // The agent chose this repo where the repo set is not a stop. Only the human agreeing the
  // design clears it, since one repo attached by hand does not confirm the rest.
  if (byAgent) work.agentDecided = [...new Set([...(work.agentDecided || []), 'repos'])]
  saveWork(cfg, work)
  ok(`attached ${C.bold(repo)} at ${dest}`)
  // Said at the cut, which is before anything is pushed: the one moment the remedy is free.
  // A warning and never a refusal, since a hotfix branch may be cut to deploy on purpose.
  for (const t of pushTriggersIn(dest, [work.branch])) {
    warn(`${repo}: ${t.branch}: ${t.label} — rig never renames a branch, so push it only when a deploy is meant`)
  }
  offerSetup(cat, repo, dest, setup)
  return repo
}

// What a worktree needs beyond its checkout, whether it was just cut or put back: the
// identity its commits go out under and the secrets its catalogue entry says it wants.
function prepareWorktree (cfg, org, repo, dest) {
  const configured = identityFor(cfg, org)
  if (configured) {
    gitMust(dest, 'config', 'user.email', configured)
    step(`identity ${configured}`)
  } else {
    // No override to write, so report what git resolves in this very worktree rather than
    // assuming the global address: a conditional include on the remote URL answers per-org.
    const resolved = git(dest, 'config', 'user.email')
    if (resolved.code === 0 && resolved.out) step(`identity ${resolved.out} — from git, not rig`)
    else warn(`no identity for org "${org}" — git has no user.email to commit with`)
  }

  const sec = copySecrets(cfg, repo, dest)
  if (sec.copied) step(`copied ${sec.copied} secrets file(s)`)
}

// The catalogue's setup commands, printed unless `--setup` asked for them to run.
function offerSetup (cat, repo, dest, setup) {
  if (!cat?.setup?.length) return
  if (setup) runCatalogCommands(dest, cat.setup, 'setup')
  else {
    say(`  ${C.dim('setup (not run — `rig setup ' + repo + '` or --setup):')}`)
    for (const s of cat.setup) say(`    ${s}`)
  }
}

// ---------------------------------------------------------------- restore

// The highest branch of this work the repo carries, read out of a freshly fetched mirror: the
// top declared stage it has that has not landed, or the work branch when there is none — or
// when the work branch already holds that stage, which is what a stack merged down looks like.
// A landed stage is asked of its PR as well as of ancestry, because a stage squashed into the
// work branch is never an ancestor of it and its branch outlives the merge wherever the remote
// keeps head branches.
function topBranch (cfg, work, entry) {
  const t = trees(cfg)
  const { org, repo } = entry
  const stages = work.stages.map(s => s.branch)
  const chain = t.chain({ org, repo, branch: work.branch, base: entry.base, stages })
  const carried = new Set(chain.map(c => c.branch))
  const landed = b => {
    if (branchRecord(entry, b)?.pr) return true
    let pr = null
    trackerFailure(() => { pr = hostFor(org, cfg).prForBranch(org, repo, b) })
    return pr?.state === 'merged'
  }
  const top = stageOrder(work, [chain]).filter(s => !withdrawalOf(s)).map(s => s.branch)
    .filter(b => carried.has(b)).reverse().find(b => !landed(b))
  if (!top || t.contains({ org, repo, branch: work.branch, other: top })) return work.branch
  return top
}

// The open pull requests stacked on `top` that the record does not know, followed up the
// stack while it is one line. Two landing on the same branch is a fork, returned as it is:
// which of them is the work is not something rig can tell.
function stackedAbove (cfg, work, entry, top) {
  const known = new Set([work.branch, ...work.stages.map(s => s.branch)])
  const line = []
  let fork = []
  for (let at = top; ;) {
    let onto = []
    const error = trackerFailure(() => { onto = hostFor(entry.org, cfg).prsOnto(entry.org, entry.repo, at) })
    if (error) return { line, fork, error }
    onto = onto.filter(pr => !known.has(pr.branch))
    if (onto.length !== 1) { fork = onto; break }
    line.push(onto[0])
    known.add(onto[0].branch)
    at = onto[0].branch
  }
  return { line, fork, error: null }
}

// Why a branch could not be put back, in its pull request's terms.
function whyAbsent (cfg, entry, branch) {
  let pr = null
  const error = trackerFailure(() => { pr = hostFor(entry.org, cfg).prForBranch(entry.org, entry.repo, branch) })
  if (error) return `GitHub would not say whether it had a PR (${error})`
  if (!pr) return 'it has no PR, so it was never pushed from the machine that made it'
  return `PR #${pr.number} ${pr.state} ${pr.url}`
}

// Put one recorded repo's worktree back, on the top of its stack, and write nothing down
// (hugoforte/rig#112). A restore is not an attach: the record already says which repo, which
// org and which branches, and a restore that wrote any of it again could only be less right.
// A branch gone from the remote and the mirror is named and left gone. Answers whether a
// worktree was checked out.
function restoreRepo (cfg, work, entry, { tip = false, setup = false } = {}) {
  const { org, repo, path: dest } = entry
  const t = trees(cfg)
  t.fetch({ org, repo })
  const top = topBranch(cfg, work, entry)
  const above = stackedAbove(cfg, work, entry, top)
  const tipBranch = above.line.at(-1)?.branch
  let branch = tip && tipBranch ? tipBranch : top
  let from = t.checkOut({ org, repo, branch, dest })
  if (!from && branch !== top) {
    warn(`${repo}: ${branch} is not on the remote — falling back to ${top}`)
    branch = top
    from = t.checkOut({ org, repo, branch, dest })
  }
  if (!from) {
    warn(`${repo}: ${branch} is on neither the remote nor the mirror — not recreated; ${whyAbsent(cfg, entry, branch)}`)
    return false
  }
  prepareWorktree(cfg, org, repo, dest)
  ok(`restored ${C.bold(repo)} on ${branch}`)

  const pr = p => `${p.branch} (#${p.number})`
  if (above.error) warn(`${repo}: GitHub would not say what is stacked on ${top} (${above.error})`)
  if (above.line.length) {
    if (branch !== tipBranch) {
      say(`  stacked on ${top}, not in the record: ${above.line.map(pr).join(' → ')}`)
      say(`    ${C.dim(`check out the top: git -C ${dest} switch ${tipBranch}`)}`)
    }
    say(`    ${C.dim(`record them as stages: ${above.line.map(p => `rig stage ${p.branch}`).join('; ')}`)}`)
  }
  if (above.fork.length) {
    const on = tipBranch || top
    say(`  ${above.fork.length} open PRs land on ${on} and are not in the record: ${above.fork.map(pr).join(', ')} — rig will not pick between them`)
  }
  offerSetup(catalogEntryFor(loadCatalog(), entry), repo, dest, setup)
  return true
}

// The open attempts whose folders are not here, put back beside their repos from the remote or
// the mirror, and never cut again: a branch on neither was never pushed from the machine that cut
// it, and is named, as is a folder of an attempt's name on another branch, and an open set with
// none of its attempts here, with why. Answers how many were put back, how many could not be, and
// how many were never pushed.
function restoreAttempts (cfg, work) {
  const t = trees(cfg)
  const fetched = new Set()
  let restored = 0
  let refused = 0
  let unpushed = 0
  for (const set of openSets(work)) {
    const refusedBefore = refused
    const lost = []
    let held = 0
    let noRepo = 0
    for (const a of attemptsOf(work, [set])) {
      const entry = work.repos.find(r => r.repo === a.repo)
      const dest = path.join(workDir(cfg, work.id), a.folder)
      // A repo restore could not put back has said so already.
      if (!exists(entry.path)) { noRepo++; continue }
      if (exists(dest)) {
        const on = branchIn(dest)
        if (on === a.branch) continue
        warn(`${a.folder}: here on ${on || 'a detached HEAD'}, not ${a.branch} — remove that worktree, then \`rig restore\``)
        current.exitCode = 1
        held++
        refused++
        continue
      }
      if (!fetched.has(a.repo)) { t.fetch({ org: entry.org, repo: entry.repo }); fetched.add(a.repo) }
      const tips = t.tips({ org: entry.org, repo: entry.repo, branch: a.branch })
      if (!tips.local && !tips.remote) { lost.push(a.folder); continue }
      // One git refuses — a copy diverged from the remote's — is said, and the rest still come
      // back, as a repo's refusal is in `cmds.restore`.
      try {
        if (!t.checkOut({ org: entry.org, repo: entry.repo, branch: a.branch, dest })) continue
      } catch (e) {
        if (!(e instanceof RigError)) throw e
        warn(`${a.folder}: ${e.message}`)
        current.exitCode = 1
        refused++
        continue
      }
      prepareWorktree(cfg, entry.org, entry.repo, dest)
      ok(`restored ${C.bold(a.folder)} on ${a.branch}`)
      restored++
    }
    if (!attemptFoldersHere(cfg, { ...work, attempts: [set] }).length) {
      const why = [
        refused - held > refusedBefore && 'git refused them, above',
        held && 'their folders are taken, above',
        noRepo && 'their repo is not here',
        lost.length && 'they were never pushed from the machine that cut them',
      ].filter(Boolean).join('; ') || 'git could not check them out'
      warn(`${set.branch}: ${set.count} attempts are open and none could be put back — ${why}; \`rig attempt ${set.branch} --dropped "why"\` ends the set`)
    } else if (lost.length) {
      const one = lost.length === 1
      warn(`${set.branch}: ${lost.join(', ')} ${one ? 'is' : 'are'} not here, and ${one ? 'was' : 'were'} never pushed from the machine that cut ${one ? 'it' : 'them'}`)
    }
    unpushed += lost.length
  }
  return { restored, refused, unpushed }
}

// Rebuild a work's folder from its record — every missing worktree, on the top of its stack,
// and the generated files beside them — on a machine that has only the data root. Present
// worktrees are left alone, so running it twice is running it once. Nothing is recorded and
// nothing is committed, but the chat `--chat` names: `restore` is mutating so the data root is
// brought forward first, and a second machine restores from the newest records rather than the
// ones it last pulled. The chat is recorded when every worktree is already here too, since a
// pickup on the same machine runs `restore` for exactly that.
cmds.restore = ({ flags, positional }) => {
  const cfg = config()
  const chat = chatFlag(flags)
  const work = loadWork(cfg, findWorkId(cfg, positional[0] || flags.work))
  if (work.closedAt) die(`${work.id} is ${work.abandonedAt ? 'abandoned' : 'closed'} — there is nothing to restore${landedPrs(cfg, work) ? '' : ` (\`rig reopen ${work.id}\` if that was a mistake)`}`)
  if (!work.repos.length) die(`${work.id} has no repos attached — there is nothing to restore`)
  restoreFolder(cfg, work, { tip: !!flags.tip, setup: !!flags.setup })
  if (chat) bindChat(cfg, work, chat)
}

// The folder `restore` rebuilds, and `reopen` after it has put the record back to open.
function restoreFolder (cfg, work, { tip = false, setup = false } = {}) {
  const missing = work.repos.filter(r => !exists(r.path))
  for (const r of work.repos) if (!missing.includes(r)) step(`${r.repo} is already here`)
  // One repo git refuses — a diverged branch, a clone that failed — is said and the rest are
  // still put back, and the folder's generated files are still written. The exit code says a
  // refusal happened; a branch that is simply gone is a finding, reported and not a failure.
  const restored = missing.filter(r => {
    try {
      return restoreRepo(cfg, work, r, { tip, setup })
    } catch (e) {
      if (!(e instanceof RigError)) throw e
      warn(`${r.repo}: ${e.message}`)
      current.exitCode = 1
      return false
    }
  })
  const attempts = restoreAttempts(cfg, work)
  regenerate(cfg, work)
  if (attempts.refused) warn(`${work.id}: ${attempts.refused} attempt${attempts.refused === 1 ? '' : 's'} could not be restored — see above`)
  if (!missing.length && !attempts.restored && !attempts.refused && !attempts.unpushed) return ok(`${work.id}: every worktree is already here — ${workDir(cfg, work.id)}`)
  if (!missing.length) return attempts.restored ? ok(`${work.id}: put back ${attempts.restored} attempt${attempts.restored === 1 ? '' : 's'} — cd ${workDir(cfg, work.id)}`) : undefined
  const left = missing.filter(r => !restored.includes(r))
  if (left.length) warn(`${work.id}: ${left.map(r => r.repo).join(', ')} could not be restored — see above`)
  ok(`${work.id}: restored ${restored.length} of ${missing.length} — cd ${workDir(cfg, work.id)}`)
}

// `from` becomes `to` in the record, in its place, or goes when there is no `to`. Wherever it
// is held: the work's own tickets and every stage's, because an issue that moved has a new
// number whichever list named it. Never the tracker: a correction is the record's, and a ticket
// the record stops naming, or starts naming in another's place, is told nothing and not moved.
function correctTicket (cfg, work, from, to) {
  const held = [...new Set([work.tickets, ...work.stages.map(s => s.tickets || [])].flat())]
  if (!held.includes(from)) die(`${from} is not recorded on ${work.id} — it has ${held.join(', ') || 'no tickets'}`)
  const hadIt = work.tickets.includes(from)
  const corrected = list => [...new Set(list.flatMap(k => (k !== from ? [k] : to ? [to] : [])))]
  work.tickets = corrected(work.tickets)
  for (const st of work.stages.filter(s => s.tickets)) {
    st.tickets = corrected(st.tickets)
    // A stage left with none goes back to the shape it was declared in without one.
    if (!st.tickets.length) delete st.tickets
  }
  const done = to ? `${to} replaces ${from}` : `removed ${from}`
  commitAs(work.id, done)
  saveWork(cfg, work)
  ok(`${work.id}: ${done} — the tracker was not told`)
  if (hadIt && !work.tickets.length) say(C.dim(`  ${work.id} has no ticket now — \`rig ticket <key>\` records one`))
}

cmds.ticket = ({ flags, positional }) => {
  const cfg = config()
  const work = openWork(cfg, flags)
  const id = work.id
  if (flags.remove !== undefined) {
    if (flags.remove === true) die('--remove needs the key to take off the record')
    if (positional.length || flags.replaces !== undefined) die('--remove takes the one key it removes, and nothing else')
    return correctTicket(cfg, work, flags.remove)
  }
  const key = positional[0] || die(`rig ticket wants a key\n${usageOf('ticket')}`)
  if (!isTicketKey(key)) die(`"${key}" is neither PROJ-123 nor owner/repo#n`)
  if (flags.replaces !== undefined) {
    if (flags.replaces === true) die('--replaces needs the key it replaces')
    if (flags.replaces === key) die(`${key} cannot replace itself`)
    return correctTicket(cfg, work, flags.replaces, key)
  }
  if (work.tickets.includes(key)) return say(`${key} already recorded — nothing to do`)
  work.tickets.push(key)
  delete work.ticketsDeclined   // a real ticket supersedes an earlier --no-ticket
  commitAs(id, key)
  saveWork(cfg, work)
  ok(`recorded ${key} on ${id}`)
  // Bound later, it is started on now, as one `rig new` binds is; a stopped work starts nothing.
  if (work.closedAt) return say(C.dim(`  ${id} is ${work.abandonedAt ? 'abandoned' : 'closed'}, so ${key} was not moved`))
  moveTickets(plannedMoves(cfg, work, 'started', [key]))
}

// The chats a work has run in, oldest first: each a link the agent host gave, and the date it
// was recorded. The last is the current one. The link is stored as given and never parsed, so
// rig names no host and calls none (DESIGN.md decision 233); only its shape is asked, so that a
// key or a title passed by mistake is refused, and so is a link that would be unsafe to show or
// to commit: one whatever shows the chat would run as script, and one carrying a password.
const currentChat = work => (work.chats || []).at(-1) ?? null
const distinctChats = chats => new Set(chats.map(c => c.link)).size

// The link, or dies saying why it is not one rig records.
function chatLink (v) {
  const shape = /^([a-z][a-z0-9+.-]*):\/\/([^/?#\s]*)\S*$/i.exec(v)
  if (!shape) die(`"${v}" is not a link: a chat is recorded by its scheme://… link, as the agent host gives it`)
  if (['javascript', 'data', 'vbscript'].includes(shape[1].toLowerCase())) die(`a ${shape[1].toLowerCase()}: link is refused: whatever shows the work's chat may open it`)
  if (shape[2].includes('@')) die("a chat's link carries no user or password: it is committed to the data root and shown by rig status")
  return v
}

// `--chat <link>` on `rig new` and `rig restore`, checked before the command does anything.
function chatFlag (flags) {
  const v = flags.chat
  if (v === undefined) return undefined
  if (v === true) die('--chat needs the link of the chat you are in')
  return chatLink(v)
}

// Appends the chat, unless it is the current one already. A chat from earlier in the list is
// appended again: it has come back, and the list says when each chat was the work's.
function recordChat (work, link) {
  const stopped = work.abandonedAt ? 'was abandoned' : work.closedAt ? 'is closed' : null
  if (stopped) die(`${work.id} ${stopped}, so it has no chat left to run in`)
  if (currentChat(work)?.link === link) return false
  work.chats = [...(work.chats || []), { link, at: new Date().toISOString() }]
  return true
}

cmds.chat = ({ flags, positional }) => {
  const cfg = config()
  const work = openWork(cfg, flags)
  const id = work.id
  if (flags.remove !== undefined) {
    if (flags.remove === true) die('--remove needs the link to take off the record')
    if (positional.length) die('--remove takes the one link it removes, and nothing else')
    const held = [...new Set((work.chats || []).map(c => c.link))]
    if (!held.includes(flags.remove)) die(`${flags.remove} is not a chat recorded on ${id}, which has ${held.join(', ') || 'none'}`)
    // The chat on either side of one recorded by mistake never left, so it is one entry again,
    // with the date it was first recorded.
    work.chats = work.chats.filter(c => c.link !== flags.remove).filter((c, i, kept) => i === 0 || kept[i - 1].link !== c.link)
    // A work left with none goes back to the shape it had before any was recorded.
    if (!work.chats.length) delete work.chats
    commitAs(id, 'removed a chat')
    saveWork(cfg, work)
    return ok(`${id}: removed ${flags.remove}`)
  }
  if (positional.length > 1) die(`rig chat takes one link\n${usageOf('chat')}`)
  const [link] = positional
  if (link === undefined) {
    const chats = [...(work.chats || [])].reverse()
    if (!chats.length) return say(`${id} has no chat recorded: \`rig chat <link>\` records the one you are in`)
    const n = distinctChats(chats)
    say(`${id} has run in ${n} chat${n === 1 ? '' : 's'}, newest first:`)
    chats.forEach((c, i) => say(`  ${c.at.slice(0, 10)}  ${c.link}${i === 0 ? '  (current)' : ''}`))
    return
  }
  bindChat(cfg, work, chatLink(link))
}

// Records the chat and commits it, or says it was the current one already.
function bindChat (cfg, work, link) {
  if (!recordChat(work, link)) return say(`${link} is already the current chat of ${work.id}, so there is nothing to do`)
  commitAs(work.id, 'recorded a chat')
  saveWork(cfg, work)
  ok(`${work.id}: recorded the chat ${link}`)
}

cmds.attach = ({ flags, positional }) => {
  const cfg = config()
  const work = openWork(cfg, flags)
  const name = positional[0] || die('usage: rig attach <repo>')
  const byAgent = byAgentFlag(flags)
  commitAs(work.id, name)
  const repo = attachRepo(cfg, work, name, { setup: !!flags.setup, byAgent })
  if (repo) offerNeighbours(work, repo)
}

// What else this repo travels with, said once, at the moment the repo set is being chosen.
// **Both graphs here, unlike `rig next`, which offers only the declared one.** The difference
// is how often each command speaks: `attach` runs once per repo and is the moment the question
// is live, so a co-attachment the records keep making is worth raising; `next` runs constantly
// and has to stay quiet enough to be read.
//
// Offers, never blocks — nothing is attached for you, and the command has already done its job
// by the time this prints.
function offerNeighbours (work, name) {
  const catalog = loadCatalog()
  if (!catalog.length) return
  const { works, unreadable } = readRecords(dataRoot())
  const answer = impact(catalog, name, { works })
  const have = new Set((work.repos || []).map(r => r.repo.toLowerCase()))
  const said = repo => say(C.dim(`· ${repo}`))

  for (const n of answer.hop1) {
    if (have.has(n.repo.toLowerCase())) continue
    const why = n.disagreed ? '' : n.direction === 'downstream' ? `, and a change in ${name} can break it`
      : n.direction === 'upstream' ? `, and a change in it can break ${name}`
        : n.direction === 'both' ? ', and either can break the other' : ''
    said(`${n.repo} talks to ${name}${why} — not attached (\`rig attach ${n.repo}\`)`)
  }
  for (const o of answer.observed) {
    if (have.has(o.repo.toLowerCase()) || o.declared) continue
    said(`${o.repo} has shared ${o.works.length} work${o.works.length === 1 ? '' : 's'} with ${name}, with nothing in talks_to to say why`)
  }
  sayUnreadable(unreadable)
}

// The explicit save, for edits made outside rig — chiefly the context doc. `--designed`
// records the "design agreed" gate, which is what the flag's name always said it did: a
// decision someone took, on a date nothing else can recover. It used to set a status.
// `--learned` records the lesson review the same way, and `--reviewed` the adversarial review.
// `--title` corrects the title in the record and the two headings that show it, and never the
// branch or the id. `--outcome` records what landed and why it was worth doing.
cmds.save = ({ flags }) => {
  const cfg = config()
  const work = openWork(cfg, flags)
  const id = work.id
  if (flags.message === true) die('-m needs a message')
  const title = typeof flags.title === 'string' ? flags.title.trim() : flags.title
  if (title === true || title === '') die('--title needs the title')
  if (typeof title === 'string' && /[\r\n]/.test(title)) die('--title takes the title in one line — it is a heading and a PR title')
  const outcome = typeof flags.outcome === 'string' ? flags.outcome.trim() : flags.outcome
  // `rig next` offers `--outcome "…"`, and an offered command gets run as written, so the
  // placeholder is no outcome either.
  if (outcome === true || (typeof outcome === 'string' && /^[\s….]*$/.test(outcome))) die('--outcome needs the outcome: what changed for someone, and why that is good, in a sentence or two')
  if (typeof outcome === 'string' && /[\r\n]/.test(outcome)) die('--outcome takes one line — it is read as one entry in a list of what landed')
  const stops = stopsFlag(flags)
  // Whether the work's PRs get an adversarial review is decided at the design gate and nowhere
  // else, and decided explicitly, as `rig new` insists on the ticket decision (decision 168).
  // The flag is the answer, so a value on it is refused: `--adversarial=false` would otherwise
  // read as a yes.
  for (const f of ['adversarial', 'no-adversarial']) {
    if (typeof flags[f] === 'string') die(`--${f} takes no value — the flag is the answer`)
  }
  const choice = flags.adversarial ? true : flags['no-adversarial'] ? false : null
  if (flags.adversarial && flags['no-adversarial']) die('--adversarial or --no-adversarial, not both')
  // In one call the review would be dated a moment after the design it answers, and count as done
  // before any PR was opened.
  if (flags.reviewed && flags.designed) die('--reviewed records a review of the agreed design — record the design first, and the review once it is done')
  if (choice !== null && !flags.designed) die('the adversarial-review choice is made at the design gate — pass it with --designed')
  if (flags.designed && choice === null) die('--designed needs the adversarial-review choice: --adversarial or --no-adversarial')
  const byAgent = byAgentFlag(flags)
  if (byAgent && !flags.designed) die('--by-agent says the agent decided a gate — pass it with --designed')
  commitAs(id, flags.message || (title ? `title "${title}"` : outcome ? 'outcome' : stops ? `stops ${stops.join(',') || 'none'}` : undefined))
  if (flags.designed) {
    if (work.closedAt) die(`${id} is closed — its design gate is behind it`)
    if (work.abandonedAt) die(`${id} was abandoned — its design gate is behind it`)
    // Re-recorded rather than refused: agreeing the design a second time is a real thing to
    // do after a rethink, and the date that matters is the one the current design was agreed.
    // The review choice is re-recorded with it, for the same reason.
    // Who agreed it. The agent, where the design is not a stop; anyone else is the human, who
    // reads the repo table in the same Direction, so their agreement settles both marks. The
    // human going over what the agent decided, with the review choice it made, confirms that
    // design rather than agreeing another, so its date stands, and a review of it with it.
    // Only a design the agent agreed can be confirmed: one the human already agreed, agreed
    // again, is a rethink, whatever else the agent decided around it.
    const confirms = !byAgent && work.agentDecided?.includes('design') && work.designedAt && work.adversarial === choice
    if (!confirms) work.designedAt = new Date().toISOString()
    work.adversarial = choice
    if (byAgent) work.agentDecided = [...new Set([...(work.agentDecided || []), 'design'])]
    else delete work.agentDecided
    ok(`${id}: design ${confirms ? 'confirmed by the human' : 'agreed'}, ${choice ? 'with' : 'without'} an adversarial review`)
  }
  // The adversarial review. Recorded whatever the design chose, because it is a fact about what
  // happened; refused once the work has stopped, since its PRs are no longer in review.
  if (flags.reviewed) {
    if (work.closedAt && !work.abandonedAt) die(`${id} is closed — its review is behind it`)
    if (work.abandonedAt) die(`${id} was abandoned — there is no PR left to review`)
    // Before the design gate there is no choice it answers, and a review recorded then would
    // silence the one the design goes on to choose.
    if (!work.designedAt) die(`${id} has no design gate yet — the adversarial review answers its choice, so record that first`)
    work.reviewedAt = new Date().toISOString()
    ok(`${id}: adversarial review done`)
  }
  // The lesson review. Allowed on a closed work, unlike the design gate: it may be asked for after
  // the close, and the catalogue a lesson lands in is still there.
  if (flags.learned) {
    if (work.abandonedAt) die(`${id} was abandoned — there is no finished story to learn from`)
    work.learnedAt = new Date().toISOString()
    ok(`${id}: lessons reviewed`)
  }
  // The user docs, edited to say how the product works now that the work has landed. Allowed
  // after the close for the lesson review's reason: the docs outlive the work's trees.
  if (flags.documented) {
    if (work.abandonedAt) die(`${id} was abandoned — nothing landed for the user docs to describe`)
    work.documentedAt = new Date().toISOString()
    ok(`${id}: user docs updated`)
  }
  // What landed and why it was worth doing: a statement on a date, like a gate, and allowed on a
  // closed work for the lesson review's reason. Recording it again replaces it.
  if (outcome) {
    if (work.abandonedAt) die(`${id} was abandoned — nothing landed to say the outcome of`)
    work.outcome = { text: outcome, at: new Date().toISOString() }
    ok(`${id}: outcome recorded`)
  }
  // Which gates the agent waits at from here on. Read once, just before each stop fires, so a
  // choice changed late has nothing it could have gone stale against.
  // Refused once the work has stopped, since it has no stop left to wait at.
  if (stops) {
    if (work.abandonedAt) die(`${id} was abandoned — it has no stops left to wait at`)
    if (work.closedAt) die(`${id} is closed — it has no stops left to wait at`)
    work.stops = stops
    ok(`${id}: stops ${stopsLabel(stops)}`)
  }
  // After the gates, so a gate refused leaves the doc as untouched as the record.
  if (title) {
    work.title = title
    retitleDoc(id, title)
    ok(`${id}: titled "${title}"`)
  }
  saveWork(cfg, work)
  // The doc this save commits, checked against its template, said and never refused on.
  for (const f of contextDocFindings(work)) warn(f.text)
}

// A work's context doc against the template it was made from, each as `path:line: problem`, so
// an editor opens it where it is (decision 205), and whether it counts among doctor's things to
// look at: a lost or moved heading does, a placeholder left is a chore and does not. Nothing when
// there is no doc to check.
function contextDocFindings (work, root = dataRoot()) {
  const file = path.join(recordDir(work.id, root), 'context.md')
  if (!exists(file)) return []
  const template = readText(path.join(toolRoot(), 'templates', 'context.md'))
  return contextDocProblems(readText(file), { template, designed: !!work.designedAt })
    .map(p => ({ text: `${file}:${p.line}: ${p.problem}`, counts: p.kind === 'heading' }))
}

// A work's notes: one row per decision a session took along the way — what, why, and a pointer
// at the evidence — in `notes.tsv` beside the context doc (decision 204). Appended and never
// read to be written, so the hundredth costs what the first did. A row is the shape of the
// file: one line a cell, tab-separated, so a cell that would break that is refused.
const NOTE_COLUMNS = ['at', 'stage', 'note', 'why', 'evidence', 'result']
// What a reviewer can open: a SHA, a PR (`owner/repo#5`), a URL, or a path or `file:line`, which
// carries a `/`, a `\`, a `:` or a `.`. A word with none of those, like "done", is a claim and
// not a pointer, and neither is anything with a space in it: a path with one is written `%20`.
const isPointer = p => !/\s/.test(p) && (/^[0-9a-f]{7,40}$/i.test(p) || /^([\w.-]+\/[\w.-]+)?#\d+$/.test(p) || /[/\\:.]/.test(p))

// A file of rows rig appends to — a work's notes, its struggles, a period's struggles — made with
// its header only by the command that finds it missing or empty, so two sessions taking its first
// row at once cannot truncate each other's. A `.gitattributes` beside it merges two machines'
// appends as both rows, rather than as a conflict at the end.
function rowsFile (dir, name, columns) {
  const file = path.join(dir, name)
  fs.mkdirSync(dir, { recursive: true })
  try {
    fs.writeFileSync(file, `${columns.join('\t')}\n`, { flag: 'wx' })
    fs.writeFileSync(path.join(dir, '.gitattributes'), `${name} merge=union\n`, { flag: 'a' })
  } catch (e) {
    if (e.code !== 'EEXIST') throw e
    if (fs.statSync(file).size === 0) fs.writeFileSync(file, `${columns.join('\t')}\n`)
  }
  return file
}
const notesFile = id => rowsFile(recordDir(id), 'notes.tsv', NOTE_COLUMNS)

const appendRow = (file, row) => fs.appendFileSync(file, `${endsInNewline(file) ? '' : '\n'}${row.join('\t')}\n`)

// Whether a file ends in a newline, read from its last byte alone, so a row is never glued onto
// the end of one a hand left unfinished and the file is still never read.
function endsInNewline (file) {
  const size = fs.statSync(file).size
  if (!size) return true
  const fd = fs.openSync(file, 'r')
  try {
    const last = Buffer.alloc(1)
    fs.readSync(fd, last, 0, 1, size - 1)
    return last[0] === 0x0a
  } finally { fs.closeSync(fd) }
}

cmds.note = ({ flags, positional }) => {
  const cfg = config()
  const work = openWork(cfg, flags)
  const cell = (name, value) => {
    if (value === true) die(`--${name} needs its text`)
    const text = typeof value === 'string' ? value.trim() : ''
    if (/[\r\n\t]/.test(text)) die(`--${name} takes one line, with no tab — a note is one row`)
    return text
  }
  const note = positional.join(' ').trim()
  if (!note) die('rig note wants the note: what was chosen or done, in one line')
  if (/[\r\n\t]/.test(note)) die('the note takes one line, with no tab — a note is one row')
  const why = cell('why', flags.why)
  if (!why) die('a note needs --why: the reason, in plain words')
  const pointers = cell('evidence', flags.evidence).split(',').map(p => p.trim()).filter(Boolean)
  if (!pointers.length) die('a note needs --evidence: a pointer a reviewer can open — a SHA, a PR, file:line, a path or a URL')
  if (!pointers.every(isPointer)) die('--evidence is a pointer — a SHA, a PR, file:line, a path or a URL, several split by commas — not prose')
  const stage = cell('stage', flags.stage)
  // Said, never refused: a stage may be noted before it is declared.
  if (stage && work.stages.length && !work.stages.some(s => s.branch === stage)) warn(`${stage} is not one of ${work.id}'s stages — \`rig stage\` lists them`)
  if (work.closedAt) warn(`${work.id} is ${work.abandonedAt ? 'abandoned' : 'closed'} — this note comes after its story`)
  commitAs(work.id, note.length > 72 ? `${note.slice(0, 71)}…` : note)
  appendNote(work.id, { stage, note, why, evidence: pointers, result: cell('result', flags.result) })
  ok(`${work.id}: noted`)
}

// One row onto the work's notes, its cells already one line each. `rig note` checks what it was
// typed; a command that notes its own decision, as `rig attempt` does, writes what it knows.
function appendNote (id, { stage = '', note, why, evidence, result = '' }) {
  appendRow(notesFile(id), [new Date().toISOString(), stage, note, why, evidence.join(','), result])
}

// A struggle: something that kept going wrong in a session — the user stepping in, a command
// tried again and again, an assumption put right — one row each, for a retro to find what keeps
// going wrong across works (decision 212). A work's are in `struggles.tsv` beside its context doc,
// where a company retro reads everyone's; a period's are in `retro/<YYYY-MM>/<machine>.tsv` in the
// user's own data root, for the sessions that belong to no work. Every machine appends its own
// sessions' rows, so two never conflict. A row is the shape of the file, as a note is, and the
// quote is redacted before it is written: it comes from a session, which holds whatever passed
// through it.
const STRUGGLE_COLUMNS = ['at', 'machine', 'host', 'session', 'kind', 'struggle', 'quote', 'fix']
// `read` is a session read, with or without struggles found, so no review reads it again.
const STRUGGLE_KINDS = ['correction', 'repeat', 'assumption', 'denial', 'error', 'limit', 'read']
const FIX_KINDS = ['check', 'skill', 'instruction', 'config', 'rig-issue', 'none']
const QUOTE_MAX = 200
const machineName = () => os.hostname().toLowerCase().replace(/[^a-z0-9-]+/g, '-')

cmds.struggle = ({ flags, positional }) => {
  const one = (name, value) => {
    if (value === true) die(`--${name} needs its text`)
    const text = typeof value === 'string' ? value.trim() : ''
    if (/[\r\n\t]/.test(text)) die(`--${name} takes one line, with no tab — a struggle is one row`)
    return text
  }
  const struggle = redact(positional.join(' ').trim())
  if (/[\r\n\t]/.test(struggle)) die('the struggle takes one line, with no tab — a struggle is one row')
  const kind = one('kind', flags.kind)
  if (!STRUGGLE_KINDS.includes(kind)) die(`--kind is one of ${STRUGGLE_KINDS.join(', ')}`)
  if (kind === 'read' && struggle) die('a read row says a session was read — it takes no struggle')
  if (kind !== 'read' && !struggle) die('rig struggle wants the struggle: what kept going wrong, in one line')
  const session = one('session', flags.session)
  if (!session) die('a struggle needs --session: the id of the session it showed up in, as `rig sessions` lists it')
  const host = one('host', flags.host)
  if (!READERS[host]) die(`--host is the reader that read the session: ${Object.keys(READERS).join(', ')}`)
  const quote = redact(one('quote', flags.quote))
  if (quote.length > QUOTE_MAX) die(`--quote is a short quote — ${QUOTE_MAX} characters at most, and this is ${quote.length}`)
  const fix = one('fix', flags.fix) || 'none'
  if (!FIX_KINDS.includes(fix)) die(`--fix is one of ${FIX_KINDS.join(', ')}`)
  const row = [new Date().toISOString(), machineName(), host, session, kind, struggle, quote, fix]
  const label = kind === 'read' ? `read ${session}` : struggle.length > 60 ? `${struggle.slice(0, 59)}…` : struggle

  if (flags.period !== undefined) {
    if (flags.work !== undefined) die('--period and --work are two places a struggle goes — name one')
    const period = one('period', flags.period)
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) die(`--period is a month, such as 2026-09 — not "${period}"`)
    // Never the root in hand by default, and only a root that says it is one person's: the
    // sessions that belong to no work are the user's own, and a root a whole org reads is one
    // `--data` away. The root says so in its own committed `rig.json`, so every machine agrees.
    if (!current.requestedData) die('--period writes into your own data root, which --data names — never one others can read')
    if (config().personal !== true) die(`--period writes only into a data root that is yours alone, and ${current.requestedData} does not say it is — if no one else reads it, add "personal": true to its rig.json`)
    commitAs(`retro ${period}`, label)
    appendRow(rowsFile(path.join(dataRoot(), 'retro', period), `${machineName()}.tsv`, STRUGGLE_COLUMNS), row)
    return ok(`retro ${period}: ${kind === 'read' ? 'read' : 'struggle'} recorded for ${machineName()}`)
  }
  const work = openWork(config(), flags)
  commitAs(work.id, label)
  appendRow(rowsFile(recordDir(work.id), 'struggles.tsv', STRUGGLE_COLUMNS), row)
  ok(`${work.id}: ${kind === 'read' ? 'read' : 'struggle'} recorded`)
}

cmds.detach = ({ flags, positional }) => {
  const cfg = config()
  const work = openWork(cfg, flags)
  const id = work.id
  const name = positional[0] || die('usage: rig detach <repo>')
  const entry = work.repos.find(r => namesRepo(name, r))
  if (!entry) die(`${name} is not attached to ${id}`)
  // An attempt belongs to its repo, and a repo detached would leave it nobody's: asked of the
  // record, not the folders or the mirror, since the attempts may be on another machine.
  const attempts = openSets(work).flatMap(set => attemptTrees(cfg, work, set)).filter(a => a.repo === entry.repo)
  if (attempts.length) {
    const sets = [...new Set(attempts.map(a => a.set.branch))]
    die(`${entry.repo} carries open attempts (${attempts.map(a => a.branch).join(', ')}) — keep one or drop them first: ${sets.map(b => `\`rig attempt ${b}\``).join(', ')}`)
  }

  const { dirty } = trees(cfg).state({ dir: entry.path, base: entry.base })
  if (dirty && !flags.force) die(`${entry.repo} has uncommitted changes — commit, or pass --force`)
  sayLiveSessions(cfg, work, entry.path)

  // Out of the worktree before it goes, for the reason `close` gives.
  if (standingIn(entry.path)) chdir(toolRoot())
  const failed = trees(cfg).remove({ org: entry.org, repo: entry.repo, dir: entry.path, force: !!flags.force })
  if (failed) die(failed)

  work.repos = work.repos.filter(r => r !== entry)
  commitAs(id, entry.repo)
  saveWork(cfg, work)
  ok(`detached ${entry.repo}`)
}

// What GitHub says about this branch in this repo: its newest PR, and the base that PR
// lands on. One lookup answers both — `baseRefName` rides along with the PR state — and
// the live base wins, because `entry.base` is only where the branch was cut from at
// `rig attach` and goes stale the moment the PR is repointed at another PR's branch.
//
// The lookup only needs org/repo/branch, so it runs even with the worktree missing — a repo
// whose folder is gone can still have an open PR. One repo GitHub cannot answer for must not
// take the whole listing down; the caller shows the state as unknown, and `close` treats
// unknown as a blocker. A refused lookup leaves the recorded base in place and keeps
// `prError` beside it, so no caller can pass the record off as the live answer.
function prAndBase (cfg, entry, branch) {
  const s = { pr: null, base: entry.base, recordedBase: entry.base }
  s.prError = trackerFailure(() => { s.pr = hostFor(entry.org, cfg).prForBranch(entry.org, entry.repo, branch) })
  if (s.pr?.base) s.base = s.pr.base
  return s
}

// Is the branch landing somewhere other than where it was cut from? The stacked-PR case.
const baseMoved = s => !s.prError && !!s.base && s.base !== s.recordedBase

// One rendering of a base, for every surface that shows one. The record alone when the
// live base agrees with it, or when there is no PR to disagree; both, `recorded → live`,
// when they differ, because a bare `feat/other-work` hides that the record still says
// `main`; and on a lookup GitHub refused, the record named as the record — a base rig
// could not confirm must never read as one it did (the `prUnknown` rule, applied to the
// base).
const baseLabel = s => s.prError ? `${s.recordedBase} (recorded — GitHub would not say)`
  : baseMoved(s) ? `${s.recordedBase} → ${s.base}`
  : s.recordedBase

function repoState (cfg, entry, branch) {
  const s = { repo: entry.repo, ...prAndBase(cfg, entry, branch) }
  return Object.assign(s, trees(cfg).state({ dir: entry.path, base: s.base, recordedBase: entry.base, branch }))
}

// The one ordering rule for works: least recently touched first, so the last line of
// `rig list` is the work in hand. Every timestamp is already in the record — nothing is
// stored for this, and neither git nor GitHub is asked to sort.
const activityAt = work => [work.createdAt, work.closedAt, ...(work.reopened || []).map(r => r.at), ...(work.repos || []).map(r => r.attachedAt)]
  .filter(Boolean).sort().pop() || ''

function relativeAge (iso) {
  if (!iso) return 'undated'
  const mins = Math.floor((Date.now() - new Date(iso)) / 60000)
  if (!Number.isFinite(mins)) return 'undated'
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins}m ago`
  if (mins < 2880) return `${Math.floor(mins / 60)}h ago`
  return `${Math.floor(mins / 1440)}d ago`
}

// When the work started, when it was first looked at, and when it was approved — one GitHub
// call for all three, because a second call per repo is what makes a listing unusable.
// The first commit comes from the PR rather than the branch, which GitHub deletes on merge;
// with no PR the branch is still the answer, and the worktree is where it is read from.
// `error` carries a refused lookup: a consumer measuring cycle time has to tell "GitHub would
// not say" from "there is none", and a null that means both is how a work silently leaves
// the numerator.
function prTiming (cfg, entry, pr) {
  // The PR's own base when it has one: a stacked branch measured from `main` dates itself
  // to the first commit of the PR underneath it, which is not when this work started.
  const fromBranch = () => branchFirstCommitAt(entry, pr?.base)
  if (!pr) return { firstCommitAt: fromBranch() }
  let times = null
  // A PR gh could not read throws, and one gh answered with nothing is null; neither is a PR
  // nobody reviewed. Left as a plain null, that work leaves the review figures without a trace.
  const error = trackerFailure(() => { times = hostFor(entry.org, cfg).prTimeline(entry.org, entry.repo, pr.number) }) ||
    (times ? undefined : `GitHub would not answer for ${entry.org}/${entry.repo}#${pr.number}`)
  if (!times) return { firstCommitAt: fromBranch(), error }
  return { ...times, firstCommitAt: times.firstCommitAt || fromBranch(), error }
}

// The stored shape (AGENTS.md rule 3's narrow exception, DESIGN.md decision 60): a merged
// PR's terminal facts, and nothing else — never `state`, dirty, or ahead/behind, which keep
// moving after the record is written. `close` and `backfill` both reach a merged pr this way,
// so there is exactly one place that decides what "terminal" means. An error here is the
// caller's cue to store nothing (no negative caching): a rate limit is transient, and a record
// saying "unknown forever" is worse than asking again next time.
// The merged pull request on one branch of a work, as `rig close` and `rig backfill` store it:
// `{ pr, base }` once it merged and its facts were read, `{}` while it has not merged, and
// `{ error }` when GitHub or git would not say.
function mergedPrRecord (cfg, entry, branch) {
  let pr = null
  const prError = trackerFailure(() => { pr = hostFor(entry.org, cfg).prForBranch(entry.org, entry.repo, branch) })
  if (prError) return { error: prError }
  if (!pr || pr.state !== 'merged') return {}
  const { record, error } = terminalPr(cfg, entry, pr)
  return error ? { error } : { pr: record, base: pr.base || null }
}

function terminalPr (cfg, entry, pr) {
  // The one place that decides what terminal means, rather than each caller deciding again.
  if (!pr || pr.state !== 'merged') return { error: `${entry.repo}: PR is ${pr ? pr.state : 'absent'}, not merged` }
  const timing = prTiming(cfg, entry, pr)
  if (timing.error) return { error: timing.error }
  // Without the first commit there is no start line, and a record is what stops rig asking
  // again — so an incomplete one would cache the missing half of every cycle time forever.
  if (!timing.firstCommitAt) return { error: `${entry.repo}#${pr.number}: no first commit found, so there is nothing to measure from` }
  return {
    record: {
      number: pr.number,
      url: pr.url,
      openedAt: pr.openedAt,
      firstCommitAt: timing.firstCommitAt,
      firstReviewAt: timing.firstReviewAt ?? null,
      approvedAt: timing.approvedAt ?? null,
      mergedAt: pr.mergedAt,
    },
  }
}

// The first commit this branch adds over its base, or null when the worktree is gone or git
// cannot resolve the range. Never the base's own history — which is why `base` is the live
// base when one is known: over `main`, a branch stacked on another PR claims that PR's
// commits as its own. The recorded base is the fallback, for a live base naming a branch
// this checkout has never fetched.
function branchFirstCommitAt (entry, base) {
  if (!exists(entry.path)) return null
  for (const b of new Set([base, entry.base].filter(Boolean))) {
    const log = git(entry.path, 'log', '--reverse', '--format=%aI', `refs/remotes/origin/${b}..HEAD`)
    if (log.code === 0) return log.out.split('\n')[0].trim() || null
  }
  return null
}

// The JSON listing: records as they are, plus the live fields a consumer cannot derive
// for itself. `closedAt` is when `rig close` ran, not when anything merged — `pr.mergedAt`
// is the end of the work and `firstCommitAt` the start. Under --quick every live field is
// absent rather than null, so a consumer can tell "not looked up" from "no PR".
//
// The fields are listed rather than spread, deliberately: `repos[].path` is derived from
// this machine's work root (decision 37) and must not escape into a consumer's data.
const workJson = (cfg, work, live) => ({
  id: work.id,
  title: work.title || '',
  tickets: work.tickets || [],
  ticketsDeclined: !!work.ticketsDeclined,
  type: work.type || '',
  branch: work.branch,
  stages: (work.stages || []).map(st => ({ branch: st.branch, delivers: st.delivers || '', withdrawn: withdrawalOf(st) })),
  createdAt: work.createdAt || null,
  designedAt: work.designedAt || null,
  adversarial: typeof work.adversarial === 'boolean' ? work.adversarial : null,
  reviewedAt: work.reviewedAt || null,
  learnedAt: work.learnedAt || null,
  documentedAt: work.documentedAt || null,
  outcome: work.outcome ? { text: work.outcome.text, at: work.outcome.at } : null,
  stops: work.stops || null,
  agentDecided: work.agentDecided || [],
  abandonedAt: work.abandonedAt || null,
  closedAt: work.closedAt || null,
  reopened: work.reopened || [],
  chats: (work.chats || []).map(c => ({ link: c.link, at: c.at })),
  chat: currentChat(work)?.link ?? null,
  activityAt: activityAt(work) || null,
  repos: (work.repos || []).map(r => repoEntryJson(cfg, r, work.branch, live)),
})

function repoEntryJson (cfg, entry, branch, live) {
  const out = {
    repo: entry.repo,
    org: entry.org,
    base: entry.base,
    role: entry.role || '',
    attachedAt: entry.attachedAt || null,
  }
  // A stored `pr` is a merged PR's terminal facts (`rig backfill`, `rig close`) — recorded
  // once and never re-asked, so this reads it back with no GitHub call at all, live or
  // `--quick` alike. `recorded: true` says where it came from, so a consumer never mistakes
  // it for a lookup that just happened.
  // `state` is not stored — it is the thing that kept moving — but a record only ever exists
  // for a merged PR, so the reader knows it without asking. Put back here, the payload is the
  // same shape either way and no consumer has to learn that a recorded PR is a special case.
  // Listed rather than spread, for the same reason the record above is.
  // Every branch of this work this repo carries, with the base each lands on and the merged
  // PR each recorded — the stack, as a consumer sees it. Listed rather than spread for the
  // same reason the rest of this function is.
  out.branches = (entry.branches || []).map(br => ({
    branch: br.branch,
    base: br.base,
    ...(br.pr ? { pr: { ...br.pr, state: 'merged', recorded: true } } : {}),
    ...(br.verified ? { verified: { branch: br.verified.branch, head: br.verified.head, base: br.verified.base, patchId: br.verified.patchId, at: br.verified.at } } : {}),
    ...(br.page ? { page: { url: br.page.url, head: br.page.head, number: br.page.number, at: br.page.at } } : {}),
    ...(br.adoptedAt ? { adoptedAt: br.adoptedAt } : {}),
  }))
  const stored = (entry.branches || []).find(br => br.branch === branch)?.pr
  if (stored) {
    out.pr = {
      number: stored.number,
      state: 'merged',
      url: stored.url,
      openedAt: stored.openedAt,
      firstReviewAt: stored.firstReviewAt ?? null,
      approvedAt: stored.approvedAt ?? null,
      mergedAt: stored.mergedAt,
      recorded: true,
    }
    out.firstCommitAt = stored.firstCommitAt
    // Local git state costs no GitHub call either, so a live listing still gets it — a
    // record does not mean the worktree stopped being worth reporting on.
    if (live) Object.assign(out, trees(cfg).state({ dir: entry.path, base: entry.base }))
    return out
  }
  if (!live) return out
  const s = repoState(cfg, entry, branch)
  Object.assign(out, { missing: s.missing, dirty: s.dirty, ahead: s.ahead, behind: s.behind, unpushed: s.unpushed })
  // A repo GitHub could not answer for says so, rather than reading as a repo with no PR.
  if (s.prError) out.prUnknown = s.prError
  else if (s.pr) {
    // Its title and body are for `rig pr --refresh` to compare, its labels for `rig pr` to read a
    // bump from, and its size for the reading page, not for a listing.
    const { title: _title, body: _body, labels: _labels, additions: _additions, deletions: _deletions, changedFiles: _changedFiles, ...pr } = s.pr
    out.pr = pr
  } else out.pr = null
  const timing = prTiming(cfg, entry, s.pr)
  out.firstCommitAt = timing.firstCommitAt ?? null
  // One refusal, two things left unknown: where the work started, and whether it was ever
  // reviewed. Both are named, because a consumer counting either would otherwise count a
  // refused lookup as a fact.
  if (timing.error) {
    if (!out.firstCommitAt) out.firstCommitAtUnknown = timing.error
    if (out.pr) out.prTimelineUnknown = timing.error
  }
  // When it was first looked at and when it was approved belong to the PR, and are what
  // separates the time a work spent with its author from the time it spent waiting.
  if (out.pr) Object.assign(out.pr, {
    firstReviewAt: timing.firstReviewAt ?? null,
    approvedAt: timing.approvedAt ?? null,
  })
  return out
}

// Every work, least recently touched first, and any record that would not read (`readRecords`).
// ISO-8601 exists so that byte order is chronological order; decorate once rather than
// recomputing the key inside the comparator.
const worksByActivity = cfg => {
  const { works, unreadable } = readRecords(dataRoot(), id => loadWork(cfg, id))
  return {
    works: works.map(work => [activityAt(work), work])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, work]) => work),
    unreadable,
  }
}

// The release this checkout stands on, or null when nothing here was ever tagged. One spawn,
// inside a command somebody ran on purpose — never in `toolState`, which every command's
// epilogue already pays four spawns for (ADR 0003). `head` is not passed: without a tag there
// is no release to name, and a sha in a field called `release` would be a different claim.
//
// Guarded like every other ambient git call in this file (`repoAtCwd`, `doctorSnapshot`):
// `exec` dies when the command is not there, and `rig list --json` on a machine with no git
// has a full answer to give about the records — which release wrote it is the one field that
// needs git, and a missing field is the right way to say so.
const releaseHere = () => (onPath('git')
  ? releaseMark({ describe: git(toolRoot(), 'describe', '--tags', '--long', '--match', 'v[0-9]*').out })
  : null)

// The one machine-readable surface (decision 55). `rig list --json` prints it; `rig dash`
// renders it; neither reads the records a second way.
//
// Two facts about the installation, and they are different kinds of thing: `recordFormat` is
// derived and free and gates writes, `release` costs a spawn and names what was published.
// There used to be a `rig` beside them holding `MAJOR.minor.patch`, which was the format said a
// second time in a semver's clothing (ADR 0004).
const listPayload = (cfg, live) => {
  const { works, unreadable } = worksByActivity(cfg)
  sayUnreadable(unreadable, aside)
  return {
    recordFormat: MAJOR,
    release: releaseHere(),
    generatedAt: new Date().toISOString(),
    live,
    works: works.map(w => workJson(cfg, w, live)),
  }
}

// The same payload, for a consumer inside this process rather than downstream of a pipe — a
// test asserting the shape of the published surface should not have to parse a subprocess's
// stdout to see it.
//
// It takes no config, deliberately. `listPayload` finds the *records* through this
// installation's own data root (`where()`) whatever config it is handed, so a published
// signature that accepted one would promise a choice it does not make; giving one data root
// per call is hugoforte/rig#77's, and it is a change to how the records are located, not to
// how they are published. Handing a config out would publish the machine half besides — the
// work root, the mirrors, the identities and the secrets — which is exactly what the payload
// withholds from a consumer field by field (decision 37).
const listing = live => listPayload(config(), live)

cmds.list = ({ flags }) => {
  sayCurrentRoot()
  const cfg = config()
  const live = !flags.quick

  if (flags.json) return say(JSON.stringify(listPayload(cfg, live), null, 2))

  const { works, unreadable } = worksByActivity(cfg)
  if (!works.length && !unreadable.length) return say('no works yet — `rig new <id> --title "..."`')
  for (const work of works) {
    const id = work.id
    const wd = workDir(cfg, id)
    const open = exists(wd)
    const head = `${C.bold(id)} ${C.dim(work.branch)}`
    const stopped = work.closedAt || work.abandonedAt
    // One verdict, rendered — never a second rule for what the badges add up to. Under
    // `--quick` nothing was looked up, so the facts are empty and only a recorded PR
    // (decision 60) has anything to say; the closing line stays behind `live` for that
    // reason, because "no blockers" from an empty lookup is not an answer.
    //
    // Gathered before the phase line rather than after it: a work that stopped is settled by
    // its gate and costs no lookup, and for every other work this is the lookup that lets the
    // line say `Reviewing` instead of guessing from the record.
    const states = stopped ? [] : work.repos.map(r => live
      ? repoState(cfg, r, work.branch)
      : { repo: r.repo, dirty: 0, ahead: 0, behind: 0, pr: null, missing: !exists(r.path) })
    const verdict = workState(work, states)
    say(head)
    say(`  ${C.dim(`${phaseLabel(phaseOf(work, stopped ? null : verdict.repos))} · ${relativeAge(activityAt(work))}`)}`)
    if (work.title) say(`  ${work.title}`)
    if (work.tickets?.length) say(`  ${C.dim(work.tickets.join(', '))}`)
    if (stopped) {
      say(`  ${C.dim(`${work.repos.length} repo(s) · context kept at ${contextFile(id)}`)}`)
      say('')
      continue
    }
    if (!open) warn('  work folder is missing but the work is not closed')
    verdict.repos.forEach((v, i) => {
      const bits = []
      if (v.missing) bits.push(C.red('missing'))
      if (v.dirty) bits.push(C.yellow(`${v.dirty} dirty`))
      if (v.ahead) bits.push(`${v.ahead} ahead`)
      if (v.behind) bits.push(C.dim(`${v.behind} behind`))
      if (v.distanceUnknown) bits.push(C.dim('commits unknown'))
      if (v.prUnknown) bits.push(C.yellow('PR state unknown'))
      else if (v.pr) bits.push(v.merged ? C.green(`PR #${v.pr.number} merged`) : `PR #${v.pr.number} ${v.pr.state}`)
      // Only when the PR landed somewhere other than the record: a listing of every work
      // cannot afford `base main` on every line, and `PR state unknown` above already
      // says when the base was not confirmed either.
      if (baseMoved(states[i])) bits.push(C.yellow(`base ${baseLabel(states[i])}`))
      say(`  ${v.repo.padEnd(34)} ${bits.join(' · ') || C.dim('clean')}`)
    })
    // `close` asks the stack whether a slice is still up for review; `list` does not, because
    // reading it is a git pass and a GitHub call per stage per work, which is not what a
    // listing is (decision 77). So on a work that has stages the verdict says what it
    // measured and no more — the same rule `--quick` and `prUnknown` already follow. The
    // record alone answers this, so a work with no stages costs nothing and reads unchanged.
    // Nor does it look for a session still at work in a worktree, which `close` names: one
    // transcript scan per work is not what a listing is either. Said only where this machine
    // could have looked, since without transcript patterns `close` cannot either.
    const notChecked = [work.stages.length && 'stages', looksForSessions(cfg) && 'sessions'].filter(Boolean)
    const unchecked = notChecked.length ? ` (${notChecked.join(' and ')} not checked)` : ''
    if (live && verdict.done) {
      // The qualifier is dim outside the green: its job is to take the edge off the verdict,
      // and the colour the verdict is printed in is half of that edge.
      say(`  ${C.green('→ all PRs merged, nothing uncommitted — safe to `rig close`')}${unchecked ? C.dim(unchecked) : ''}`)
    } else if (live && verdict.safeToClose && verdict.repos.length) {
      // The disagreement #2 was filed for: `list` used to stay silent here while `close`
      // would have closed the work without a murmur. Said plainly instead, and not as a
      // recommendation — nothing landed, so this is not finished work.
      say(`  ${C.dim(`→ nothing outstanding, but nothing merged either — \`rig close\` would not refuse${unchecked}`)}`)
    }
    say('')
  }
  sayUnreadable(unreadable)
}

// `--since 14d` or `--since 2026-09-01`. A window nobody can parse is worth dying over: a
// dashboard that quietly showed everything when you asked for a fortnight would be read as
// a fortnight.
function sinceFlag (value) {
  if (!value || value === true) return null
  const days = /^(\d+)d$/.exec(String(value))
  if (days) return new Date(Date.now() - Number(days[1]) * 86400000).toISOString()
  // A full date, and only a full date. `new Date` reads "7" as the year 2001 and "2026-9" as
  // September, so trusting it turns `--since 7` — the obvious slip for `7d` — into a window
  // that shows everything to someone who asked for a week.
  const at = /^\d{4}-\d{2}-\d{2}([T ]|$)/.test(String(value)) ? new Date(value) : new Date(NaN)
  if (Number.isNaN(+at)) die(`--since wants a number of days like 14d, or a date like 2026-09-01 — not "${value}"`)
  return at.toISOString()
}

const OPENERS = { win32: ['cmd', ['/c', 'start', '']], darwin: ['open', []] }

cmds.dash = ({ flags }) => {
  sayCurrentRoot()
  const from = typeof flags.from === 'string' ? flags.from : null
  const opts = { org: typeof flags.org === 'string' ? flags.org : null, since: sinceFlag(flags.since) }
  // `--from` renders a payload captured earlier (`rig list --json > x.json`). The live path
  // is one GitHub round trip per repo whose PR is not yet recorded; iterating on the page must
  // not cost that every time. A capture interrupted halfway is a likely input, and deserves
  // its filename back rather than a JSON parser's stack trace.
  //
  // `--quick` means the same here as it does for `list`: look nothing up. Since the terminal
  // facts are recorded (decision 60) that still renders every closed work in full, with no
  // GitHub call — which is the form to use in front of other people, and the one that works
  // with no network.
  let payload
  if (!from) payload = listPayload(config(), !flags.quick)
  else if (!exists(from)) die(`no such payload file: ${from}`)
  else try { payload = fromCapture(readJson(from)) } catch (e) { die(`${from} is not a rig payload: ${e.message}`) }

  // A directory of rig's own under the temp root, so the filename can stay stable — a
  // browser tab reloads onto the new page — without writing to a name anyone else could have
  // got there first. Never the data root: this is a rendering of a moment, not knowledge.
  const dir = path.join(os.tmpdir(), 'rig-dash')
  fs.mkdirSync(dir, { recursive: true })
  const out = path.join(dir, 'dash.html')
  writeText(out, renderDash(payload, opts))
  ok(`dashboard at ${out}`)
  if (flags['no-open']) return

  const [cmd, args] = OPENERS[process.platform] || ['xdg-open', []]
  // Opening it is a convenience; the path above is the deliverable. A machine with no opener
  // on PATH must not turn a rendered page into a failed command.
  const r = onPath(cmd) ? exec(cmd, [...args, out]) : { code: 1, err: `${cmd} is not on PATH` }
  if (r.code !== 0) warn(`could not open a browser (${(r.err || '').trim() || cmd}) — open the file above`)
}

// Where this machine keeps its agent sessions, and why that cannot be read when it cannot: a
// misshapen value is a mistake to name, never the same as having none. Named, not died on, except
// where the sessions are the whole answer (`rig status --transcripts`): a listing or a close must
// not stop on a machine setting it only reads in passing. `rig doctor` names it too. The
// `transcripts` patterns `sessions` replaced placed a session by the folder its file was kept in,
// which found one work's in ninety (hugoforte/rig#322), so they are named with what to write.
// The file is named only in a problem: `rig doctor` asks before any root is in hand, and naming
// the file needs one.
function sessionConfig (cfg) {
  if (cfg.transcripts !== undefined && cfg.sessions === undefined) {
    return { sources: [], problem: `\`transcripts\` in ${localConfigFile()} gave way to \`sessions\` — write "sessions": ${SESSIONS_EXAMPLE}, a reader for each host` }
  }
  if (cfg.sessions === undefined || cfg.sessions === null) return { sources: [] }
  const problem = sourcesProblem(cfg.sessions, localConfigFile())
  return problem ? { sources: [], problem } : { sources: cfg.sessions }
}

// Whether this machine could look for a session at all.
const looksForSessions = cfg => sessionConfig(cfg).sources.length > 0

const workBranches = work => [work.branch, ...work.stages.map(s => s.branch)].filter(Boolean)

// Every session on the machine last written since `since`, each read once, for a work's to be
// picked out of (decision 210). Every one is read to place it, and only the work's are given back.
function machineSessions (cfg, since) {
  const home = env().USERPROFILE || env().HOME || os.homedir()
  return readSessions({ sources: sessionConfig(cfg).sources, home, since })
}

// The work as the finder places a session in it: its folder, its branches and its repos' names.
const placing = (cfg, work) => ({ folder: workDir(cfg, work.id), branches: workBranches(work), repos: work.repos.map(r => r.repo) })

// How long a session counts as still at work after it last wrote. A constant, not a setting,
// until someone needs it to vary.
const LIVE_SESSION_HOURS = 2

// The sessions at work lately in the work, or in the one worktree `folder` names, named before
// `close`, `detach` or `tidy` takes a worktree from under them, and never refused on (decision
// 66): a clean worktree a session is about to write into looks exactly like an abandoned one, and
// only the session can say which. Said at the teardown, since rig speaks unasked nowhere earlier.
// The session running this command is left out where the machine names the variable that carries
// its id (`transcriptSession`): a host names a session, its file or its folder by it.
function sayLiveSessions (cfg, work, folder = null) {
  const self = typeof cfg.transcriptSession === 'string' ? env()[cfg.transcriptSession] : null
  const since = new Date(Date.now() - LIVE_SESSION_HOURS * 3600 * 1000).toISOString()
  const ours = s => self && (s.session === self || s.path.split(/[\\/]/).some(part => part === self || path.parse(part).name === self))
  const { problem } = sessionConfig(cfg)
  if (problem) return warn(`${problem} — sessions not checked`)
  // Each worktree first, so a session is named by the repo it is at work in; what is left is the
  // work's by its folder or its branches.
  const folders = folder ? [folder] : [...work.repos.map(r => r.path), workDir(cfg, work.id)]
  // Read once, and placed in each folder from what was read.
  const recent = machineSessions(cfg, since)
  const named = new Set()
  for (const dir of folders) {
    const where = work.repos.find(r => r.path === dir)?.repo || 'the work folder'
    for (const s of sessionsFor(recent, dir === workDir(cfg, work.id) ? placing(cfg, work) : { folder: dir })) {
      if (named.has(s.path) || ours(s)) continue
      named.add(s.path)
      warn(`${where}: a session wrote ${path.basename(s.path)} ${relativeAge(s.modifiedAt)} — it may still be working there`)
    }
  }
  if (named.size && !self) say(C.dim(`  one of them may be this session — \`transcriptSession\` in ${localConfigFile()} names the variable carrying its id`))
}

// The work's own sessions, one path a line on stdout and nothing else there, for the lesson review
// to read. What is said about them goes to stderr beside it. One last written before the work
// began is not read, since it cannot be about it.
function sayTranscripts (cfg, work) {
  const { problem, sources } = sessionConfig(cfg)
  if (problem) die(problem)
  if (!sources.length) aside(C.dim(`· no session locations on this machine — \`sessions\` in ${localConfigFile()}, such as ${SESSIONS_EXAMPLE}`))
  for (const s of sessionsFor(machineSessions(cfg, work.createdAt || null), placing(cfg, work))) say(s.path)
}

// `--until 2026-10-01`: a full date, the first moment not in the period. Read as `--since` is,
// for the reason it gives.
function untilFlag (value) {
  if (!value || value === true) return null
  const at = /^\d{4}-\d{2}-\d{2}([T ]|$)/.test(String(value)) ? new Date(value) : new Date(NaN)
  if (Number.isNaN(+at)) die(`--until wants a date like 2026-10-01 — not "${value}"`)
  return at.toISOString()
}

// Every work in every data root this machine knows, with its branches, so a session can be
// placed in whichever work it belongs to. A record that cannot be read is skipped and said.
function everyWork (loc, cfg) {
  const works = new Map()
  const unreadable = []
  for (const { loc: rootLoc } of doctorRootLocations(loc)) {
    if (!exists(rootLoc.dataRoot)) continue
    for (const id of listWorkIds(rootLoc.dataRoot)) {
      if (works.has(id)) continue
      try {
        const work = loadWork(cfg, id, rootLoc.dataRoot)
        works.set(id, { id, branches: workBranches(work), repos: work.repos.map(r => r.repo) })
      } catch (e) {
        if (!(e instanceof RigError)) throw e
        unreadable.push(`${id} (${(e.cause ?? e).message})`)
      }
    }
  }
  sayUnreadable(unreadable)
  return [...works.values()]
}

// Every agent session on this machine in a period, for a periodic retro (decision 211), one a
// line: when it started, its reader, its id, whether it is a subagent's, the works it belongs to
// and its path. `--extract <path>` prints one session as a redacted extract instead. The listing
// is the one reading of sessions not narrowed to a work: the retro is the user's own, of their
// own machine, printed to them and stored nowhere.
cmds.sessions = ({ flags }) => {
  const { loc } = selection()
  const cfg = load(loc)
  const { problem, sources } = sessionConfig(cfg)
  if (problem) die(problem)
  if (!sources.length) {
    aside(C.dim(`· no session locations on this machine — \`sessions\` in ${localConfigFile()}, such as ${SESSIONS_EXAMPLE}`))
    return
  }
  const home = env().USERPROFILE || env().HOME || os.homedir()
  if (flags.extract !== undefined) {
    if (flags.extract === true) die('--extract wants the path of a session, as `rig sessions` lists it')
    const wanted = path.resolve(flags.extract).toLowerCase()
    const file = sessionFiles({ sources, home }).find(f => path.resolve(f.path).toLowerCase() === wanted)
    if (!file) die(`${flags.extract} is not one of this machine's sessions — \`rig sessions\` lists them`)
    const text = readText(file.path)
    const reader = READERS[file.reader]
    say(extractOf({ meta: reader.meta(text), events: reader.events(text), reader: file.reader }).trimEnd())
    return
  }
  const since = sinceFlag(flags.since) ?? new Date(Date.now() - 30 * 86400000).toISOString()
  const until = untilFlag(flags.until)
  if (until && until <= since) die('--until comes after --since')
  if (!flags.since) aside(C.dim('· the last 30 days — --since and --until choose another period'))
  const found = sessionsBetween({ sources, home, since, until, workRoot: cfg.workRoot, works: everyWork(loc, cfg) })
  for (const s of found) say([s.startedAt, s.reader, s.session ?? '?', s.subagent ? 'subagent' : 'main', s.works.join(',') || '-', s.path].join('\t'))
  aside(C.dim(`· ${found.length} session(s), ${found.filter(s => !s.works.length).length} of them in no work`))
}

// The gate lines `rig status` marks as the agent's: `designed` is the design stop.
const STOP_OF_GATE = { designed: 'design' }
const agentDecided = (work, gate) => (work.agentDecided || []).includes(STOP_OF_GATE[gate])
const stopsLabel = stops => {
  const skipped = STOPPABLE.filter(n => !stops.includes(n))
  const waits = stops.join(' and ') || 'none'
  return skipped.length ? `${waits} — the agent decides ${skipped.map(n => STOP_WORDS[n]).join(' and ')}` : waits
}

cmds.status = ({ flags }) => {
  const cfg = config()
  const work = openWork(cfg, flags)
  if (typeof flags.transcripts === 'string') die('--transcripts takes no value')
  if (flags.transcripts) return sayTranscripts(cfg, work)
  const id = work.id
  // The same verdict `list` and `close` read, printed as facts rather than acted on: a
  // distance git could not measure says so, instead of a confident `0 ahead · 0 behind`,
  // and a PR read back from the record (decision 60) reads as the merged PR it is.
  // The states are kept rather than passed straight in: the verdict is about whether the
  // work is finished (`bin/workstate.mjs`), and a base is never a blocker, so where the
  // branch lands is read off the state beside it.
  const states = work.repos.map(r => repoState(cfg, r, work.branch))
  const verdict = workState(work, states)
  say(`${C.bold(work.id)} — ${work.title || ''}`)
  say(`branch ${work.branch}`)
  // Gathered above rather than below, because this is the one command that looks the PRs up
  // anyway: `rig status` is where `reviewing` and `landing` can be said out loud.
  say(`phase ${phaseLabel(phaseOf(work, verdict.repos))}`)
  for (const { gate, at } of gatesOf(work)) say(`  ${gate} ${at.slice(0, 10)}${agentDecided(work, gate) ? ' (agent decided)' : ''}`)
  if (work.agentDecided?.includes('repos')) say('  repos chosen (agent decided)')
  // Not a gate: the record of a close undone, said with what the close had been.
  for (const r of work.reopened || []) say(`  reopened ${String(r.at).slice(0, 10)} (${r.abandonedAt ? 'abandoned' : 'closed'} ${String(r.closedAt).slice(0, 10)})`)
  // Said whether or not the work chose, since absent is both and silence would say neither.
  say(`stops ${stopsLabel(work.stops ?? STOPPABLE)}`)
  if (work.outcome) say(`outcome ${work.outcome.text} ${C.dim(`(${work.outcome.at.slice(0, 10)})`)}`)
  // Named, not enumerated: `rig stage` is where the stack is read, and a status that
  // reprinted it would be two places to keep saying the same thing.
  if (work.stages.length) say(`stages ${work.stages.length} — \`rig stage\` for the stack`)
  // Named the same way: `rig attempt` is where they are compared.
  for (const set of openSets(work)) {
    const here = attemptFoldersHere(cfg, { ...work, attempts: [set] }).map(a => a.folder)
    say(`attempts ${set.branch} — ${set.count} open, ${here.length ? `${here.join(', ')} here` : 'none on this machine'}; \`rig attempt ${set.branch}\``)
  }
  say(`tickets ${ticketsLabel(work)}`)
  const chat = currentChat(work)
  // The earlier chats are the others, so the current one come back is not counted among them.
  const earlier = chat ? distinctChats(work.chats.filter(c => c.link !== chat.link)) : 0
  if (chat) say(`chat ${chat.link}${earlier ? ` ${C.dim(`(${earlier} earlier)`)}` : ''}`)
  say(`context ${contextFile(id)}`)
  // Named for the lesson review, which asks for a doc only where there is none and writes it
  // where this says, and which may run after the work folder that inlines them is gone.
  for (const org of orgsOf(work)) {
    const doc = readOrgDoc(org)
    say(`org ${org} ${doc ? doc.file : C.dim(`no org doc — ${orgDocFile(org)}`)}`)
  }
  // The handoff is read by the next session, which may be on another machine, so it is named
  // where every machine can reach it: on the data root's remote, which `rig save` pushed it to
  // (hugoforte/rig#171). This machine's path only when there is no remote, and said as such.
  const handoff = path.join(recordDir(id), 'handoff.md')
  if (exists(handoff)) say(`handoff ${recordUrl(id, 'handoff.md') || `${handoff} ${C.dim('(this machine only — the data root has no remote)')}`}`)
  // The QA evidence — what was walked on a deployed environment and what was seen — named the
  // same way, since the user-docs edit and the digest read it after the work has moved on.
  const qa = path.join(recordDir(id), 'qa.md')
  if (exists(qa)) say(`qa ${recordUrl(id, 'qa.md') || `${qa} ${C.dim('(this machine only — the data root has no remote)')}`}`)
  // And the notes, which the lesson review and a pickup read as part of the story.
  const notes = path.join(recordDir(id), 'notes.tsv')
  if (exists(notes)) say(`notes ${recordUrl(id, 'notes.tsv') || `${notes} ${C.dim('(this machine only — the data root has no remote)')}`}`)
  const struggles = path.join(recordDir(id), 'struggles.tsv')
  if (exists(struggles)) say(`struggles ${recordUrl(id, 'struggles.tsv') || `${struggles} ${C.dim('(this machine only — the data root has no remote)')}`}`)
  say('')
  const checked = checkedRepos(work)
  work.repos.forEach((r, i) => {
    const v = verdict.repos[i]
    say(`${C.bold(r.repo)} ${C.dim(`(${r.org}, base ${baseLabel(states[i])})`)}`)
    say(`  path    ${r.path}${v.missing ? C.red('  MISSING') : ''}`)
    if (!v.missing) {
      say(`  changes ${v.dirty || 'none'}`)
      say(`  commits ${v.distanceUnknown ? `unknown (${v.distanceUnknown})` : `${v.ahead} ahead · ${v.behind} behind`}`)
    }
    // Only for a repo the catalogue says how to verify: one with no `check` has nothing a run
    // could prove, and `rig check` names where to write one. Said of a missing worktree too, since
    // a pass recorded on another machine is what a pickup reads.
    if (checked.includes(r)) say(`  checks  ${verificationLabel(r.repo, verificationOf(cfg, r, work))}`)
    if (!v.missing) for (const t of pushTriggersIn(r.path, branchesInPlay(work))) say(`  pushes  ${C.yellow(`${t.branch}: ${t.label}`)}`)
    say(`  pr      ${v.pr ? `#${v.pr.number} ${v.pr.state} ${v.pr.url}${v.pr.recorded ? C.dim(' (recorded)') : ''}` : v.prUnknown ? `unknown — ${v.prUnknown}` : 'none'}`)
    const page = workBranch(r, work)?.page
    if (page && page.number === v.pr?.number) say(`  page    at ${page.head.slice(0, 7)} ${page.url}`)
    say('')
  })
  // The contradictions that need a lookup fire here, because this is the command that has
  // already paid for one. `doctor` asks the records alone and runs over every work, so a PR
  // call per repo per work would make it too slow to be the command you reach for when
  // something is already broken.
  for (const message of contradictions(work, verdict.repos)) {
    warn(`${message} — this should not be possible; please file an issue at ${ISSUES_URL}`)
  }
}

// The shell a catalogue command runs in: POSIX `sh` on every machine, because one entry is read
// on all of them (decision 218). Off Windows that is what `shell: true` already starts. On
// Windows `shell: true` is cmd, so rig names a `sh` instead, which Node starts as `sh -c`: the
// one a spawn finds on PATH, as in Git Bash, else the one in the Git for Windows that rig's own
// git belongs to, as from PowerShell, where Git's installer puts only `cmd\` on PATH. Git is
// asked where it is rather than PATH searched for it, because PATH is not always readable the
// way a spawn reads it (`programPath`): one `%NVM_HOME%` an installer left unexpanded ends that
// search. Only a program called `sh` is taken, so WSL's `System32\bash.exe`, which fails without
// a distro, is never one. Null when there is neither, which the caller refuses on rather than
// falling back to cmd.
//
// Git is asked with no cwd, as `onPath` asks, because where it lives does not depend on where a
// run stands, and a repo whose worktree is not on this machine has nowhere to stand. Asked once
// per PATH and exec path, which are all the answer depends on, rather than once per repo.
const gitExecPaths = new Map()
function catalogShell () {
  if (process.platform !== 'win32') return true
  if (onPath('sh')) return 'sh'
  const key = `${pickEnv('PATH')}\u0000${pickEnv('GIT_EXEC_PATH')}`
  if (!gitExecPaths.has(key)) {
    const r = spawnSync(gitProgram(), ['--exec-path'], { ...spawnDefaults(current.command), env: env() })
    gitExecPaths.set(key, !r.error && r.status === 0 ? r.stdout.trim() : '')
  }
  return gitForWindowsSh(gitExecPaths.get(key))
}

// Git for Windows' `bin\sh.exe`, from git's exec path, `<Git>\mingw64\libexec\git-core`. It is
// Git's launcher, as `cmd\git.exe` is: it puts Git's `usr\bin` on PATH for the shell it starts,
// so a script's `cat` and `sed` are there too. Any other layout — MSYS2's `/usr/lib/git-core`,
// say — is not Git for Windows, and three folders up from it is nowhere to trust a sh from.
function gitForWindowsSh (execPath) {
  const core = execPath && path.resolve(execPath)
  if (!core || path.basename(core).toLowerCase() !== 'git-core' ||
    path.basename(path.dirname(core)).toLowerCase() !== 'libexec') return null
  const sh = path.join(path.resolve(core, '..', '..', '..'), 'bin', 'sh.exe')
  return exists(sh) ? sh : null
}

// The catalogue's commands for one repo, in that repo's worktree. `label` is the
// frontmatter key they came from, so a failure names the thing that failed.
function runCatalogCommands (dir, commands, label) {
  const shell = catalogShell()
  if (!shell) {
    // A command that never started is no verdict, as below; the caller says what that does
    // to its exit code, as it does for a command that failed.
    warn(`${label} commands not run: they are POSIX sh, and there is no sh on PATH nor in the Git for Windows that git belongs to (its bin\\sh.exe) — install Git for Windows, or put a sh on PATH`)
    return null
  }
  for (const c of commands) {
    step(`${c}  ${C.dim(`(in ${path.basename(dir)})`)}`)
    // `inherit` and not a pipe, because a catalogue command is `npm install` or a test run
    // and watching it is the point — which is also why a run this is part of has to be the
    // process for its output to reach whoever asked. The environment is still the run's.
    // A command that never started, or was killed before it could exit, is no verdict, so the
    // answer is null rather than a failure: a check run must not clear a pass it never tested.
    // bin/relay.mjs stands between the command and rig's streams, so a reader that stops early
    // costs the output and not the verdict; it starts the command in the shell named here.
    const r = spawnSync(process.execPath, [path.join(MODULE_ROOT, 'bin', 'relay.mjs'), c, String(shell)], { cwd: dir, stdio: 'inherit', env: env() })
    if (r.error || r.status === null) { warn(`${label} command did not run: ${c}${r.error ? ` (${r.error.message})` : ''}`); return null }
    if (r.status !== 0) { warn(`${label} command failed: ${c}`); return false }
  }
  return true
}

cmds.setup = ({ flags, positional }) => {
  const cfg = config()
  const work = openWork(cfg, flags)
  const targets = positional.length
    ? work.repos.filter(r => positional.some(p => namesRepo(p, r)))
    : work.repos
  if (!targets.length) die('no matching attached repos')
  const catalog = loadCatalog()
  for (const r of targets) {
    const cat = catalogEntryFor(catalog, r)
    if (!cat?.setup?.length) { warn(`${r.repo}: no setup commands in the catalogue`); continue }
    runCatalogCommands(r.path, cat.setup, 'setup')
  }
}

// What verifies a repo — its test run, its lint, its build — printed rather than run,
// which is decision 31's rule for `setup` holding for the same reason: a check in a
// worktree nothing has set up yet fails for a reason that is not the code's, and a test
// suite nobody asked for is slow at exactly the wrong moment. `--run` opts in.
//
// A repo with an empty `check` is told where to write one: the moment you went looking is
// the moment that knowledge is cheap (AGENTS.md rule 4). The catalogue holds the command,
// never a verdict. What a run proved is the work's: a pass is recorded against the patch it
// ran at, a failure clears it and reaches the caller as the exit code (decision 199).
cmds.check = ({ flags, positional }) => {
  const cfg = config()
  const work = openWork(cfg, flags)
  // Repo selection reads like `setup`'s twice over on purpose: two are a coincidence, and
  // the third is when it earns a name of its own.
  const targets = positional.length
    ? work.repos.filter(r => positional.some(p => p.toLowerCase() === r.repo.toLowerCase()))
    : work.repos
  if (!targets.length) die('no matching attached repos')
  // A run records, so a stopped work refuses one, as `rig pr` refuses to open a PR on it.
  if (flags.run && work.closedAt) die(`${work.id} is ${work.abandonedAt ? 'abandoned' : 'closed'} — there is nothing left to verify`)
  // Run from an attempt's folder, this would check the repo's own worktree and record a pass for a
  // tree that attempt never built.
  const attempt = flags.run && attemptFoldersHere(cfg, work).find(a => sameDir(a.dir, cwd()) || insideDir(cwd(), a.dir))
  if (attempt) die(`${attempt.folder} is attempt ${attempt.n} at ${attempt.set.branch}, and \`rig check --run\` checks ${attempt.repo}'s own worktree — \`rig attempt ${attempt.set.branch} --run\` checks the attempts`)
  const catalog = loadCatalog()
  const changed = { verified: [], cleared: [] }
  for (const r of targets) {
    const cat = catalogEntryFor(catalog, r)
    if (!cat?.check?.length) {
      warn(`${r.repo}: no check commands in the catalogue — add \`check:\` to ${catalogFile(r.org, r.repo)}`)
      continue
    }
    if (flags.run) {
      if (!exists(r.path)) {
        warn(`${r.repo}: not on this machine — \`rig restore ${work.id}\`, then run it; what was recorded stands`)
        current.exitCode = 1
        continue
      }
      // Read before the run, so what the run itself writes — a coverage folder, a regenerated
      // snapshot — neither blocks the record nor is taken for what was proved.
      const before = beforeRun(cfg, r.path, r.base)
      const result = runCatalogCommands(r.path, cat.check, 'check')
      if (result !== true) current.exitCode = 1
      const change = recordVerification(r, work, result, before)
      if (change) changed[change].push(r.repo)
      continue
    }
    say(`${C.bold(r.repo)} ${C.dim(`(not run — \`rig check ${r.repo} --run\`)`)}`)
    for (const c of cat.check) say(`  ${c}`)
  }
  const said = Object.entries(changed).filter(([, repos]) => repos.length).map(([what, repos]) => `${what} ${repos.join(', ')}`)
  if (said.length) {
    commitAs(work.id, said.join('; '))
    saveWork(cfg, work)
  }
}

// When the work's `handoff.md` was last committed into the data root, as git has it, since a
// file's own date on a fresh clone is the clone's. Null with no handoff, or one never committed.
function handoffAt (id) {
  const file = path.join(recordDir(id), 'handoff.md')
  if (!exists(file)) return null
  // `icase`, since the file system found it whatever its case and git's pathspec would not.
  const r = git(dataRoot(), 'log', '-1', '--format=%cI', '--', `:(icase)${path.relative(dataRoot(), file).split(path.sep).join('/')}`)
  return r.code === 0 && r.out ? r.out : null
}

// The newest commit of the work's own on any branch checked out here: what HEAD has over the
// base it lands on. HEAD's own date would be the base's tip on a branch with nothing of its own
// yet, and a fast-forward of the base would read as the pickup having started. Null with none.
function lastWorkCommitAt (work, states) {
  return work.repos.map((r, i) => {
    if (!exists(r.path)) return null
    const base = states[i]?.base || r.base
    const own = git(r.path, 'log', '-1', '--format=%cI', `refs/remotes/origin/${base}..HEAD`)
    return own.code === 0 && own.out ? own.out : null
  }).filter(Boolean).sort((a, b) => Date.parse(a) - Date.parse(b)).pop() || null
}

// The attached repos whose catalogue entry says how to verify them, read in one scan; a repo
// with no `check` has nothing a run could prove.
function checkedRepos (work) {
  const catalog = loadCatalog()
  return (work.repos || []).filter(r => catalogEntryFor(catalog, r)?.check?.length)
}

// Whether what a repo carries now is what its checks last passed at: `verified` while the
// branch checked out is the one that passed and its patch-id is the one recorded, whatever
// happened to the head (a reworded commit, a rebase that left the diff alone); `stale` once the
// diff changed; `elsewhere` when the pass is for another branch than the one checked out;
// `unverified` with no pass recorded; `away` when the worktree is not on this machine, so the
// pass stands uncompared; `unknown`, with the reason, when git could not say what it carries.
function verificationOf (cfg, entry, work) {
  const recorded = workBranch(entry, work)?.verified
  if (!recorded) return { state: 'unverified' }
  if (!exists(entry.path)) return { state: 'away', recorded }
  // The same head on the same branch carries the same patch, so the diff is read and hashed only
  // when something moved: a work with a large binary in it pays for that once, not on every look.
  const head = git(entry.path, 'rev-parse', 'HEAD')
  const on = git(entry.path, 'symbolic-ref', '-q', '--short', 'HEAD')
  if (head.code === 0 && head.out === recorded.head && on.code === 0 && on.out === recorded.branch) return { state: 'verified', recorded }
  const now = trees(cfg).patch({ dir: entry.path, base: entry.base })
  if (now.error) return { state: 'unknown', recorded, error: now.error }
  if (now.branch !== recorded.branch) return { state: 'elsewhere', recorded, on: now.branch }
  return { state: now.patchId === recorded.patchId ? 'verified' : 'stale', recorded }
}

// What `rig next` is told: a pass for another branch is no pass for this one, and one it could
// not compare is not offered a run.
const verificationState = v => ({ elsewhere: 'unverified', away: 'unknown' })[v.state] || v.state

const verificationLabel = (repo, v) => ({
  verified: () => `verified at ${v.recorded.head.slice(0, 7)} on ${v.recorded.at.slice(0, 10)}`,
  stale: () => `stale — the diff changed since it passed at ${v.recorded.head.slice(0, 7)}; \`rig check ${repo} --run\``,
  elsewhere: () => `not verified on ${v.on || 'a detached HEAD'} — the pass recorded is for ${v.recorded.branch}; \`rig check ${repo} --run\``,
  unverified: () => `not verified — \`rig check ${repo} --run\``,
  away: () => `verified at ${v.recorded.head.slice(0, 7)} on ${v.recorded.at.slice(0, 10)}, not compared — the worktree is not on this machine`,
  unknown: () => `unknown — ${v.error}`,
})[v.state]()

// What a run proved, kept on the work branch's record as `verified`: the branch it ran on, the
// head, where that leaves the base, the patch-id of the diff between them, and the date —
// `before` is all of that read before the run, with whatever was uncommitted then. A pass is
// recorded only for what was committed, since uncommitted changes are in no patch anyone can
// compare with later, and only on a branch, since a detached HEAD is in no PR. A failure clears
// what passed, which is no longer the latest word on the repo; a run that never started is no
// word at all. Answers `verified`, `cleared`, or null when the record is as it was.
function recordVerification (entry, work, result, before) {
  const record = workBranch(entry, work)
  const run = runVerdict(entry.repo, result, before)
  if (run.failed) {
    if (!record?.verified) return null
    delete record.verified
    say(C.dim(`  ${entry.repo}: the pass recorded before is cleared`))
    return 'cleared'
  }
  if (!run.pass) return null
  ensureBranchRecord(entry, work.branch, entry.base).verified = run.pass
  ok(`${entry.repo}: verified at ${run.pass.head.slice(0, 7)} on ${run.pass.branch}`)
  return 'verified'
}

// What one run of the checks proved, before anything is recorded: `pass`, the pass to keep;
// `failed`; or neither, said here, when the run is no verdict or proved nothing a record can hold.
// `label` is who ran, a repo or an attempt's folder.
function runVerdict (label, result, before) {
  if (result === null) {
    say(C.dim(`  ${label}: the checks did not run — nothing recorded or cleared`))
    return {}
  }
  if (result === false) return { failed: true }
  if (before.uncommitted) {
    // `XY path` a line; the output comes trimmed, so the status is read as a word, not columns.
    const files = before.uncommitted.split('\n').map(l => l.trim().replace(/^\S+\s+/, '')).filter(Boolean)
    say(C.dim(`  ${label}: passed with uncommitted changes (${files.slice(0, 3).join(', ')}${files.length > 3 ? ', …' : ''}), which are in no patch — not recorded; commit, then run it again`))
    return {}
  }
  const { patch } = before
  if (patch.error) {
    warn(`${label}: passed, but git could not say what it passed at (${patch.error}) — not recorded`)
    return {}
  }
  if (!patch.branch) {
    say(C.dim(`  ${label}: passed on a detached HEAD, which is in no PR — not recorded; check out a branch of this work, then run it again`))
    return {}
  }
  return { pass: { ...patch, at: new Date().toISOString() } }
}

// What a repo's worktree carries, read before a check run: what is uncommitted, and the patch.
const beforeRun = (cfg, dir, base) => ({ uncommitted: git(dir, 'status', '--porcelain', '--untracked-files=no').out, patch: trees(cfg).patch({ dir, base }) })

// Catalogue only, exactly as decision 27 has it for the interview: no code is read, so the
// offer is visibly only as good as the catalogue, and a thin one produces a thin offer rather
// than a confident wrong answer. The traversal itself is `unattached` in bin/catalog-graph.mjs.
function unattachedNeighbours (work) {
  const catalog = loadCatalog()
  return catalog.length ? unattached(catalog, (work.repos || []).map(r => r.repo)) : []
}

// Where each attached repo's user docs live, from its catalogue entry. A repo with no entry
// carries the file one would go in, since `rig catalog` has nothing to name for it.
function docsTargets (work) {
  const catalog = loadCatalog()
  return (work.repos || []).map(r => {
    const entry = catalogEntryFor(catalog, r)
    return entry ? { repo: r.repo, targets: entry.docs } : { repo: r.repo, targets: [], missing: catalogFile(r.org, r.repo) }
  })
}

// Last calendar month, when a data root this machine knows keeps retros and none of them holds
// this machine's for it; null otherwise. A root keeps retros when its `rig.json` says it is one
// person's and it has a `retro/` folder, which the first `rig struggle --period` makes: until a
// user has run one, nothing is offered.
function retroDue (now = new Date()) {
  const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1))
  const until = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
  const month = since.toISOString().slice(0, 7)
  const roots = doctorRootLocations(where()).map(r => r.loc)
    .filter(loc => loc.dataRoot && exists(path.join(loc.dataRoot, 'retro')) && readOrg(loc)?.personal === true)
    .map(loc => loc.dataRoot)
  if (!roots.length || roots.some(root => exists(path.join(root, 'retro', month, `${machineName()}.tsv`)))) return null
  return { month, since: since.toISOString().slice(0, 10), until: until.toISOString().slice(0, 10) }
}

// The "what now" answer. Read-only, and a command you run — never a hook, and never fired
// off the back of another command (decision 66). The gathering lives here; every decision
// about what is worth offering is `bin/next.mjs`'s.
cmds.next = ({ flags }) => {
  const cfg = config()
  const work = openWork(cfg, flags)
  const states = work.repos.map(r => repoState(cfg, r, work.branch))
  // The stack costs one PR lookup per branch, and `rig next` is a command you ran on purpose
  // — the one place that can afford to know where you are in it. Read once and shared by
  // everything below that needs it, `workState` included: `close` refuses over an open slice,
  // so a verdict here that did not ask would disagree with the command it is describing.
  const stack = work.stages.length ? stackOf(work, branchRows(cfg, work)) : []
  const verdict = workState(work, states, { stages: stack })
  // `workState` answers the verdict half and the worktree state answers `pushed` and `on`;
  // joined here rather than in either, because "is this branch on the remote" and "which
  // branch is checked out" are not questions about whether the work is finished.
  const repos = verdict.repos.map((v, i) => ({ ...v, pushed: !!states[i].pushed, on: states[i].on ?? null }))

  const doc = exists(contextFile(work.id)) ? readText(contextFile(work.id)) : ''
  const handedOff = handoffAt(work.id)
  const offers = nextFor({
    retroDue: retroDue(),
    work,
    repos,
    // The scaffolded stub, still standing where the design should be.
    directionTodo: directionIsTodo(doc),
    prUnwritten: !pullRequestSaid(doc),
    planExists: exists(planFile(work.id)),
    // Never while a stage's PR is unknown: the refresh would write "PR state unknown" over a
    // deploy order that may be right.
    planStale: !unknownStages(stack).length && exists(planFile(work.id)) && planIsStale(readText(planFile(work.id)), stack),
    stack,
    // For each open set, how many of its attempts have a commit of their own in a repo here.
    attempts: openSets(work).map(set => {
      const others = [work.branch, ...work.stages.map(s => s.branch)]
      const written = new Set(attemptTrees(cfg, work, set).filter(a => a.here && trees(cfg).own({ dir: a.dir, others }).commits > 0).map(a => a.n))
      return { branch: set.branch, count: set.count, written: written.size }
    }),
    // The comparison `rig pr --refresh` makes, and never while a stage's PR is unknown, which
    // is when the refresh would refuse. Nor for a repo whose visibility GitHub would not say: a
    // body without the context doc is then no evidence the PR is wrong. A ticket whose
    // visibility GitHub would not say may be on the PR or off it, each on its own, so the body
    // compared names exactly those of them the PR's `Tickets:` line names.
    prStale: unknownStages(stack).length ? []
      : repos.filter((r, i) => {
        if (r.pr?.state !== 'open') return false
        const spec = repoSpec(work.repos[i])
        const link = mayLink(cfg, spec)
        if (link === null) return false
        const tickets = namingUnknown(work, prTickets(cfg, work, stack, spec), ticketsOnPr(r.pr.body))
        return !prSaysRecord(r.pr, prText(cfg, work, stack, { spec, link, number: r.pr.number, tickets }))
      }).map(r => r.repo),
    pages: work.closedAt ? [] : pagesForNext(cfg, work, repos, states, stack),
    replaced: replacedStages(cfg, work, stack),
    leftover: leftHere(cfg, work),
    // Asked of a repo with no PR, which is the only kind the offer it goes beside can name.
    bumps: work.closedAt ? [] : repos.flatMap((r, i) => {
      const release = !r.pr && !r.merged && r.pushed ? releaseAsked(cfg, work.repos[i], work.branch) : null
      return release ? [{ repo: r.repo, release }] : []
    }),
    // Only this work's repos, not the whole catalogue: `doctor` reports every draft in the
    // root, and the question here is what is available on the work in hand.
    drafts: draftEntries(work),
    neighbours: unattachedNeighbours(work),
    verification: checkedRepos(work).map(r => ({ repo: r.repo, state: verificationState(verificationOf(cfg, r, work)) })),
    handoffAt: handedOff,
    lastCommitAt: handedOff ? lastWorkCommitAt(work, states) : null,
    // Only once everything has merged, the one time the offer it feeds is made.
    docs: repos.length && repos.every(r => r.merged) ? docsTargets(work) : [],
    // Only what `rig stage --link` would link: an answer GitHub will not give offers nothing.
    unstacked: work.repos.filter(entry => {
      const s = stageStack(cfg, stack, entry, work.branch)
      return !!s && !s.unknown && !s.problem && !s.linked
    }).map(entry => entry.repo),
    // One more lookup per open work-branch PR, and only here: `rig next` is the one command
    // that walks a PR through its review. Only while it is in review: a stopped work keeps its
    // PRs open by design and has nothing to ask.
    reviews: phaseOf(work, repos) !== 'reviewing' ? [] : repos.flatMap((r, i) => {
      if (r.pr?.state !== 'open' || !r.pr.number) return []
      const { org, repo: name } = work.repos[i]
      const review = hostFor(org, cfg).prReview(org, name, r.pr.number)
      const checks = review?.checks ?? null
      if (review?.unread?.checks) return [{ repo: r.repo, unresolved: review.unresolved ?? null, checks, unread: { checks: review.unread.checks } }]
      if (checks !== 'failing') return [{ repo: r.repo, unresolved: review?.unresolved ?? null, checks }]
      // Whether the base moved past the branch: `rig pr`'s base check (#208), asked here for a
      // failing PR only, since that is the one offer that turns on it. Against the PR's live
      // base, which a retargeted PR has moved off the recorded one. Fetched first, quietly and
      // never as a first clone; a count the fetch could not bring forward is no count.
      const entry = work.repos[i]
      const base = states[i].base || workBranch(entry, work)?.base || entry.base
      const t = trees(cfg)
      const standing = t.refresh({ org, repo: name }) ? t.standing({ org, repo: name, branch: work.branch, base }) : null
      return [{ repo: r.repo, unresolved: review?.unresolved ?? null, checks, base, behind: standing ? standing.behind : null }]
    }),
  })

  const phase = phaseOf(work, repos)
  say(`${C.bold(work.id)} ${C.dim(`— ${phaseLabel(phase)}`)}`)
  if (!offers.length) {
    // Asked of the phase, not of `closedAt`: an abandoned work carries `closedAt` too — the
    // teardown did run — so reading that field alone told a work that was stopped unfinished
    // that it was done, which is a lie about the one thing `--abandoned` exists to record.
    say(C.dim(phase === 'abandoned' ? '  nothing — this work was abandoned'
      : phase === 'closed' ? '  nothing — this work is done'
        : '  nothing to suggest'))
    return
  }
  say('')
  for (const o of offers) {
    say(`  ${C.cyan('→')} ${o.says}`)
    for (const line of [].concat(o.command || [])) say(`    ${C.dim(line)}`)
  }
}

// What `worktrees.replaced` answers for each merged stage, asked about the stages above it that
// the same repo carries and has not merged. Only `rig next` asks, the one command that already
// reads the stack and offers what to do about it.
function replacedStages (cfg, work, stack) {
  const found = []
  stack.forEach((st, i) => {
    for (const pr of st.prs.filter(p => p.state === 'merged')) {
      const entry = work.repos.find(r => r.repo === pr.repo)
      const above = stack.slice(i + 1)
        .filter(up => up.repos.includes(pr.repo) && !up.prs.some(p => p.repo === pr.repo && p.state === 'merged'))
        .map(up => up.branch)
      if (!entry || !above.length) continue
      const r = trees(cfg).replaced({ org: entry.org, repo: entry.repo, work: work.branch, head: pr.head, merge: pr.merge, above })
      if (r) found.push({ repo: entry.repo, branch: st.branch, head: pr.head, ...r })
    }
  })
  // Two squashed stages in a row are both carried by the stage above them, and the higher one's
  // rebase is the one that replays only that stage's own commits, so the lower one is dropped.
  const overlap = (a, b) => a.repo === b.repo && (a.carriers || []).some(c => (b.carriers || []).includes(c))
  return found.filter((f, i) => !found.slice(i + 1).some(g => overlap(f, g)))
}

// The Direction section of a context doc. Measured against the real data root when slicing it
// by regex was found wrong (`sectionOf` says how): two of forty-six context docs truncated, one
// of them losing 6,300 of 17,500 characters at the word `listHostedZones`.
const directionSection = text => sectionOf(text, 'Direction')

// What a section actually says: its prose with the template's guidance comments stripped.
// Every reader below goes through this, so none can disagree with another about whether a
// section that is only a comment and a stub counts as written.
const sectionSaid = (text, name) => sectionOf(text, name).replace(/^\s*<!--[\s\S]*?-->\s*$/gm, '').trim()
const directionSaid = text => sectionSaid(text, 'Direction')

// Is the design still the scaffolded stub? Asked of the section rather than of the whole
// document: the old test was `/^## Direction$[\s\S]*?^_TODO_$/m`, which finds a `_TODO_`
// *anywhere* below the heading, so an agreed Direction with an unfinished checklist three
// sections later read as undesigned.
const directionIsTodo = text => directionSaid(text) === '_TODO_'

// Empty for the stub, which says nothing — and an empty section in a PR body is worse than no
// section at all.
const directionBody = text => (directionIsTodo(text) ? '' : directionSaid(text))

// Lifted verbatim into a PR body rather than summarised: a summary is a second copy that starts
// drifting the moment either is edited, and the reviewer wants the reasoning that was actually
// agreed, not rig's paraphrase of it.
const directionProse = id => (exists(contextFile(id)) ? directionBody(readText(contextFile(id))) : '')

// What the work delivers, written for the reviewer and for whoever reads the release note: the
// context doc's `## Pull request` section, its own headings lifted a level so they head the
// body. The Direction is the design agreed at the gate, written for whoever builds it, and by
// the time a PR opens it reads as instructions to the implementer (hugoforte/rig#314). Empty
// when the doc has no such section, or one that says nothing: only the template's comment, or
// only `_TODO_`, which would publish a stub in place of the Direction.
const pullRequestSaid = text => {
  const said = sectionSaid(text, 'Pull request')
  return said === '_TODO_' ? '' : promoteHeadings(said)
}
const pullRequestProse = id => (exists(contextFile(id)) ? pullRequestSaid(readText(contextFile(id))) : '')

// The PR body rig writes: what the work is, the ticket, what it delivers, and what landed in
// which order. Everything in it is already recorded somewhere — the point is that it is
// assembled rather than retyped, and that the stage table is rendered from the stack rather
// than hand-maintained, which is the whole complaint against the rollout plan.
//
// Written for one repo, `spec`: which tickets its merge closes, which others it may name
// (`prTickets`), and whether the context doc may be linked from it (`link`, from `mayLink`), are
// all questions about that repo. A caller that has the tickets already passes them, so the data
// root's records are read once a repo.
function prBody (cfg, work, stack, { spec, link, number, tickets = prTickets(cfg, work, stack, spec) }) {
  const lines = []
  if (work.title) lines.push(work.title, '')
  const { fixes, named } = tickets
  if (fixes.length || named.length) {
    lines.push(...fixes.map(k => `Fixes ${k}`), ...(named.length ? [`Tickets: ${named.join(', ')}`] : []), '')
  }

  // The Pull request section in place of the Direction, never beside it: two accounts of one
  // work, written at different times, would disagree in the one place a reviewer reads first.
  const delivers = pullRequestProse(work.id)
  const direction = delivers ? '' : directionProse(work.id)
  // Asked each time, in case the repo has widened since the page was published. A page is its own
  // PR's: one opening on the same branch has no page yet.
  const page = workBranch(work.repos.find(r => repoSpec(r).toLowerCase() === spec.toLowerCase()), work)?.page
  if (page && page.number === number && pageLinkable(page.url, link)) lines.push(pageLine(page), '')
  if (delivers) lines.push(delivers, '')
  if (direction) lines.push('## Direction', '', direction, '')

  // The same renderer the rollout plan uses. Two generators would be two tables that disagree,
  // and a table that disagrees with itself is how this document got its reputation.
  if (stack.length) lines.push('## Stages', '', stageTable(stack), '')

  if (link) lines.push(`Context doc: ${contextDocRef(work.id)}`)
  return lines.join('\n').trimEnd()
}

// The tickets a work's PR into `spec` closes as it merges, with a `Fixes` line each: the work's
// own GitHub tickets in that repo, and only when it is the work's one repo, because then merging
// the PR is the work landing. In a work of several repos one PR's merge is not, and a keyword
// would close the ticket before `rig close` can say whether everything landed. A stage's own
// key merges into the work branch, where no keyword fires, and a work ticket that is also the
// key of a withdrawn slice is told why at `rig close` and left open (decision 126). None at all
// while a declared slice has not landed: merging then is not the work landing either, and
// `rig next` offers the refresh that adds them once every slice is in. Nor a ticket another open
// work carries, or may (`carriedElsewhere`): GitHub would close it at the merge, under that work,
// which `rig close` leaves open for the same reason (hugoforte/rig#393). The records are read
// only for a ticket that would get a line, and one that would not read is not said here: `rig
// doctor` names it, and this runs for every `rig next`.
function closedByPr (cfg, work, stack, spec) {
  if (work.repos.length !== 1) return []
  if (stack.some(st => !st.landed && !st.withdrawn)) return []
  const withdrawn = work.stages.filter(withdrawalOf).flatMap(st => st.tickets || [])
  const carriers = carriedElsewhere(cfg, work)
  return (work.tickets || []).filter(k => !withdrawn.includes(k) &&
    placeOfKey(k)?.toLowerCase() === spec.toLowerCase() && !keptOpen(carriers(k)))
}

// The tickets the PR into `spec` carries: `fixes`, closed by its merge, and `named` on its
// `Tickets:` line; and `left`, each other ticket with why it is off the PR (`ticketOffPr`). A
// `Fixes` ticket is in `spec` itself, so it is never left off.
function prTickets (cfg, work, stack, spec) {
  const fixes = closedByPr(cfg, work, stack, spec)
  const named = []
  const left = []
  for (const key of (work.tickets || []).filter(k => !fixes.includes(k))) {
    const off = ticketOffPr(cfg, work, key, spec)
    if (off) left.push({ key, ...off })
    else named.push(key)
  }
  return { fixes, named, left }
}

// The keys an open PR's body names on its `Tickets:` line.
const ticketsOnPr = body => new Set((/^Tickets: (.*)$/m.exec((body ?? '').replace(/\r\n/g, '\n'))?.[1] ?? '').split(', ').filter(Boolean))

// `tickets` with each ticket left off only because GitHub would not say a visibility named after
// all, where `onPr` names it: the body an open PR may say while a lookup fails, which only
// `rig next`'s staleness compare asks for and nothing ever writes. The work's order is kept.
function namingUnknown (work, tickets, onPr) {
  const also = new Set(tickets.left.filter(t => t.unknown && onPr.has(t.key)).map(t => t.key))
  if (!also.size) return tickets
  return {
    fixes: tickets.fixes,
    named: (work.tickets || []).filter(k => tickets.named.includes(k) || also.has(k)),
    left: tickets.left.filter(t => !also.has(t.key)),
  }
}

// One dim line for each ticket left off the PR into `spec`, said where `rig pr` writes the
// body and never where `rig next` only compares it, which would repeat it on every run.
function sayTicketsLeftOff (spec, tickets) {
  for (const { key, why } of tickets.left) say(C.dim(`· left ${key} off the PR into ${spec}: ${why}`))
}

const repoSpec = entry => `${entry.org}/${entry.repo}`

// Everything `rig pr` writes into one repo's pull request, rendered from the record as it
// stands. The one renderer for opening a PR, refreshing it, and asking whether an open one has
// gone stale, so the three cannot disagree about what the PR should say.
const prText = (cfg, work, stack, { spec, link, number, tickets }) => ({ title: work.title || work.id, body: prBody(cfg, work, stack, { spec, link, number, tickets }) })

// Which release a work PR asks for, and why — "a minor release (the branch prefix `feat/`)" —
// as the `version` check's own `bumpFor` reads it (decision 130). Null on a repo that does not
// release by bump (`releasesByBump`) or whose labels GitHub would not list, where the line
// could be false, and for a branch that names no bump.
function releaseAsked (cfg, entry, branch, prLabels = []) {
  let labels = null
  trackerFailure(() => { labels = hostFor(entry.org, cfg).labels(entry.org, entry.repo) })
  if (!labels || !releasesByBump(labels)) return null
  const { bump, reason } = bumpFor({ branch, labels: prLabels })
  if (!bump) return null
  return `${bump === 'none' ? 'no release' : `a ${bump} release`} (${reason})`
}

// Does an open PR still say what `rig pr` would write now? GitHub may hand a body back with
// CRLF line ends or without the trailing newline, and neither is a difference worth an edit.
const sameText = (a, b) => (a ?? '').replace(/\r\n/g, '\n').trim() === b.replace(/\r\n/g, '\n').trim()
const prSaysRecord = (pr, text) => sameText(pr.title, text.title) && sameText(pr.body, text.body)

// One PR per repo, work branch → base branch. rig has read PR state everywhere since it
// existed — `list`, `status`, `close`, `dash`, `workstate` — and had never opened one, which
// made review the phase it was most obviously absent from. The PR is also the one artifact rig
// is best placed to write, because it already holds everything the body needs.
//
// **Not a gate.** A command you run when the stages are in, consistent with the epic's
// principle that rig never adds a stop. And idempotent like everything else: a repo that
// already has an open PR is reported, not duplicated — "already open" is a thing to say, not
// an error to raise.
cmds.pr = ({ flags }) => {
  const cfg = config()
  const work = openWork(cfg, flags)
  if (!work.repos.length) die(`${work.id} has no repos attached — there is nothing to open a PR on`)
  if (work.closedAt) die(`${work.id} is ${work.abandonedAt ? 'abandoned' : 'closed'}`)
  // Every repo's host, before anything is asked or opened: a host.<org> rig cannot use refuses
  // here, not after the PRs of the repos before it are open with their tickets left unmoved.
  for (const entry of work.repos) hostFor(entry.org, cfg)

  const stack = work.stages.length ? stackOf(work, branchRows(cfg, work)) : []
  if (flags.refresh) return refreshPrs(cfg, work, stack)
  // A body is public and GitHub keeps its edit history, so a stage table that would say "PR
  // state unknown" is not published (decision 171). Asked once, before anything is fetched.
  const unknown = unknownStages(stack).map(st => st.branch)
  if (unknown.length) return warn(`GitHub would not say what became of ${unknown.join(', ')} — not opening a PR`)

  const checked = checkedRepos(work)
  let opened = 0
  for (const entry of work.repos) {
    const state = repoState(cfg, entry, work.branch)
    // Said beside the PR rather than instead of it: the PR is opened from the remote's work
    // branch, which is right, and the worktree is what is behind.
    if (onLandedStage(stack, state.on)) warn(`${entry.repo}: the worktree is still on ${state.on}, a stage that has landed — ${backToWorkBranch(work).map(c => `\`${c}\``).join(', then ')}`)
    if (state.prError) { warn(`${entry.repo}: GitHub would not say whether a PR exists (${state.prError}) — not opening one`); continue }
    const sayRelease = labels => {
      const release = releaseAsked(cfg, entry, work.branch, labels)
      if (release) step(`${entry.repo}: this PR asks for ${release}`)
    }
    if (state.pr && state.pr.state === 'open') {
      step(`${entry.repo}: PR #${state.pr.number} is already open — ${state.pr.url}`)
      // Worth saying of a PR already open too: a label can still change it before it merges.
      sayRelease(state.pr.labels)
      sayPage(cfg, work, entry, state.pr)
      continue
    }
    if (state.pr && state.pr.state === 'merged') { step(`${entry.repo}: PR #${state.pr.number} already merged`); continue }
    if (!state.pushed) { warn(`${entry.repo}: ${work.branch} is not on the remote yet — push it first`); continue }

    // The base is the one this repo's work branch was cut from. A stage's PR is not rig's to
    // open: a stage is reviewed on its own, in the repo it touches, and rig would have to
    // guess which of the stack you meant.
    const base = workBranch(entry, work)?.base || entry.base
    sayStanding(cfg, entry, work.branch, base)
    // Said here, with the base just fetched, so the size is known before anyone is asked to read it.
    sayPageBefore(cfg, work, entry, base)
    // Said, never stopped at, like the base: a reviewer may well want the PR before the checks.
    const verified = checked.includes(entry) && verificationOf(cfg, entry, work)
    // The PR is the work branch's, so a pass the worktree recorded on a stage it has checked
    // out is no pass for it.
    const forThisPr = verified?.state === 'verified' && verified.recorded.branch !== work.branch
    if (verified && (forThisPr || ['stale', 'elsewhere', 'unverified'].includes(verified.state))) step(`${entry.repo}: no check has passed at this patch — \`rig check ${entry.repo} --run\``)
    if (verified?.state === 'unknown') step(`${entry.repo}: could not tell whether a check passed at this patch (${verified.error})`)
    const spec = repoSpec(entry)
    const tickets = prTickets(cfg, work, stack, spec)
    const text = prText(cfg, work, stack, { spec, link: linkOrSay(cfg, spec), tickets })
    let made = null
    const failed = trackerFailure(() => { made = hostFor(entry.org, cfg).createPr(entry.org, entry.repo, { branch: work.branch, base, ...text }) })
    if (failed) { warn(`${entry.repo}: could not open a PR (${failed})`); continue }
    sayTicketsLeftOff(spec, tickets)
    ok(`${entry.repo}: PR #${made.number} → ${base}  ${C.dim(made.url)}`)
    sayRelease([])
    opened++
  }
  // Only a run that opened a PR: a PR already open was moved for when it opened.
  if (opened) moveTickets(plannedMoves(cfg, work, 'prOpened'))
}

// A repo's reading-page threshold. `problems` are for whoever is printing to say.
function pageThresholdOf (prPage, entry, catalog = loadCatalog()) {
  return pageThreshold({ repo: catalogEntryFor(catalog, entry)?.prPage, org: prPage?.[entry.org] })
}

// Where a page for this repo may go: `pageSite`'s answer, from what GitHub says. A big stack asks
// once a run about a data root's site, and `fresh` asks again, which the write always does. The
// site is the data root's own repo's, so it is asked of the default host; the code's repo is
// asked of its org's host, from `cfg`, the config of the data root holding that org.
function pageSiteOf (cfg, entry, { root = dataRoot(), fresh = false } = {}) {
  const site = s => {
    if (!fresh && current.pageSites.has(s)) return current.pageSites.get(s)
    const [org, name] = s.split('/')
    let found
    const answer = trackerFailure(() => { found = host().pagesSite(org, name) }) ? undefined : found
    current.pageSites.set(s, answer)
    return answer
  }
  const rootSpec = dataRootSpec(root)
  const answer = !dataRemoteUrl(root) ? { none: true }
    : !rootSpec ? { elsewhere: true }
      : { spec: rootSpec, visibility: visibilityOn(host(), rootSpec), site: site(rootSpec) }
  const spec = repoSpec(entry)
  return pageSite({ spec, visibility: visibilityOf(cfg, spec), root: answer })
}

// The page recorded for this very PR. One recorded for another number, closed since and the branch
// opened again, says nothing about this one.
function pageOf (entry, branch, pr) {
  const page = branchRecord(entry, branch)?.page
  return page && page.number === pr?.number ? page : null
}

// One open PR, as `pageSaying` reads it, on the work branch or a stage. The site is asked about
// only where the answer would be said, or where the caller already has it.
function pageFact (cfg, work, entry, pr, branch = work.branch, placed = null) {
  const threshold = pageThresholdOf(cfg.prPage, entry)
  const size = pageSize(pr)
  const due = pageDue(size, threshold)
  const page = pageOf(entry, branch, pr)
  const fact = { repo: branch === work.branch ? entry.repo : `${entry.repo} (${branch})`, size, threshold, due, page, prHead: pr?.head ?? null }
  if (due && !page) {
    const { why, warning } = placed || pageSiteOf(cfg, entry)
    if (why) fact.why = why
    if (warning) fact.warning = warning
  }
  return fact
}

// A pushed work branch with no PR yet, as git counts it against the base. Null where git could not.
function pageFactBefore (cfg, work, entry, base) {
  const size = trees(cfg).size({ org: entry.org, repo: entry.repo, branch: work.branch, base })
  if (!size) return null
  const threshold = pageThresholdOf(cfg.prPage, entry)
  const due = pageDue(size, threshold)
  const fact = { repo: entry.repo, size, threshold, due, page: null, prHead: null, upcoming: true }
  if (due) {
    const { why, warning } = pageSiteOf(cfg, entry)
    if (why) fact.why = why
    if (warning) fact.warning = warning
  }
  return fact
}

function sayPage (cfg, work, entry, pr) {
  const fact = pageFact(cfg, work, entry, pr)
  for (const problem of fact.threshold.problems) warn(`${entry.repo}: ${problem}`)
  const saying = pageSaying(fact)
  if (saying) step(saying.says)
}

// Said before the PR opens, for whatever size it is, and the PR opens either way.
function sayPageBefore (cfg, work, entry, base) {
  const fact = pageFactBefore(cfg, work, entry, base)
  if (!fact) return
  for (const problem of fact.threshold.problems) warn(`${entry.repo}: ${problem}`)
  const saying = pageSaying(fact)
  if (saying) step(saying.says)
  else step(`${entry.repo}: about ${sizeWords(fact.size)}, under the size for a reading page`)
}

// The open stage PRs in this stack, for these repos: rig reads each of them already.
const openStagePrs = (work, stack, entries = work.repos) => stack.filter(st => !st.withdrawn).flatMap(st =>
  st.prs.filter(pr => pr.state === 'open').flatMap(pr => {
    const entry = entries.find(e => e.repo === pr.repo)
    return entry ? [{ entry, branch: st.branch, pr }] : []
  }))

// Every PR `rig next` says something of: each repo's work-branch PR, a pushed work branch with none
// yet, and each open stage PR. Up to one more lookup a data root, and only for a PR big enough.
function pagesForNext (cfg, work, repos, states, stack) {
  const facts = repos.flatMap((r, i) => {
    const entry = work.repos[i]
    if (r.pr?.state === 'open') return [pageFact(cfg, work, entry, states[i].pr)]
    const pushedWithNoPr = !r.pr && !r.prUnknown && !r.merged && !r.missing && r.pushed && r.unpushed === 0
    const before = pushedWithNoPr ? pageFactBefore(cfg, work, entry, states[i].base || entry.base) : null
    return before ? [before] : []
  })
  facts.push(...openStagePrs(work, stack).map(({ entry, branch, pr }) => pageFact(cfg, work, entry, pr, branch)))
  facts.push(...adoptedPrs(cfg, work).filter(row => row.pr).map(({ entry, branch, pr }) => pageFact(cfg, work, entry, pr, branch)))
  for (const fact of facts) for (const problem of fact.threshold.problems) warn(`${fact.repo}: ${problem}`)
  return facts
}

// The open PRs this work adopted, for these repos: one lookup a recorded branch, since nothing else
// reads them. A branch that is the work's own or a declared stage's is that already. A PR closed or
// merged has no page to offer, and one GitHub would not say of is a row saying so, which `rig next`
// passes over as it does a work branch's. The branch is what was adopted, as a stage is its branch,
// so a new PR on it is the work's too, and `pageOf`'s number keeps the old page off it.
function adoptedPrs (cfg, work, entries = work.repos) {
  const own = new Set(workBranches(work))
  return entries.flatMap(entry => (entry.branches || []).filter(b => b.adoptedAt && !own.has(b.branch)).flatMap(b => {
    let pr = null
    const failed = trackerFailure(() => { pr = hostFor(entry.org, cfg).prForBranch(entry.org, entry.repo, b.branch) })
    if (failed) return [{ entry, branch: b.branch, pr: null, adopted: true, error: `GitHub would not say whether a PR is open (${failed})` }]
    return pr?.state === 'open' ? [{ entry, branch: b.branch, pr, adopted: true }] : []
  }))
}

// `rig page`: what can be said of each PR's reading page, and with `--publish` the one write. A
// report and an offer: nothing asks for a page, and nothing waits for one. A URL names a PR outside
// any work, unless it is one of the work in hand's own, and everything else is about the work in hand.
cmds.page = ({ flags, positional }) => {
  const [named] = positional
  if (flags.adopt !== undefined || flags.disown !== undefined) return adoption(named, flags)
  if (isUrl(named)) {
    const own = workPrAt(named, flags)
    if (!own) return pageOutside(named, flags)
    if (flags.publish !== undefined) return publishPage(own.cfg, own.work, own.rows, flags)
    return sayReports(own.cfg, own.work, own.rows, flags)
  }
  const cfg = config()
  const work = openWork(cfg, flags)
  if (!work.repos.length) die(`${work.id} has no repos attached — there is no PR to describe`)
  const entries = named ? work.repos.filter(r => r.repo.toLowerCase() === named.toLowerCase()) : work.repos
  if (!entries.length) die(`${named} is not attached to ${work.id}`)
  const rows = pagePrs(cfg, work, entries)
  if (flags.publish !== undefined) return publishPage(cfg, work, rows, flags)
  sayReports(cfg, work, rows, flags)
}

function sayReports (cfg, work, rows, flags) {
  const reports = rows.map(row => pageReport(cfg, work, row))
  if (flags.json) return say(JSON.stringify(reports, null, 2))
  for (const report of reports) sayReport(report)
}

const sameRepo = (entry, named) => repoSpec(entry).toLowerCase() === `${named.org}/${named.repo}`.toLowerCase()

// The rows of the work in hand's own PR at this URL, its work branch's, a stage's or one it adopted,
// or null where no work is in hand or the PR is none of those: then it is a PR outside any work.
function workPrAt (text, flags) {
  const named = prFromUrl(text)
  const id = named && (typeof flags.work === 'string' ? flags.work : workIdAt(cwd()))
  if (!id || (flags.work === undefined && !exists(recordFile(id)))) return null
  const cfg = config()
  const work = loadWork(cfg, id)
  const entries = work.repos.filter(r => sameRepo(r, named))
  if (!entries.length) return null
  const rows = pagePrs(cfg, work, entries).filter(row => row.pr?.number === named.number)
  return rows.length ? { cfg, work, rows } : null
}

// `rig page <url> --adopt`: a PR of the work's that rig cannot find for itself, on a branch that is
// neither the work branch nor a declared stage, such as a layer of a stack GitHub holds whose
// branches are checked out outside the work's worktrees. Recorded on that branch, where a stage's
// page is, so `rig next` and `rig page` treat its PR as the work's for a reading page: offered when
// due, linked in a region of its body, and said when its head moves past the page. `--disown` takes
// it back. Neither says anything to GitHub.
function adoption (text, flags) {
  if (flags.adopt !== undefined && flags.disown !== undefined) die('--adopt and --disown undo each other — pass one')
  const verb = flags.adopt !== undefined ? 'adopt' : 'disown'
  if (flags.publish !== undefined) die(`--${verb} records whether a PR is the work's and publishes nothing — run --publish after it`)
  const named = prFromUrl(text ?? '') || die(`--${verb} names a pull request by its URL: \`rig page ${host().prUrlShape} --${verb}\``)
  const cfg = config()
  const work = openWork(cfg, flags)
  if (work.closedAt) die(`${work.id} is ${work.abandonedAt ? 'abandoned' : 'closed'}`)
  const entry = work.repos.find(r => sameRepo(r, named)) || die(`${named.org}/${named.repo} is not attached to ${work.id} — a PR is adopted into a repo the work holds`)
  let pr = null
  const failed = trackerFailure(() => { pr = hostFor(entry.org, cfg).prByNumber(entry.org, entry.repo, named.number) })
  if (failed) die(`GitHub would not say what ${named.url} is (${failed})`)
  if (!pr) die(`GitHub has no pull request at ${named.url}`)
  const which = `PR #${pr.number} on ${pr.branch}`
  const found = branchRecord(entry, pr.branch)
  if (verb === 'disown') {
    if (!found?.adoptedAt) die(`${work.id} has not adopted ${which} — nothing to disown`)
    delete found.adoptedAt
    // A record that holds nothing else goes with it; one holding a page keeps it, and so does the site.
    if (Object.keys(found).every(k => k === 'branch' || k === 'base')) entry.branches = entry.branches.filter(b => b !== found)
    saveWork(cfg, work)
    commitAs(work.id, `disown ${entry.repo} ${pr.branch}`)
    return ok(`${entry.repo}: ${which} is no longer ${work.id}'s${found.page ? `; its page stays at ${found.page.url}` : ''}`)
  }
  if (pr.branch.includes(':')) die(`${named.url} is from a fork (${pr.branch}), so its branch is none of ${repoSpec(entry)}'s — nothing adopted`)
  if (workBranches(work).includes(pr.branch)) return step(`${entry.repo}: ${which} is already ${work.id}'s, on its ${pr.branch === work.branch ? 'work branch' : 'stage'} — nothing to adopt`)
  if (pr.state !== 'open') die(`${named.url} is ${pr.state}, and a page describes an open PR — nothing adopted`)
  if (found?.adoptedAt) return step(`${entry.repo}: ${which} is already ${work.id}'s`)
  ensureBranchRecord(entry, pr.branch, null).adoptedAt = new Date().toISOString()
  saveWork(cfg, work)
  commitAs(work.id, `adopt ${entry.repo} ${pr.branch}`)
  ok(`${entry.repo}: ${which} is now ${work.id}'s — \`rig next\` and \`rig page\` treat it as the work's`)
  sayReport(pageReport(cfg, work, { entry, branch: pr.branch, pr, adopted: true }))
}

// One row for each repo's work-branch PR, or why there is none, one for each open stage PR, and one
// for each open PR the work adopted.
function pagePrs (cfg, work, entries) {
  const stack = work.stages.length ? stackOf(work, branchRows(cfg, work)) : []
  const rows = entries.map(entry => {
    const { pr, prError } = prAndBase(cfg, entry, work.branch)
    if (prError) return { entry, branch: work.branch, pr: null, error: `GitHub would not say whether a PR is open (${prError})` }
    if (pr?.state !== 'open') return { entry, branch: work.branch, pr: null, error: 'no open PR, and a page describes one' }
    return { entry, branch: work.branch, pr }
  })
  return [...rows, ...openStagePrs(work, stack, entries), ...adoptedPrs(cfg, work, entries)]
}

// Everything the skill needs to write one PR's page, and everything `rig page` says of it.
function pageReport (cfg, work, { entry, branch, pr, error, adopted = false }) {
  const side = branch !== work.branch
  const label = side ? `${entry.repo} (${branch})` : entry.repo
  const base = { repo: entry.repo, label, spec: repoSpec(entry), stage: side && !adopted, adopted, page: pageOf(entry, branch, pr) }
  if (error) return { ...base, pr: null, error }
  const placed = pageSiteOf(cfg, entry)
  const fact = pageFact(cfg, work, entry, pr, branch, placed)
  return {
    ...base,
    pr: { number: pr.number, url: pr.url, head: pr.head, base: pr.base, branch },
    size: fact.size,
    threshold: fact.threshold,
    due: fact.due,
    stale: pageMoved(fact),
    site: placedSite(placed, entry, pr.number),
    why: placed.why ?? null,
    warning: placed.warning ?? null,
    // Kept with the work so a rebuild starts from it. Null where the data root is wider than the
    // code: then the skill keeps it somewhere of its own.
    source: pageSourceAllowed(visibilityOf(cfg, repoSpec(entry)), dataRootVisibility()) ? path.join(recordDir(work.id), 'pages', `${entry.repo}${side ? `-${pr.number}` : ''}.md`) : null,
  }
}

const placedSite = (placed, entry, number) => (placed.why ? null : { spec: placed.spec, public: placed.public, needsPublicFlag: placed.needsPublicFlag, ...pageAddress(placed, entry.org, entry.repo, number) })

function sayReport (report) {
  const { label: repo, pr, error, page, size, threshold, due, site, why, warning } = report
  if (error) return step(`${repo}: ${error}`)
  for (const problem of threshold.problems) warn(`${repo}: ${problem}`)
  const saying = pageSaying({ repo, size, threshold, due, page, prHead: pr.head, ...(why ? { why } : {}), ...(warning ? { warning } : {}) })
  if (saying) step(saying.says)
  if (warning && !saying?.says.includes(warning)) warn(`${repo}: ${warning}`)
  else if (!due && !page) step(size ? `${repo}: PR #${pr.number} is ${sizeWords(size)}, under the size for a reading page` : `${repo}: GitHub would not say how big PR #${pr.number} is`)
  if (page) say(`  page    at ${page.head.slice(0, 7)} ${page.url}`)
  if (site) say(`  goes to the data root's site (${site.spec}): ${site.url}`)
  else if (!saying || !saying.says.includes(why)) say(`  no safe place — ${why}`)
}

// A built page, read and checked against the PR it must describe. `expected` answers that PR, or
// dies saying which it describes instead.
function readBuiltPage (file, expected) {
  if (file === true) die('--publish names the built page: `rig page --publish <file>`')
  const built = path.resolve(cwd(), file)
  if (!exists(built)) die(`${built} does not exist — the rig-pr-page skill builds it`)
  if (!fs.statSync(built).isFile()) die(`${built} is not a file — --publish names the built page`)
  const html = readText(built)
  const metas = pageMetas(html)
  if (!metas.pr || !metas.head) die(`${built} does not say which PR and head it describes (\`rig:pr\`, \`rig:head\`) — the rig-pr-page skill builds it`)
  return { html, metas, target: expected(metas.pr.toLowerCase(), built, metas.pr) }
}

// The one write: one path of the data root's site. Judged here, at the write and from a fresh look,
// rather than trusted from an earlier one or from the skill, because this is the line that keeps a
// page from reaching further than its code unless the person said so with `--public`. Dies with
// nothing written where it will not do, and warns whenever what it wrote is public. The visibility
// judged is that of the repo the page claims, so its head must be a commit of that repo: otherwise a
// private repo's code could go up under a public PR's name.
function writePage (cfg, entry, number, html, head, { root, allowPublic = false } = {}) {
  let present = false
  const unknown = trackerFailure(() => { present = hostFor(entry.org, cfg).commitExists(entry.org, entry.repo, head) })
  if (unknown) die(`${entry.repo}: GitHub would not say whether ${head.slice(0, 7)} is a commit of ${repoSpec(entry)} (${unknown}) — nothing published`)
  if (!present) die(`${entry.repo}: the page is at ${head.slice(0, 7)}, which is not a commit of ${repoSpec(entry)}, so it was built from other code — nothing published`)
  const placed = pageSiteOf(cfg, entry, { ...(root ? { root } : {}), fresh: true })
  if (placed.why) die(`${entry.repo}: no reading page — ${placed.why}. Nothing published`)
  if (placed.needsPublicFlag && !allowPublic) die(`${entry.repo}: ${placed.warning}. Nothing published`)
  const { path: where, url } = pageAddress(placed, entry.org, entry.repo, number)
  const [org, name] = placed.spec.split('/')
  const message = `Reading page for ${repoSpec(entry)}#${number} at ${head.slice(0, 7)}`
  const failed = trackerFailure(() => host().putPage(org, name, { branch: placed.branch, path: where, content: html, message }))
  if (failed) die(`${entry.repo}: could not publish to ${placed.spec} (${failed}) — nothing recorded`)
  ok(`${entry.repo}: reading page at ${head.slice(0, 7)} on ${placed.spec}  ${C.dim(url)}`)
  if (placed.public) warn(`${entry.repo}: this page is public${placed.needsPublicFlag ? ', by --public' : ''}: ${placed.publicReason}`)
  return url
}

// Publish one built page of this work's and record it, on the branch of the PR the page says it
// describes. A page the head has moved past still goes up, since a current page is the author's
// call, and says so. A stage PR's body is not rig's, nor an adopted PR's, so its link goes in a
// marked region there, now, and `rig pr --refresh` carries the work branch's. `rows` are `pagePrs`'s.
function publishPage (cfg, work, rows, { publish: file, public: allowPublic }) {
  if (work.closedAt) die(`${work.id} is ${work.abandonedAt ? 'abandoned' : 'closed'}`)
  const open = rows.filter(r => r.pr)
  if (!open.length) die(`${[...new Set(rows.map(r => r.entry.repo))].join(', ')}: ${rows[0]?.error ?? 'no open PR'} — nothing published`)
  const { html, metas, target } = readBuiltPage(file, (wanted, built, said) =>
    open.find(r => r.pr.url.toLowerCase() === wanted) || die(`${built} describes ${said}, which is no open PR of ${work.id} (${open.map(r => r.pr.url).join(', ')}) — nothing published`))
  const { entry, branch, pr } = target
  const url = writePage(cfg, entry, pr.number, html, metas.head, { allowPublic: allowPublic === true })
  const page = { url, head: metas.head, number: pr.number, at: new Date().toISOString() }
  ensureBranchRecord(entry, branch, branch === work.branch ? entry.base : null).page = page
  commitAs(work.id, `reading page ${entry.repo} ${metas.head.slice(0, 7)}`)
  saveWork(cfg, work)
  const saying = pageSaying({ repo: entry.repo, due: false, page, prHead: pr.head })
  if (saying) step(saying.says)
  // A link no PR of this repo may carry is printed, so a page is never published and left unfound.
  const linkable = pageLinkable(url, mayLink(cfg, repoSpec(entry)))
  if (!linkable) step(unlinkable(pr.number, page))
  if (branch !== work.branch) return linkStagePr(cfg, entry, branch, pr.number, page, linkable)
  if (linkable) step(`\`rig pr --refresh\` carries the link into PR #${pr.number}; a new page can take a minute to serve`)
}

const unlinkable = (number, page) => `PR #${number} may not carry that link, since its host may name the data root, so posting it is yours to decide: ${pageLine(page)}`

// The stage PR's body keeps everything it said, and gains or moves the marked region, or loses it
// where the link may no longer go. Idempotent. Read again here, since the upload took a while and
// someone may have edited it, and only the body is sent. A link it could not write is printed.
function linkStagePr (cfg, entry, branch, number, page, linkable) {
  let fresh = null
  const unread = trackerFailure(() => { fresh = hostFor(entry.org, cfg).prForBranch(entry.org, entry.repo, branch) })
  if (unread || fresh?.number !== number) return warn(`${entry.repo}: could not read PR #${number} to write its link${unread ? ` (${unread})` : ''} — ${pageLine(page)}`)
  const body = linkable ? pageRegion(fresh.body, page) : pageRegionRemoved(fresh.body)
  if (body === (fresh.body ?? '')) return
  const failed = trackerFailure(() => hostFor(entry.org, cfg).editPr(entry.org, entry.repo, number, { body }))
  if (failed) return warn(`${entry.repo}: could not write the link into PR #${number} (${failed}) — ${pageLine(page)}`)
  if (linkable) step(`PR #${number} carries the link`)
  else step(`PR #${number}'s old link is taken out`)
}

const isUrl = text => /^https?:\/\//.test(text ?? '')

// The data root that holds an org: the one place a PR outside any work can be placed. `--data`
// narrows it, and two that hold the org are a pick rig will not make.
function pageRootForOrg (org) {
  const reg = registry(toolRoot(), env())
  const base = { toolRoot: toolRoot(), localFile: reg.localFile, roots: reg.roots }
  const names = current.requestedData ? [current.requestedData] : Object.keys(reg.roots)
  const holding = names.filter(name => reg.roots[name]).map(name => {
    const loc = withDataRoot(base, reg.roots[name].path, { name })
    return { name, root: loc.dataRoot, rigJson: readOrg(loc) ?? {} }
  }).filter(({ rigJson }) => (rigJson.orgs || []).some(o => o.toLowerCase() === org.toLowerCase()))
  if (!holding.length) die(`no data root here holds ${org}${current.requestedData ? ` (asked of ${current.requestedData})` : ''}, so there is nowhere to put a page of its code — nothing published`)
  if (holding.length > 1) die(`data roots ${holding.map(h => h.name).join(', ')} each hold ${org} — pass --data <name>`)
  return holding[0]
}

// A PR outside any work, a colleague's say: read from its URL, placed by its org, and recorded
// nowhere. rig writes nothing to a PR that is not the author's own work, so the link is printed for
// the person to post.
function pageOutside (text, flags) {
  const named = prFromUrl(text) || die(`${text} is not a GitHub pull request's URL`)
  // The data root holding the org says which host its repos are on, and is where the page goes.
  const { root, rigJson: cfg } = pageRootForOrg(named.org)
  let pr = null
  const failed = trackerFailure(() => { pr = hostFor(named.org, cfg).prByNumber(named.org, named.repo, named.number) })
  if (failed) die(`GitHub would not say what ${named.url} is (${failed})`)
  if (!pr) die(`GitHub has no pull request at ${named.url}`)
  // GitHub's spelling from here on, not whatever was typed: it goes into the page's path.
  const { org, repo: name } = prFromUrl(pr.url) || named
  const entry = { org, repo: name }
  const spec = repoSpec(entry)
  const notOpen = pr.state && pr.state !== 'open' ? `${spec}#${pr.number} is ${pr.state}` : null
  if (flags.publish !== undefined) {
    const { html, metas } = readBuiltPage(flags.publish, (wanted, built, said) => wanted === pr.url.toLowerCase() || die(`${built} describes ${said}, not ${pr.url} — nothing published`))
    const url = writePage(cfg, entry, pr.number, html, metas.head, { root, allowPublic: flags.public === true })
    const page = { url, head: metas.head }
    say(pageLine(page))
    if (notOpen) step(notOpen)
    const moved = pageSaying({ repo: `${spec}#${pr.number}`, due: false, page, prHead: pr.head })
    if (moved) step(moved.says)
    if (pageLinkable(url, mayLink(cfg, spec, root))) step(`recorded nowhere, and nothing was posted to ${pr.url}: the link is yours to post`)
    else step(`recorded nowhere, and nothing was posted to ${pr.url}. ${unlinkable(pr.number, page)}`)
    return
  }
  const threshold = pageThresholdOf(cfg.prPage, entry, loadCatalog(root))
  const size = pageSize(pr)
  const placed = pageSiteOf(cfg, entry, { root })
  const report = {
    repo: name,
    label: `${spec}#${pr.number}`,
    spec,
    outside: true,
    page: null,
    pr: { number: pr.number, url: pr.url, head: pr.head, base: pr.base, branch: pr.branch, state: pr.state },
    size,
    threshold,
    due: pageDue(size, threshold),
    stale: false,
    site: placedSite(placed, entry, pr.number),
    why: placed.why ?? null,
    warning: placed.warning ?? null,
    source: null,
  }
  if (flags.json) return say(JSON.stringify([report], null, 2))
  if (notOpen) step(notOpen)
  sayReport(report)
}

// How far the base has moved past the work branch, and whether the branch conflicts with it,
// said before its PR is opened (hugoforte/rig#208). The mirror is fetched here, at the one
// moment the answer matters, because nothing else on the way to a PR fetches: the stack is read
// without a network round trip. Said and never stopped at (decision 66): the PR opens either way,
// and GitHub would say the same a minute later, only after review had begun. A base that moved
// is ordinary in a busy repo and is only said; a conflict is something to act on, and warned.
function sayStanding (cfg, entry, branch, base) {
  const t = trees(cfg)
  t.fetch({ org: entry.org, repo: entry.repo })
  const standing = t.standing({ org: entry.org, repo: entry.repo, branch, base })
  if (!standing) return
  const { behind, conflicts, error } = standing
  if (behind) step(`${entry.repo}: base moved — ${base} has ${behind} commit${behind === 1 ? '' : 's'} this branch does not`)
  if (error) warn(`${entry.repo}: could not test-merge ${branch} with ${base}: ${error}`)
  else if (conflicts.length) warn(`${entry.repo}: ${branch} conflicts with ${base} in ${conflicts.join(', ')} — \`git merge origin/${base}\` in the worktree, then push`)
}

// `rig pr --refresh`: each repo's open PR rewritten with `prText`. One that already says it is
// left alone, and a refresh never opens one. A stage GitHub would not answer for renders as
// "PR state unknown", so nothing is refreshed until it does, rather than writing that over a
// table that was right.
function refreshPrs (cfg, work, stack) {
  const unknown = unknownStages(stack).map(st => st.branch)
  if (unknown.length) return warn(`GitHub would not say what became of ${unknown.join(', ')} — nothing refreshed`)
  for (const entry of work.repos) {
    const { pr, prError } = prAndBase(cfg, entry, work.branch)
    if (prError) { warn(`${entry.repo}: GitHub would not say whether a PR is open (${prError}) — nothing refreshed`); continue }
    if (pr?.state !== 'open') { step(`${entry.repo}: no open PR — nothing to refresh`); continue }
    const spec = repoSpec(entry)
    const tickets = prTickets(cfg, work, stack, spec)
    const text = prText(cfg, work, stack, { spec, link: linkOrSay(cfg, spec), number: pr.number, tickets })
    sayTicketsLeftOff(spec, tickets)
    if (prSaysRecord(pr, text)) { step(`${entry.repo}: PR #${pr.number} is already up to date`); continue }
    const failed = trackerFailure(() => hostFor(entry.org, cfg).editPr(entry.org, entry.repo, pr.number, text))
    if (failed) { warn(`${entry.repo}: could not refresh PR #${pr.number} (${failed})`); continue }
    ok(`${entry.repo}: PR #${pr.number} refreshed from the record  ${C.dim(pr.url)}`)
  }
}

// Every branch of this work that every repo carries, flat: one `{ repo, branch, base, cutOn, pr }`
// row each. The base is read live (decision 63) because the base is what says where a stage
// sits in the stack — a recorded base is right once, and wrong the moment anything is rebased.
//
// Two sources, and neither is a copy of the other. **The record** answers for the work branch,
// whose base is the remote HEAD it was cut from, and for a merged pull request's terminal
// facts. **git** answers for the stages: whether the branch is there at all and what it sits
// on. Before this, only the record was read, and since nothing ever wrote a stage into it, no
// declared stage could be placed in the chain — which is hugoforte/rig#78.
//
// Nothing discovered is written back. A stage's place in the stack is a question the commits
// answer, and a recorded answer is a second one that disagrees the first time a branch moves.
function branchRows (cfg, work) {
  const rows = []
  const declared = (work.stages || []).map(s => s.branch)
  for (const entry of work.repos) {
    const base = workBranch(entry, work)?.base || entry.base
    const found = trees(cfg).chain({ org: entry.org, repo: entry.repo, branch: work.branch, base, stages: declared })
    const known = new Map(found.map(f => [f.branch, f]))
    // The record laid over what git found: a recorded base wins where there is one, because
    // the only branch that has one is the work branch and git cannot name a remote HEAD.
    for (const b of entry.branches || []) {
      const prior = known.get(b.branch)
      known.set(b.branch, { ...prior, ...b, base: b.base ?? prior?.base ?? null })
    }
    // A slice that landed usually loses its branch, and until `rig close` records the merged
    // pull request the record has nothing either — so a stage that finished would read as one
    // nobody ever cut, which is the symptom this whole change exists to remove. GitHub is
    // asked for the branches git could not find, and only those: a repo carrying the branch
    // costs nothing extra, and a row survives only if a pull request answers for it — or GitHub
    // would not say, since it may have landed. That row is marked `absent`, and `stageState`
    // counts it as unknown and never as a branch this repo carries.
    for (const b of declared) if (!known.has(b)) known.set(b, { branch: b, base: null, absent: true })
    for (const b of known.values()) {
      let pr = null
      const prError = trackerFailure(() => { pr = hostFor(entry.org, cfg).prForBranch(entry.org, entry.repo, b.branch) })
      const recorded = b.pr ? { ...b.pr, state: 'merged', recorded: true } : null
      const absent = Boolean(b.absent && !pr && !recorded)
      if (absent && !prError) continue
      rows.push({
        repo: entry.repo,
        branch: b.branch,
        // The live base wins when GitHub answered; git, then the record, is the fallback.
        base: (!prError && pr?.base) || b.base,
        // What the branch sits on now, for the checks that refuse over it: an open pull request's
        // base, and git's otherwise. A closed one's base is where it sat when it closed, and a
        // rebase since is the usual reason it closed.
        cutOn: (!prError && pr?.state === 'open' && pr.base) || b.base,
        pr: pr || recorded,
        prError: prError || null,
        absent,
      })
    }
  }
  return rows
}

// The stages of a work: declare one, or read the stack back.
//
// Declaring records the intent and nothing else — the branch, which is the stage's identity
// and the join across repos, and one line of what it delivers. Everything else is derived:
// whether it has started, whether it is up for review, whether it landed, which repos carry
// it, and where it sits in the stack. All of that is already written in the branches and the
// PRs, and a second copy in the record is the hand-maintained table that killed v1 — the very
// one `templates/rollout-testing-plan.md` still opens with.
//
// **rig does not cut the branch.** A stage's branch is made where branches are made, by you,
// in the repos it touches. Declaring it here is what joins those branches into one slice
// across repos and gives it the one line of prose nothing else can supply.
cmds.stage = ({ flags, positional }) => {
  const cfg = config()
  const work = openWork(cfg, flags)
  const branch = positional[0]

  if (flags.land) return landStages(cfg, work, branch, flags)
  if (flags.link) return linkStages(cfg, work, branch, flags)
  if (flags.planned) return replanStage(cfg, work, branch, flags)
  if (flags.dropped !== undefined || flags['replaced-by'] !== undefined) return withdrawStage(cfg, work, branch, flags)

  if (branch) {
    if (typeof flags.delivers === 'string' && /[\r\n]/.test(flags.delivers)) die('--delivers takes one line — it goes in a table row')
    // Declaring and cutting are two acts on two days: a stage is normally declared before
    // anyone makes its branch, which is why recording the branch at declaration time could
    // never be the whole answer. `--cut` is how the second act reaches a stage already
    // declared, and declaring and cutting at once is just both in one command.
    const declared = work.stages.find(s => s.branch === branch)
    const key = flags.key === true ? die('--key needs a ticket, PROJ-123 or owner/repo#7') : flags.key
    if (key && !isTicketKey(key)) die(`"${key}" is neither PROJ-123 nor owner/repo#7`)
    if (!declared) {
      const problem = stageBranchProblem(work, branch)
      if (problem) die(problem)
      if (flags.delivers === true) die('--delivers needs a line saying what this stage delivers')
      work.stages.push({ branch, delivers: flags.delivers || '', ...(key ? { tickets: [key] } : {}) })
    } else if (flags.cut && withdrawalOf(declared)) {
      die(`${branch} was withdrawn from the plan (${withdrawnLabel(withdrawalOf(declared))}) — there is nothing to cut`)
    } else if (!flags.cut && !key) {
      die(`${branch} is already a stage of this work`)
    } else if (key) {
      declared.tickets = declared.tickets || []
      if (!declared.tickets.includes(key)) declared.tickets.push(key)
    }
    const cut = flags.cut ? cutStageHere(cfg, work, branch) : null
    const stage = work.stages.find(s => s.branch === branch)
    commitAs(work.id, branch)
    saveWork(cfg, work)
    ok(`${work.id}: stage ${C.bold(branch)}${stage.delivers ? ` — ${stage.delivers}` : ''}`)
    if (stage.tickets?.length) say(`  ${C.dim(stage.tickets.join(', '))}`)
    if (cut) ok(`${cut.repo}: cut ${C.bold(branch)} on ${cut.base}`)
    if (!stage.delivers) {
      say(`  ${C.dim('nothing recorded about what it delivers — that one line is the only prose a stage carries')}`)
    }
    return
  }

  const stack = stackOf(work, branchRows(cfg, work))
  if (!stack.length) {
    say(`${C.bold(work.id)} ${C.dim('— no stages')}`)
    say(C.dim('  A work with no stages is one branch per repo, which is how every work starts.'))
    say(C.dim('  Declare one with `rig stage <branch> --delivers "..."` when a work wants slicing up.'))
    return
  }

  say(`${C.bold(work.id)} ${C.dim(`— ${stack.length} stage(s), in the order the branches are stacked`)}`)
  say('')
  const upNext = nextStage(stack)
  for (const [i, st] of stack.entries()) {
    const mark = st.landed ? C.green('✓') : st.withdrawn ? C.dim('✕') : st.open ? C.cyan('·') : st.started ? C.dim('·') : st.prUnknown ? C.yellow('?') : C.dim('○')
    say(`  ${mark} ${i + 1}. ${C.bold(st.branch)}${st === upNext ? C.dim('  ← next') : ''}`)
    if (st.delivers) say(`       ${st.delivers}`)
    if (st.tickets.length) say(`       ${C.dim(st.tickets.join(', '))}`)
    if (st.withdrawn) say(`       ${C.dim(`${withdrawnLabel(st.withdrawn)} (${st.withdrawn.at.slice(0, 10)})`)}`)
    if (st.started) say(`       ${C.dim(st.repos.join(', '))}`)
    // Not while GitHub would not say: the branch may be gone because the stage landed.
    else if (!st.withdrawn && !st.prUnknown) say(`       ${C.dim('not cut in any repo yet')}`)
    for (const pr of st.prs) {
      say(`       ${C.dim(`${pr.repo}: PR #${pr.number} ${pr.state} ${pr.url}`)}`)
    }
    // Said out loud rather than left to read as "no PR": the two look identical otherwise,
    // and only one of them means there is nothing to review.
    if (st.prUnknown) say(`       ${C.yellow(`PR state unknown in ${st.prUnknown.join(', ')}`)}`)
  }
  // The header above says the list is in the order the branches are stacked. Where the branches
  // contradict that — a stage sitting on something this stack does not contain — it is said out
  // loud: a numbered list reads as evidence whether or not it is, and the reader has no other
  // way to tell.
  const adrift = adriftNote(stack)
  if (adrift) {
    say('')
    say(`  ${C.yellow(adrift)}`)
  }
}

// `--dropped` and `--replaced-by`: a declared stage withdrawn from the plan (decision 126). Only
// a stage with no pull request open or merged, so a withdrawn stage never has work in review or
// in the work branch that the record then says is gone.
function withdrawStage (cfg, work, branch, flags) {
  const { dropped, 'replaced-by': by } = flags
  if (!branch) die('--dropped and --replaced-by name the stage: `rig stage <branch> --dropped "why"`')
  if (dropped !== undefined && by !== undefined) die('--dropped and --replaced-by are alternatives; pass one')
  if (flags.cut || flags.key !== undefined || flags.delivers !== undefined) die('--dropped and --replaced-by withdraw a stage, and take nothing else')
  if (dropped === true || (dropped !== undefined && !dropped.trim())) die('--dropped needs the reason')
  if (dropped !== undefined && /[\r\n]/.test(dropped)) die('--dropped takes the reason in one line — it goes in a table row')
  if (by === true) die('--replaced-by needs the branch of the stage that replaced it')
  const declared = work.stages.find(s => s.branch === branch) || die(`${branch} is not a stage of ${work.id}`)
  if (by === branch) die(`${branch} cannot replace itself`)
  if (by !== undefined) {
    const replacement = work.stages.find(s => s.branch === by)
    if (!replacement) die(`${by} is not a stage of ${work.id} — declare it first: \`rig stage ${by} --delivers "..."\``)
    if (withdrawalOf(replacement)) die(`${by} was withdrawn itself (${withdrawnLabel(withdrawalOf(replacement))}) — name the stage that did the work`)
  }
  const replaced = work.stages.filter(s => s.replacedBy === branch && s.replacedAt).map(s => s.branch)
  if (replaced.length) die(`${replaced.join(', ')} was replaced by ${branch} — withdraw that first, or the record says the work went nowhere`)
  const rows = branchRows(cfg, work)
  const st = stackOf(work, rows).find(s => s.branch === branch)
  const merged = st.prs.filter(pr => pr.state === 'merged')
  const open = st.prs.filter(pr => pr.state === 'open')
  if (merged.length) die(`${branch} has landed in ${merged.map(pr => pr.repo).join(', ')} — it is in ${work.branch}, so it cannot be withdrawn`)
  if (open.length) die(`${branch} has ${open.map(pr => `PR #${pr.number} open in ${pr.repo}`).join(', ')} — close it first, then withdraw the stage`)
  if (st.prUnknown) die(`GitHub would not say whether ${branch} has a PR in ${st.prUnknown.join(', ')} — nothing recorded`)
  // A stage cut on this one carries its commits, so they would land with it while the record
  // said they were gone.
  const live = new Set(work.stages.filter(s => !withdrawalOf(s)).map(s => s.branch))
  const above = rows.filter(r => r.cutOn === branch && live.has(r.branch))
  if (above.length) die(`${above.map(r => `${r.branch} is cut on it in ${r.repo}`).join(', ')} — rebase that off ${branch} first`)
  const reason = dropped?.trim()
  // A second withdrawal replaces the first: the date that matters is the current decision's.
  for (const k of ['droppedAt', 'reason', 'replacedAt', 'replacedBy']) delete declared[k]
  const at = new Date().toISOString()
  Object.assign(declared, by !== undefined ? { replacedAt: at, replacedBy: by } : { droppedAt: at, reason })
  const done = by !== undefined ? `${branch} replaced by ${by}` : `${branch} dropped`
  commitAs(work.id, done)
  saveWork(cfg, work)
  ok(`${work.id}: stage ${C.bold(branch)} ${withdrawnLabel(withdrawalOf(declared))}`)
}

// `--link`: each repo's open stage pull requests registered as one GitHub stack on the work
// branch, with `gh stack link` (decision 152). It writes nothing into the record, so it commits
// nothing, and every repo is a report: a repo that cannot be linked is said and the next is
// tried. Without `gh stack` the base branches still carry the stack, so its absence is said and
// never fatal. A repo whose stacks GitHub would not list is linked all the same: a link only
// ever makes a stack or grows the one that holds these PRs.
function linkStages (cfg, work, branch, flags) {
  if (branch) die('--link registers every stage at once, and takes no branch: `rig stage --link`')
  const others = ['dropped', 'replaced-by', 'cut', 'key', 'delivers', 'planned'].filter(k => flags[k] !== undefined)
  if (others.length) die(`--link registers the stages as they are, and takes nothing else (${others.map(k => `--${k}`).join(', ')})`)
  if (!work.stages.length) die(`${work.id} has no stages — there is nothing to link`)
  const stack = stackOf(work, branchRows(cfg, work))
  let tool = null
  for (const entry of work.repos) {
    const s = stageStack(cfg, stack, entry, work.branch)
    if (!s) { step(`${entry.repo}: fewer than two stage PRs open — nothing to stack`); continue }
    if (s.problem) { warn(`${entry.repo}: not linked — ${s.problem}`); continue }
    const numbers = s.prs.map(pr => `#${pr.number}`).join(', ')
    if (s.linked) { step(`${entry.repo}: already GitHub stack #${s.stack.number}`); sayStackMerge(s.stack.number); continue }
    // Asked once, at the first repo that needs it, and said once; every later repo is still
    // reported, and none of them can be linked either. The stack tool is this machine's.
    if (!tool) {
      const failed = trackerFailure(() => { tool = host().stackTool() })
      if (failed) tool = 'unasked'
      if (failed) warn(`could not ask gh about gh stack (${failed})`)
      else if (tool === 'missing') warn('gh stack is not installed — `gh extension install github/gh-stack`; the base branches already carry the stack')
      else if (tool === 'old') warn('gh stack has no `link` — `gh extension upgrade gh-stack`; the base branches already carry the stack')
    }
    if (tool !== 'ok') { step(`${entry.repo}: ${numbers} not linked`); continue }
    const failed = trackerFailure(() => hostFor(entry.org, cfg).linkStack(entry.org, entry.repo, { base: work.branch, urls: s.prs.map(pr => pr.url) }))
    if (failed) { warn(`${entry.repo}: could not link ${numbers} (${failed})`); continue }
    // Read back rather than trusted: `gh stack link` can succeed and leave a PR out.
    const made = stageStack(cfg, stack, entry, work.branch)
    if (made.linked) {
      ok(`${entry.repo}: ${numbers} are GitHub stack #${made.stack.number}`)
      sayStackMerge(made.stack.number)
    } else if (made.unknown) {
      ok(`${entry.repo}: ${numbers} linked; GitHub would not list its stacks to say which`)
      sayStackMerge('<n>')
    } else warn(`${entry.repo}: gh stack link ran, and ${numbers} are still not one stack${made.problem ? ` — ${made.problem}` : ''}`)
  }
}

// `--land`: the stages merged down into the work branch, with a merge commit, and never past it
// (decision 207). With a branch, that stage and every stage below it; without, every stage
// still to land. Anything may merge into a work branch, and nothing merges out of one but the
// human merging the work PR, so the lowest PR in each repo must be based on the work branch,
// and the work PR is never asked about.
//
// Every repo is checked before any repo merges, because a stage spans repos: a refusal in one
// lands nothing anywhere. A stage PR is refused while it is a draft, while its checks have not
// passed, while changes are requested on it, and while a review asked for is not given, since
// a human reviewing a stage makes its merge theirs. Two or more open stage PRs in a repo land as
// GitHub's atomic stack merge, linked first when they are not one stack yet, which is why
// `stageStack`'s problems refuse here as they are named by `--link`; one lands on its own. Like
// `--link`, it writes nothing into the record: the merged PRs' terminal facts are `rig close`'s.
function landStages (cfg, work, branch, flags) {
  const others = ['dropped', 'replaced-by', 'cut', 'key', 'delivers', 'planned', 'link'].filter(k => flags[k] !== undefined)
  if (others.length) die(`--land merges the stages as they are, and takes nothing else (${others.map(k => `--${k}`).join(', ')})`)
  // A value, or a branch that came out empty, would otherwise read as "every stage".
  if (flags.land !== true) die('--land takes no value — name the stage before it: `rig stage <branch> --land`')
  if (branch === '') die('the stage named for --land is empty — name one, or name none to land them all')
  if (!work.stages.length) die(`${work.id} has no stages — there is nothing to land`)
  const stack = stackOf(work, branchRows(cfg, work))
  const unknown = unknownStages(stack).map(st => st.branch)
  if (unknown.length) die(`GitHub would not say what became of ${unknown.join(', ')} — nothing landed`)
  const live = stack.filter(st => !st.landed && !st.withdrawn)
  if (!live.length) die(`every stage of ${work.id} has landed — there is nothing to land`)
  const upTo = branch ? live.slice(0, live.findIndex(st => st.branch === branch) + 1) : live
  if (!upTo.length) die(`${branch} is not a stage of ${work.id} still to land`)

  const problems = upTo.filter(st => !st.started).map(st => `${st.branch} is not cut in any repo yet`)
  const plans = []
  const needs = new Set()
  for (const entry of work.repos) {
    const prs = []
    for (const st of upTo.filter(s => s.repos.includes(entry.repo))) {
      const pr = st.prs.find(p => p.repo === entry.repo)
      if (pr?.state === 'merged') continue
      if (pr?.state === 'open') prs.push({ ...pr, branch: st.branch })
      else problems.push(`${st.branch} has no open PR in ${entry.repo}`)
    }
    if (!prs.length) continue
    const base = workBranch(entry, work)?.base || entry.base
    if (base === work.branch) { problems.push(`${entry.repo}: ${work.branch} is the base branch itself — rig lands a stage into the work branch and never further`); continue }
    // A merge queue picks its own merge method and may land a stack in parts, so neither the
    // merge commit nor the all-or-nothing could be kept.
    let queued = null
    const unasked = trackerFailure(() => { queued = hostFor(entry.org, cfg).mergeQueue(entry.org, entry.repo, work.branch) })
    if (unasked) { problems.push(`${entry.repo}: GitHub would not say whether ${work.branch} has a merge queue (${unasked})`); continue }
    if (queued) { problems.push(`${entry.repo}: ${work.branch} has a merge queue, which picks its own merge method and may land the stages in parts`); continue }
    const s = stageStack(cfg, stack, entry, work.branch)
    if (s?.problem) { problems.push(`${entry.repo}: ${s.problem}`); continue }
    // A stack merges into its own base, so one GitHub would not list is one whose base nobody
    // has checked: it may already hold these PRs on top of the work PR, on the base branch.
    if (s?.unknown) { problems.push(`${entry.repo}: GitHub would not list its stacks, so where a stack merge would land cannot be checked`); continue }
    if (!s && prs[0].base !== work.branch) {
      problems.push(`${entry.repo}: #${prs[0].number} (${prs[0].branch}) is based on ${prs[0].base}, not ${work.branch} — rig lands a stage into the work branch and never further`)
      continue
    }
    // One open stage PR may still sit in the stack the stages below it merged from, and
    // GitHub merges a stacked PR only with its stack. One GitHub would not list stacks for goes
    // through `gh pr merge`, which lands on the PR's base, checked above, or refuses.
    const held = s ? null : heldIn(cfg, entry, prs[0].number, work.branch)
    if (held?.problem) { problems.push(`${entry.repo}: ${held.problem}`); continue }
    for (const pr of prs) {
      const ready = hostFor(entry.org, cfg).prReadiness(entry.org, entry.repo, pr.number)
      const says = unready(ready)
      if (says) problems.push(`${entry.repo}: #${pr.number} (${pr.branch}): ${says}`)
      pr.checked = ready?.head || null
    }
    if (s || held) needs.add('merge')
    if (s && !s.linked) needs.add('link')
    plans.push({ entry, prs, stacked: s, held })
  }
  // Asked once per subcommand, whichever repos need it: the stack tool is this machine's.
  const tools = [...needs].map(c => [c, host().stackTool(c)])
  const old = tools.filter(([, t]) => t === 'old').map(([c]) => c)
  if (tools.some(([, t]) => t === 'missing')) problems.push('gh stack is not installed — `gh extension install github/gh-stack`; a stack of stage PRs lands only as one')
  else if (old.length) problems.push(`gh stack has no \`${old.join('` or `')}\` — \`gh extension upgrade gh-stack\``)
  if (problems.length) die(`nothing landed:\n${problems.map(p => `  - ${p}`).join('\n')}`)

  const numbers = prs => prs.map(pr => `#${pr.number}`).join(', ')
  for (const { entry, stacked } of plans.filter(p => p.stacked && !p.stacked.linked)) {
    const failed = trackerFailure(() => hostFor(entry.org, cfg).linkStack(entry.org, entry.repo, { base: work.branch, urls: stacked.prs.map(pr => pr.url) }))
    if (failed) die(`${entry.repo}: could not link ${numbers(stacked.prs)} (${failed}) — nothing landed`)
    // Read back rather than trusted, as `--link` does: a stack missing a PR would merge
    // what sits below it without what it was cut on.
    const made = stageStack(cfg, stack, entry, work.branch)
    if (made.unknown) die(`${entry.repo}: ${numbers(stacked.prs)} were linked, and GitHub would not list its stacks to say where — nothing landed`)
    if (!made.linked) die(`${entry.repo}: gh stack link ran, and ${numbers(stacked.prs)} are still not one stack — nothing landed`)
  }
  const landed = []
  for (const { entry, prs, stacked, held } of plans) {
    const top = prs[prs.length - 1]
    // Asked again just before the merge, since linking and the repos before this one take time:
    // a check failing or a review asked for since is no less a refusal, and `gh stack merge`
    // takes no head to match, so a push since would land what nothing checked. A window stays,
    // a short one.
    const changed = prs.flatMap(pr => {
      const ready = hostFor(entry.org, cfg).prReadiness(entry.org, entry.repo, pr.number)
      const says = unready(ready) || (ready.head !== pr.checked ? 'it was pushed to since it was checked' : null)
      return says ? [`#${pr.number} (${pr.branch}): ${says}`] : []
    })
    if (changed.length) die(`${entry.repo}: ${changed.join('; ')} — run it again${landed.length ? ` — ${landed.join('; ')} landed already` : ' — nothing landed'}`)
    const failed = trackerFailure(() => stacked || held
      ? hostFor(entry.org, cfg).mergeStack(entry.org, entry.repo, top.number)
      : hostFor(entry.org, cfg).mergePr(entry.org, entry.repo, top.number, { head: top.checked }))
    if (failed) die(`${entry.repo}: could not land ${numbers(prs)} (${failed})${landed.length ? ` — ${landed.join('; ')} landed already` : ''}`)
    ok(`${entry.repo}: landed ${numbers(prs)} in ${work.branch}`)
    landed.push(`${numbers(prs)} in ${entry.repo}`)
    const on = trees(cfg).state({ dir: entry.path, base: entry.base, recordedBase: entry.base, branch: work.branch }).on
    if (prs.some(pr => pr.branch === on)) say(`  ${C.dim(`the worktree is still on ${on} — ${backToWorkBranch(work).map(c => `\`${c}\``).join(', then ')}`)}`)
  }
}

// The open GitHub stack a lone stage PR sits in, or null: in none, or GitHub would not list
// them. `problem` where merging it with that stack would land something else, past the work
// branch or below the PR.
function heldIn (cfg, entry, number, workBranch) {
  let stacks = null
  trackerFailure(() => { stacks = hostFor(entry.org, cfg).stacks(entry.org, entry.repo) })
  const held = stacks?.find(s => s.open && s.prs.includes(number))
  if (!held) return null
  const below = held.prs.slice(0, held.prs.indexOf(number)).filter(n => held.openPrs.includes(n))
  const problem = held.base !== workBranch ? `#${number} sits in GitHub stack #${held.number}, which is on ${held.base}, not ${workBranch}`
    : below.length ? `#${number} sits in GitHub stack #${held.number} on ${below.map(n => `#${n}`).join(', ')}, which is no stage still to land`
      : null
  return { ...held, problem }
}

// What each readiness field is, for a sentence naming a word rig could not read in it.
const UNREAD_FIELDS = { checks: 'its checks are', decision: 'its review decision is', mergeable: 'whether it merges cleanly is' }

// Why a stage PR is not one to merge, or null when it is. `ready` is `prReadiness`'s answer.
// A rollup of null is a head with no checks set up, which the hand-over reads the same way.
function unready (ready) {
  if (!ready) return 'GitHub would not say whether it is ready'
  // The head is what the merge is pinned to, so one not said is a merge nothing pins.
  if (!ready.head) return 'GitHub would not say which commit it is at'
  if (ready.draft) return 'it is a draft'
  // A field GitHub said in a word rig has none for is one rig cannot vouch for, so it refuses.
  const unread = Object.entries(ready.unread || {}).map(([field, said]) => `GitHub says ${UNREAD_FIELDS[field]} ${said}, which rig does not understand`)
  if (unread.length) return unread.join('; ')
  if (ready.mergeable === 'conflicting') return 'it conflicts with the branch it merges into'
  if (ready.checks === 'failing') return 'its checks are failing'
  if (ready.checks && ready.checks !== 'passing') return 'its checks have not passed yet'
  if (ready.decision === 'changes-requested') return 'changes are requested'
  if (ready.decision === 'review-required') return 'it needs an approving review before it can merge'
  if (ready.requested > 0) return 'a review is requested and not given — that merge is the reviewer\'s'
  return null
}

// One repo's open stage pull requests as a GitHub stack: `stackState` over the stacks GitHub
// lists, and `unknown` when it would not list them. Null, with no lookup, where fewer than two
// are open. `rig next` and `rig stage --link` both read it, so the offer and the command never
// disagree about what there is to link.
function stageStack (cfg, stack, entry, workBranch) {
  if (!stackState(stack, entry.repo, workBranch, [])) return null
  let stacks = null
  trackerFailure(() => { stacks = hostFor(entry.org, cfg).stacks(entry.org, entry.repo) })
  return { ...stackState(stack, entry.repo, workBranch, stacks || []), unknown: stacks === null }
}

// A stage merges into the work branch with a merge commit (decision 75), and a stack records no
// merge method, so it is said wherever a stack is made or found (decision 153). All at once
// rewrites no head; bottom-up is fine too, and `rig close` compares what GitHub rewrote by patch.
// `rig stage --land` merges it that way (decision 207), so it is named first.
function sayStackMerge (number) {
  say(`  ${C.dim(`land it with \`rig stage --land\`; by hand, with a merge commit, never a squash — gh stack merge ${number} --merge`)}`)
}

// `--planned`: a withdrawn stage put back in the plan (decision 140). A stage cut on another that
// is still withdrawn stays out, because it carries that one's commits and would land them.
function replanStage (cfg, work, branch, flags) {
  if (!branch) die('--planned names the stage: `rig stage <branch> --planned`')
  const others = ['dropped', 'replaced-by', 'cut', 'key', 'delivers'].filter(k => flags[k] !== undefined)
  if (others.length) die(`--planned puts a withdrawn stage back, and takes nothing else (${others.map(k => `--${k}`).join(', ')})`)
  const declared = work.stages.find(s => s.branch === branch) || die(`${branch} is not a stage of ${work.id}`)
  if (!withdrawalOf(declared)) die(`${branch} is not withdrawn — there is nothing to put back`)
  const withdrawn = new Set(work.stages.filter(s => withdrawalOf(s)).map(s => s.branch))
  const on = branchRows(cfg, work).find(r => r.branch === branch && withdrawn.has(r.cutOn))
  if (on) die(`${branch} is cut on ${on.cutOn} in ${on.repo}, which was withdrawn — put that back first, or rebase ${branch} off it`)
  for (const k of ['droppedAt', 'reason', 'replacedAt', 'replacedBy']) delete declared[k]
  commitAs(work.id, `${branch} back in the plan`)
  saveWork(cfg, work)
  ok(`${work.id}: stage ${C.bold(branch)} back in the plan`)
}

// `--cut`: make the stage's branch here, on top of whatever this repo's stack reaches.
//
// **Which repo is never asked for.** It is the worktree the command runs in — the same
// convention every rig command already uses to resolve the work itself. A repo list typed at
// declaration time would be a prediction of a stage's scope, and the repos a stage touches
// are *derived* from where its branch is found, so a branch cut on a guess is
// indistinguishable from one cut on purpose. Over-cutting corrupts the derived answer;
// under-cutting costs nothing, because you cut it yourself later and discovery finds it.
//
// The base is this repo's own top of stack, which is the whole reason rig is worth having cut
// it: at the moment of the cut the base is not in doubt, and it never needs recording.
//
// Fetched first, and cut from the newer copy of the base, as attempts are: a stage lands by a
// merge on GitHub, so the work branch here is behind the one that holds it until a fetch. Where
// the two copies have diverged, the copy here wins, as it did before rig fetched: the ordinary
// reason is a stage rebased here and not force-pushed yet.
function cutStageHere (cfg, work, branch) {
  const entry = worktreeHere(work, '--cut makes the branch in one repo')
  const { org, repo } = entry
  const t = trees(cfg)
  if (!t.refresh({ org, repo })) warn(`${repo}: could not fetch, so cutting from the copies this mirror last saw`)
  const below = stageBase(cfg, work, entry, branch)
  const { base } = below
  const tip = newerTip(t, { org, repo, branch: base })
  const sha = tip.sha || die(`${repo}: ${base} is in neither the mirror nor the remote; there is nothing to cut ${branch} on`)
  if (tip.diverged) warn(`${repo}: ${base} here (${tip.local.slice(0, 7)}) and on the remote (${tip.remote.slice(0, 7)}) have diverged; cutting on the copy here`)
  const missing = unheldBy(t, entry, below, sha)
  if (missing) die(`${repo}: ${missing}`)
  const failed = t.cutHere({ dir: entry.path, branch, base: sha })
  if (failed) die(`${repo}: could not cut ${branch} on ${base} — ${failed}`)
  return { repo, base }
}

// The copy of a branch to cut from: the remote's where this mirror's is behind it, and this
// mirror's otherwise, including where neither copy holds the other (`diverged`), so a cut from
// either would leave the other's commits out. `sha` is null where neither copy exists.
function newerTip (t, { org, repo, branch }) {
  const at = t.tips({ org, repo, branch })
  const both = at.local && at.remote && at.local !== at.remote
  const behind = both && t.ancestor({ org, repo, ancestor: at.local, of: at.remote })
  const diverged = Boolean(both && !behind && !t.ancestor({ org, repo, ancestor: at.remote, of: at.local }))
  return { ...at, sha: behind ? at.remote : at.local || at.remote, diverged }
}

// Why a cut from `sha` would leave out a stage that merged on GitHub, or null. Such a stage is
// one whose branch is gone and which the work branch here did not hold: GitHub said it merged,
// so it is not cut on, and the base must hold it instead. A failed fetch is the usual reason it
// does not; a PR merged into the stage below, rather than the work branch, is the other.
function unheldBy (t, entry, below, sha) {
  const { org, repo } = entry
  const u = below.unheld.find(s => !s.shas.some(x => t.ancestor({ org, repo, ancestor: x, of: sha })))
  if (!u) return null
  return u.into === below.workBranch
    ? `${u.branch} landed on GitHub but ${below.base} here does not hold it yet; fetch, then cut again`
    : `${u.branch} merged into ${u.into} on GitHub and its branch is gone, but ${below.base} here does not hold it; fetch, or land ${u.into}, then cut again`
}

// The attached repo whose worktree the command runs in, or a refusal naming the ones it could be.
function worktreeHere (work, what) {
  const here = cwd()
  const entry = work.repos.find(r => sameDir(r.path, here) || insideDir(here, r.path))
  if (entry) return entry
  const names = work.repos.map(r => r.repo).join(', ') || 'none attached yet'
  die(`${what}: run it inside one of ${work.id}'s worktrees (${names})`)
}

// What a stage is cut from in a repo: the top of the stack that repo carries, the stage itself
// left out, else the work branch (hugoforte/rig#405).
//
// A stage whose PR merged in this repo is left out when the work branch holds it, by its PR's
// head or merge commit or a copy of its branch, since the work branch then holds everything it
// does; whether another repo merged it too is that repo's business. One the work branch does not
// hold is still cut on while its branch exists, as one merged into the stage below rather than
// the work branch is. One whose branch is gone as well is left out and returned in `unheld`, so
// the cut can check that what it cuts from holds it.
//
// `top` is the stage the old rule cut on, the top of the stack landed or not, for `--keep`'s
// check of attempts cut before the stage under them landed.
function stageBase (cfg, work, entry, branch) {
  const { org, repo } = entry
  const t = trees(cfg)
  const carried = stackOf(work, branchRows(cfg, work))
    .filter(st => st.branch !== branch && st.repos.includes(repo) && !st.withdrawn)
  const workTip = newerTip(t, { org, repo, branch: work.branch }).sha
  const held = sha => Boolean(workTip) && t.ancestor({ org, repo, ancestor: sha, of: workTip })
  const open = []
  const unheld = []
  for (const st of carried) {
    const pr = st.prs.find(p => p.repo === repo)
    if (pr?.state !== 'merged') { open.push(st.branch); continue }
    const copies = t.tips({ org, repo, branch: st.branch })
    const shas = [pr.head, pr.merge].filter(Boolean)
    if ([...shas, copies.local, copies.remote].filter(Boolean).some(held)) continue
    if (copies.local || copies.remote) { open.push(st.branch); continue }
    if (shas.length) unheld.push({ branch: st.branch, into: pr.base, shas })
  }
  const top = carried.at(-1)
  return {
    base: open.at(-1) || work.branch,
    workBranch: work.branch,
    unheld,
    top: top ? { branch: top.branch, head: top.prs.find(p => p.repo === repo)?.head || null } : null,
  }
}

// ---------------------------------------------------------------- attempts

// One branch of the work — a declared stage, or the work branch — tried several ways at once
// (hugoforte/rig#321). Each attempt is a sibling branch, `<branch>@<n>`, with a worktree of its
// own beside the repo's, `<repo>@<n>`, so each can be handed to an agent of its own. Bare, it
// compares them; `--run` runs each repo's checks in each; `--keep` fast-forwards the branch to
// the one that won and discards the rest, and `--dropped` discards them all. The record keeps
// that the set existed and how it ended, and the notes keep why.
cmds.attempt = ({ flags, positional }) => {
  const cfg = config()
  const work = openWork(cfg, flags)
  const branch = positional[0] || work.branch
  const stage = work.stages.find(s => s.branch === branch)
  if (branch !== work.branch && !stage) die(`${branch} is neither ${work.id}'s work branch nor one of its stages — \`rig stage\` lists them`)
  const acts = ['n', 'run', 'keep', 'dropped'].filter(f => flags[f] !== undefined)
  if (acts.length > 1) die(`--${acts[0]} and --${acts[1]} are two acts — one at a time`)
  // Ending a set is never refused: a set left open with no way to end it holds `rig close` up
  // for good. Starting one, or adding to it, is.
  if (acts.length && flags.dropped === undefined && work.closedAt) die(`${work.id} is ${work.abandonedAt ? 'abandoned' : 'closed'} — there is nothing left to try`)
  // A stage withdrawn from the plan is landed by no PR, so nothing is cut, run or kept on it; its
  // attempts can only be compared and dropped.
  if (acts.length && flags.dropped === undefined && stage && withdrawalOf(stage)) die(`${branch} was withdrawn from the plan (${withdrawnLabel(withdrawalOf(stage))}) — there is nothing to try; \`rig attempt ${branch} --dropped "why"\` ends its attempts`)
  if (flags.n !== undefined) return cutAttempts(cfg, work, branch, flags)
  const set = openSet(work, branch) || die(`no attempts are open on ${branch} — \`rig attempt ${branch} --n 2\`, in one of the work's worktrees, cuts them`)
  if (flags.run) return runAttempts(cfg, work, set)
  if (flags.keep !== undefined) return keepAttempt(cfg, work, set, flags)
  if (flags.dropped !== undefined) return dropAttempts(cfg, work, set, flags)
  compareAttempts(cfg, work, set)
}

// Every attempt of one open set the record counts, in each repo it was cut in: each with its
// folder (`dir`, and `here` when it exists on the attempt's branch) and the mirror's copies of its
// branch, which are null for one cut on another machine and never pushed. A folder of the right
// name on another branch is not this attempt's.
//
// `tip` is the newest copy: the remote's where it is ahead of this mirror's, as it is for an
// attempt another machine pushed to, and this mirror's otherwise. `diverged` where neither copy
// holds the other, so neither is the attempt.
function attemptTrees (cfg, work, set) {
  const t = trees(cfg)
  return attemptsOf(work, [set]).map(a => {
    const entry = work.repos.find(r => r.repo === a.repo)
    const dir = path.join(workDir(cfg, work.id), a.folder)
    const tips = t.tips({ org: entry.org, repo: entry.repo, branch: a.branch })
    const holds = (ancestor, of) => t.ancestor({ org: entry.org, repo: entry.repo, ancestor, of })
    const both = tips.local && tips.remote && tips.local !== tips.remote
    const ahead = both && holds(tips.local, tips.remote)
    const diverged = both && !ahead && !holds(tips.remote, tips.local)
    return { ...a, entry, dir, here: exists(dir) && branchIn(dir) === a.branch, ...tips, diverged, tip: ahead ? tips.remote : tips.local || tips.remote }
  })
}

// Every folder of this machine named for an attempt of an open set, whatever it has checked out:
// what the teardowns and the stray check need, since a folder on a detached HEAD mid-rebase is
// still that attempt's, and still holds whatever is uncommitted in it. All but one off its own
// branch and on the branch an ended set cut under the same name, which is that set's — left by a
// keep or a drop on another machine — and goes with it, whatever set is open now. A set cut again
// at the branch a dropped one was at has the same names, and its folders on them are its own.
function attemptFolderNamesHere (cfg, work) {
  const ended = attemptsOf(work, endedSets(work))
  return attemptsOf(work)
    .map(a => ({ ...a, entry: work.repos.find(r => r.repo === a.repo), dir: path.join(workDir(cfg, work.id), a.folder) }))
    .filter(a => exists(a.dir))
    .filter(a => {
      if (!ended.some(e => e.folder === a.folder)) return true
      const on = branchIn(a.dir)
      return on === a.branch || !ended.some(e => e.folder === a.folder && e.branch === on)
    })
}

const endedSets = work => (work.attempts || []).filter(s => !isOpen(s))

// The same, only those on their attempt's branch: what doctor, the generated file and the commands
// that act on an attempt read. One git call a folder.
const attemptFoldersHere = (cfg, work) => attemptFolderNamesHere(cfg, work).filter(a => branchIn(a.dir) === a.branch)

// Folders of this machine that rig cut for a set which has since ended — on another machine,
// whose keep or drop could not reach this disk — still on their attempt's branch. Not strays:
// they are rig's own worktrees, and the teardowns remove them, refusing only over what is
// uncommitted in them. A folder an open set claims is that set's.
function endedFoldersHere (cfg, work) {
  const open = new Set(attemptFolderNamesHere(cfg, work).map(a => a.folder))
  const seen = new Set()
  return attemptsOf(work, endedSets(work))
    .filter(a => !open.has(a.folder))
    .map(a => ({ ...a, entry: work.repos.find(r => r.repo === a.repo), dir: path.join(workDir(cfg, work.id), a.folder) }))
    .filter(a => exists(a.dir) && branchIn(a.dir) === a.branch && !seen.has(a.folder) && seen.add(a.folder))
}

const uncommittedIn = dir => git(dir, 'status', '--porcelain').out.split('\n').filter(Boolean).length
const branchIn = dir => git(dir, 'symbolic-ref', '-q', '--short', 'HEAD').out || null

// More attempts than this is a fleet, not a comparison, and each one is a whole checkout.
const MOST_ATTEMPTS = 9

// `--n`: the attempts, cut in the repo whose worktree the command runs in, the way `rig stage
// --cut` cuts a stage, and for the same reason: which repos an attempt touches is read from where
// its branch is found, so one cut on a guess would look like one cut on purpose. They are cut
// from the branch's tip where it exists, and where it does not — a stage nobody has started —
// from what `--cut` would cut the stage from. Run again with a larger number, it cuts only the
// attempts that are missing.
//
// A repo holds one open set at a time, because the folders `<repo>@<n>` do not say which branch
// they are attempts at. And a new attempt never takes over a branch that already exists: one an
// earlier set left on the remote holds work that set ended, which a keep would bring back.
function cutAttempts (cfg, work, branch, flags) {
  const { n, problem } = attemptNumber(flags.n, '--n')
  if (problem) die(problem)
  if (n < 2) die('--n wants two or more — one attempt is the branch itself')
  if (n > MOST_ATTEMPTS) die(`--n takes at most ${MOST_ATTEMPTS} — each attempt is a whole checkout`)
  const entry = worktreeHere(work, '--n cuts the attempts in one repo')
  const { org, repo } = entry
  const t = trees(cfg)
  // Fetched first, and cut from the newer copy: attempts cut from a copy the remote has moved past
  // could never be kept, since a keep only fast-forwards.
  if (!t.refresh({ org, repo })) warn(`${repo}: could not fetch — cutting from the copies this mirror last saw`)
  const elsewhere = openSets(work).find(s => s.branch !== branch && countIn(s, repo) > 0)
  if (elsewhere) die(`${repo} already holds the attempts at ${elsewhere.branch} — keep one or drop them first: \`rig attempt ${elsewhere.branch}\``)
  let set = openSet(work, branch)
  // The numbers this set already has in this repo are its own; any other that exists is not.
  const known = set ? countIn(set, repo) : 0
  const taken = []
  for (let i = known + 1; i <= n; i++) {
    const tips = t.tips({ org, repo, branch: attemptBranch(branch, i) })
    if (tips.local || tips.remote) taken.push(attemptBranch(branch, i))
  }
  if (taken.length) {
    die(`${taken.join(', ')} already ${taken.length === 1 ? 'exists' : 'exist'} in ${repo}, left by an earlier set — rig will not take ${taken.length === 1 ? 'it' : 'them'} over for a new attempt; delete ${taken.length === 1 ? 'it' : 'them'} first (\`git branch -D\`, \`git push origin --delete\`)`)
  }
  // A folder of an attempt's name that is not on its branch is somebody's, and is not taken over.
  const occupied = Array.from({ length: n }, (_, i) => i + 1)
    .map(i => ({ name: attemptBranch(branch, i), folder: attemptFolder(repo, i), dir: path.join(workDir(cfg, work.id), attemptFolder(repo, i)) }))
    .filter(a => exists(a.dir) && branchIn(a.dir) !== a.name)
  if (occupied.length) die(`${occupied.map(a => a.folder).join(', ')} already ${occupied.length === 1 ? 'exists' : 'exist'} in the work folder and ${occupied.length === 1 ? 'is' : 'are'} not on ${occupied.map(a => a.name).join(', ')} — move ${occupied.length === 1 ? 'it' : 'them'} out of the way first`)
  const own = t.tips({ org, repo, branch })
  const below = own.local || own.remote ? null : stageBase(cfg, work, entry, branch)
  const base = below ? below.base : branch
  const tip = newerTip(t, { org, repo, branch: base })
  if (tip.diverged) die(`${repo}: ${base} here and on the remote have diverged — bring them together, then cut the attempts`)
  const from = tip.sha || die(`${repo}: ${base} is in neither the mirror nor the remote — there is nothing to cut the attempts from`)
  const missing = below && unheldBy(t, entry, below, from)
  if (missing) die(`${repo}: ${missing}`)
  if (!set) {
    set = { branch, count: 0, at: new Date().toISOString(), repos: [] }
    ;(work.attempts ||= []).push(set)
  }
  const made = []
  for (let i = 1; i <= n; i++) {
    const name = attemptBranch(branch, i)
    const dest = path.join(workDir(cfg, work.id), attemptFolder(repo, i))
    if (exists(dest)) { step(`${attemptFolder(repo, i)} is already here`); continue }
    const tips = t.tips({ org, repo, branch: name })
    // An attempt of this set already cut — on another machine, or before its folder was deleted —
    // is put back as it is rather than cut again over the top of it. One the set counts with no
    // copy anywhere was never pushed, and a new one cut here would be a second attempt n.
    if (i <= known && !tips.local && !tips.remote) {
      warn(`${attemptFolder(repo, i)}: ${name} was cut on another machine and never pushed — push it from there; rig will not cut a second attempt ${i}`)
      continue
    }
    let failed
    try {
      failed = tips.local || tips.remote
        ? (t.checkOut({ org, repo, branch: name, dest }) ? null : 'git could not check it out')
        : t.cutAttempt({ org, repo, branch: name, from, dest })
    } catch (e) {
      if (!(e instanceof RigError)) throw e
      failed = e.message
    }
    // Stopped at, not stepped over: a repo's count is the highest number cut there, so one cut
    // past a gap would count an attempt that never was. The same command, run again, goes on.
    if (failed) {
      warn(`${repo}: could not cut ${name} — ${failed}; nothing past it was cut`)
      current.exitCode = 1
      break
    }
    // Counted as soon as it is cut: the branch exists now, and a set that forgot it would refuse it
    // next time as an earlier set's. Its identity and secrets failing is said, not fatal.
    made.push(i)
    try { prepareWorktree(cfg, org, repo, dest) } catch (e) {
      if (!(e instanceof RigError)) throw e
      warn(`${attemptFolder(repo, i)}: cut, but not made ready — ${e.message}`)
      current.exitCode = 1
    }
  }
  if (made.length) {
    set.count = Math.max(set.count, ...made)
    const here = set.repos.find(r => r.repo === repo)
    if (here) here.count = Math.max(here.count, ...made)
    else set.repos.push({ repo, count: Math.max(...made) })
  }
  if (!set.count) work.attempts = work.attempts.filter(s => s !== set)
  if (!made.length) return
  const attempts = `${made.length} attempt${made.length === 1 ? '' : 's'}`
  commitAs(work.id, `${attempts} at ${branch} in ${repo}`)
  saveWork(cfg, work)
  ok(`${repo}: cut ${attempts} at ${C.bold(branch)} from ${base} (${from.slice(0, 7)})`)
  for (const i of made) say(`  ${path.join(workDir(cfg, work.id), attemptFolder(repo, i))}  ${C.dim(attemptBranch(branch, i))}`)
  say(C.dim(`  one attempt a folder, each for an agent of its own; \`rig attempt ${branch}\` compares them`))
}

// What one attempt's checks last proved in a repo, read against the diff it carries now.
function attemptCheck (cfg, set, a) {
  const pass = (set.passes || []).find(p => p.n === a.n && p.repo === a.repo)
  if (!pass) return 'checks not run'
  const now = trees(cfg).patch({ dir: a.dir, base: a.entry.base })
  if (now.error) return `checks unknown — ${now.error}`
  return now.patchId === pass.patchId ? `checks passed at ${pass.head.slice(0, 7)}` : 'checks stale — the diff changed since they passed'
}

// Bare: the attempts side by side, one line an attempt a repo. Read-only.
function compareAttempts (cfg, work, set) {
  const t = trees(cfg)
  const all = attemptTrees(cfg, work, set)
  // The branches an attempt was cut among: what it has that none of them holds is its own.
  const others = [work.branch, ...work.stages.map(s => s.branch)]
  const checked = new Set(checkedRepos(work).map(r => r.repo))
  say(`${C.bold(set.branch)} — ${set.count} attempts, since ${set.at.slice(0, 10)}`)
  for (let n = 1; n <= set.count; n++) {
    say(`attempt ${n}`)
    const mine = all.filter(a => a.n === n)
    if (!mine.length) say(C.dim('  not cut in any repo'))
    for (const a of mine) {
      if (!a.here) {
        say(`  ${a.folder}  ${C.dim(exists(a.dir)
          ? `not on ${a.branch}, so rig cannot say what it holds — put it back on its branch`
          : `not on this machine${a.remote ? ' — `rig restore` puts it back' : ''}`)}`)
        continue
      }
      const own = t.own({ dir: a.dir, others })
      const parts = [own.commits === null ? `commits unknown (${own.error})`
        : own.commits ? `${own.commits} commit${own.commits === 1 ? '' : 's'} · ${own.files} file${own.files === 1 ? '' : 's'} +${own.insertions} −${own.deletions}`
          : 'no commits yet']
      const dirty = uncommittedIn(a.dir)
      if (dirty) parts.push(`${dirty} uncommitted`)
      if (checked.has(a.repo)) parts.push(attemptCheck(cfg, set, a))
      say(`  ${a.folder}  ${parts.join(' · ')}`)
    }
  }
  say('')
  say(C.dim(`  run each repo's checks in each:  rig attempt ${set.branch} --run`))
  say(C.dim(`  keep one:                        rig attempt ${set.branch} --keep <n> --why "…"`))
  say(C.dim(`  keep none:                       rig attempt ${set.branch} --dropped "why"`))
}

// `--run`: each repo's catalogue check, in each attempt's folder, and each pass kept against the
// patch it ran at, as `rig check --run` keeps a repo's (decision 199). A failure clears the pass.
function runAttempts (cfg, work, set) {
  const catalog = loadCatalog()
  let changed = 0
  for (const a of attemptTrees(cfg, work, set).filter(a => a.here)) {
    const cat = catalogEntryFor(catalog, a.entry)
    if (!cat?.check?.length) {
      warn(`${a.folder}: no check commands in the catalogue — add \`check:\` to ${catalogFile(a.entry.org, a.repo)}`)
      continue
    }
    const before = beforeRun(cfg, a.dir, a.entry.base)
    const result = runCatalogCommands(a.dir, cat.check, 'check')
    if (result !== true) current.exitCode = 1
    const run = runVerdict(a.folder, result, before)
    const passes = set.passes ||= []
    const at = passes.findIndex(p => p.n === a.n && p.repo === a.repo)
    if (run.failed && at >= 0) {
      passes.splice(at, 1)
      say(C.dim(`  ${a.folder}: the pass recorded before is cleared`))
      changed++
    } else if (run.pass) {
      const pass = { n: a.n, repo: a.repo, ...run.pass }
      if (at >= 0) passes[at] = pass
      else passes.push(pass)
      ok(`${a.folder}: passed at ${pass.head.slice(0, 7)}`)
      changed++
    }
  }
  if (!set.passes?.length) delete set.passes
  if (!changed) return
  commitAs(work.id, `checks on the attempts at ${set.branch}`)
  saveWork(cfg, work)
}

// `--evidence` for a command that notes its own decision: optional, and a pointer when given.
function evidenceOf (flags) {
  if (flags.evidence === undefined) return []
  if (flags.evidence === true) die('--evidence needs a pointer')
  const pointers = String(flags.evidence).split(',').map(p => p.trim()).filter(Boolean)
  if (!pointers.every(isPointer)) die('--evidence is a pointer — a SHA, a PR, file:line, a path or a URL, several split by commas — not prose')
  return pointers
}

// A one-line reason a command was told, or a refusal saying which flag wants one.
function reasonOf (value, flag, what) {
  if (value === undefined || value === true || !String(value).trim()) die(`${flag} needs ${what}`)
  const text = String(value).trim()
  if (/[\r\n\t]/.test(text)) die(`${flag} takes one line, with no tab — it is a row in the notes`)
  return text
}

// The attempts' folders and branches, gone: the folders from the work folder, the branches from
// the mirror. A copy someone pushed is named and left, since rig never pushed it and a remote
// branch is not rig's to delete. A folder git will not remove keeps its branch.
function discardAttempts (cfg, attempts, { force = () => false } = {}) {
  for (const a of attempts) if (a.here && standingIn(a.dir)) chdir(toolRoot())
  for (const a of attempts) {
    const { org, repo } = a.entry
    if (a.here) {
      const failed = trees(cfg).remove({ org, repo, dir: a.dir, force: force(a) })
      // The set ends all the same, so this folder becomes a stray that `rig close` refuses on
      // until it goes: said with the two commands that finish what this one could not.
      if (failed) {
        warn(`${a.folder}: ${failed} — not removed, and its branch ${a.branch} is kept`)
        say(C.dim(`  close whatever has it open, then: git -C ${a.entry.path} worktree remove ${a.dir}; git -C ${a.entry.path} branch -D ${a.branch}`))
        current.exitCode = 1
        continue
      }
      step(`removed ${a.folder}`)
    }
    const kept = a.local && trees(cfg).deleteLocal({ org, repo, branch: a.branch, expect: a.local })
    if (kept) { warn(`${repo}: ${a.branch} is kept — ${kept}`); current.exitCode = 1 }
    if (a.remote) say(C.dim(`  ${repo}: ${a.branch} is still on the remote, and rig never pushed it — \`git push origin --delete ${a.branch}\` deletes it`))
  }
}

// The set's folders that are not on their attempt's branch — a rebase stopped mid-way, a detached
// checkout — as refusals: rig cannot say what such a folder holds, and deleting its branch from
// under it would leave a rebase with nowhere to finish. Said as `rig close` says them.
const offBranch = (cfg, work, set) => attemptFolderNamesHere(cfg, work)
  .filter(a => a.set === set && branchIn(a.dir) !== a.branch)
  .map(a => `${a.folder}: not on ${a.branch}, so rig cannot say what it holds — put it back on its branch, or move it out of the work folder`)

// The attempts whose branch some other worktree has checked out — the repo's own, switched to it
// by hand — as refusals: deleting the branch would leave that worktree's HEAD naming nothing.
function checkedOutElsewhere (cfg, attempts) {
  const t = trees(cfg)
  const on = new Map()
  return attempts.flatMap(a => {
    const key = `${a.entry.org}/${a.repo}`
    if (!on.has(key)) on.set(key, t.worktreesOn({ org: a.entry.org, repo: a.repo }))
    const at = on.get(key).get(a.branch)
    return at && !sameDir(at, a.dir) ? [`${a.branch} is checked out in ${at} — switch that worktree off it first`] : []
  })
}

// What a keep or a drop notes as its evidence: the pointers it was given, then every head the
// attempts reached, since the branches go and the notes are the one place their commits are named
// afterwards; with none at all, the record that held the set.
function evidenceWith (work, pointers, attempts) {
  const all = [...new Set([...pointers, ...attempts.map(a => a.tip).filter(Boolean)])]
  return all.length ? all : [`work/${work.id}/work.json`]
}

// `--keep <n>`: the branch fast-forwarded to attempt n in every repo that carries it, checked in
// every repo before any repo moves, and the attempts discarded. A fast-forward only: the branch
// must be an ancestor of the winner, so nothing on it is lost and nothing is rewritten. The pass
// recorded on the winner, where its diff is still the one that passed, becomes the repo's.
function keepAttempt (cfg, work, set, flags) {
  const { n, problem } = attemptNumber(flags.keep, '--keep')
  if (problem) die(problem)
  if (n > set.count) die(`${set.branch} has ${set.count} attempts — there is no attempt ${n}`)
  const why = reasonOf(flags.why, '--why', 'the reason attempt ' + n + ' won, in plain words')
  const pointers = evidenceOf(flags)
  const t = trees(cfg)
  // Fetched first: a push to the branch from another machine is the branch moving, and an attempt
  // pushed to from elsewhere has moved too. A fetch that fails is said, and the copies here stand.
  for (const entry of work.repos.filter(r => countIn(set, r.repo) > 0)) {
    if (!t.refresh({ org: entry.org, repo: entry.repo })) warn(`${entry.repo}: could not fetch — checking against the remote as this mirror last saw it`)
  }
  const all = attemptTrees(cfg, work, set)
  const winners = all.filter(a => a.n === n)
  if (!winners.length) die(`attempt ${n} at ${set.branch} is not cut in any repo`)
  const problems = []
  const moves = winners.map(w => {
    const { org, repo, path: dir } = w.entry
    if (!w.tip) { problems.push(`${w.folder}: ${w.branch} is in neither the mirror nor the remote — it was never pushed from the machine that cut it; push it from there, then keep it`); return { w } }
    if (w.diverged) problems.push(`${w.folder}: ${w.branch} here and on the remote have diverged — bring them together, then keep it`)
    const target = t.tips({ org, repo, branch: set.branch })
    if (w.here && uncommittedIn(w.dir)) problems.push(`${w.folder}: uncommitted changes — commit them, or they are not part of what is kept`)
    // Both copies: one pushed from elsewhere and fetched here has moved the branch as surely as a
    // commit made here, and a keep that left it behind could never be pushed.
    const moved = [target.local, target.remote].filter(Boolean).some(was => !t.ancestor({ org, repo, ancestor: was, of: w.tip }))
    if (moved) problems.push(`${repo}: ${set.branch} has moved since attempt ${n} was cut, so ${w.tip.slice(0, 7)} is not a fast-forward of it`)
    // A stage nobody has started has no branch to have moved; what it sits on can have, and a
    // keep would then start the stage off a base the stack has left behind. What it sits on is
    // what `--cut` would cut it on now. Where that is not the top of the stack, because the stage
    // under the attempts has landed since they were cut, the landing moved the work branch, which
    // is not that stage moving: the attempts must hold that stage instead, its branch where it
    // still exists and its PR's head where it does not.
    if (!target.local && !target.remote) {
      const below = stageBase(cfg, work, w.entry, set.branch)
      const holds = shas => shas.every(was => t.ancestor({ org, repo, ancestor: was, of: w.tip }))
      const copies = b => { const c = t.tips({ org, repo, branch: b }); return [c.local, c.remote].filter(Boolean) }
      let ok = holds(copies(below.base))
      if (!ok && below.top && below.top.branch !== below.base) {
        const was = copies(below.top.branch)
        ok = holds(was.length ? was : [below.top.head].filter(Boolean))
      }
      if (!ok) problems.push(`${repo}: ${below.base}, which ${set.branch} sits on, has moved since attempt ${n} was cut — bring the attempt up to date with it first`)
    }
    const on = exists(dir) && branchIn(dir) === set.branch
    if (on && uncommittedIn(dir)) problems.push(`${repo}: uncommitted changes on ${set.branch} — commit or stash them before it moves`)
    return { w, on }
  })
  for (const a of all.filter(a => a.n !== n && a.here && uncommittedIn(a.dir))) {
    if (!flags.force) problems.push(`${a.folder}: uncommitted changes in an attempt that did not win — commit them, or pass --force to discard them`)
  }
  problems.push(...offBranch(cfg, work, set), ...checkedOutElsewhere(cfg, all))
  if (problems.length) {
    warn(`not keeping attempt ${n} — nothing has moved:`)
    for (const p of problems) say(`    ${C.red('•')} ${p}`)
    current.exitCode = 1
    return
  }
  const carried = new Map()
  for (const { w } of moves) {
    const pass = (set.passes || []).find(p => p.n === n && p.repo === w.repo)
    if (!pass || !w.here) continue
    const now = t.patch({ dir: w.dir, base: w.entry.base })
    if (now.patchId === pass.patchId) carried.set(w.repo, pass)
  }
  for (const { w, on } of moves) {
    const { org, repo, path: dir } = w.entry
    const failed = t.fastForward({ org, repo, branch: set.branch, to: w.tip, dir: on ? dir : null })
    if (failed) {
      // The repos already moved stay moved, as `rig stage --land` leaves them; nothing is
      // discarded and the set stays open, so the same command, run again, finishes it.
      warn(`${repo}: ${set.branch} did not move — ${failed}; nothing was discarded, and the attempts are still open`)
      current.exitCode = 1
      return
    }
    ok(`${repo}: ${set.branch} → ${w.tip.slice(0, 7)}, attempt ${n}`)
    if (!on && exists(dir)) say(C.dim(`  ${repo} is on ${branchIn(dir) || 'a detached HEAD'}: \`git -C ${dir} switch ${set.branch}\``))
  }
  for (const repo of new Set(all.filter(a => !winners.some(w => w.repo === a.repo)).map(a => a.repo))) {
    say(C.dim(`  ${repo}: attempt ${n} was never cut here, so ${set.branch} is where it was`))
  }
  discardAttempts(cfg, all, { force: a => a.n !== n && !!flags.force })
  // A repo keeps one pass, read against the branch its worktree is on, so the winner's replaces it
  // only where the worktree is on the kept branch, or where there was none to lose.
  for (const [repo, { n: _n, repo: _repo, ...pass }] of carried) {
    const entry = work.repos.find(r => r.repo === repo)
    const record = ensureBranchRecord(entry, work.branch, entry.base)
    if (record.verified && !(exists(entry.path) && branchIn(entry.path) === set.branch)) {
      say(C.dim(`  ${repo}: the pass attempt ${n} had is not carried — the one recorded for ${record.verified.branch} stands; \`rig check ${repo} --run\` on ${set.branch}`))
      continue
    }
    record.verified = { ...pass, branch: set.branch }
  }
  set.kept = n
  set.keptAt = new Date().toISOString()
  delete set.passes
  const stageCell = set.branch === work.branch ? '' : set.branch
  appendNote(work.id, { stage: stageCell, note: `kept attempt ${n} of ${set.count} at ${set.branch}`, why, evidence: evidenceWith(work, [...pointers, ...winners.map(w => w.tip).filter(Boolean)], all) })
  commitAs(work.id, `kept attempt ${n} at ${set.branch}`)
  saveWork(cfg, work)
  ok(`${work.id}: kept attempt ${n} of ${set.count} at ${set.branch} — the why is in the notes`)
}

// `--dropped "why"`: none of the attempts was worth keeping. All of them discarded, the branch left
// where it was, and the reason kept in the record and the notes.
function dropAttempts (cfg, work, set, flags) {
  const reason = reasonOf(flags.dropped, '--dropped', 'the reason none was kept')
  const pointers = evidenceOf(flags)
  const all = attemptTrees(cfg, work, set)
  const dirty = all.filter(a => a.here && uncommittedIn(a.dir))
  const problems = [...offBranch(cfg, work, set), ...checkedOutElsewhere(cfg, all)]
  if (!flags.force) problems.push(...dirty.map(a => `${a.folder}: uncommitted changes — commit them, or pass --force to discard them`))
  if (problems.length) {
    warn(`not dropping the attempts at ${set.branch} — nothing was discarded:`)
    for (const p of problems) say(`    ${C.red('•')} ${p}`)
    current.exitCode = 1
    return
  }
  const evidence = evidenceWith(work, pointers, all)
  discardAttempts(cfg, all, { force: () => !!flags.force })
  set.droppedAt = new Date().toISOString()
  set.reason = reason
  delete set.passes
  const stageCell = set.branch === work.branch ? '' : set.branch
  appendNote(work.id, { stage: stageCell, note: `dropped the ${set.count} attempts at ${set.branch}`, why: reason, evidence, result: 'dropped' })
  commitAs(work.id, `dropped the attempts at ${set.branch}`)
  saveWork(cfg, work)
  ok(`${work.id}: dropped the attempts at ${set.branch} — ${set.branch} is where it was`)
}

// The rollout plan, part generated and part prose.
//
// It used to be entirely prose that nothing read back — `rig plan` wrote the file and
// `regenerate` checked only that it *existed*, to add one pointer line. Its first table was a
// hand-maintained list of stages, which is the concept #62 now models properly and the exact
// shape decision 3 forbids.
//
// So the table is rig's, between markers, rewritten whole from the stack. Everything around it
// is yours, and it is the part that earns the document: *why* the order is mandatory, the
// rejection window between deploys, the per-tenant configuration prerequisites, the
// verification queries, the rollback. Those are judgements nothing can derive.
//
// The standard the whole epic uses to decide whether an artifact deserves to exist is
// **something has to read it back**. `--refresh` is that: it re-renders the region in place,
// and `rig next` offers it when the rendered table and the live stack disagree.
cmds.plan = ({ flags }) => {
  const cfg = config()
  const work = openWork(cfg, flags)
  const id = work.id
  const stack = work.stages.length ? stackOf(work, branchRows(cfg, work)) : []
  // A plan is committed and read back, so a deploy order that would say "PR state unknown" is
  // neither written nor refreshed (decision 171).
  const unknown = unknownStages(stack).map(st => st.branch)
  if (unknown.length) die(`GitHub would not say what became of ${unknown.join(', ')} — nothing ${flags.refresh ? 'refreshed' : 'written'}`)

  if (flags.refresh) {
    if (!exists(planFile(id))) die(`${planFile(id)} does not exist — \`rig plan\` writes it first`)
    const before = readText(planFile(id))
    const after = refreshedPlan(before, stack)
    if (after === null) {
      die(`${planFile(id)} has no \`rig:deploy-order\` region to refresh — it was written before the table was generated, or the markers were removed. Paste them back around the table, or rewrite the file with \`rig plan --force\`.`)
    }
    if (after === before) return ok(`${planFile(id)} is already up to date with the stack`)
    writeText(planFile(id), after)
    commitAs(id)
    saveWork(cfg, work)
    return ok(`refreshed the deploy order in ${planFile(id)}`)
  }

  if (exists(planFile(id)) && !flags.force) die(`${planFile(id)} already exists — \`rig plan --refresh\` brings its deploy order up to date`)
  const tpl = readText(path.join(toolRoot(), 'templates', 'rollout-testing-plan.md'))
  writeText(planFile(id), tpl
    .replace(/\{\{ID\}\}/g, id)
    .replace(/\{\{TITLE\}\}/g, work.title || id)
    .replace(/\{\{KEYS\}\}/g, work.tickets.join(', ') || id)
    .replace(/\{\{DEPLOY_ORDER\}\}/g, renderPlanRegion(stack))
    .replace(/\{\{DATE\}\}/g, new Date().toISOString().slice(0, 10)))
  commitAs(id)
  saveWork(cfg, work)   // the generated AGENTS.md gains its "Rollout plan" line
  ok(`created ${planFile(id)}`)
}

cmds.close = ({ flags }) => {
  // `--yes=false` would read as a yes, and posting as the user is the one thing --yes decides.
  if (flags.yes !== undefined && flags.yes !== true) die(`--yes takes no value (got --yes=${flags.yes}): pass --yes to post the comments, or leave it out`)
  if (flags.yes && !flags.abandoned) warn('--yes does nothing without --abandoned: a plain close posts its comments without asking')
  const cfg = config()
  const work = openWork(cfg, flags)
  const id = work.id
  // Closed already: the close ran on another machine and this one pulled its record. What is
  // left is this machine's copy, and nothing else about the work is this command's any more.
  if (work.closedAt) return closeHere(cfg, work, flags)
  // What counts as unfinished business is `workState`'s to decide (decision 62); `close`
  // reads the list and refuses on it. Chiefly: a merged PR settles its branch, so the
  // commits a squash merge left looking unpushed no longer demand `--force` (#52).
  const states = work.repos.map(r => repoState(cfg, r, work.branch))
  // The stack, which `close` is the one caller that needs: a slice still up for review is
  // unfinished business, and the work branch's own PR cannot say so.
  const stack = work.stages.length ? stackOf(work, branchRows(cfg, work)) : []
  const verdict = workState(work, states, { stages: stack })
  // Abandoning is the decision to stop a work without finishing it, so every blocker that
  // asks "did it land?" is asking the wrong question — an unmerged PR and unpushed commits
  // are what being abandoned *looks like*, not a reason to refuse. `dirty` and `unbranched`
  // survive, because what exists only in a tree is the one thing this command can destroy
  // whatever it is called.
  const abandoned = !!flags.abandoned
  const found = [...verdict.blockers, ...folderBlockers(cfg, work)]
  const blockers = abandoned ? found.filter(b => IN_TREE_ONLY.has(b.kind)) : found
  if (blockers.length && !flags.force) {
    warn(`not ${abandoned ? 'abandoning' : 'closing'} — unfinished business:`)
    for (const b of blockers) say(`    ${C.red('•')} ${b.message}`)
    say('')
    say(C.dim('Resolve these, or pass --force if you genuinely want to discard them.'))
    current.exitCode = 1
    return
  }
  // Forcing past the blockers is a decision, and decision 64's rule is that a decision no
  // lookup can recover afterwards is the one thing worth storing. Without it, a work closed
  // over an open pull request is indistinguishable from a rig bug — which is exactly what
  // `contradictions` used to call it. A `--force` that had nothing to get past is not a
  // decision and is not recorded.
  if (flags.force && blockers.length) work.forcedAt = new Date().toISOString()
  // Every PR left is terminal by now — blockers above already refused an open one — so this
  // is the one moment to record it, before the worktree the branch fallback would read from
  // is removed below. A record for a different PR number is re-taken: the branch carried a
  // second PR after the first was recorded, and the newest is the one that finished the work.
  // An abandoned work can still have landed a slice or two; `merged` below is what decides,
  // so those terminal facts are recorded here exactly as they would be for any other close.
  work.repos.forEach((r, i) => {
    const s = states[i]
    const onWorkBranch = ensureBranchRecord(r, work.branch, r.base)
    if (!verdict.repos[i].merged || !s.pr || onWorkBranch.pr?.number === s.pr.number) return
    const { record, error } = terminalPr(cfg, r, s.pr)
    if (record) onWorkBranch.pr = record
    // Said out loud: a close that could not record looks identical to one that did, and the
    // work is about to lose the worktree its first commit could have been read from.
    else warn(`${error} — not recorded; \`rig backfill --work ${id}\` once GitHub answers again`)
  })
  // Each stage that landed is recorded too, as `rig backfill` would: a stage is reviewed on its
  // own and its merge is as terminal as the work branch's, and `rig dash` links every PR.
  // The declared stages are walked rather than the record's branches, because a stage cut by
  // hand is in the stack and not yet in the record.
  for (const s of stack.filter(s => !s.withdrawn)) {
    for (const r of work.repos.filter(r => s.repos.includes(r.repo))) {
      if (branchRecord(r, s.branch)?.pr) continue
      const { pr, base, error } = mergedPrRecord(cfg, r, s.branch)
      if (pr) ensureBranchRecord(r, s.branch, base).pr = pr
      else if (error) warn(`${r.repo} ${s.branch}: ${error} — not recorded; \`rig backfill --work ${id}\` once GitHub answers again`)
    }
  }
  // Every tracker write the close will make, worked out before anything is torn down: the dry
  // run and the abandon's preview show this list, and the close makes it, so the three cannot
  // disagree. Nothing above has been saved, so returning here changes nothing.
  const writes = ticketWrites(cfg, work, states, { abandoned, stages: stack })
  // A comment on a ticket is something other people read, posted as the user, and an abandon is
  // the close an agent most often runs on its own (hugoforte/rig#395). No rig command waits for an
  // answer, so the abandon refuses, shows each ticket with its text, and posts only when run
  // again with --yes. A close that landed posts without asking: its comments say what merged.
  // The --yes run works the writes out again, so what it posts is the text as it stands then.
  const posts = abandoned ? writes.filter(w => !w.skip) : []
  // The command that posts them: this one, with every flag that changes what it does kept.
  const retry = `rig close --abandoned${flags.force ? ' --force' : ''} --work ${id}${rootHoldingWork(where().roots, id).holders.length > 1 ? ` --data ${where().name}` : ''} --yes`
  const postThem = () => say(C.dim(`Show the user each ticket and its text. Once they agree, post them and abandon the work (the text as it stands when you run it): \`${retry}\``))
  if (flags['dry-run']) {
    say(`dry run: \`rig close${abandoned ? ' --abandoned' : ''}${flags.force ? ' --force' : ''}\` would ${abandoned ? 'abandon' : 'close'} ${id}, and nothing was changed`)
    // The preview of the teardown too: what the close will name before each worktree goes.
    for (const r of worktreesHere(cfg, work)) sayIgnoredIn(cfg, r, { would: true })
    if (!writes.length) return say('  no tracker writes')
    say('the tracker writes it would make:')
    sayTicketWrites(writes)
    if (posts.length && !flags.yes) { say(''); postThem() }
    return
  }
  if (posts.length && !flags.yes) {
    warn(`not abandoning ${id}: it would post ${posts.length === 1 ? 'a comment' : `${posts.length} comments`} as you, so nothing was changed:`)
    sayTicketWrites(writes)
    say('')
    postThem()
    current.exitCode = 1
    return
  }
  sayLiveSessions(cfg, work)
  removeWorktrees(cfg, work, { force: !!flags.force })
  // A set still open here was closed past, forced or abandoned: it ended with the work, and says
  // so, rather than reading as open on a work nothing can try anything on again. Its branches
  // stay in the mirror, as a forced close's do.
  for (const set of openSets(work)) {
    set.droppedAt = new Date().toISOString()
    set.reason = abandoned ? DROPPED_BY_CLOSE.abandoned : DROPPED_BY_CLOSE.forced
    delete set.passes
  }
  // A work that landed has no use for its branches, and every one it leaves in the mirror is
  // one the next `rig attach` on that name has to step round (#149). Only when it all landed:
  // `done` is every PR merged with nothing in the way, which a forced or abandoned close is not.
  if (verdict.done && !abandoned) dropMergedBranches(cfg, work, states, stack)
  commitAs(id)
  removeWorkFolder(cfg, id)
  // Two dates, two facts: `closedAt` is when the teardown ran, and `abandonedAt` is the
  // decision that it ended unfinished. `phaseOf` reports the more specific one.
  work.closedAt = new Date().toISOString()
  if (abandoned) work.abandonedAt = work.closedAt
  saveWork(cfg, work)   // regenerates only if the folder outlived the delete, so it reads as stopped
  writeTickets(writes)
  ok(`${abandoned ? 'abandoned' : 'closed'} ${id} — context doc kept at ${contextFile(id)}`)
  // The last call. `rig next` is where the correction is offered, because it runs while the
  // worktrees are still on disk and this command has just removed them: no rig command waits for
  // a human, so close could never have collected the answer whatever order it did things in. So
  // this names the entries and stops — the catalogue outlives the work, and an entry nobody
  // corrected is worth knowing about even once the cheap moment has passed.
  //
  // `--work` is in the command because the work folder is gone by now, and `rig save` resolves
  // the work from the folder it is run in. Printing the bare command would hand over one that
  // dies with "not inside a work". `--data` too where another root keeps a copy, since two
  // closed copies are a pick `rig save` will not make (decision 191).
  const stillDraft = draftEntries(work)
  if (stillDraft.length) {
    const save = `rig save --work ${id}${rootHoldingWork(where().roots, id).holders.length > 1 ? ` --data ${where().name}` : ''}`
    say(C.dim(`  catalogue still a draft for ${stillDraft.join(', ')} — correct ${stillDraft.length > 1 ? 'them' : 'it'} and \`${save} -m "catalogue corrections"\``))
  }
  // The optional gates — the lesson review, the outcome, the user docs — are not named here. A
  // draft entry is something wrong; those are steps to take, and an agent reads a line of a
  // close's output as one to offer, which turns the end of a work into the start of another
  // conversation. `rig next` offers each while the work is open, and each is recorded after the
  // close when asked for (decision 220).
  if (abandoned) {
    const open = verdict.repos.filter(v => v.pr && v.pr.state === 'open')
    // Named rather than closed: closing someone's pull request is an outward-facing act, and
    // an abandoned work is exactly the case where someone else may still want what is on it.
    for (const v of open) say(`  ${C.dim(`${v.repo}: PR #${v.pr.number} left open — ${v.pr.url}`)}`)
  }
}

// The teardown both kinds of close share. Out of the work folder before anything in it is
// removed: Windows refuses to remove a directory that is some process's cwd — including ours.
// Everywhere else git removes it regardless, and a run handed its cwd rather than inheriting it
// would then start every later subprocess in a directory that is not there, which Node refuses
// to do.
// Each answers whether it did all it set out to.
function removeWorktrees (cfg, work, { force }) {
  if (standingIn(workDir(cfg, work.id))) chdir(toolRoot())
  let removedAll = true
  for (const r of worktreesHere(cfg, work)) {
    sayIgnoredIn(cfg, r)
    const failed = trees(cfg).remove({ org: r.org, repo: r.repo, dir: r.dir, force })
    if (failed) { warn(`${r.name}: ${failed}`); removedAll = false }
    else step(`removed worktree ${r.name}`)
  }
  return removedAll
}

// Every worktree of the work on this machine, a repo's and an attempt's, as a teardown removes
// them. An attempt's worktree is a worktree like a repo's, and its branch stays in the mirror: a
// close forced or abandoned past an open set deletes no branch, as it deletes no other.
function worktreesHere (cfg, work) {
  const attempts = [...attemptFolderNamesHere(cfg, work), ...endedFoldersHere(cfg, work)].map(a => ({ org: a.entry.org, repo: a.repo, dir: a.dir, name: a.folder }))
  return [...work.repos.map(r => ({ org: r.org, repo: r.repo, dir: r.path, name: r.repo })), ...attempts].filter(r => exists(r.dir))
}

// Folder names whose contents a setup or a build makes again, so that losing them with a worktree
// loses nothing. A guess about what a rebuild brings back, not a fact rig can check: it is here so
// that the ignored files a teardown names are the ones worth reading, not every dependency and
// build output a project ignores. Only a folder git ignores whole is left out for its name, so a
// `.env` in a tracked `bin/` is still named.
const REBUILT_FOLDERS = new Set(['node_modules', 'dist', 'build', 'out', '.next', '.nuxt', '.turbo', 'target', 'bin', 'obj', 'coverage', '__pycache__', '.venv', 'venv', '.gradle'])

// How many of a worktree's ignored files a teardown names before it counts the rest.
const IGNORED_NAMED = 10

// The files and folders git ignores in a worktree that nothing else holds, which a teardown takes
// with it and `git status` never shows: a `.env`, a sign-in state, scratch notes
// (hugoforte/rig#301). A folder whose contents git ignores whole is one entry, `dir/`
// (`--directory`), and an empty one none. Left out: a folder a rebuild brings back, and a secrets
// file still the same as the source `attach` copied it from. Dotfiles and folders come first, so a
// secret is among the entries named rather than in the count of the rest. Submodules are not
// looked into. Answers `{ paths }`, or `{ error }` when git would not list them.
function ignoredOnlyHere (cfg, { repo, dir }) {
  let r
  try {
    // Past the 1 MiB spawnSync keeps by default, the call fails, and a big listing is the one
    // most likely to hold something worth naming.
    r = exec('git', ['-C', dir, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory', '--no-empty-directory'], { maxBuffer: 64 * 1024 * 1024 })
  } catch (e) {
    if (!(e instanceof RigError)) throw e
    return { error: e.message }
  }
  if (r.code !== 0) return { error: r.err || `git exited ${r.code}` }
  const rebuilt = p => p.endsWith('/') && REBUILT_FOLDERS.has(p.slice(0, -1).split('/').pop())
  const copies = new Map((secretsOf(cfg, repo) || []).map(s => [path.normalize(s.to).split(path.sep).join('/'), s.from]))
  const sameAsSource = p => {
    if (!copies.has(p)) return false
    try { return fs.readFileSync(copies.get(p)).equals(fs.readFileSync(path.join(dir, p))) } catch { return false }
  }
  const paths = r.out.split('\0').filter(p => p && !rebuilt(p) && !sameAsSource(p))
  const first = p => p.endsWith('/') || p.split('/').some(part => part.startsWith('.'))
  return { paths: [...paths.filter(first), ...paths.filter(p => !first(p))] }
}

// "2 ignored files and 1 folder", from the entries git gave, a folder ending in `/`.
function ignoredCount (paths) {
  const folders = paths.filter(p => p.endsWith('/')).length
  const files = paths.length - folders
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`
  if (!folders) return `${plural(files, 'ignored file')}`
  if (!files) return `${plural(folders, 'ignored folder')}`
  return `${plural(files, 'ignored file')} and ${plural(folders, 'folder')}`
}

// Named before the worktree goes, or, with `would`, by a preview or a skip that names the way to
// force it. Never refused on: ignored files are mostly what a setup puts back, and the ones that
// are not are the user's to copy out, which they can do only once they know. A worktree git
// cannot list carries on with one line, since the listing is a courtesy and the teardown was asked
// for.
function sayIgnoredIn (cfg, r, { would = false } = {}) {
  const { paths, error } = ignoredOnlyHere(cfg, r)
  if (error) return warn(`${r.name}: could not list its ignored files (${error.split('\n')[0]}), so none are named`)
  if (!paths.length) return
  const one = paths.length === 1
  const goes = would ? 'would go with it' : `${one ? 'goes' : 'go'} with it when it is removed`
  warn(`${r.name}: ${ignoredCount(paths)} ${goes}, and nothing else holds ${one ? 'it' : 'them'}:`)
  for (const p of paths.slice(0, IGNORED_NAMED)) say(`    ${C.dim('•')} ${p}`)
  if (paths.length > IGNORED_NAMED) say(`    … and ${paths.length - IGNORED_NAMED} more`)
}

// What the work folder holds beyond the repos' worktrees that a teardown would take with it: an
// open set of attempts, which is a decision nobody has made yet; uncommitted changes in an
// attempt's folder; and anything rig did not put there, which is nobody's copy but this one
// (decision 165). `close` refuses on them and `--abandoned` on all but the open set.
//
// A folder of an attempt's name that is not on that attempt's branch — a rebase stopped
// mid-way, a detached checkout, a folder made by hand — is one rig cannot vouch for, so it is
// refused as a stray is, rather than read as clean.
function folderBlockers (cfg, work) {
  const open = openSets(work).map(set => ({
    kind: 'attempts',
    message: `${set.branch}: ${set.count} attempts still open — keep one (\`rig attempt ${set.branch} --keep <n> --why "…"\`) or none (\`rig attempt ${set.branch} --dropped "why"\`)`,
  }))
  const folders = attemptFolderNamesHere(cfg, work).flatMap(a => {
    if (branchIn(a.dir) !== a.branch) return [{ repo: a.folder, kind: 'stray', message: `${a.folder}: not on ${a.branch}, so rig cannot say what it holds — put it back on its branch, or move it out of the work folder` }]
    const n = uncommittedIn(a.dir)
    return n ? [{ repo: a.folder, kind: 'dirty', message: `${a.folder}: ${n} uncommitted change${n === 1 ? '' : 's'}` }] : []
  })
  const ended = endedFoldersHere(cfg, work).flatMap(a => {
    const n = uncommittedIn(a.dir)
    return n ? [{ repo: a.folder, kind: 'dirty', message: `${a.folder}: ${n} uncommitted change${n === 1 ? '' : 's'}, in an attempt whose set has ended` }] : []
  })
  return [...open, ...folders, ...ended, ...straysIn(cfg, work)]
}

// Whatever is directly under the work folder that rig did not put there: not a repo's worktree,
// not an open attempt's, not one of its own files.
function straysIn (cfg, work) {
  const wd = workDir(cfg, work.id)
  if (!exists(wd)) return []
  const known = new Set([...work.repos.map(r => r.repo), ...WORK_FOLDER_ENTRIES, ...attemptsOf(work).map(a => a.folder), ...endedFoldersHere(cfg, work).map(a => a.folder)])
  return fs.readdirSync(wd).filter(e => !known.has(e))
    .map(e => ({ repo: e, kind: 'stray', message: `${e}: not one of the work's repos, so rig cannot say what it holds — move it out of the work folder` }))
}

function removeWorkFolder (cfg, id) {
  const wd = workDir(cfg, id)
  if (!exists(wd)) return true
  try {
    fs.rmSync(wd, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
    return true
  } catch (e) {
    warn(`worktrees removed, but ${wd} could not be deleted: ${e.code || e.message}`)
    warn('something still has it open (a shell, an editor). Close it, then `rig tidy`.')
    return false
  }
}

// A closed work whose folder is still on this machine: closed on another one, or closed here
// while something held the folder open. The one test `doctor`, `tidy`, `close` and `next` all
// ask, so the four agree about which works are left over. A root holding an open record of the
// same id makes the folder that work's, whichever copy was read: a work moved to another root
// leaves a closed copy behind, and its folder is live.
const leftHere = (cfg, work, roots = where().roots) =>
  !!work.closedAt && exists(workDir(cfg, work.id)) && !rootHoldingWork(roots, work.id).holders.some(h => h.open)

// `String`: a hand-edited date is `contradictions`' to report, not a reason to crash.
const stoppedOn = work => `${work.abandonedAt ? 'abandoned' : 'closed'} on ${String(work.closedAt).slice(0, 10)}`

// What a removed worktree takes with it, whatever its PR says.
const IN_TREE_ONLY = new Set(['dirty', 'unbranched', 'stray'])

// The reasons a close gives the sets of attempts it ends, and the only ones `reopen` reads as
// the close's doing rather than a decision someone made about the set.
const DROPPED_BY_CLOSE = { abandoned: 'the work was abandoned', forced: 'the work was closed past it with --force' }

// What would lose something that exists only on this machine. A first close also refuses over
// an open pull request and an unknown PR state, and those are questions about the work; a
// leftover's work is settled, and its pull requests are on GitHub, not on this disk.
const LOCAL_BLOCKERS = new Set([...IN_TREE_ONLY, 'unpushed', 'distance-unknown'])

// This machine's copy of a closed work, cleared: its worktrees, its folder and its mirror's
// copies of the branches that landed. The close itself ran elsewhere and settled the record,
// the tickets and the remote, so nothing here writes to any of them (DESIGN.md decision 164).
// It asks GitHub what merged, read-only, because a squash merge leaves commits that look
// unpushed and only a merged PR says they are safe to lose.
//
// Answers the blockers it found, and whether it cleared anything: a dry run never does, and
// neither does a run with blockers unless it was forced past them.
function clearLeftover (cfg, work, { force = false, dryRun = false } = {}) {
  const states = work.repos.map(r => repoState(cfg, r, work.branch))
  const stack = work.stages.length ? stackOf(work, branchRows(cfg, work)) : []
  const verdict = workState(work, states, { stages: stack })
  // Anything in the folder that is not the record's — a repo detached on the other machine
  // before it closed, notes of your own — is nobody's copy but this one (decision 165), and so
  // is what is uncommitted in an attempt a forced or abandoned close left open.
  const blockers = [...verdict.blockers, ...folderBlockers(cfg, work)].filter(b => LOCAL_BLOCKERS.has(b.kind))
  if (dryRun || (blockers.length && !force)) return { blockers, cleared: false }
  // A session still at work here, on the machine whose copy this is, is named as `close` names one.
  sayLiveSessions(cfg, work)
  // A worktree git refused to remove is not deleted from under it.
  if (!removeWorktrees(cfg, work, { force })) return { blockers, cleared: false }
  // The mirror only: the remote was the first close's to decide, and it already has. A stage
  // GitHub would not answer for may not have landed, so its work's branches are kept, and said
  // to be, rather than dropped on a guess or kept in silence.
  if (!blockers.length && !work.abandonedAt) {
    const onlyUnknown = verdict.blockers.length && verdict.blockers.every(b => b.kind === 'stage-pr-unknown') && verdict.repos.every(v => v.merged)
    if (verdict.done) dropMergedBranches(cfg, work, states, stack, { remote: false })
    else if (onlyUnknown) warn(`kept the mirror's copies of ${work.id}'s branches — GitHub would not say whether ${unknownStages(stack).map(st => st.branch).join(', ')} landed`)
  }
  return { blockers, cleared: removeWorkFolder(cfg, work.id) }
}

// `rig close` on a work that is already closed.
function closeHere (cfg, work, flags) {
  const open = rootHoldingWork(where().roots, work.id).holders.find(h => h.open)
  if (open && exists(workDir(cfg, work.id))) {
    die(`${work.id} is ${stoppedOn(work)} here, but data root "${open.name}" holds a record of ${work.id} that does not say it is closed, and the folder on this machine is that work's — delete the copy that is wrong`)
  }
  if (!leftHere(cfg, work)) return ok(`${work.id} was already ${stoppedOn(work)} — nothing of it is on this machine`)
  const force = !!flags.force
  // Said as `rig tidy --dry-run` says it: a leftover's close writes to no tracker.
  if (flags['dry-run']) {
    const { blockers } = clearLeftover(cfg, work, { dryRun: true })
    if (blockers.length && !force) {
      warn(`dry run: would not clear ${work.id}: it was ${stoppedOn(work)}, but this machine has work that is nowhere else:`)
      for (const b of blockers) say(`    ${C.red('•')} ${b.message}`)
      // As the close it previews would.
      current.exitCode = 1
    } else {
      say(`dry run: would clear this machine's copy of ${work.id} (it was ${stoppedOn(work)}); no tracker writes, and nothing was changed`)
      for (const r of worktreesHere(cfg, work)) sayIgnoredIn(cfg, r, { would: true })
    }
    return
  }
  const { blockers, cleared } = clearLeftover(cfg, work, { force })
  if (!cleared && (force || !blockers.length)) {
    warn(`${work.id} is not fully cleared — see above`)
    current.exitCode = 1
    return
  }
  if (!cleared) {
    warn(`not clearing ${work.id} — it was ${stoppedOn(work)}, but this machine has work that is nowhere else:`)
    for (const b of blockers) say(`    ${C.red('•')} ${b.message}`)
    say('')
    say(C.dim('Push or commit it, or pass --force if you genuinely want to discard it.'))
    current.exitCode = 1
    return
  }
  ok(`cleared this machine's copy of ${work.id} — it was ${stoppedOn(work)}, and its record is unchanged`)
}

// The work's PRs that landed, one `{ repo, number }` a repo, when `reopen` refuses a closed work
// because it landed, else null. Only a close neither forced nor abandoned closes the tickets (or
// leaves one open for another work that carries it) and deletes the branches, and it does that
// only once every PR merged; an abandoned or forced
// close of a work whose PRs all merged touched neither, and reopens. A stored PR is a merged
// one's terminal facts (decision 60). `ask` answers for a repo the record holds none for.
function landedPrs (cfg, work, ask = () => null) {
  if (work.abandonedAt || work.forcedAt || !work.repos.length) return null
  const prs = work.repos.map(r => {
    const number = workBranch(r, work)?.pr?.number ?? ask(r)
    return number ? { repo: r.repo, number } : null
  })
  return prs.every(Boolean) ? prs : null
}

// A close or an abandon undone, for one made by mistake (DESIGN.md decision 219): the record
// back to open, with what the close recorded kept in `reopened`; the folder rebuilt the way
// `restore` rebuilds one; and every ticket told. A work that landed is refused, since its close
// closed its tickets, or left one open for another work that carries it, and deleted the
// branches, so there is nothing left to reopen into.
cmds.reopen = ({ flags, positional }) => {
  const cfg = config()
  const work = loadWork(cfg, findWorkId(cfg, positional[0] || flags.work))
  const id = work.id
  if (!work.closedAt) die(`${id} is open — there is nothing to reopen`)
  // Copied into `reopened`, whose shape a record must have to be read at all.
  if (typeof work.closedAt !== 'string' || Number.isNaN(Date.parse(work.closedAt))) {
    die(`${id}: \`closedAt\` is ${JSON.stringify(work.closedAt)}, which is not a date — correct the record, then reopen it`)
  }
  // This copy is closed, so an open holder is another root's: the copy a move left behind
  // (decision 188), which reopening would make a second open record of one work.
  const open = rootHoldingWork(where().roots, id).holders.find(h => h.open)
  if (open) die(`data root "${open.name}" holds ${id} open already — this closed copy is the one a move left behind`)
  // A close can land a work and still fail to record a PR, warning `rig backfill`; GitHub is
  // asked for that repo's, and a GitHub that will not say refuses rather than guesses.
  const landed = landedPrs(cfg, work, r => {
    let pr = null
    const error = trackerFailure(() => { pr = hostFor(r.org, cfg).prForBranch(r.org, r.repo, work.branch) })
    if (error) die(`GitHub would not say whether ${r.repo}'s PR merged (${error}), and ${id}'s close may have landed it — run this again once GitHub answers`)
    return pr?.state === 'merged' ? pr.number : null
  })
  if (landed) die(`${id} landed — ${landed.map(p => `${p.repo}'s PR #${p.number}`).join(', ')} merged; a new work on its ticket is the way on`)
  const stopped = stoppedOn(work)
  // The close's dates move into the history rather than going: the story a reader wants later
  // includes the mistake. `forcedAt` goes with them, or the next close's ticket comment would
  // say a close was forced that was not.
  work.reopened = [...(work.reopened || []), {
    at: new Date().toISOString(),
    closedAt: work.closedAt,
    ...(work.abandonedAt ? { abandonedAt: work.abandonedAt } : {}),
    ...(work.forcedAt ? { forcedAt: work.forcedAt } : {}),
  }]
  delete work.closedAt
  delete work.abandonedAt
  delete work.forcedAt
  // A set the close ended opens again; a set someone ended keeps the decision.
  for (const set of (work.attempts || []).filter(s => s.droppedAt && Object.values(DROPPED_BY_CLOSE).includes(s.reason))) {
    delete set.droppedAt
    delete set.reason
  }
  commitAs(id)
  if (work.repos.length) restoreFolder(cfg, work, { setup: !!flags.setup })
  else fs.mkdirSync(workDir(cfg, id), { recursive: true })
  saveWork(cfg, work)
  reopenWriteBack(cfg, work, stopped)
  ok(`reopened ${id} — it was ${stopped}`)
}

// Every ticket the work and its stages hold, told once that the close is undone. A comment and
// nothing more: rig closed none of them for a work it reopens, and a stage's ticket closed
// because its slice landed is still right to be closed. Nor is one moved: a work rig reopens did
// not land, so its close moved nothing, and where the ticket goes now is the person's to say.
function reopenWriteBack (cfg, work, stopped) {
  const keys = [...new Set([work.tickets || [], ...work.stages.map(s => s.tickets || [])].flat())]
  const opening = `Reopened — \`rig reopen\` ran. The work was ${stopped} and is open again.`
  const body = link => [opening, ...contextDocLines(work.id, link)].join('\n')
  // A ticket another open work carries, or may, was left alone by the abandon for that reason
  // (hugoforte/rig#395), and is left alone here for the same one.
  const carriers = carriedElsewhere(cfg, work)
  for (const key of keys) {
    const route = routeTicket(cfg, work, key)
    if (!tellable(key, route)) continue
    const found = carriers(key)
    if (keptOpen(found)) {
      const shared = notOnShared(key, found)
      if (shared.warn) warn(shared.skip)
      else step(shared.skip)
      continue
    }
    const tracker = trackerProviders()[route.kind]
    const notCommented = tracker.can.close
      ? trackerFailure(() => tracker.comment(key, body(mayLinkOn(cfg, tracker, key))))
      : trackerFailure(() => tracker.comment(key, withFooter(body(true), footerFor(tracker, route.config)), route))
    if (notCommented) warn(`${key}: could not comment (${notCommented})`)
    else step(`commented on ${key}`)
  }
}

// Every leftover on this machine, cleared the way `rig close` clears one. Over every data root,
// because the work root is shared, and over the records as they stand: `rig update` brings
// every root forward first. A leftover that would lose something is skipped and named, never
// forced — forcing is a decision about one work, and `rig close --force` is where it is made.
cmds.tidy = ({ flags }) => {
  const { loc } = selection()
  const cfg = load(loc)
  const dryRun = !!flags['dry-run']
  const leftovers = []
  const unreadable = []
  // The first root whose copy reads is the one whose record is read, as it is for doctor
  // (`oneCopyEach`); `leftHere` asks every root, so an open copy anywhere keeps the folder.
  const seen = new Set()
  for (const { name, loc: rootLoc } of doctorRootLocations(loc)) {
    if (!exists(rootLoc.dataRoot)) continue
    for (const id of listWorkIds(rootLoc.dataRoot)) {
      if (seen.has(id) || !exists(workDir(cfg, id))) continue
      let work
      try { work = loadWork(cfg, id, rootLoc.dataRoot) } catch (e) {
        if (!(e instanceof RigError)) throw e
        unreadable.push(`${id} (${(e.cause ?? e).message})`)
        continue
      }
      seen.add(id)
      // `--data` only where the rule cannot place the work by itself (decision 191).
      // Its repos are on the hosts the root holding its record names, whichever root is chosen.
      if (leftHere(cfg, work, loc.roots)) leftovers.push({ work, root: rootHoldingWork(loc.roots, id).name ? null : name, hosts: (readOrg(rootLoc) ?? {}).host })
    }
  }
  sayUnreadable(unreadable)
  if (!leftovers.length) return ok('nothing to tidy — no closed work has a folder on this machine')

  let notCleared = 0
  for (const { work, root, hosts } of leftovers) {
    const { blockers, cleared } = clearLeftover({ ...cfg, host: hosts }, work, { dryRun })
    if (blockers.length) {
      notCleared++
      const data = root ? ` --data ${root}` : ''
      warn(`${dryRun ? 'would skip' : 'skipped'} ${work.id} — ${stoppedOn(work)}, but this machine has work that is nowhere else:`)
      for (const b of blockers) say(`    ${C.red('•')} ${b.message}`)
      say(C.dim(`    push or commit it, or \`rig close --work ${work.id}${data} --force\` to discard it`))
      // The way past names a teardown, so what that teardown would take is named beside it.
      for (const r of worktreesHere(cfg, work)) sayIgnoredIn(cfg, r, { would: true })
    } else if (cleared) ok(`cleared ${work.id} — ${stoppedOn(work)}`)
    else if (dryRun) {
      say(`  would clear ${work.id} — ${stoppedOn(work)}`)
      // The preview is the one look anyone takes before the teardown, so it names what the
      // teardown will name.
      for (const r of worktreesHere(cfg, work)) sayIgnoredIn(cfg, r, { would: true })
    }
    else { notCleared++; warn(`${work.id} is not fully cleared — see above`) }
  }
  if (notCleared && !dryRun) current.exitCode = 1
}

// Every branch of a finished work whose PR merged — the work branch in each repo, and each
// stage that landed — deleted wherever its copies are safe to delete. A PR known only from
// the record has no head to check against, so its branch is named and left. `remote: false`
// is a leftover's: its mirror copies only.
function dropMergedBranches (cfg, work, states, stack, { remote = true } = {}) {
  const merged = [
    ...work.repos.map((entry, i) => ({ entry, branch: work.branch, pr: states[i].pr })),
    ...stack.flatMap(st => st.prs.map(pr => ({ entry: work.repos.find(r => r.repo === pr.repo), branch: st.branch, pr }))),
  ].filter(b => b.entry && b.pr?.state === 'merged')
  for (const { entry, branch, pr } of merged) {
    if (!pr.head) {
      say(`  ${C.dim(`${entry.repo}: kept ${branch} — GitHub did not say which commit PR #${pr.number} merged`)}`)
      continue
    }
    const copies = trees(cfg).dropMerged({ org: entry.org, repo: entry.repo, branch, head: pr.head, number: pr.number, remote })
    const gone = [copies.local === 'deleted' && 'mirror', copies.remote === 'deleted' && 'remote'].filter(Boolean)
    if (gone.length) step(`deleted branch ${branch} from ${entry.repo} (${gone.join(' and ')})`)
    for (const [where, what] of [['mirror', copies.local], ['remote', copies.remote]]) {
      if (what.startsWith('kept')) say(`  ${C.dim(`${entry.repo}: ${where} copy of ${branch} ${what}`)}`)
    }
  }
}

// Fills `repos[].pr` for merged PRs `close` never got the chance to record — a work closed
// before the field existed, or one closed with `--force` past a lookup that failed at the
// time. Its own command, not folded into `close` or `update`, because it is explicit,
// resumable, and the one place that pays the cost of the lookups `repoEntryJson` is written
// to never pay again (context.md, "rig backfill").
//
// Idempotent by construction: an entry already carrying `pr` is skipped, so a second run
// finds nothing to do and says so — `--force` is the only way to re-ask. No negative
// caching: an entry GitHub would not answer for is reported and left unstored, because a
// rate limit is transient and a record saying "unknown forever" is worse than a retry.
cmds.backfill = ({ flags }) => {
  const cfg = config()
  // One record that will not read costs the scan nothing but itself, as it does `list`; named
  // with `--work`, it is the whole question, and dies saying so.
  const { works, unreadable } = flags.work ? { works: [loadWork(cfg, flags.work)], unreadable: [] }
    : readRecords(dataRoot(), id => loadWork(cfg, id))
  let filled = 0
  let touchedWorks = 0
  const unresolved = []
  for (const work of works) {
    const id = work.id
    // Only a closed work is finished. A branch that is still open can carry a second PR
    // (`bin/github.mjs` answers with the newest), and a record is what stops rig looking —
    // so recording the first merge of a work still in progress would freeze the wrong one.
    if (!work.closedAt) continue
    let changed = false
    for (const entry of work.repos) {
      // Every branch of the work this repo carries, not just the work's own: a stage is
      // reviewed on its own and its merge is as terminal as any other.
      for (const b of entry.branches) {
        const already = !!b.pr
        if (already && !flags.force) continue
        const { pr, error } = mergedPrRecord(cfg, entry, b.branch)
        if (error) { unresolved.push(`${id}/${entry.repo} ${b.branch}: ${error}`); continue }
        if (!pr) continue   // not terminal — nothing to store, nothing to report
        b.pr = pr
        changed = true
        filled++
        step(`${id}/${entry.repo} ${b.branch}: ${already ? 'refreshed' : 'recorded'} PR #${pr.number}`)
      }
    }
    // Registered as soon as something is on disk, not at the end: a run interrupted after
    // this work still has its records committed under their own message (decision 42).
    if (changed) { touchedWorks++; saveWork(cfg, work); commitAs('', `${filled} PR record(s) so far`) }
  }
  if (filled) {
    commitAs(flags.work || '', `${filled} PR record(s) across ${touchedWorks} work(s)`)
    ok(`backfilled ${filled} PR record(s) across ${touchedWorks} work(s)`)
  } else {
    say('nothing to backfill — every merged PR already has a stored record')
  }
  sayUnreadable(unreadable)
  if (unresolved.length) {
    warn(`GitHub would not answer for ${unresolved.length}, left unstored (retry later):`)
    for (const u of unresolved) say(`    ${C.red('•')} ${u}`)
  }
}

cmds.catalog = ({ flags, positional }) => {
  sayCurrentRoot()
  const entries = loadCatalog().sort((a, b) => a.repo.localeCompare(b.repo))
  if (positional[0]) {
    const e = entries.find(x => x.repo.toLowerCase() === positional[0].toLowerCase())
    if (!e) die(`no catalogue entry for "${positional[0]}"`)
    // The entry to stdout and the path to stderr, so a pipe still gets the entry alone. rig has
    // no edit mode and should not grow one, so naming the file is the whole affordance — the
    // same thing `rig attach` does when it drafts one, and what `rig next` points at when it
    // offers the correction.
    out(readText(e.file))
    return aside(C.dim(e.file))
  }
  if (!entries.length) return say('catalogue is empty — entries are drafted on `rig attach`')
  for (const e of entries) {
    const flag = e.draft ? C.yellow(' [draft]') : ''
    say(`${e.repo.padEnd(34)} ${C.dim(e.org.padEnd(15))} ${e.role}${flag}`)
    if (flags.verbose && e.talks_to.length) {
      for (const t of e.talks_to) say(`  ${C.dim('→')} ${typeof t === 'string' ? t : t.repo}: ${t.how || ''}${t.direction ? C.dim(` [${t.direction}]`) : ''}`)
    }
  }
}

// What else a change in this repo reaches. DESIGN.md §6 already made this traversal a rule —
// "for every selected repo, check its neighbours and say why each is or isn't in scope" — and
// left the agent to carry it out against a graph rig could have computed. This is that rule
// with a command behind it, which is also what makes correcting an entry change an outcome:
// until something reads `talks_to` back, rule 4 asks for a correction and offers no reason.
//
// **Offers, never judges.** No verdict, no threshold, nothing attached for you — `rig list`'s
// rule, information and not automation. The one thing it will not stay quiet about is a
// contradiction: two entries that disagree about which way a relationship runs are reported as
// a disagreement, never resolved by picking a side.
cmds.impact = ({ positional }) => {
  sayCurrentRoot()
  const name = positional[0]
  if (!name) die('rig impact wants a repo — `rig catalog` lists them')
  const entries = loadCatalog()
  if (!entries.length) die('catalogue is empty — entries are drafted on `rig attach`')
  const { works, unreadable } = readRecords(dataRoot())
  const answer = impact(entries, name, { works })

  // Asked only about the repos in the answer, not the whole catalogue. The measure costs a git
  // spawn per entry that has a mirror, and a neighbourhood is a handful of repos where a
  // catalogue is hundreds; `doctor` pays the full price because it reports on all of them.
  const named = new Set([answer.repo, ...answer.hop1.map(n => n.repo), ...answer.hop2.map(n => n.repo)].map(r => r.toLowerCase()))
  const cfg = config()
  const age = new Map(catalogueFreshness(dataRoot(), entries.filter(e => named.has(e.repo.toLowerCase())), cfg.mirrorRoot, onPath('git'))
    .map(f => [f.repo.toLowerCase(), f]))

  // Everything a claim should be weighed against, in one dim parenthesis: no entry at all, an
  // entry nobody has corrected, or one the repo has moved on from — decision 93's count and
  // date, carrying no opinion about either.
  const caveat = n => {
    const bits = []
    if (!n.catalogued) bits.push('no catalogue entry')
    else if (n.draft) bits.push('draft entry')
    const f = age.get(n.repo.toLowerCase())
    if (f && f.commits > 0) bits.push(`entry ${f.commits} commit${f.commits === 1 ? '' : 's'} behind, since ${f.writtenAt}`)
    return bits.length ? ` ${C.dim(`(${bits.join('; ')})`)}` : ''
  }

  const LABEL = { downstream: 'downstream', upstream: 'upstream', both: 'both ways' }
  const label = n => (n.disagreed ? C.yellow('disagreed') : C.dim(LABEL[n.direction] || 'unstated'))
  const width = Math.max(12, ...[...answer.hop1, ...answer.hop2].map(n => n.repo.length))

  say(`${C.bold(answer.repo)}${answer.org ? ` ${C.dim(answer.org)}` : ''}${answer.role ? ` — ${answer.role}` : ''}${caveat(answer)}`)

  // No declared edge is not the end of the answer. Every freshly drafted entry has `talks_to: []`,
  // and that is exactly where the observed graph below has something to say — returning here
  // hid the evidence in the one case it was built for.
  say('')
  if (!answer.hop1.length) say(C.dim('nothing in the catalogue talks to it, and it talks to nothing — `talks_to` in its entry is where that is said'))
  else say(C.dim('one hop'))
  for (const n of answer.hop1) {
    say(`  ${n.repo.padEnd(width)}  ${label(n)}${caveat(n)}`)
    // Every end's own sentence, verbatim. The direction says which way it runs and the prose
    // says what it is; neither replaces the other, and a disagreement is only legible when both
    // claims can be read side by side.
    for (const said of n.says) {
      say(C.dim(`    ${said.from} → ${said.to}: ${said.how || '(nothing said)'}`) + (said.direction ? C.dim(` [${said.direction}]`) : ''))
    }
  }

  if (answer.hop2.length) {
    // No composed direction: two edges end to end are not a third edge, and the repo in the
    // middle may well absorb what the first one does. What is printed is the route, and the
    // direction of the far hop alone.
    say('')
    say(C.dim('two hops'))
    for (const n of answer.hop2) {
      const via = n.via.map(v => `${v.through}${v.disagreed ? ' (disagreed)' : v.direction ? ` (${LABEL[v.direction]} of it)` : ''}`).join(', ')
      say(`  ${n.repo.padEnd(width)}  ${C.dim(`via ${via}`)}${caveat(n)}`)
    }
  }

  // The observed graph, under the declared one and never merged into it. A pair the records
  // keep making with nothing in `talks_to` to explain it is the finding — evidence that an
  // entry is missing an edge, and it names which entry. A pair the catalogue already explains
  // is still printed, because the count is how strong the declared edge turned out to be.
  if (answer.observed.length) {
    say('')
    say(C.dim('worked on together'))
    for (const o of answer.observed) {
      const n = o.works.length
      const count = `${n} work${n === 1 ? '' : 's'}`
      say(`  ${o.repo.padEnd(width)}  ${C.dim(count)}${o.declared ? C.dim(' — and talks_to says why') : C.yellow(' — and nothing in talks_to says why')}`)
      say(C.dim(`    ${o.works.join(', ')}`))
    }
    // "Keeps happening" is a claim that the pair repeats. The observed graph has no threshold
    // (decision 95), so the wording is what tells the reader how strong the evidence is.
    const quiet = answer.observed.filter(o => !o.declared)
    if (quiet.length) {
      const one = quiet.length === 1
      const gap = quiet.every(o => o.works.length > 1)
        ? `${one ? 'that pair keeps' : 'those pairs keep'} happening and the catalogue does not say why`
        : `the catalogue does not say why ${one ? 'that pair was' : 'those pairs were'} worked on together`
      say('')
      say(C.dim(`${gap} — ${answer.catalogued
        ? `\`rig catalog ${answer.repo}\` names the file to correct`
        : `and ${answer.repo} has no catalogue entry — one is drafted the first time it is attached`}`))
    }
  }

  // Two different gaps, pointed at two different things. A draft has a file, and `rig catalog`
  // names it; a repo with no entry has none, and `rig catalog` dies on it — the entry is drafted
  // the first time the repo is attached, so that is the pointer.
  const drafts = answer.hop1.filter(n => n.catalogued && n.draft).map(n => n.repo)
  const unwritten = answer.hop1.filter(n => !n.catalogued).map(n => n.repo)
  if (drafts.length || unwritten.length) say('')
  if (drafts.length) {
    say(C.dim(drafts.length === 1
      ? `${drafts[0]} is still a draft — \`rig catalog ${drafts[0]}\` names the file`
      : `${drafts.join(', ')} are still drafts — \`rig catalog <repo>\` names each file`))
  }
  if (unwritten.length) {
    say(C.dim(unwritten.length === 1
      ? `${unwritten[0]} has no catalogue entry — one is drafted the first time it is attached`
      : `${unwritten.join(', ')} have no catalogue entry — one is drafted the first time each is attached`))
  }
  sayUnreadable(unreadable)
}

cmds.prompt = ({ positional }) => {
  const name = positional[0]
  const dir = path.join(toolRoot(), 'prompts')
  if (!name) {
    say('available prompts:')
    for (const f of fs.readdirSync(dir)) say(`  ${f.replace(/\.md$/, '')}`)
    return
  }
  const f = path.join(dir, `${name}.md`)
  if (!exists(f)) die(`no prompt "${name}" (see \`rig prompt\`)`)
  out(readText(f))
}

// Fast-forwards one of the two checkouts an installation is made of. Never merges and never
// rebases: a diverged tree is yours to sort out, and moving it silently is how a commit gets
// lost. A tree that cannot move is reported, not fatal — the other one still updates.
// `clean` is reported separately from `status`: a tree with nothing to update is not the
// same as a tree that is safe to commit into, and `rig update` migrates only when it is
// both. A local-only data root reaches 'current' without the question ever being asked.
// What to do about changes in the way, which is the one thing the two checkouts differ on:
// the data root is committed by rig, and the tool checkout is yours.
const how = (label, root) => label.startsWith('data root') ? ', run `rig save`' : ` — \`git -C ${root} status\` shows them`

function updateCheckout (label, root) {
  const state = co.describe(root)
  if (state.repo !== 'own') { say(`${C.dim('·')} ${C.dim(`${label}: ${root} is not a checkout of its own — nothing to update`)}`); return { status: 'current', clean: false } }
  if (!state.branch) { warn(`${label}: detached HEAD — not updated`); return { status: 'failed', clean: false } }
  // Two different questions about the same tree. `modified` is what stops a fast-forward.
  // `clean` is what `commitDataRoot` would sweep up, and that is `git add -A` — untracked
  // files included, so an unfinished note nobody staged makes the tree unsafe to migrate in.
  const clean = state.dirty === 0
  // An upstream whose ref is not here yet is still one to fetch: the fast-forward below reads
  // the checkout again, and says "nothing to update from" if the fetch did not find it either.
  if (!state.tracks) { say(`${C.dim('·')} ${C.dim(`${label}: no upstream — nothing to update from`)}`); return { status: 'current', clean } }
  // Asked before the fetch, unlike `fastForward`'s own `blocked`: an update you ran is a
  // command that should say what is in the way rather than go quiet because there happened
  // to be nothing to bring down anyway.
  if (state.modified) {
    warn(`${label}: ${state.modified} uncommitted change(s) — not updated${how(label, root)}`)
    return { status: 'failed', clean }
  }
  // A data root's fetch and fast-forward are locked as a mutating command's are, and a busy
  // lock is that root not updated, the way every other reason here is. The tool checkout is
  // yours and nothing of rig's commits into it, so it takes no lock.
  const held = label.startsWith('data root') ? lockDataRoot(root, 'fast-forward', label) : null
  if (held?.outcome === 'busy') {
    warn(`${lockBusy(held, label)}; not updated. ${lockEscape(held)}`)
    return { status: 'failed', clean }
  }
  try { return fetchAndForward(label, root, clean) } finally { co.unlock(held?.lock) }
}

// The half of `updateCheckout` that moves the checkout, once nothing stands in its way.
function fetchAndForward (label, root, clean) {
  const fetched = co.fetch(root)
  if (!fetched.ok) { warn(`${label}: could not fetch (${fetched.error})${signIn(fetched.error)} — not updated`); return { status: 'failed', clean } }
  // Every outcome, named. The three that look impossible here — this checkout was read a
  // few lines ago — are reachable all the same: a fetch that prunes a renamed default
  // branch takes the upstream with it, and a catch-all would report that as a
  // fast-forward failure with no words in it and exit 1 on a checkout that is fine.
  const moved = co.fastForward(root)
  const behind = moved.state.behind
  switch (moved.outcome) {
    case 'moved': break
    case 'current':
      ok(`${label}: already up to date`); return { status: 'current', clean }
    case 'no-upstream': case 'detached': case 'not-a-checkout': {
      // An upstream the fetch did not find either: gone from the remote, or never pushed.
      const missing = moved.state.tracks ? `${moved.state.tracks} is not on the remote — ` : ''
      say(`${C.dim('·')} ${C.dim(`${label}: ${missing}nothing to update from`)}`); return { status: 'current', clean }
    }
    case 'unmeasurable':
      warn(`${label}: could not measure the distance from its upstream — not updated`); return { status: 'failed', clean }
    // Divergence is only one reason a fast-forward does not happen. For the others — a
    // lock, a file in the way — git's own words are the actionable part, and "rebase it
    // by hand" is not.
    case 'diverged':
      warn(`${label}: ${behind} behind and ${moved.state.ahead} ahead of its upstream — not updated; merge or rebase it by hand in ${root}`)
      return { status: 'failed', clean }
    // Reachable only when the tree changes during the fetch, and it gets the same advice
    // as the check before it rather than a quieter version of the same news.
    case 'blocked':
      warn(`${label}: ${moved.state.modified} uncommitted change(s) — not updated${how(label, root)}`)
      return { status: 'failed', clean }
    default:
      warn(`${label}: could not fast-forward ${behind} commit(s) (${moved.error || 'no detail from git'}) — not updated`)
      return { status: 'failed', clean }
  }
  ok(`${label}: fast-forwarded ${behind} commit(s)`)
  const arrived = co.arrived(root, moved.from)
  for (const line of arrived.slice(0, 20)) say(`  ${C.dim(line)}`)
  if (arrived.length > 20) say(`  ${C.dim(`… and ${arrived.length - 20} more`)}`)
  return { status: 'moved', from: moved.from, clean }
}

cmds.update = ({ flags }) => {
  const inHand = selection().loc
  const cfg = load(inHand)
  let problems = 0
  const tool = toolState()
  if (tool.linked) {
    warn(`this is the copy in a worktree (${toolRoot()}) — updating it would move your work's branch, not the installation. Run \`rig update\` from the installed checkout.`)
    problems++
  } else {
    const moved = updateCheckout('tool', toolRoot())
    if (moved.status === 'failed') problems++
    // This process is running the code that was here a moment ago: its migration list, its
    // doctor checks and its version are all the old ones. Hand the rest of the update to what
    // just arrived. `--restarted` makes that exactly one hop — an argv flag rather than an
    // environment variable, because a variable the user happens to have exported would skip
    // the hop silently, and with it every migration that just landed.
    if (moved.status === 'moved' && !flags.restarted) {
      say(`${C.dim('·')} ${C.dim('the tool moved — continuing with the code that just arrived')}`)
      const again = spawnSync(process.execPath, [path.join(toolRoot(), 'bin', 'rig.mjs'), 'update', '--restarted'],
        { stdio: 'inherit', env: env() })
      // A non-zero exit here is usually the doctor checks reporting problems, which is a
      // healthy update. It means a broken release only when the arrived code cannot run at
      // all — so ask it for the one command that needs nothing, and believe that instead.
      if (again.status !== 0 && exec(process.execPath, [path.join(toolRoot(), 'bin', 'rig.mjs'), 'help']).code !== 0) {
        warn(`the update landed, but the rig that arrived does not run — \`git -C ${toolRoot()} reset --hard ${moved.from}\` puts the previous one back`)
      }
      current.exitCode = again.status ?? 1
      return
    }
  }

  // Every configured data root, not the one in hand. The write refusal is per data root, so
  // migrating only the current one leaves the others to refuse the next mutating command
  // mid-work — which is the whole reason this is one installation rather than three. Read
  // from the registry rather than `where`, so a broken `current` does not stop the roots that
  // are fine from being brought forward.
  const reg = registry(toolRoot(), env())
  const names = Object.keys(reg.roots)
  const base = { toolRoot: toolRoot(), localFile: reg.localFile, roots: reg.roots }
  const targets = names.length
    ? names.map(name => ({ name, loc: withDataRoot(base, reg.roots[name].path) }))
    : [{ name: null, loc: inHand }]

  for (const { name, loc } of targets) {
    // Named only when there is more than one: a single-root installation has never had to
    // say which, and every message it prints would grow a word for nothing.
    const label = names.length > 1 ? `data root ${name}` : 'data root'
    const root = loc.dataRoot
    let ready = false
    if (!loc.split) { warn(`${label} is inside the tool checkout — not set up; run \`rig prompt setup\``); problems++ }
    else if (!exists(root)) { warn(`${label} ${root} is missing — check ${name ? `dataRoots.${name}` : 'dataRoot'} in ${reg.localFile}`); problems++ }
    else {
      const data = updateCheckout(label, root)
      if (data.status === 'failed') problems++
      // Clean and current, the two halves of "safe to migrate in".
      ready = data.clean && data.status !== 'failed'
    }

    if (!exists(loc.orgFile)) continue
    const pending = pendingMigrations(readOrg(loc) ?? {})
    if (pending.length && !ready) {
      // `commitDataRoot` stages the whole tree, so migrating a dirty data root would publish
      // whatever it was refused an update for — under a message claiming to be a migration.
      // And it rebases onto origin before it pushes, so migrating a diverged or unfetchable
      // one would replay the migration on top of records another machine may already have
      // migrated (docs/adr/0002).
      warn(`${label}: ${pending.length} migration(s) pending, not run — it has to be clean and current first`)
      problems++
    } else if (pending.length) {
      const { ran } = writeOrgMigrations(loc)
      for (const ranName of ran) ok(`${label} migrated: ${ranName}`)
      // Committed here rather than through `main`, because the doctor checks run below and a
      // health verdict must not report the data root dirty with the change just made.
      commitDataRoot(`rig update: record format ${MAJOR}`, loc)
    }
  }

  // The cache describes a checkout that may have just moved.
  const after = toolState()
  if (!skipReason(after)) writeFreshness(cfg, measureFreshness(after))

  say('')
  // The checks this update ends in are findings now, so their count is arithmetic rather than
  // an exit code read back off the process — an update that moved nothing and a doctor that
  // found nothing are two facts, added together here.
  problems += problemCount(cmds.doctor({ flags: {}, positional: [] }))
  if (problems) current.exitCode = 1
}

// Hidden: the detached child spawned at the end of a command. Fetches, measures, writes the
// cache, says nothing to anyone — the next command is what speaks.
cmds[REFRESH_COMMAND] = () => {
  const cfg = config()
  const state = toolState()
  if (skipReason(state)) return
  const fetched = co.fetch(toolRoot())
  // A failed check is still a check: stamping it means an unreachable remote is retried once
  // per interval rather than at the end of every command. What it must not do is forget a
  // distance that is still true — concurrent refreshes make each other's fetches fail on the
  // ref lock, and the loser erasing the winner's "3 commits behind" would go quiet for the
  // whole interval on the strength of a race.
  if (!fetched.ok) {
    const previous = readFreshness(cfg)
    const behind = previous?.sha === state.head ? previous.behind ?? null : null
    writeFreshness(cfg, { sha: state.head, remote: state.upstream, behind, checkedAt: new Date().toISOString() })
    return
  }
  writeFreshness(cfg, measureFreshness(state))
}

// Everything doctor asks of this machine and these records, in one plain object that
// `bin/doctor.mjs` turns into findings. The impure half, and the only half that can die on a
// probe — which is why the crippled-PATH tests still spawn the real command.
//
// It carries doctor's one mutation: the fetch and the freshness cache it writes. `doctor` is
// the command that refuses to report what the cache last saw, because a health check you
// asked for should answer about now.
function doctorFreshness (cfg, tool) {
  const skipped = skipReason(tool)
  if (skipped) return { skipped }
  const fetched = co.fetch(toolRoot())
  if (!fetched.ok) return { fetchError: fetched.error }
  const measured = measureFreshness(tool)
  writeFreshness(cfg, measured)
  return { behind: measured.behind, upstream: tool.upstream }
}

// The record-format reading, in the order the three answers exclude each other: a stamp
// nothing wrote cannot be compared, and a data root this rig may not write to has no
// migrations of ours to run.
function doctorStamp (written) {
  if (stampUnreadable(written)) return { unreadable: true, writtenBy: written.writtenBy }
  if (writesBlocked(written)) return { blocked: true, major: MAJOR, dataMajor: dataMajor(written) }
  return { pending: pendingMigrations(written).map(m => m.name), writtenBy: written.writtenBy, major: MAJOR }
}

// One work, as doctor sees it: what the record contradicts, and what is under its folder that
// rig did not put there. A closed work keeps its contradictions and loses the rest — its
// worktrees are gone on purpose — bar whether its folder is still on this machine. The record
// and the catalogue entry it reads are the data root's, and the work folder is the machine's,
// which is the whole shape of a shared work root: `cfg` answers where the tree is, `root`
// answers who has the paperwork for it.
function doctorWork (cfg, id, root, roots) {
  const holders = rootHoldingWork(roots, id).holders.map(h => h.name)
  let work
  try { work = loadWork(cfg, id, root) } catch (e) {
    if (e instanceof RigError) return { id, unreadable: e.message, holders }
    throw e
  }
  const out = { id, closed: !!work.closedAt, contradictions: contradictions(work), folderMissing: false, strays: [], repos: [], holders }
  // For the org whose tracker is none while its works carry keys (`untrackedKeys`): the work's
  // orgs, every key it and its stages carry, and when it closed.
  out.ticketed = { orgs: orgsOf(work), tickets: ticketsCarried(work), closedAt: work.closedAt || null }
  if (out.closed) return leftHere(cfg, work, roots) ? { ...out, leftover: stoppedOn(work) } : out
  out.contextDoc = contextDocFindings(work, root)
  const wd = workDir(cfg, id)
  if (!exists(wd)) return { ...out, folderMissing: true }
  // As `rig close` reads them, so the two never disagree about a folder.
  out.strays = folderBlockers(cfg, work).filter(b => b.kind === 'stray').map(b => b.repo)
  let catalog = null
  out.repos = work.repos.map(r => {
    const cat = cfg.secrets?.[r.repo] === undefined ? catalogEntryFor(catalog ??= loadCatalog(root), r) : null
    return {
      repo: r.repo,
      worktreeMissing: !exists(r.path),
      secretsUnconfigured: !!(cat?.body && /secrets|\.env/i.test(cat.body)),
      pushTriggers: pushTriggersIn(r.path, branchesInPlay(work)),
    }
  })
  return out
}

// One data root, gathered: where it is, what git makes of it, the org half it carries and the
// catalogue in it. Everything here is answerable from this root alone — the work records are
// not, which is why they are collected into one list a level up.
function doctorRoot (name, loc, hasGit) {
  const root = loc.dataRoot
  const there = exists(root)
  const orgFileExists = exists(loc.orgFile)
  // The merged config of *this* root, for the two things that differ between them: the orgs
  // rig.json declares, and the identity per org, which a root may override for its own.
  const cfg = there ? load(loc) : null
  // Read once: both the draft list and the freshness measure are made of the same entries.
  const entries = there ? loadCatalog(root) : []
  return {
    name,
    path: root,
    split: loc.split,
    exists: there,
    state: loc.split && there && hasGit ? co.describe(root) : null,
    repoConfig: {
      path: loc.orgFile,
      exists: orgFileExists,
      orgs: cfg?.orgs.length ?? 0,
      stamp: orgFileExists ? doctorStamp(readOrg(loc) ?? {}) : null,
    },
    orgs: (cfg?.orgs ?? []).map(org => {
      const tracker = cfg.tracker?.[org] || null
      const provider = doctorTracker(tracker, org)
      const unknownKind = holdsTickets(tracker) && !provider ? tracker.kind : null
      // An org with no tracker has no provider line to carry a map's problem, so it is said here.
      const mapProblems = !provider && !unknownKind ? transitionProblems(tracker, org, { can: false, label: 'no tracker' }) : []
      return { org, identity: effectiveIdentity(cfg, org), tracker, provider, untracked: null, unknownKind, mapProblems, hostProblem: hostMapReadable(cfg.host) ? hostProblem(cfg.host, org) : null }
    }),
    // rig.json's whole `tracker` map, which routes a key as a close would.
    trackers: cfg?.tracker || {},
    // What is wrong with rig.json's `host` map beyond any listed org's own entry.
    hostProblems: cfg ? hostMapProblems(cfg.host, cfg.orgs) : [],
    drafts: entries.filter(e => e.draft).map(e => e.repo),
    catalogueFreshness: cfg ? catalogueFreshness(root, entries, cfg.mirrorRoot, hasGit) : [],
  }
}

// An org's tracker as doctor says it: its provider's label, the tool it goes through, what rig
// can do there (every `can` it declares true, in its order), and the provider's check for the
// org's way in, which each provider answers once per run.
function doctorTracker (tracker, org) {
  const p = holdsTickets(tracker) && Object.hasOwn(trackerProviders(), tracker.kind) ? trackerProviders()[tracker.kind] : null
  if (!p) return null
  return {
    label: p.label,
    via: p.via ? p.via(tracker) : null,
    can: Object.keys(p.can).filter(c => p.can[c]),
    check: p.check ? p.check(tracker, org) : null,
    transitions: describeTransitions(tracker),
    transitionProblems: transitionProblems(tracker, org, { can: p.can.transition, label: p.label }),
  }
}


// How far each catalogue entry is behind the repo it describes: commits on that repo's default
// branch since the entry's own last commit in the data root. `talks_to`, `setup` and `check` are
// facts about code that changes, and they were the fields decision 3's "durable facts only" rule
// let through — the only signal about them was `DRAFT: unreviewed`, which says nothing about an
// entry that was written, was right, and has been overtaken since.
//
// **Asked of the mirror, so it costs no network and no rate limit.** The alternative was a `gh`
// call per entry, which would have made `doctor` O(catalogue) requests and broken the property
// that every root check is answerable from that root alone. The cost is that a repo with no
// mirror answers null: that is every repo nobody has attached, and an entry for a repo this
// machine has never worked in is one nobody has had the chance to learn anything about anyway.
// A mirror is only as current as its last fetch, and every `attach` fetches (decision 9), so the
// measure is a floor — it never claims more drift than there is.
//
// Not an extension of `bin/freshness.mjs`: that module is about the tool checkout, down to the
// detached HEADs and upstreams `skipReason` reasons about. Two similar things are a coincidence,
// so the cache mechanism it documents waits for a third caller before anything is named.
function catalogueFreshness (root, entries, mirrorRoot, hasGit) {
  if (!hasGit || !mirrorRoot) return []
  const unmeasured = repo => ({ repo, writtenAt: null, commits: null })
  return entries.map(e => {
    // The mirror is asked about first, because the answer for a repo without one is null however
    // old its entry is — and a catalogue is mostly repos nobody has attached. Reading the file's
    // history first spent a git spawn per entry to compute a field the finding then discards.
    const mirror = path.join(mirrorRoot, e.org, `${e.repo}.git`)
    if (!exists(mirror)) return unmeasured(e.repo)
    const head = mirrorHead(mirror)
    if (!head) return unmeasured(e.repo)

    // The entry's own last commit, not the data root's: one file's history is what says when
    // anybody last looked at this repo. Asked about the file `loadCatalog` actually read, rather
    // than a path rebuilt from the frontmatter — an entry whose `repo:` or `org:` has drifted
    // from where the file sits would answer for nothing at all, silently and for good.
    const written = git(root, 'log', '-1', '--format=%cI', '--', path.relative(root, e.file)).out
    // An entry with no commit of its own has just been drafted and not saved yet. Not a
    // measurement, so not a zero.
    if (!written) return unmeasured(e.repo)

    // `--since` is `--max-age` and **inclusive**, so a commit stamped in the same second as the
    // entry's own commit counts — and an entry corrected the moment a commit landed would report
    // "1 commit since today", which is the zero-information line this measure drops. git stamps
    // to the second, so one second past the cutoff is exactly "after".
    const after = new Date(Date.parse(written) + 1000).toISOString()
    const count = git(mirror, 'rev-list', '--count', `--since=${after}`, head)
    const n = Number(count.out)
    return {
      repo: e.repo,
      writtenAt: written.slice(0, 10),
      commits: count.code === 0 && Number.isInteger(n) ? n : null,
    }
  })
}

// What the mirror last saw the repo's default branch at. **Not the mirror's own `HEAD`**, which
// is frozen at clone time: `bin/worktrees.mjs` gives a mirror the refspec
// `+refs/heads/*:refs/remotes/origin/*`, so every fetch after the first lands under
// `refs/remotes/origin/` and the local heads never move again. Measuring against `HEAD` would
// have reported the drift as of the day the repo was first attached and called it current.
//
// The fallback list is `remoteHead`'s, for the same reason: the main/master mix across orgs
// makes a global default wrong. A repo that answers for none of them is not measured, rather
// than measured against a guess.
//
// The symref is **resolved, not trusted**. `git remote set-head` is only re-run by
// `worktrees.fetched()`, and doctor never fetches, so after an upstream renames its default
// branch the symref still names the branch that is gone: `symbolic-ref` exits 0, the ref does
// not resolve, and taking its word for it means the fallback is never reached even though
// `refs/remotes/origin/main` is sitting right there.
function mirrorHead (mirror) {
  const place = discover(mirror, env())
  const resolves = r => refLives(mirror, r, place)
  const read = symref(place, 'refs/remotes/origin/HEAD')
  const symbolic = read ? { code: 0, out: read.target ?? '' } : git(mirror, 'symbolic-ref', 'refs/remotes/origin/HEAD')
  if (symbolic.code === 0 && symbolic.out && resolves(symbolic.out)) return symbolic.out
  return ['main', 'master', 'develop'].map(b => `refs/remotes/origin/${b}`).find(resolves) || null
}

// Every data root this installation configures, in the order the machine file names them.
// Read from the registry and not from `where`, the way `rig update` visits them: a `current`
// pointing at nothing must not hide the roots that are fine. A machine that configures none
// falls back to the location doctor resolved, which is the not-set-up layout it reports on.
function doctorRootLocations (fallback) {
  const reg = registry(toolRoot(), env())
  const names = Object.keys(reg.roots)
  const base = { toolRoot: toolRoot(), localFile: reg.localFile, roots: reg.roots }
  if (!names.length) return [{ name: null, loc: fallback }]
  return names.map(name => ({ name, loc: withDataRoot(base, reg.roots[name].path, { name }) }))
}

// Which data root is in hand, or why there is none. Everywhere else an unresolvable selection
// is fatal, and rightly: a command that carried on would write a work's records into a root
// nobody chose. `doctor` and `update` are the exceptions, because neither answers about one
// root's contents: doctor reports on the installation, and `update` brings every root forward.
// So the refusal is caught. Doctor carries it as a finding, and `update` leaves it to the
// doctor checks it ends in, so it is said once.
//
// The fallback is the tool checkout, which is what `locate` already falls back to on a machine
// that configures no data root at all: the org half of a root nobody chose must not be guessed
// at, and everything the two commands still read off it — the work root, the mirror root, the
// secrets, the freshness cache — is the machine half's to answer, which reads either way.
// `freshness` sits in both halves, so the fallback does drop a root's own policy; it costs
// nothing because `doctorFreshness` asks the tool checkout and never reads `cfg.freshness`.
// The roots themselves come from the registry wherever it has any.
function selection () {
  try { return { loc: where(), error: null } }
  catch (e) {
    if (!(e instanceof RigError)) throw e   // a bug: not ours to swallow
    const reg = registry(toolRoot(), env())
    return {
      loc: withDataRoot({ toolRoot: toolRoot(), localFile: reg.localFile, roots: reg.roots }, toolRoot(),
        { name: null, source: 'fallback', entry: null }),
      error: e.message,
    }
  }
}

// What is directly under the work root, minus the two things rig keeps there itself. Whether
// an entry is accounted for is `bin/doctor.mjs`'s to decide, over every root's work records
// at once — one work root, several places to look a folder up.
function workRootEntries (cfg) {
  if (!exists(cfg.workRoot)) return []
  const ours = new Set([WORK_FOLDER.marker])
  if (insideDir(cfg.mirrorRoot, cfg.workRoot)) ours.add(path.relative(cfg.workRoot, cfg.mirrorRoot).split(path.sep)[0])
  return fs.readdirSync(cfg.workRoot).filter(e => !ours.has(e))
}

// One copy of each work whose record reads, and every copy that does not. A work in two roots
// has one folder, and each readable copy would repeat every finding about it; but a copy that
// will not read is its own file to fix (decision 157). The open copy is the readable one kept
// when only one is closed, because the folder is that work's, and the closed copy would call it
// a leftover (decision 167).
const oneCopyEach = works => {
  const readable = works.filter(w => !w.unreadable)
  const kept = id => readable.find(o => o.id === id && !o.closed) ?? readable.find(o => o.id === id)
  return works.filter(w => w.unreadable || kept(w.id) === w)
}

function doctorSnapshot () {
  // Gathers its location rather than asking for it, and carries on whether or not it got one.
  const { loc, error: selectionError } = selection()
  const localFile = loc.localFile
  // Nothing below can be asked of an installation that has no config at all, and `load` is
  // the first thing that would die trying.
  if (!exists(localFile)) return { setUp: false, localFile, linkedCopyNeeds: linkedCopyNeeds() }

  const cfg = load(loc)
  const gv = onPath('git') ? exec('git', ['--version']) : { code: 1, out: '' }
  const hasGit = gv.code === 0
  const tool = toolState()
  // Which *release* this is, when the checkout stands on one — a version and a sha name the
  // same build twice and neither says whether it was ever published. The describe is asked
  // for here and not in `toolState`, which runs in every command's epilogue and is already
  // four spawns dear; doctor is the one caller that can afford a fifth.
  const describe = hasGit ? git(toolRoot(), 'describe', '--tags', '--long', '--match', 'v[0-9]*').out : null
  const roots = doctorRootLocations(loc).map(root => doctorRoot(root.name, root.loc, hasGit))
  const disk = freeSpace(cfg.workRoot)
  const rootWorks = roots.map(r => (r.exists ? listWorkIds(r.path).map(id => doctorWork(cfg, id, r.path, loc.roots)) : []))
  // Routed with the root's whole `tracker` map, as a close routes them, not only its orgs'.
  roots.forEach((r, i) => {
    const input = { trackers: r.trackers, works: rootWorks[i].map(w => w.ticketed).filter(Boolean), rootOrgs: r.orgs.map(o => o.org), now: current.machine.now() }
    for (const o of r.orgs) if (!holdsTickets(o.tracker)) o.untracked = untrackedKeys(o.org, input)
  })

  return {
    setUp: true,
    localFile,
    configFileExists: exists(localFile),
    // Asked of the files, not carried on `cfg`: which keys the org half owns is
    // bin/roots.mjs's to know, and a diagnostic riding on a config value had exactly one
    // reader — this one.
    strayOrgKeys: strayOrgKeys(loc),
    // A `sessions` value rig cannot read, which close and list only warn of.
    sessionsProblem: sessionConfig(cfg).problem || null,
    // Why there is no root in hand, when there is not. Carried rather than reworded:
    // bin/roots.mjs writes that sentence for a person and it already names the fix.
    selection: { error: selectionError },
    node: process.version,
    git: hasGit ? gv.out : null,
    rig: { recordFormat: MAJOR, root: toolRoot(), mark: releaseMark({ describe, head: tool.head }) },
    freshness: doctorFreshness(cfg, tool),
    gh: host().auth(),
    // Skipped rather than attempted without git: doctor is the command you run *because*
    // something is wrong, so it has to reach the end and report everything it can.
    gitConfig: hasGit
      ? {
          longpaths: exec('git', ['config', '--global', 'core.longpaths']).out,
          symlinks: exec('git', ['config', '--get', 'core.symlinks']).out,
        }
      : null,
    workRoot: { path: cfg.workRoot, exists: exists(cfg.workRoot), entries: workRootEntries(cfg) },
    mirrorRoot: { path: cfg.mirrorRoot, exists: exists(cfg.mirrorRoot) },
    dataRoots: roots,
    // Every root's works in one list, because the two checks made of them are made of the work
    // root, which is shared. A work id is unique across the roots, so the union needs no
    // tie-breaking and the findings need not say which root a work came from.
    works: oneCopyEach(rootWorks.flat()),
    disk: disk ? { label: disk.label, freeGb: Math.round(disk.bytes / 1e9) } : null,
  }
}

// A finding, printed. The four verdicts are the four channels the output already had; only a
// passing check carries a dim detail, because a failing one has folded it into the sentence.
function render (finding) {
  switch (finding.verdict) {
    case 'ok': return ok(`${finding.says}${finding.dim ? ` ${C.dim(finding.dim)}` : ''}`)
    case 'warn': return warn(finding.says)
    case 'bad': return bad(finding.says)
    default: return say(`${C.dim('·')} ${C.dim(finding.says)}`)
  }
}

// Gather, decide, print, count — and return the findings, because `rig update` ends in these
// checks and counts them rather than reading an exit code back out of the process.
cmds.doctor = () => {
  const found = doctorFindings(doctorSnapshot())
  for (const finding of found) render(finding)
  const problems = problemCount(found)
  say('')
  say(problems ? C.yellow(`${problems} thing(s) to look at`) : C.green('all clear'))
  if (problems) current.exitCode = 1
  return found
}

// Every command's usage, written once: the lines that start with its name and the indented
// lines under each. `rig help --all` prints all of it, `rig <command> --help` prints that command's
// own lines, and the flags those lines name are the flags the command takes.
const USAGE = `  rig init                        one-time setup; "rig prompt setup" asks the questions
       --data-repo owner/name      join that private data repo, or create it if absent
       --name <name>               what to call this data root; it becomes the current one
       [--email x] [--work-root d] [--data-root d]            -> rig.local.json (this machine)
       [--orgs a,b] [--tracker a=github:owner/repo,b=jira:KEY,c=linear:TEAM,d=none] -> rig.json (the data root)
                          (b=jira+rest:KEY@acme.atlassian.net reaches Jira through its REST API, not twg)
  rig new <id> --title "..."      create a work (reads a brief on stdin)
       --key K | --ticket [--org o] [--field k=v,...] [--parent KEY] [--dry-run] | --no-ticket
       one of the three is required whenever a tracker is configured (the ticket
       decision must be explicit); --key PROJ-42 fetches its brief from the
       org's Jira or Linear;
       --ticket creates in the org's tracker (rig.json); --parent PROJ-7 files a
       Jira ticket under that epic; --dry-run previews and creates nothing;
       --no-ticket records a declined ticket
       [--type feat] [--slug s | --branch b] [--repos a,b] [--setup]
       [--stops repos,design | none]  the gates the agent waits at for the human;
                                   absent, it waits at both
       [--by-agent]                with --repos: the agent chose them, not the human
       [--chat <link>]             record the chat you are in as the work's
  rig use [<name>]                which knowledge is in hand; bare, it lists the data
                                  roots this machine knows and marks the current one
  rig ticket <key>                record an existing ticket (PROJ-123 or owner/repo#n)
       --replaces <old>            put it in place of a key the record holds, on the work
                                   or a stage; the tracker is not told
  rig ticket --remove <key>       take a key off the record, wherever it is held; the
                                  tracker is not told
  rig chat <link>                 record the chat you are in as the work's current one, by
                                  the link the agent host gives it; rig never calls the host
  rig chat                        the chats the work has run in, newest first
  rig chat --remove <link>        take a chat recorded by mistake off the record
  rig attach <repo> [--setup]     add a repo to the current work: a name, looked up in each
                                  org in turn, or owner/repo, in that org alone
       [--by-agent]                the agent chose it, where the repo set is not a stop
  rig detach <repo> [--force]     remove a repo from the current work
  rig restore [<id>] [--setup]    put a work's missing worktrees back from its record, each
                                  on the top of its stack; a branch the remote and the
                                  mirror have both lost is named, never recreated
       --tip                       check out the top of an unrecorded PR stack instead
       [--chat <link>]             record the chat picking the work up as the work's, also
                                   when every worktree is already here
  rig list [--json] [--quick]     every work, least recently touched first
       --json                      the records plus live PR timestamps, for a consumer
       --quick                     skip the git and GitHub lookups
  rig dash [--org o] [--since w]  render throughput, cycle time and what landed as one page
       [--from payload.json]       render a payload captured earlier, instead of looking up
       [--quick]                   look nothing up; recorded work still renders in full
       [--no-open]                 write the page and print the path, open nothing
  rig status                      live detail for the current work
       [--transcripts]             only the work's own agent sessions, a path a line,
                                   placed by where they ran, their branch or the work folder
  rig sessions                    every agent session on this machine in a period, a line
                                  each: start, reader, id, main or subagent, works, path
       [--since d] [--until d]     the period; the last 30 days unless said
       [--extract <path>]          one session as an extract a reader can afford, redacted
  rig next                        what is available now on the current work
  rig pr                          open one PR per repo, work branch to base branch
       [--refresh]                 rewrite each open PR's title and body from the record
                                   as it stands; opens nothing
  rig page [repo|url]             a PR's reading page, for the work branch's, each open stage
                                  PR and each one the work adopted, or any PR by URL: its size,
                                  whether one is due, where it can go or why not, whether the
                                  head has passed it
       [--json]                    the same for the rig-pr-page skill to read
       [--publish <file>]          write the built page to the data root's site and record its
                                   head; the site is judged again at the write. By URL, of a PR
                                   that is not the work's, it records nothing and prints the
                                   link to post
       [--public]                  publish non-public code to a public site: the person's word
                                   for this one page, never an agent's, as it cannot be undone
  rig page <url> --adopt          record a PR of an attached repo, on a branch of its own such
                                  as a layer of a GitHub stack, as the work's for its page
  rig page <url> --disown         take that back; a page published for it stays where it is
  rig stage [branch]              the stack, in branch order; with a branch, declare one
  rig stage <branch> --cut        and make the branch, here, on top of this repo's stack
  rig stage <branch> --key <k>    give the stage its own ticket, closed when the slice lands
       --delivers "..."            the one line of prose a stage carries
       --dropped "why"             withdraw it from the plan: kept, dated, never deleted
       --replaced-by <stage>       withdraw it as done under another declared stage
       --planned                   put a withdrawn stage back in the plan
  rig stage --link                register each repo's open stage PRs as one GitHub stack
                                  on the work branch, with gh stack link
  rig stage [branch] --land       merge the stages, up to that one, into the work branch with
                                  a merge commit, and never past it; refused while a stage PR
                                  is a draft, conflicts, has checks not passed, has changes
                                  requested or needs approval, or awaits a review asked for
  rig attempt [branch]            compare the attempts open on a stage, or on the work branch:
                                  each one's commits, diff and checks, a line a repo
       --n <count>                 cut that many, here: a branch <branch>@<n> each, in a
                                   folder <repo>@<n> beside this repo's; again, the missing
       --run                       run each repo's checks in each, and keep each pass
       --keep <n> --why "..."      fast-forward the branch to attempt n in every repo that
                                   carries it, discard the rest, and note why it won
       --dropped "why"             keep none: discard them all, the branch left as it was
       [--evidence <pointer,...>]  with --keep or --dropped: what the note points at
       [--force]                   discard uncommitted changes in the attempts discarded
  rig setup [repo...]             run the catalogue's setup commands
  rig check [repo...] [--run]     print what verifies each repo — its test run, its lint,
                                  its build; --run runs them and exits non-zero on a failure,
                                  and records each pass against the patch it ran at
  rig catalog [repo] [--verbose]  the repo catalogue: index, or one entry
  rig impact <repo>               what else a change in that repo reaches: the repos one and
                                  two hops away in talks_to, each with what was said, which
                                  way it runs, and how far behind its entry is
  rig plan [--refresh]            scaffold the rollout & testing plan; --refresh
                                  re-renders its deploy order from the stack
       [--force]                   write it again over the one that exists
  rig save [-m text] [--designed] commit edits made outside rig (the context doc);
       [--adversarial]             --designed records the "design agreed" gate and
       [--no-adversarial]          needs one of the two: does this work get an
       [--reviewed] [--learned]    adversarial review; --reviewed records that review,
                                   --learned the lesson review (the rig-learn skill)
       [--documented]              the user docs updated (the rig-docs skill)
       [--title "..."]             correct the work's title: the record, the context doc's
                                   heading and AGENTS.md — never the branch or the id
       [--outcome "..."]           what landed and why it was worth doing, in a sentence
                                   or two; again replaces it
       [--stops repos,design | none]  change the gates the agent waits at for the human
       [--by-agent]                with --designed: the agent agreed it, not the human;
                                   agreed again without it, the human has seen it
  rig note "..."                  append a row to the work's notes: a decision taken along the
       --why "..."                 way, why, and a pointer at the evidence; commits the data root
       --evidence <pointer,...>    a SHA, a PR, file:line, a path or a URL — never prose
       [--stage <branch>] [--result "..."]
  rig struggle "..."              append a row to the work's struggles: what kept going wrong
                                  in a session, for a retro; commits the data root
       --kind <kind>               correction, repeat, assumption, denial, error or limit;
                                   read, with no struggle, for a session read
       --session <id>              the session's id, as rig sessions lists it
       --host <reader>             the reader for its host: claude-code or codex
       [--quote "..."]             a short quote from the session, redacted before it is written
       [--fix <kind>]              check, skill, instruction, config, rig-issue or none
       [--period YYYY-MM]          into retro/<month>/<machine>.tsv in the root --data names,
                                   one that says it is yours alone, instead of the work's
  rig close [--force]             safety-checked teardown; a work that landed also loses
                                  its merged branches, in the mirror and on the remote;
                                  open attempts refuse until one is kept or they are dropped
       --abandoned                 stop a work without finishing it: the did-it-land
                                   checks are dropped and open attempts end with it;
                                   uncommitted changes and folders rig did not put in the
                                   work folder still refuse; the ticket is told and open
                                   PRs are left alone; a ticket another open work carries
                                   gets no comment
       --yes                       with --abandoned: post the ticket comments, as their text
                                   stands then; without it, an abandon that would post one
                                   refuses, changes nothing and prints each ticket with
                                   its text and the command that posts them
       --dry-run                   list every tracker write the close would make (each
                                   comment's text, each close, each ticket left alone and
                                   why) and change nothing
       on a work already closed: clears this machine's copy and
                                   nothing else — no record, ticket or remote is touched
  rig reopen [<id>] [--setup]     undo a close or an abandon made by mistake: the record back
                                  to open, with the close kept in its history, the worktrees
                                  put back as rig restore would, and each ticket told; refused
                                  for a work that landed: every PR merged, and the close
                                  neither forced nor abandoned
  rig tidy [--dry-run]            clear every closed work whose folder is still on this
                                  machine; one with work that exists only here is skipped
                                  and named; --dry-run changes nothing
  rig backfill [--work <id>] [--force]
                                  store each merged PR's terminal facts (number, url,
                                  openedAt, firstCommitAt, firstReviewAt, approvedAt,
                                  mergedAt) in work.json, so list/dash never re-ask GitHub
                                  for them; --force refreshes what is already stored
  rig doctor                      environment + consistency checks, over every data root
  rig update                      fast-forward the tool checkout and the data root,
                                  run pending record migrations, then the doctor checks
  rig prompt [name]               print an agent prompt
  rig help [<command>] [--all]    the commands a first work needs; --all, every command;
                                  a command, its own lines`

// Flags any command may be given, said once in the prose under the usage rather than on each
// line. A command that acts on no work still reads its data root from the one `--work` names.
const COMMON_FLAGS = ['data', 'work', 'help']

// Flags rig passes to itself and a person never types: `rig update`'s one hop into the code
// that just arrived.
const INTERNAL_FLAGS = { update: ['restarted'] }

// What bare `rig help` prints: the commands a first work runs, from setting up to closing.
// Everything else waits for `rig help --all` until a work needs it.
const CORE_COMMANDS = new Set(['init', 'new', 'attach', 'status', 'next', 'pr', 'save', 'close', 'doctor', 'prompt', 'help'])

function usageOf (name) {
  const lines = []
  let mine = false
  for (const line of USAGE.split('\n')) {
    const starts = /^ {2}rig (\S+)/.exec(line)
    if (starts) mine = starts[1] === name
    if (mine) lines.push(line)
  }
  return lines.join('\n')
}

// `--flag` in a command's usage, and `-m` read as the long name it stands for.
const flagsOf = name => new Set([
  ...COMMON_FLAGS,
  ...INTERNAL_FLAGS[name] ?? [],
  ...[...usageOf(name).matchAll(/(?<![\w-])(?:--([a-z][a-z-]*)|-([a-z])\b)/g)].map(([, long, short]) => long ?? SHORT_FLAGS[short]),
])

cmds.help = ({ flags, positional }) => {
  const [name] = positional
  if (name) {
    say(usageOf(name) || die(`no command "${name}" — \`rig help --all\` lists them`))
    return
  }
  if (!flags.all) {
    say(`${C.bold('rig')} — cross-repo work harness

${[...CORE_COMMANDS].map(usageOf).join('\n')}

\`rig help --all\` prints every command. Every command takes --help (or -h), which
prints its own lines and runs nothing.`)
    return
  }
  say(`${C.bold('rig')} — cross-repo work harness

${USAGE}

Every command takes --help (or -h), which prints its own lines above and runs
nothing. A flag its lines do not name is refused, before anything runs.

Commands that act on "the current work" find it by walking up from the cwd,
or take --work <id>. Every command that changes a work ends by committing the
whole data root, and pushing it when it has an upstream.

Which data root a command reads, first hit wins: --data <name>, RIG_DATA_ROOT,
the work folder the command runs in, the repos named by --repos, the data root
checkout it runs in, the repo checkout it runs in, then the current one (rig use).

rig record format ${MAJOR} — \`rig doctor\` names the release this checkout stands on and
how far it is behind its remote, \`rig update\` brings it forward.`)
}

// A work on rig itself runs the work's own copy — a linked worktree, with no machine file beside
// it. Every default it would fall back to is some other installation's, so a command there would
// work in data roots nobody chose, and `rig prompt setup` would write a second machine file into
// the worktree. So it says what it needs instead (decision 158). Asked only when the machine file
// is missing, so the git calls that tell a linked worktree cost an installation nothing.
function linkedCopyNeeds () {
  const localFile = registry(toolRoot(), env()).localFile
  if (exists(localFile) || !toolState().linked) return null
  if (env()[LOCAL_CONFIG_ENV]) return `${LOCAL_CONFIG_ENV} names ${localFile}, which does not exist — point it at the installed rig's rig.local.json`
  return `this is a work's copy of rig, in a linked worktree, and it has no machine config of its own (no ${localFile}) — set RIG_LOCAL_CONFIG to the installed rig's rig.local.json`
}
// The commands that run without one: the two that only print, `init`, which is how an
// installation gets one, `doctor`, which reports it, and the detached refresh, which has nobody
// to tell.
const MACHINELESS = new Set(['help', 'prompt', 'init', 'doctor', REFRESH_COMMAND])

// ----------------------------------------------------------------- one run

// What one invocation does, from the argv it was handed to the exit code it earns. Split from
// `run` below so that building the invocation and running a command inside it stay two
// things: everything here already has `current` to read, and nothing here decides what
// `current` is.
//
// A `RigError` is rig's own refusal and is printed; anything else is a bug and propagates,
// which is what stops the data root being committed — `pendingCommit` is never reached — and
// leaves it exactly as the failed command found it.
function invoke (argv) {
  const [first, ...rest] = argv
  const cmdName = !first || first === '--help' || first === '-h' ? 'help' : first
  const cmd = cmds[cmdName]
  // Returned rather than exited on: an in-process run has no process to exit, and a command
  // nobody recognised has nothing after it to run either way.
  if (!cmd) {
    err(`unknown command "${cmdName}" — try \`rig help --all\`\n`)
    return 1
  }
  current.command = cmdName
  // What the data root was before the command ran, for the commit at the end of it.
  let prepared = null
  try {
    const args = parseArgs(rest)   // before the network: a typo is not worth a fetch
    // Asking how a command is used never runs it, and neither does a flag its usage does not
    // name.
    const usage = usageOf(cmdName)
    // `rig --help` and `rig help --help` are both `rig help`, not its usage line.
    if (args.flags.help && cmdName !== 'help') {
      say(usage)
      return 0
    }
    const takes = flagsOf(cmdName)
    const unknown = Object.keys(args.flags).filter(k => !takes.has(k))
    if (unknown.length) die(`rig ${cmdName} takes no ${unknown.map(k => `--${k}`).join(', ')}${usage ? `\n${usage}` : ''}`)
    // Before the first `where()`: the data root a command names decides every path it reads.
    if (args.flags.data === true) die('--data wants a data root name — `rig use` lists them')
    if (typeof args.flags.data === 'string') current.requestedData = args.flags.data
    // The work a command names is in the root that holds it, whatever folder it runs in.
    const named = ['restore', 'reopen'].includes(cmdName) ? args.positional[0] || args.flags.work : args.flags.work
    if (typeof named === 'string') current.requestedWork = named
    // `rig new --repos a,b` is the one command that names repos before there is a work folder
    // to anchor it, and it is the command whose choice of root matters most — it is the one
    // that writes the record.
    if (typeof args.flags.repos === 'string') {
      current.requestedRepos = args.flags.repos.split(',').map(s => s.trim()).filter(Boolean)
    }
    if (!MACHINELESS.has(cmdName)) {
      const needs = linkedCopyNeeds()
      if (needs) die(needs)
    }
    current.args = args
    if (mutates(cmdName, args.flags, args.positional)) prepared = prepareDataRoot()
    cmd(args)
  } catch (e) {
    if (!(e instanceof RigError)) throw e   // a bug: leave the data root as it is
    err(`${C.red('✗')} ${e.message}\n`)
    current.exitCode = 1
  } finally {
    persistFakeTrackers()
  }
  if (current.pendingCommit) commitDataRoot(current.pendingCommit, where(), prepared)
  freshnessEpilogue(cmdName)
  return current.exitCode
}

// Reading fd 0 blocks until whoever holds the other end closes it, so the CLI reads it when a
// command asks for it and never when nothing is piping in.
function readProcessStdin () {
  if (process.stdin.isTTY) return ''
  try { return fs.readFileSync(0, 'utf8').trim() } catch { return '' }
}

// The invocation `run` works in, with the CLI's answer for everything a caller left out —
// except the cwd, whose answer is left unasked until a command needs it (see `cwd` above).
// A function declaration and not an arrow, because the process's own invocation is built at
// the top of this file and needs it hoisted.
function invocationOf ({
  toolRoot = MODULE_ROOT,
  cwd,
  env = process.env,
  stdin = readProcessStdin,
  out = s => process.stdout.write(s),
  err = s => process.stderr.write(s),
  chdir = () => {},
  // What the data root's lock asks of the machine: the time, a sleep, whether a pid runs.
  machine = REAL_MACHINE,
} = {}) {
  return {
    toolRoot,
    cwd,
    env,
    stdin,
    out,
    err,
    chdir,
    machine,
    github: adapterResolver('RIG_FAKE_GITHUB', githubViaGh, githubInMemory),
    jira: adapterResolver('RIG_FAKE_TWG', twgViaCli, twgInMemory),
    jiraRest: adapterResolver('RIG_FAKE_JIRA_REST', jiraRestViaNode, jiraRestFake),
    linear: adapterResolver('RIG_FAKE_LINEAR', linearViaNode, linearInMemory),
    providers: null,
    hosts: null,
    location: null,
    requestedData: null,
    requestedWork: null,
    requestedRepos: [],
    args: null,
    pendingCommit: null,
    command: null,
    exitCode: 0,
    // Each repo's visibility on GitHub as this run found it, and the repos it has already said
    // it could not find one for: `rig close` writes to every ticket, and most share a repo.
    visibilities: new Map(),
    linkLeftOut: new Set(),
    // Each data root's Pages site as this run found it: a big stack asks about one site many times.
    pageSites: new Map(),
  }
}

// One invocation of rig. `argv` is the arguments alone — no node, no script path — and the
// second argument is everything of the machine this run may reach: which installation it is a
// run of, where it is standing, what environment its subprocesses get, where stdin comes from
// and where its two streams go. It returns the exit code; only a bug leaves as an exception.
//
// The defaults are the CLI's, which is why `main` is now one line. A caller that passes its
// own gets a run that cannot see the machine it is on — which is what the test suite was
// buying a process for: ~400 times, at a Node start and a module graph each.
//
// `chdir` is the one piece of the process an in-process run must not touch. The CLI's moves
// the process, because Windows will not delete a directory that is its cwd; another caller's
// does nothing, since the process is not the run's and the run's own cwd has already moved.
export function run (argv, io = {}) {
  // Put back rather than cleared, so a run that throws cannot leave a half-finished
  // invocation current for whatever its caller does next.
  const previous = current
  current = invocationOf(io)
  try {
    return invoke(argv)
  } finally {
    current = previous
  }
}

// Importable by tests: `run`, the pure helpers, and `listing` — the one machine-readable
// surface (decision 55), which is neither pure nor cheap, since it reads every record and may
// ask GitHub about every branch. Nothing below the guard runs on import.
export {
  parseArgs, parseFrontmatter, parseTrackerFlag, isProjectKey, isGithubKey, slug, trackerFor, BOOL_FLAGS, RigError, repoOfRemote, webUrlOf,
  anyTrackerConfigured, ticketsLabel,
  activityAt, relativeAge, prTiming, terminalPr, branchFirstCommitAt, baseLabel, baseMoved, sinceFlag,
  spawnDefaults, refreshSpawn, refreshArgv, effectiveIdentity, parseDf, bytesFree, freeSpace, realGitFor, programPath, gitForWindowsSh,
  directionSection, directionBody, directionIsTodo, pullRequestSaid,
  spawnFailure,
  listing,
}

// Node realpaths the main module before evaluating it, so compare realpaths: through a
// symlink or junction (`ln -s bin/rig.mjs ~/.local/bin/rig`) argv[1] is the link.
const isMain = (() => {
  if (!process.argv[1]) return false
  try { return fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url) } catch { return false }
})()

// `process.exitCode` and never `process.exit`: the streams may still be draining, and an exit
// that cuts one is how the last lines of a long `rig list` go missing down a pipe.
//
// A reader that stops early — `rig list | head -1` — closes the pipe under every write after
// it, and a bare stream write reports that as an 'error' event with nobody listening, which
// Node turns into a stack trace and exit 1 once the command has already succeeded. Nobody is
// left to read what rig would have said, so a closed pipe is where the output ends.
if (isMain) {
  for (const stream of [process.stdout, process.stderr]) stream.on('error', e => { if (e.code !== 'EPIPE') throw e })
  process.exitCode = run(process.argv.slice(2), { chdir: dir => process.chdir(dir) })
}
