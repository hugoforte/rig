// `rig close` and `rig close --abandoned` end to end, and what `rig next` offers around them.
//
// The case this file exists for: `main` requires linear history, so every PR lands as a
// squash and GitHub deletes the head branch. The worktree's upstream ref disappears, the
// pre-squash commits are nowhere on the base, and `close` used to read them as unpushed
// work and refuse — on every merged work, forever, with `--force` the only way past. A
// merged PR settles its branch; this is that rule, from the outside.
//
// One installation, shared, and the tests run in order: each subject builds its own works,
// and the ones `next` is asked about are the closed and abandoned works above it.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { strip, readJson } from './harness.mjs'
import { billingInstall } from './billing-install.mjs'

const { tmp, install, dataRoot, workRoot, rig, git, gitMust, github, setGithub, squashMergeAndDeleteBranch, bare, commitWork, cutStage, seedPr, seedIssue, issueNumbered, withVisibility, worktree, record, cleanup } = billingInstall('rig-close-')

after(cleanup)

test('a work with a repo attached, one commit pushed, and a PR open on it', () => {
  assert.equal(rig(['new', 'squashed', '--title', 'Squashed work', '--type', 'feat', '--no-ticket']).code, 0)
  const r = rig(['attach', 'billing', '--work', 'squashed'])
  assert.equal(r.code, 0, r.out)

  const dest = worktree('squashed', 'billing')
  fs.appendFileSync(path.join(dest, 'README.md'), 'the work\n')
  gitMust(dest, 'commit', '-qam', 'the work')
  gitMust(dest, 'push', '-q', '-u', 'origin', 'HEAD')

  const state = github()
  state.repos['acme/billing'].prs = [{
    branch: 'feat/squashed-work', number: 5, state: 'OPEN',
    url: 'https://github.com/acme/billing/pull/5',
    openedAt: '2026-09-17T00:00:00Z', mergedAt: null, commits: ['2026-09-17T09:00:00Z'],
  }]
  setGithub(state)

  assert.match(rig(['list']).out, /PR #5 open/)
})

test('close refuses while the PR is open, as it always has', () => {
  const r = rig(['close', '--work', 'squashed'])
  assert.equal(r.code, 1, r.out)
  assert.match(r.out, /billing: PR #5 still open/)
  assert.ok(fs.existsSync(worktree('squashed', 'billing')), 'nothing torn down')
})

test('the squash merge lands the work under a new sha and deletes the head branch', () => {
  squashMergeAndDeleteBranch('billing', 'feat/squashed-work', 5)
  const state = github()
  Object.assign(state.repos['acme/billing'].prs[0], { state: 'MERGED', mergedAt: '2026-09-18T00:00:00Z' })
  setGithub(state)

  // The worktree is now exactly as #52 describes it: its upstream ref is gone, so the
  // distance falls back to the base, where its commit has never been seen.
  const dest = worktree('squashed', 'billing')
  gitMust(dest, 'fetch', '-q', '--prune', 'origin')
  assert.notEqual(git(dest, 'rev-parse', '--abbrev-ref', '@{u}').status, 0, 'the upstream ref went with the branch')
  const out = rig(['status', '--work', 'squashed']).out
  assert.match(out, /#5 merged/)
  assert.match(out, /commits 1 ahead/,
    'git reads the squashed commit as outstanding — which is what `close` used to refuse on')
})

test('close succeeds on the merged work with no --force, and says nothing was in the way', () => {
  const r = rig(['close', '--work', 'squashed'])
  assert.equal(r.code, 0, r.out)
  assert.doesNotMatch(r.out, /unfinished business/)
  assert.doesNotMatch(r.out, /unpushed commit/, 'the commits are merged, under another sha')
  assert.match(r.out, /removed worktree billing/)
  assert.ok(record('squashed').closedAt, 'closing records the gate and no status')
})

test('and it still recorded the merged PR\'s terminal facts on the way out', () => {
  const stored = record('squashed').repos[0].branches.find(b => b.branch === 'feat/squashed-work').pr
  assert.equal(stored.number, 5)
  assert.equal(stored.mergedAt, '2026-09-18T00:00:00Z')
})

test('a work whose tree is dirty still refuses, merged PR or not', () => {
  assert.equal(rig(['new', 'dirty', '--title', 'Dirty work', '--type', 'feat', '--no-ticket']).code, 0)
  assert.equal(rig(['attach', 'billing', '--work', 'dirty']).code, 0)
  const dest = worktree('dirty', 'billing')
  fs.writeFileSync(path.join(dest, 'NOTES.md'), 'unsaved\n')

  const state = github()
  state.repos['acme/billing'].prs.push({
    branch: 'feat/dirty-work', number: 6, state: 'MERGED',
    url: 'https://github.com/acme/billing/pull/6',
    openedAt: '2026-09-18T00:00:00Z', mergedAt: '2026-09-18T01:00:00Z', commits: ['2026-09-18T00:30:00Z'],
  })
  setGithub(state)

  const r = rig(['close', '--work', 'dirty'])
  assert.equal(r.code, 1, r.out)
  assert.match(r.out, /billing: 1 uncommitted change\(s\)/, 'a merge settles the branch, never the working tree')
  assert.ok(fs.existsSync(path.join(dest, 'NOTES.md')))
})

test('a work with nothing attached closes, and `list` said so before it did', () => {
  assert.equal(rig(['new', 'empty', '--title', 'Empty work', '--type', 'chore', '--no-ticket']).code, 0)
  assert.doesNotMatch(rig(['list']).out, /empty[\s\S]*?nothing outstanding/,
    'a work with no repos is not offered up as finished')
  assert.equal(rig(['close', '--work', 'empty']).code, 0)
})

// ------------------------------------------------- branches of a work that landed

// A repo that does not delete a head branch on merge leaves it on the remote, and every
// worktree ever cut leaves a copy in the mirror (#149). A close on a work that landed takes
// both — but only a copy whose every commit is in what the PR merged.
const mirror = repo => path.join(workRoot, '.mirrors', 'acme', `${repo}.git`)
const hasBranch = (dir, branch) => git(dir, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`).status === 0

// `key` is the work's ticket, for the tests of what the close tells it; every other work declines one.
const landedWork = (id, number, { key } = {}) => {
  assert.equal(rig(['new', id, '--title', `${id} work`, '--type', 'feat', ...(key ? ['--key', key] : ['--no-ticket'])]).code, 0)
  assert.equal(rig(['attach', 'billing', '--work', id]).code, 0)
  const dest = worktree(id, 'billing')
  commitWork(dest, `${id}: the work`)
  gitMust(dest, 'push', '-q', '-u', 'origin', 'HEAD')
  seedPr({
    branch: `feat/${id}-work`, number, state: 'MERGED', head: gitMust(dest, 'rev-parse', 'HEAD'),
    url: `https://github.com/acme/billing/pull/${number}`, mergedAt: '2026-09-20T00:00:00Z',
  })
  return dest
}

test('closing a work that landed deletes its branch from the mirror and the remote', () => {
  landedWork('tidy', 40)
  const r = rig(['close', '--work', 'tidy'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /deleted branch feat\/tidy-work from billing \(mirror and remote\)/)
  assert.equal(hasBranch(bare('billing'), 'feat/tidy-work'), false, 'gone from the remote')
  assert.equal(hasBranch(mirror('billing'), 'feat/tidy-work'), false, 'gone from the mirror')
})

test('a branch pushed to after its PR merged is kept, and the close says why', () => {
  const dest = landedWork('pushed-after', 41)
  commitWork(dest, 'pushed-after: after the merge')
  gitMust(dest, 'push', '-q')

  const r = rig(['close', '--work', 'pushed-after'])
  assert.equal(r.code, 0, r.out)
  assert.match(strip(r.out), /remote copy of feat\/pushed-after-work kept — it has moved since the PR merged/)
  assert.equal(hasBranch(bare('billing'), 'feat/pushed-after-work'), true, 'the later commit is still somewhere')
  assert.equal(hasBranch(mirror('billing'), 'feat/pushed-after-work'), true)
})

// What "Update branch" on GitHub does: a merge of main into the PR's branch, made on the
// remote, so the mirror never sees it. GitHub keeps the PR's head under `refs/pull/<n>/head`.
const updatedOnGithub = (branch, number) => {
  const tip = gitMust(bare('billing'), 'rev-parse', branch)
  const merge = gitMust(bare('billing'), 'commit-tree', `${tip}^{tree}`, '-p', tip, '-p', 'main', '-m', 'Merge main')
  gitMust(bare('billing'), 'update-ref', `refs/heads/${branch}`, merge)
  gitMust(bare('billing'), 'update-ref', `refs/pull/${number}/head`, merge)
  return merge
}

test('a branch updated on GitHub before it merged is still deleted: the close fetches the PR\'s head (#181)', () => {
  landedWork('updated', 46)
  const head = updatedOnGithub('feat/updated-work', 46)
  const state = github()
  state.repos['acme/billing'].prs.find(pr => pr.number === 46).head = head
  setGithub(state)
  assert.notEqual(git(mirror('billing'), 'cat-file', '-e', `${head}^{commit}`).status, 0, 'the mirror never saw the merge')

  const r = rig(['close', '--work', 'updated'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /deleted branch feat\/updated-work from billing \(mirror and remote\)/)
  assert.equal(hasBranch(mirror('billing'), 'feat/updated-work'), false)
})

test('a PR head that cannot be fetched keeps the copy, and the close gives the fetch\'s reason (#181)', () => {
  landedWork('unfetchable', 47)
  const state = github()
  state.repos['acme/billing'].prs.find(pr => pr.number === 47).head = 'f'.repeat(40)
  setGithub(state)

  const r = rig(['close', '--work', 'unfetchable'])
  assert.equal(r.code, 0, r.out)
  assert.match(strip(r.out), /mirror copy of feat\/unfetchable-work kept — could not fetch PR #47's head: .*refs\/pull\/47\/head/)
  assert.doesNotMatch(strip(r.out), /commits the merged PR did not/)
  assert.equal(hasBranch(mirror('billing'), 'feat/unfetchable-work'), true)
})

test('a stage that landed goes with the work branch', () => {
  assert.equal(rig(['new', 'sliced', '--title', 'sliced work', '--type', 'feat', '--no-ticket']).code, 0)
  assert.equal(rig(['attach', 'billing', '--work', 'sliced']).code, 0)
  assert.equal(rig(['stage', 'feat/sliced-one', '--delivers', 'the schema', '--work', 'sliced']).code, 0)
  const dest = worktree('sliced', 'billing')
  cutStage({ work: 'sliced', repo: 'billing', branch: 'feat/sliced-one', from: 'feat/sliced-work', back: 'feat/sliced-work', message: 'the schema' })
  gitMust(dest, 'push', '-q', 'origin', 'feat/sliced-one')
  gitMust(dest, 'merge', '-q', '--ff-only', 'feat/sliced-one')
  gitMust(dest, 'push', '-q', '-u', 'origin', 'HEAD')
  const merged = (branch, number) => seedPr({
    branch, number, state: 'MERGED', head: gitMust(dest, 'rev-parse', branch),
    url: `https://github.com/acme/billing/pull/${number}`, mergedAt: '2026-09-20T00:00:00Z',
  })
  merged('feat/sliced-one', 43)
  merged('feat/sliced-work', 44)

  const r = rig(['close', '--work', 'sliced'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /deleted branch feat\/sliced-one from billing \(mirror and remote\)/)
  assert.equal(hasBranch(bare('billing'), 'feat/sliced-one'), false)
})

test('the close records a landed stage\'s pull request beside the work branch\'s', () => {
  // So `rig list --json` and `rig dash` can link each slice without a `rig backfill` first.
  const stage = record('sliced').repos[0].branches.find(b => b.branch === 'feat/sliced-one')
  assert.equal(stage.pr?.number, 43, JSON.stringify(record('sliced').repos[0].branches))
  assert.equal(stage.pr.url, 'https://github.com/acme/billing/pull/43')
})

// What GitHub does to a stack merged one pull request at a time (hugoforte/rig#257): the stage
// below merges into the work branch with a merge commit, and the one above is retargeted there
// and has its own commits re-made on that merge — same patches, new shas — before it merges in
// turn. The mirror still holds the branch as it was pushed.
const mergeOnGithub = (into, from) => {
  const merge = gitMust(bare('billing'), 'commit-tree', `${from}^{tree}`, '-p', into, '-p', from, '-m', `Merge ${from}`)
  gitMust(bare('billing'), 'update-ref', `refs/heads/${into}`, merge)
}
const rewriteOnGithub = (branch, onto, number) => {
  let tip = gitMust(bare('billing'), 'rev-parse', onto)
  for (const sha of gitMust(bare('billing'), 'rev-list', '--reverse', `${onto}..${branch}`).split('\n')) {
    const message = gitMust(bare('billing'), 'log', '-1', '--format=%B', sha)
    tip = gitMust(bare('billing'), 'commit-tree', `${sha}^{tree}`, '-p', tip, '-m', message)
  }
  gitMust(bare('billing'), 'update-ref', `refs/heads/${branch}`, tip)
  gitMust(bare('billing'), 'update-ref', `refs/pull/${number}/head`, tip)
  return tip
}

// Two stages, pushed, then merged the way GitHub merges a stack bottom-up. `extra` is a commit
// made on the second stage's copy here after it was pushed, which its pull request never saw.
const stackMergedBottomUp = (id, first, { extra = null } = {}) => {
  const work = `feat/${id}-work`
  const [one, two] = [`feat/${id}-one`, `feat/${id}-two`]
  assert.equal(rig(['new', id, '--title', `${id} work`, '--type', 'feat', '--no-ticket']).code, 0)
  assert.equal(rig(['attach', 'billing', '--work', id]).code, 0)
  for (const stage of [one, two]) assert.equal(rig(['stage', stage, '--delivers', stage, '--work', id]).code, 0)
  const dest = worktree(id, 'billing')
  gitMust(dest, 'push', '-q', '-u', 'origin', 'HEAD')
  cutStage({ work: id, repo: 'billing', branch: one, from: work, back: work, message: `${id}: the schema` })
  cutStage({ work: id, repo: 'billing', branch: two, from: one, back: work, message: `${id}: the endpoints` })
  gitMust(dest, 'push', '-q', 'origin', one, two)
  if (extra) {
    gitMust(dest, 'checkout', '-q', two)
    commitWork(dest, extra)
    gitMust(dest, 'checkout', '-q', work)
  }

  const oneHead = gitMust(bare('billing'), 'rev-parse', one)
  mergeOnGithub(work, one)
  const twoHead = rewriteOnGithub(two, work, first + 1)
  mergeOnGithub(work, two)
  const pr = (branch, number, head) => seedPr({
    branch, number, state: 'MERGED', head,
    url: `https://github.com/acme/billing/pull/${number}`, mergedAt: '2026-09-30T00:00:00Z',
  })
  pr(one, first, oneHead)
  pr(two, first + 1, twoHead)
  const workHead = gitMust(bare('billing'), 'rev-parse', work)
  gitMust(bare('billing'), 'update-ref', `refs/pull/${first + 2}/head`, workHead)
  pr(work, first + 2, workHead)
  assert.notEqual(git(mirror('billing'), 'merge-base', '--is-ancestor', `refs/heads/${two}`, twoHead).status, 0,
    'the copy here is not behind the head GitHub made')
  return two
}

test('a stage GitHub rewrote while merging the stack is deleted from the mirror and the remote (#257)', () => {
  const two = stackMergedBottomUp('rewritten', 60)
  const r = rig(['close', '--work', 'rewritten'])
  assert.equal(r.code, 0, r.out)
  assert.doesNotMatch(strip(r.out), /copy of \S+ kept/)
  assert.match(r.out, /deleted branch feat\/rewritten-two from billing \(mirror and remote\)/)
  assert.equal(hasBranch(mirror('billing'), two), false)
})

test('a rewritten stage whose copy holds a commit the PR never carried is kept, and the close names the commit (#257)', () => {
  const two = stackMergedBottomUp('rewritten-extra', 63, { extra: 'rewritten-extra: an afterthought' })
  const r = rig(['close', '--work', 'rewritten-extra'])
  assert.equal(r.code, 0, r.out)
  const sha = gitMust(mirror('billing'), 'rev-parse', '--short', `refs/heads/${two}`)
  assert.match(strip(r.out), new RegExp(`mirror copy of feat/rewritten-extra-two kept — ${sha} "rewritten-extra: an afterthought" is not in what PR #64 merged`))
  assert.equal(hasBranch(mirror('billing'), two), true)
})

test('an abandoned work keeps its branches, merged PR or not', () => {
  landedWork('left-standing', 42)
  const r = rig(['close', '--work', 'left-standing', '--abandoned'])
  assert.equal(r.code, 0, r.out)
  assert.doesNotMatch(r.out, /deleted branch/)
  assert.equal(hasBranch(bare('billing'), 'feat/left-standing-work'), true)
})

// A close ends the conversation rather than starting another: an agent reads a line of its output
// as something to offer, so the optional gates are not named there. `rig next` offers them while
// the work is open, and each can still be recorded after the close.
test('a landed work whose lessons were never reviewed closes without naming the review', () => {
  landedWork('unlearned', 45)
  const r = rig(['close', '--work', 'unlearned'])
  assert.equal(r.code, 0, r.out)
  assert.doesNotMatch(r.out, /lesson|rig-learn|--learned/i)
})

// ------------------------------------------------- the outcome

// What changed for someone, and why that is good: a statement made once the work has landed,
// which nothing can derive later. Recordable after the close, like the lesson review.

test('a landed work with no outcome closes without asking for one', () => {
  landedWork('untold', 46)
  const r = rig(['close', '--work', 'untold'])
  assert.equal(r.code, 0, r.out)
  assert.doesNotMatch(r.out, /outcome/i)
})

test('the outcome is recorded after the close, with its date', () => {
  const r = rig(['save', '--work', 'untold', '--outcome', 'Refunds charge once, however often the client retries.'])
  assert.equal(r.code, 0, r.out)
  const { outcome } = record('untold')
  assert.equal(outcome.text, 'Refunds charge once, however often the client retries.')
  assert.ok(!Number.isNaN(Date.parse(outcome.at)), 'a statement made on a date')
})

test('recording it again replaces it, and dates it again', () => {
  const first = record('untold').outcome.at
  assert.equal(rig(['save', '--work', 'untold', '--outcome', '  A retried refund charges once.  ']).code, 0)
  const { outcome } = record('untold')
  assert.equal(outcome.text, 'A retried refund charges once.', 'the statement, without the padding around it')
  assert.ok(Date.parse(outcome.at) > Date.parse(first), 'dated when it was said, not when the first one was')
})

test('list --json carries the outcome, and null for a work with none', () => {
  const { works } = JSON.parse(rig(['list', '--json', '--quick']).stdout)
  assert.equal(works.find(w => w.id === 'untold').outcome.text, 'A retried refund charges once.')
  assert.equal(works.find(w => w.id === 'tidy').outcome, null)
})

test('status says the outcome', () => {
  assert.match(strip(rig(['status', '--work', 'untold']).out), /^outcome A retried refund charges once\. \(\d{4}-\d{2}-\d{2}\)$/m)
})

test('a work whose outcome was recorded closes without naming it', () => {
  landedWork('told', 47)
  assert.equal(rig(['save', '--work', 'told', '--outcome', 'Invoices carry the tax line.']).code, 0)
  const r = rig(['close', '--work', 'told'])
  assert.equal(r.code, 0, r.out)
  assert.doesNotMatch(r.out, /no outcome recorded/)
})

test('--outcome needs the outcome, on one line', () => {
  let r = rig(['save', '--work', 'told', '--outcome'])
  assert.equal(r.code, 1, r.out)
  assert.match(r.out, /--outcome needs the outcome/)
  r = rig(['save', '--work', 'told', '--outcome', 'One line.\nAnd another.'])
  assert.equal(r.code, 1, r.out)
  assert.match(r.out, /--outcome takes one line/)
  // The offers print `--outcome "…"`, and an agent runs an offered command as written.
  for (const empty of ['   ', '--outcome=', '…', '...']) {
    r = rig(['save', '--work', 'told', ...(empty.startsWith('--') ? [empty] : ['--outcome', empty])])
    assert.equal(r.code, 1, `${JSON.stringify(empty)}: ${r.out}`)
    assert.match(r.out, /--outcome needs the outcome/)
  }
  assert.equal(record('told').outcome.text, 'Invoices carry the tax line.', 'a refused outcome leaves the record alone')
})

// ------------------------------------------------- the user docs

test('the user-docs edit is recorded after the close, with its date, and listed', () => {
  const r = rig(['save', '--work', 'told', '-m', 'user docs updated', '--documented'])
  assert.equal(r.code, 0, r.out)
  assert.ok(!Number.isNaN(Date.parse(record('told').documentedAt)), 'a gate, with its date')
  const { works } = JSON.parse(rig(['list', '--json', '--quick']).stdout)
  assert.equal(works.find(w => w.id === 'told').documentedAt, record('told').documentedAt)
  assert.equal(works.find(w => w.id === 'tidy').documentedAt, null, 'null, not missing, for a work without it')
})

test('status names the QA evidence beside the context doc', () => {
  fs.writeFileSync(path.join(dataRoot, 'work', 'told', 'qa.md'), '# QA\n')
  assert.match(strip(rig(['status', '--work', 'told']).out), /^qa .*qa\.md/m)
})

// The offer read end to end: the docs target comes out of the repo's catalogue entry, and `rig
// next` offers the edit while the work is open; the close does not, as with the lesson review.
const billingEntry = path.join(dataRoot, 'catalog', 'acme', 'billing.md')

test('a landed work is offered the docs edit from its catalogue entry, and its close does not name it', () => {
  const entry = fs.readFileSync(billingEntry, 'utf8')
  try {
    fs.writeFileSync(billingEntry, entry.replace(/^docs: \[\]$/m, 'docs:\n  - Help centre: https://acme.example/help/billing'))
    landedWork('docsy', 48)
    assert.match(strip(rig(['next', '--work', 'docsy']).out), /the rig-docs skill drafts the edit \(billing: `https:\/\/acme\.example\/help\/billing`\)/)
    const r = rig(['close', '--work', 'docsy'])
    assert.equal(r.code, 0, r.out)
    assert.doesNotMatch(r.out, /user docs|rig-docs|--documented/i)
  } finally {
    fs.writeFileSync(billingEntry, entry)
  }
})

test('a work whose repos name no docs target closes without mentioning them', () => {
  landedWork('undocumented', 49)
  assert.doesNotMatch(rig(['close', '--work', 'undocumented']).out, /user docs/)
})

// `close` asks the stack whether a slice is still up for review and `list` does not, because
// a git pass and a GitHub call per stage per work is not what a listing is (decision 77). So
// `list` has to stop at what it measured: the two works below differ only in whether a stage
// was declared, and nothing here cuts a branch or opens a pull request — the hedge is read off
// the record, which is what makes it free.
const closeVerdictFor = (out, id) => strip(out).split(/\n(?=\S)/).find(b => b.startsWith(`${id} `))

test('`list` hedges its close verdict on a work that has stages, and not on one that has none', () => {
  for (const id of ['plain', 'stacked']) {
    assert.equal(rig(['new', id, '--title', `${id} work`, '--type', 'feat', '--no-ticket']).code, 0)
    assert.equal(rig(['attach', 'billing', '--work', id]).code, 0)
  }
  assert.equal(rig(['stage', 'feat/stacked-one', '--delivers', 'the schema', '--work', 'stacked']).code, 0)

  const out = rig(['list']).out
  assert.match(closeVerdictFor(out, 'stacked'),
    /nothing outstanding, but nothing merged either — `rig close` would not refuse \(stages not checked\)/)
  assert.doesNotMatch(closeVerdictFor(out, 'plain'), /stages not checked/,
    'a work with no stages reads exactly as it always did')
})

test('and it hedges the merged verdict the same way, which is the one that reads as a recommendation', () => {
  const state = github()
  for (const [i, id] of ['plain', 'stacked'].entries()) {
    state.repos['acme/billing'].prs.push({
      branch: `feat/${id}-work`, number: 30 + i, state: 'MERGED',
      url: `https://github.com/acme/billing/pull/${30 + i}`,
      openedAt: '2026-09-19T00:00:00Z', mergedAt: '2026-09-19T01:00:00Z', commits: [],
    })
  }
  setGithub(state)

  const out = rig(['list']).out
  assert.match(closeVerdictFor(out, 'stacked'),
    /all PRs merged, nothing uncommitted — safe to `rig close` \(stages not checked\)/)
  assert.match(closeVerdictFor(out, 'plain'),
    /all PRs merged, nothing uncommitted — safe to `rig close`\n/)
})

// ------------------------------------------------- a ticket two works carry

// A follow-up fix that lands while the main work for the same ticket is still open must not close
// the ticket under it (hugoforte/rig#393): the ticket closes when the last work carrying it does.
// The main work holds the key with its owner and repo in another case, which GitHub reads as the
// same issue.

test('a landed work comments on a ticket another open work carries, leaves it open, and names that work (#393)', () => {
  seedIssue(90, 'Shared ticket')
  assert.equal(rig(['new', 'shared-main', '--title', 'Shared main', '--type', 'feat', '--key', 'Acme/Billing#90']).code, 0)
  landedWork('shared-fix', 170, { key: 'acme/billing#90' })

  const r = rig(['close', '--work', 'shared-fix'])
  assert.equal(r.code, 0, r.out)
  assert.ok(r.out.includes('left acme/billing#90 open: shared-main still carries it'), r.out)
  assert.doesNotMatch(r.out, /closed acme\/billing#90/)
  assert.equal(issueNumbered(90).state, 'OPEN')
  assert.equal(issueNumbered(90).comments.length, 1)
  assert.match(issueNumbered(90).comments[0], /^Closed by `rig close`\. The issue stays open, because shared-main still carries it\.\n\n- billing: https:\/\/github\.com\/acme\/billing\/pull\/170\n/)
})

test('once every other work carrying it is closed or abandoned, the last to land closes the ticket as before (#393)', () => {
  // One carrier closed with nothing attached, which leaves the ticket open, and one abandoned:
  // both still list the ticket, and neither carries it now.
  seedIssue(91, 'Ticket outlived')
  for (const id of ['outlived-closed', 'outlived-abandoned']) {
    assert.equal(rig(['new', id, '--title', id, '--type', 'feat', '--key', 'acme/billing#91']).code, 0)
  }
  assert.equal(rig(['close', '--work', 'outlived-closed']).code, 0)
  // No other open work carries it by then, so the abandon's comment is posted, on --yes (#395).
  assert.equal(rig(['close', '--abandoned', '--yes', '--work', 'outlived-abandoned']).code, 0)
  assert.equal(issueNumbered(91).state, 'OPEN', 'neither close could close it')
  landedWork('outlived-last', 171, { key: 'acme/billing#91' })

  const r = rig(['close', '--work', 'outlived-last'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /closed acme\/billing#91/)
  assert.doesNotMatch(r.out, /still carries it/)
  assert.equal(issueNumbered(91).state, 'CLOSED')
  assert.match(issueNumbered(91).comments.at(-1), /^Closed by `rig close`\.\n\n- billing: https:\/\/github\.com\/acme\/billing\/pull\/171\n/)
})

test('a record that says it was abandoned carries nothing, even with no closedAt beside it (#393)', () => {
  // Only reachable by editing a record by hand, as doctor's contradiction is.
  seedIssue(92, 'Abandoned alone')
  assert.equal(rig(['new', 'abandoned-alone', '--title', 'Abandoned alone', '--type', 'feat', '--key', 'acme/billing#92']).code, 0)
  assert.equal(rig(['close', '--abandoned', '--yes', '--work', 'abandoned-alone']).code, 0)
  const f = path.join(dataRoot, 'work', 'abandoned-alone', 'work.json')
  const w = readJson(f)
  delete w.closedAt
  fs.writeFileSync(f, JSON.stringify(w, null, 2))
  landedWork('after-abandoned', 172, { key: 'acme/billing#92' })

  const r = rig(['close', '--work', 'after-abandoned'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /closed acme\/billing#92/)
  assert.equal(issueNumbered(92).state, 'CLOSED')
})

test('two works that carry it are both named, in order, and the verb agrees (#393)', () => {
  seedIssue(93, 'Carried twice')
  for (const id of ['pair-b', 'pair-a']) {
    assert.equal(rig(['new', id, '--title', id, '--type', 'feat', '--key', 'acme/billing#93']).code, 0)
  }
  landedWork('pair-fix', 173, { key: 'acme/billing#93' })

  const r = rig(['close', '--work', 'pair-fix'])
  assert.equal(r.code, 0, r.out)
  assert.ok(r.out.includes('left acme/billing#93 open: pair-a, pair-b still carry it'), r.out)
  assert.equal(issueNumbered(93).state, 'OPEN')
  assert.match(issueNumbered(93).comments[0], /^Closed by `rig close`\. The issue stays open, because pair-a, pair-b still carry it\.\n/)
})

test('a work ticket another open work carries as a stage\'s ticket is left open, naming that work (#393)', () => {
  seedIssue(94, 'Carried by a stage')
  assert.equal(rig(['new', 'stage-carrier', '--title', 'Stage carrier', '--type', 'feat', '--no-ticket']).code, 0)
  assert.equal(rig(['stage', 'feat/stage-carrier-one', '--delivers', 'the rest', '--key', 'acme/billing#94', '--work', 'stage-carrier']).code, 0)
  landedWork('carried-by-stage', 174, { key: 'acme/billing#94' })

  const r = rig(['close', '--work', 'carried-by-stage'])
  assert.equal(r.code, 0, r.out)
  assert.ok(r.out.includes('left acme/billing#94 open: stage-carrier still carries it'), r.out)
  assert.equal(issueNumbered(94).state, 'OPEN')
})

test('a stage withdrawn from another open work carries its ticket no longer, so the ticket closes (#393)', () => {
  seedIssue(95, 'Withdrawn carrier')
  assert.equal(rig(['new', 'withdrawn-carrier', '--title', 'Withdrawn carrier', '--type', 'feat', '--no-ticket']).code, 0)
  assert.equal(rig(['stage', 'feat/withdrawn-carrier-one', '--delivers', 'the part', '--key', 'acme/billing#95', '--work', 'withdrawn-carrier']).code, 0)
  assert.equal(rig(['stage', 'feat/withdrawn-carrier-one', '--dropped', 'not needed', '--work', 'withdrawn-carrier']).code, 0)
  landedWork('past-withdrawn', 175, { key: 'acme/billing#95' })

  const r = rig(['close', '--work', 'past-withdrawn'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /closed acme\/billing#95/)
  assert.equal(issueNumbered(95).state, 'CLOSED')
})

test('a record that will not read keeps the ticket open, and the close says which and why, once (#393)', () => {
  seedIssue(96, 'Beside an unreadable record')
  assert.equal(rig(['new', 'mangled', '--title', 'Mangled', '--type', 'feat', '--no-ticket']).code, 0)
  landedWork('beside-unreadable', 176, { key: 'acme/billing#96' })
  const f = path.join(dataRoot, 'work', 'mangled', 'work.json')
  const was = fs.readFileSync(f, 'utf8')
  fs.writeFileSync(f, '{ not json')
  let r
  try { r = rig(['close', '--work', 'beside-unreadable']) } finally { fs.writeFileSync(f, was) }

  assert.equal(r.code, 0, r.out)
  const out = strip(r.out)
  assert.match(out, /1 work record could not be read, so whether it carries this work's tickets is unknown, and its GitHub tickets stay open and none is moved: mangled \(/)
  assert.equal(out.match(/could not be read/g).length, 1, out)
  assert.ok(out.includes('left acme/billing#96 open: could not tell whether mangled carries it'), out)
  assert.equal(issueNumbered(96).state, 'OPEN')
  assert.match(issueNumbered(96).comments[0], /^Closed by `rig close`\. The issue stays open, because rig could not tell whether another open work still carries it\.\n/)
  assert.doesNotMatch(issueNumbered(96).comments[0], /mangled/)
})

test('a public repo\'s ticket is told another work carries it, without naming the work (#393)', () => {
  seedIssue(97, 'Public and shared')
  assert.equal(rig(['new', 'public-carrier', '--title', 'Public carrier', '--type', 'feat', '--key', 'acme/billing#97']).code, 0)
  landedWork('public-fix', 177, { key: 'acme/billing#97' })

  const r = withVisibility('acme/billing', 'public', () => rig(['close', '--work', 'public-fix']))
  assert.equal(r.code, 0, r.out)
  assert.ok(r.out.includes('left acme/billing#97 open: public-carrier still carries it'), 'the operator is told which')
  assert.equal(issueNumbered(97).state, 'OPEN')
  const [comment] = issueNumbered(97).comments
  assert.match(comment, /^Closed by `rig close`\. The issue stays open, because another open work still carries it\.\n/)
  assert.doesNotMatch(comment, /public-carrier|Context doc/)
})

// ------------------------------------------------- what an abandon tells its tickets

// A comment is something other people read, posted as the user (hugoforte/rig#395). An abandon
// whose ticket another open work still carries says nothing on it, since to everyone watching it
// would read as the work on that ticket having stopped. Any other comment an abandon would post is
// shown first, with its exact text, and posted only on `--yes`. `--dry-run` lists every tracker
// write a close would make, and makes none.

// The data root's commit count and its uncommitted changes, which a close that changed nothing
// leaves as they were: the same count, and none.
const dataCommits = () => gitMust(dataRoot, 'rev-list', '--count', 'HEAD')
const dataChanges = () => gitMust(dataRoot, 'status', '--porcelain')
// A comment's text as the preview prints it, each line indented under its ticket.
const indented = body => body.split('\n').map(l => (l ? `    ${l}` : '')).join('\n')
const ABANDONED = 'Abandoned — `rig close --abandoned` ran. The work was stopped without finishing; the issue stays open.'

test('abandoning a work whose ticket another open work carries posts no comment, says why, and needs no --yes (#395)', () => {
  seedIssue(101, 'Carried on')
  assert.equal(rig(['new', 'carry-on', '--title', 'Carry on', '--type', 'feat', '--key', 'acme/billing#101']).code, 0)
  assert.equal(rig(['new', 'carry-stop', '--title', 'Carry stop', '--type', 'feat', '--key', 'Acme/Billing#101']).code, 0)

  const r = rig(['close', '--abandoned', '--work', 'carry-stop'])
  assert.equal(r.code, 0, r.out)
  assert.ok(r.out.includes('not commenting on Acme/Billing#101: carry-on still carries it'), r.out)
  assert.equal(issueNumbered(101).comments.length, 0)
  assert.ok(record('carry-stop').abandonedAt, 'the abandon went ahead')
})

test('reopening it leaves that ticket alone too, while the other work still carries it (#395)', () => {
  const r = rig(['reopen', 'carry-stop'])
  assert.equal(r.code, 0, r.out)
  assert.ok(r.out.includes('not commenting on Acme/Billing#101: carry-on still carries it'), r.out)
  assert.equal(issueNumbered(101).comments.length, 0)
})

test('an abandon with one shared ticket and one not refuses, showing the skip and the one comment (#395)', () => {
  seedIssue(105, 'Mixed, shared')
  seedIssue(106, 'Mixed, alone')
  assert.equal(rig(['new', 'mixed-carrier', '--title', 'Mixed carrier', '--type', 'feat', '--key', 'acme/billing#105']).code, 0)
  assert.equal(rig(['new', 'mixed', '--title', 'Mixed', '--type', 'feat', '--key', 'acme/billing#105']).code, 0)
  assert.equal(rig(['ticket', 'acme/billing#106', '--work', 'mixed']).code, 0)
  const before = dataCommits()

  const r = rig(['close', '--abandoned', '--work', 'mixed'])
  const out = strip(r.out)
  assert.equal(r.code, 1, out)
  assert.match(out, /not abandoning mixed: it would post a comment as you/)
  assert.ok(out.includes('  not commenting on acme/billing#105: mixed-carrier still carries it\n'), out)
  assert.ok(out.includes(`  comment on acme/billing#106:\n${indented(`${ABANDONED}\n\nContext doc: work/mixed/context.md in the rig data root`)}\n`), out)
  assert.doesNotMatch(out, /comment on acme\/billing#105/)
  assert.deepEqual([issueNumbered(105).comments.length, issueNumbered(106).comments.length], [0, 0])
  assert.equal(record('mixed').closedAt, undefined)
  assert.equal(dataCommits(), before)
  assert.equal(dataChanges(), '')
})

test('abandoning with a ticket no other work carries shows each ticket and its exact text, and refuses without --yes (#395)', () => {
  seedIssue(102, 'Alone')
  assert.equal(rig(['new', 'alone', '--title', 'Alone', '--type', 'feat', '--key', 'acme/billing#102']).code, 0)
  assert.equal(rig(['attach', 'billing', '--work', 'alone']).code, 0)
  const before = dataCommits()

  const r = rig(['close', '--abandoned', '--work', 'alone'])
  const out = strip(r.out)
  assert.equal(r.code, 1, out)
  assert.ok(out.includes(`  comment on acme/billing#102:\n${indented(`${ABANDONED}\n\nContext doc: work/alone/context.md in the rig data root`)}\n`), out)
  assert.ok(out.includes('rig close --abandoned --work alone --yes'), out)
  assert.doesNotMatch(out, /removed worktree/)
  assert.equal(issueNumbered(102).comments.length, 0, 'nothing posted')
  assert.equal(record('alone').closedAt, undefined, 'the work is still open')
  assert.ok(fs.existsSync(worktree('alone', 'billing')), 'nothing torn down')
  assert.equal(dataCommits(), before, 'and nothing committed')
  assert.equal(dataChanges(), '', 'or left to commit')
})

test('the same abandon with --yes posts that comment and abandons the work (#395)', () => {
  const r = rig(['close', '--abandoned', '--work', 'alone', '--yes'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /commented on acme\/billing#102 \(left open: abandoned\)/)
  assert.deepEqual(issueNumbered(102).comments, [`${ABANDONED}\n\nContext doc: work/alone/context.md in the rig data root`])
  assert.equal(issueNumbered(102).state, 'OPEN')
  assert.ok(record('alone').abandonedAt)
  assert.equal(fs.existsSync(worktree('alone', 'billing')), false)
})

test('`rig close --abandoned --dry-run` lists the comments it would post and changes nothing (#395)', () => {
  seedIssue(103, 'Dry abandon')
  assert.equal(rig(['new', 'dry-abandon', '--title', 'Dry abandon', '--type', 'feat', '--key', 'acme/billing#103']).code, 0)
  assert.equal(rig(['attach', 'billing', '--work', 'dry-abandon']).code, 0)
  const before = dataCommits()

  const r = rig(['close', '--abandoned', '--dry-run', '--work', 'dry-abandon'])
  const out = strip(r.out)
  assert.equal(r.code, 0, out)
  assert.ok(out.includes(`  comment on acme/billing#103:\n${indented(`${ABANDONED}\n\nContext doc: work/dry-abandon/context.md in the rig data root`)}\n`), out)
  assert.match(out, /nothing was changed/)
  // It ends with the command that posts them, as the refusal does.
  assert.match(out, /`rig close --abandoned --work dry-abandon --yes`\n$/)
  assert.doesNotMatch(out, /removed worktree/)
  assert.equal(issueNumbered(103).comments.length, 0)
  assert.equal(record('dry-abandon').closedAt, undefined)
  assert.ok(fs.existsSync(worktree('dry-abandon', 'billing')))
  assert.equal(dataCommits(), before)
  assert.equal(dataChanges(), '')
})

test('a plain `rig close --dry-run` on a landed work lists the comment and the close, and changes nothing (#395)', () => {
  seedIssue(104, 'Dry landed')
  landedWork('dry-landed', 180, { key: 'acme/billing#104' })
  const before = dataCommits()

  const r = rig(['close', '--dry-run', '--work', 'dry-landed'])
  const out = strip(r.out)
  assert.equal(r.code, 0, out)
  assert.ok(out.includes(`  comment on acme/billing#104:\n${indented('Closed by `rig close`.\n\n- billing: https://github.com/acme/billing/pull/180\n\nContext doc: work/dry-landed/context.md in the rig data root')}\n  close acme/billing#104\n`), out)
  assert.doesNotMatch(out, /deleted branch/)
  assert.equal(issueNumbered(104).state, 'OPEN')
  assert.equal(issueNumbered(104).comments.length, 0)
  assert.equal(record('dry-landed').closedAt, undefined)
  assert.ok(fs.existsSync(worktree('dry-landed', 'billing')))
  assert.ok(hasBranch(bare('billing'), 'feat/dry-landed-work'), 'the branch is still on the remote')
  assert.equal(dataCommits(), before)
  assert.equal(dataChanges(), '')
})

test('--yes without --abandoned is said to do nothing, and a value on it is refused (#395)', () => {
  const r = rig(['close', '--yes', '--dry-run', '--work', 'dry-landed'])
  assert.equal(r.code, 0, r.out)
  assert.match(strip(r.out), /--yes does nothing without --abandoned/)

  // `--yes=false` is no yes, and no rig flag reads a value as a no, so it is refused outright.
  const v = rig(['close', '--abandoned', '--yes=false', '--work', 'dry-landed'])
  assert.equal(v.code, 1, v.out)
  assert.match(strip(v.out), /--yes takes no value/)
  assert.equal(issueNumbered(104).comments.length, 0)
  assert.equal(record('dry-landed').closedAt, undefined)
})

test('a dry run of a close that would refuse says the blockers, and changes nothing (#395)', () => {
  assert.equal(rig(['new', 'dry-blocked', '--title', 'Dry blocked', '--type', 'feat', '--no-ticket']).code, 0)
  assert.equal(rig(['attach', 'billing', '--work', 'dry-blocked']).code, 0)
  fs.writeFileSync(path.join(worktree('dry-blocked', 'billing'), 'NOTES.md'), 'unsaved\n')
  const before = dataCommits()

  const r = rig(['close', '--dry-run', '--work', 'dry-blocked'])
  const out = strip(r.out)
  assert.equal(r.code, 1, out)
  assert.match(out, /unfinished business/)
  assert.match(out, /billing: 1 uncommitted change\(s\)/)
  assert.ok(fs.existsSync(path.join(worktree('dry-blocked', 'billing'), 'NOTES.md')))
  assert.equal(record('dry-blocked').closedAt, undefined)
  assert.equal(dataCommits(), before)
  assert.equal(dataChanges(), '')
})

test('an abandon forced past a blocker keeps --force in the command it names, and its dry run says so (#395)', () => {
  seedIssue(107, 'Forced abandon')
  assert.equal(rig(['new', 'forced-abandon', '--title', 'Forced abandon', '--type', 'feat', '--key', 'acme/billing#107']).code, 0)
  assert.equal(rig(['attach', 'billing', '--work', 'forced-abandon']).code, 0)
  const notes = path.join(worktree('forced-abandon', 'billing'), 'NOTES.md')
  fs.writeFileSync(notes, 'unsaved\n')

  const d = strip(rig(['close', '--abandoned', '--force', '--dry-run', '--work', 'forced-abandon']).out)
  assert.match(d, /^dry run: `rig close --abandoned --force` would abandon forced-abandon/m)
  assert.ok(d.includes('`rig close --abandoned --force --work forced-abandon --yes`'), d)

  const r = rig(['close', '--abandoned', '--force', '--work', 'forced-abandon'])
  const out = strip(r.out)
  assert.equal(r.code, 1, out)
  assert.ok(out.includes('`rig close --abandoned --force --work forced-abandon --yes`'), out)
  assert.ok(fs.existsSync(notes), 'nothing torn down')
  assert.equal(issueNumbered(107).comments.length, 0)
  assert.equal(dataChanges(), '')
})

test('an abandon leaves a ticket alone while a record that will not read may carry it, and says so (#395)', () => {
  seedIssue(108, 'Maybe carried')
  assert.equal(rig(['new', 'unread-carrier', '--title', 'Unread carrier', '--type', 'feat', '--no-ticket']).code, 0)
  assert.equal(rig(['new', 'abandon-unread', '--title', 'Abandon unread', '--type', 'feat', '--key', 'acme/billing#108']).code, 0)
  const f = path.join(dataRoot, 'work', 'unread-carrier', 'work.json')
  const was = fs.readFileSync(f, 'utf8')
  fs.writeFileSync(f, '{ not json')
  let r
  try { r = rig(['close', '--abandoned', '--work', 'abandon-unread']) } finally { fs.writeFileSync(f, was) }

  assert.equal(r.code, 0, r.out)
  assert.ok(strip(r.out).includes('not commenting on acme/billing#108: could not tell whether unread-carrier carries it'), r.out)
  assert.equal(issueNumbered(108).comments.length, 0)
  assert.ok(record('abandon-unread').abandonedAt)
})

// ------------------------------------------------- abandoning

// The exit a work needs when it is stopped rather than finished. Before this the only two
// options were to leave it idling forever in `rig list`, or `rig close --force`, which tears
// down identically but records a work that landed — a lie about the one thing the record is
// for.

test('abandoning drops the did-it-land checks that would refuse a close', () => {
  assert.equal(rig(['new', 'given-up', '--title', 'Given up', '--type', 'feat', '--no-ticket']).code, 0)
  assert.equal(rig(['attach', 'billing', '--work', 'given-up']).code, 0)

  const dest = worktree('given-up', 'billing')
  fs.appendFileSync(path.join(dest, 'README.md'), 'half a thought\n')
  gitMust(dest, 'commit', '-qam', 'half a thought')

  // Unpushed commits and no PR: the two things that make `close` refuse, and the two things
  // being abandoned actually looks like.
  let r = rig(['close', '--work', 'given-up'])
  assert.equal(r.code, 1, r.out)
  assert.match(r.out, /1 unpushed commit/)

  r = rig(['close', '--work', 'given-up', '--abandoned'])
  assert.equal(r.code, 0, r.out)
  assert.doesNotMatch(r.out, /unfinished business/)
  assert.match(r.out, /abandoned given-up/)
})

test('an abandoned work refuses an outcome, and records nothing', () => {
  const r = rig(['save', '--work', 'given-up', '--outcome', 'Nothing, in the end.'])
  assert.equal(r.code, 1, r.out)
  assert.match(r.out, /given-up was abandoned/)
  assert.equal(record('given-up').outcome, undefined)
})

test('an abandoned work refuses the lesson review, and records nothing', () => {
  const r = rig(['save', '--work', 'given-up', '-m', 'lessons reviewed', '--learned'])
  assert.equal(r.code, 1, r.out)
  assert.match(r.out, /given-up was abandoned/)
  assert.equal(record('given-up').learnedAt, undefined)
})

test('an abandoned work refuses the user-docs edit, and records nothing', () => {
  const r = rig(['save', '--work', 'given-up', '-m', 'user docs updated', '--documented'])
  assert.equal(r.code, 1, r.out)
  assert.match(r.out, /given-up was abandoned/)
  assert.equal(record('given-up').documentedAt, undefined)
})

test('an abandoned work refuses the adversarial review, and records nothing', () => {
  const r = rig(['save', '--work', 'given-up', '-m', 'adversarial review', '--reviewed'])
  assert.equal(r.code, 1, r.out)
  assert.match(r.out, /given-up was abandoned/)
  assert.equal(record('given-up').reviewedAt, undefined)
})

test('it records the decision and the teardown as two dates, and reads back as abandoned', () => {
  const w = record('given-up')
  assert.ok(w.abandonedAt, 'the decision, which nothing else could recover')
  assert.ok(w.closedAt, 'and the teardown that ran, which is a different fact')
  assert.equal(w.status, undefined)
  assert.match(rig(['list', '--quick']).out, /given-up[\s\S]*?Abandoned/)
})

test('an uncommitted change still refuses, because that is the one thing this can destroy', () => {
  assert.equal(rig(['new', 'messy', '--title', 'Messy work', '--type', 'feat', '--no-ticket']).code, 0)
  assert.equal(rig(['attach', 'billing', '--work', 'messy']).code, 0)
  const dest = worktree('messy', 'billing')
  fs.writeFileSync(path.join(dest, 'NOTES.md'), 'unsaved\n')

  const r = rig(['close', '--work', 'messy', '--abandoned'])
  assert.equal(r.code, 1, r.out)
  assert.match(r.out, /not abandoning — unfinished business/)
  assert.match(r.out, /billing: 1 uncommitted change\(s\)/)
  assert.ok(fs.existsSync(path.join(dest, 'NOTES.md')), 'nothing torn down')
})

test('an open PR is named and left alone, never closed', () => {
  fs.rmSync(path.join(worktree('messy', 'billing'), 'NOTES.md'))
  const dest = worktree('messy', 'billing')
  gitMust(dest, 'push', '-q', '-u', 'origin', 'HEAD')

  const state = github()
  state.repos['acme/billing'].prs.push({
    branch: 'feat/messy-work', number: 7, state: 'OPEN',
    url: 'https://github.com/acme/billing/pull/7',
    openedAt: '2026-09-19T00:00:00Z', mergedAt: null, commits: [],
  })
  setGithub(state)

  const r = rig(['close', '--work', 'messy', '--abandoned'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /PR #7 left open/)
  // Closing someone's pull request is an outward-facing act rig does not take on its own.
  const after = github().repos['acme/billing'].prs.find(pr => pr.number === 7)
  assert.equal(after.state, 'OPEN', 'rig did not touch it')
})

test('doctor reports a contradiction as an error, not a warning', () => {
  // Only reachable by editing a record by hand, which is the point: since the phase is
  // derived, drift cannot produce one. A gate the teardown never ran behind is rig's bug.
  const f = path.join(dataRoot, 'work', 'given-up', 'work.json')
  const w = readJson(f)
  delete w.closedAt
  fs.writeFileSync(f, JSON.stringify(w, null, 2))

  const r = rig(['doctor'])
  assert.match(r.out, /given-up: abandoned, but no `closedAt`/)
  assert.match(r.out, /should not be possible; please file an issue/)
})

// ------------------------------------------------- ignored files

// `git status --porcelain` does not list what git ignores, so a worktree holding the only copy of a
// `.env` or a sign-in state reads as clean, and the teardown takes it (#301). The close names them
// and carries on; it does not refuse, because `node_modules/` and build output are ignored too.
// What a setup or a build brings back is left out of the naming.
const IGNORES = '.env.local\n.env.test\n.auth/\nnode_modules/\ndist/\n*.log\n'

const ignoringWork = id => {
  assert.equal(rig(['new', id, '--title', `${id} work`, '--type', 'feat', '--no-ticket']).code, 0)
  assert.equal(rig(['attach', 'billing', '--work', id]).code, 0)
  const dest = worktree(id, 'billing')
  fs.writeFileSync(path.join(dest, '.gitignore'), IGNORES)
  gitMust(dest, 'add', '.gitignore')
  gitMust(dest, 'commit', '-qm', `${id}: ignore local state`)
  return dest
}

const put = (dir, file, text = 'x\n') => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
  fs.writeFileSync(path.join(dir, file), text)
}

test('a close names the ignored files a worktree holds before it removes them, and carries on (#301)', () => {
  const dest = ignoringWork('ignored-secrets')
  put(dest, '.env.local', 'SECRET=only-here\n')
  put(dest, '.auth/state.json', '{}\n')
  put(dest, 'node_modules/x/index.js')

  const r = rig(['close', '--work', 'ignored-secrets', '--abandoned'])
  assert.equal(r.code, 0, r.out)
  const out = strip(r.out)
  assert.match(out, /billing: 1 ignored file and 1 folder go with it when it is removed, and nothing else holds them:\n\s+• \.auth\/\n\s+• \.env\.local\n[\s\S]*removed worktree billing/)
  assert.doesNotMatch(out, /node_modules/, 'what a setup brings back is not named')
  assert.equal(fs.existsSync(dest), false, 'named, not refused on')
})

test('a close of a work that landed names its ignored files too (#301)', () => {
  assert.equal(rig(['new', 'ignored-landed', '--title', 'ignored-landed work', '--type', 'feat', '--no-ticket']).code, 0)
  assert.equal(rig(['attach', 'billing', '--work', 'ignored-landed']).code, 0)
  const dest = worktree('ignored-landed', 'billing')
  fs.writeFileSync(path.join(dest, '.gitignore'), IGNORES)
  gitMust(dest, 'add', '.gitignore')
  commitWork(dest, 'ignored-landed: the work')
  gitMust(dest, 'push', '-q', '-u', 'origin', 'HEAD')
  seedPr({
    branch: 'feat/ignored-landed-work', number: 60, state: 'MERGED', head: gitMust(dest, 'rev-parse', 'HEAD'),
    url: 'https://github.com/acme/billing/pull/60', mergedAt: '2026-09-20T00:00:00Z',
  })
  put(dest, '.env.local', 'SECRET=only-here\n')

  const r = rig(['close', '--work', 'ignored-landed'])
  assert.equal(r.code, 0, r.out)
  assert.match(strip(r.out), /billing: 1 ignored file goes with it when it is removed, and nothing else holds it:\n\s+• \.env\.local\n[\s\S]*removed worktree billing/)
  assert.match(strip(r.out), /closed ignored-landed/)
})

test('ignored folders a setup or a build recreates are not named (#301)', () => {
  const dest = ignoringWork('ignored-rebuilt')
  put(dest, 'node_modules/x')
  put(dest, 'dist/y')

  const r = rig(['close', '--work', 'ignored-rebuilt', '--abandoned'])
  assert.equal(r.code, 0, r.out)
  assert.doesNotMatch(strip(r.out), /ignored (file|folder)/)
  assert.match(strip(r.out), /removed worktree billing/)
})

test('an ignored file inside a tracked folder of a rebuilt name is still named (#301)', () => {
  const dest = ignoringWork('ignored-in-bin')
  put(dest, 'bin/run.sh', 'echo run\n')
  gitMust(dest, 'add', 'bin/run.sh')
  gitMust(dest, 'commit', '-qm', 'a tracked bin folder')
  put(dest, 'bin/.env.local', 'SECRET=only-here\n')
  put(dest, 'node_modules/x')

  const r = rig(['close', '--work', 'ignored-in-bin', '--abandoned'])
  assert.equal(r.code, 0, r.out)
  const out = strip(r.out)
  assert.match(out, /billing: 1 ignored file goes with it when it is removed, and nothing else holds it:\n\s+• bin\/\.env\.local\n/)
  assert.doesNotMatch(out, /node_modules/)
})

test('an empty ignored folder is not named (#301)', () => {
  const dest = ignoringWork('ignored-empty')
  fs.mkdirSync(path.join(dest, '.auth'))

  const r = rig(['close', '--work', 'ignored-empty', '--abandoned'])
  assert.equal(r.code, 0, r.out)
  assert.doesNotMatch(strip(r.out), /ignored (file|folder)/)
})

test('a close names ten ignored files at most, and counts the rest (#301)', () => {
  const dest = ignoringWork('ignored-many')
  for (let i = 1; i <= 12; i++) put(dest, `run-${String(i).padStart(2, '0')}.log`)

  const r = rig(['close', '--work', 'ignored-many', '--abandoned'])
  assert.equal(r.code, 0, r.out)
  const out = strip(r.out)
  assert.match(out, /billing: 12 ignored files go with it when it is removed/)
  assert.match(out, /run-10\.log\n\s+… and 2 more/)
  assert.doesNotMatch(out, /run-11\.log/)
})

test('dotfiles and folders are named before other ignored files, so a secret is not lost in the count (#301)', () => {
  const dest = ignoringWork('ignored-order')
  put(dest, 'config/app.json', '{}\n')
  gitMust(dest, 'add', 'config/app.json')
  gitMust(dest, 'commit', '-qm', 'a tracked config folder')
  // Logs that git lists before `config/`, so only the order puts the secret among the ten.
  for (let i = 1; i <= 12; i++) put(dest, `app-${String(i).padStart(2, '0')}.log`)
  put(dest, 'config/.env.local', 'SECRET=only-here\n')
  put(dest, '.auth/state.json', '{}\n')

  const r = rig(['close', '--work', 'ignored-order', '--abandoned'])
  assert.equal(r.code, 0, r.out)
  const out = strip(r.out)
  assert.match(out, /billing: 13 ignored files and 1 folder go with it when it is removed/)
  assert.match(out, /:\n\s+• \.auth\/\n\s+• config\/\.env\.local\n\s+• app-01\.log\n/)
  assert.match(out, /app-08\.log\n\s+… and 4 more/)
})

// A secrets file `rig attach` copied in has its source, so it is not named while it still matches
// it; edited in the worktree, the edit is the only copy, and it is.
const machineFile = path.join(install, 'rig.local.json')
const setMachine = over => fs.writeFileSync(machineFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(machineFile, 'utf8')), ...over }, null, 2))

test('a secrets file attach copied in is not named while it matches its source (#301)', () => {
  const source = path.join(tmp, 'secrets', 'billing.env')
  put(path.dirname(source), path.basename(source), 'TOKEN=from-the-source\n')
  setMachine({ secrets: { billing: [{ from: source, to: '.env.test' }] } })
  try {
    const kept = ignoringWork('ignored-copied')
    assert.equal(fs.readFileSync(path.join(kept, '.env.test'), 'utf8'), 'TOKEN=from-the-source\n', 'attach copied it in')
    put(kept, '.env.local', 'SECRET=only-here\n')
    let r = rig(['close', '--work', 'ignored-copied', '--abandoned'])
    assert.equal(r.code, 0, r.out)
    assert.match(strip(r.out), /billing: 1 ignored file goes with it when it is removed, and nothing else holds it:\n\s+• \.env\.local\n/)
    assert.doesNotMatch(strip(r.out), /\.env\.test/, 'its source holds it')

    const edited = ignoringWork('ignored-copy-edited')
    put(edited, '.env.test', 'TOKEN=edited-here\n')
    r = rig(['close', '--work', 'ignored-copy-edited', '--abandoned'])
    assert.equal(r.code, 0, r.out)
    assert.match(strip(r.out), /billing: 1 ignored file goes with it when it is removed, and nothing else holds it:\n\s+• \.env\.test\n/)
  } finally {
    setMachine({ secrets: {} })
  }
})

test('a worktree git will not list is said in one line, and the close carries on (#301)', () => {
  const dest = ignoringWork('ignored-unlistable')
  put(dest, '.env.local', 'SECRET=only-here\n')
  // A corrupt index is one thing `git ls-files` refuses on and a forced removal does not.
  fs.writeFileSync(gitMust(dest, 'rev-parse', '--path-format=absolute', '--git-path', 'index'), 'not an index')

  const r = rig(['close', '--work', 'ignored-unlistable', '--abandoned', '--force'])
  assert.equal(r.code, 0, r.out)
  assert.match(strip(r.out), /billing: could not list its ignored files \([^)\n]+\), so none are named\n[\s\S]*removed worktree billing/)
  assert.equal(fs.existsSync(dest), false)
})

// `rig close --dry-run` is the preview of a close, so it names what the close would name.
test('rig close --dry-run names the ignored files the close would take, and changes nothing (#301)', () => {
  const abandoning = ignoringWork('ignored-preview')
  put(abandoning, '.env.local', 'SECRET=only-here\n')
  let r = rig(['close', '--work', 'ignored-preview', '--abandoned', '--dry-run'])
  assert.equal(r.code, 0, r.out)
  assert.match(strip(r.out), /would abandon ignored-preview[\s\S]*billing: 1 ignored file would go with it, and nothing else holds it:\n\s+• \.env\.local\n/)
  assert.ok(fs.existsSync(path.join(abandoning, '.env.local')), 'a preview changes nothing')
  assert.equal(record('ignored-preview').closedAt, undefined)

  assert.equal(rig(['new', 'ignored-preview-landed', '--title', 'ignored-preview-landed work', '--type', 'feat', '--no-ticket']).code, 0)
  assert.equal(rig(['attach', 'billing', '--work', 'ignored-preview-landed']).code, 0)
  const landing = worktree('ignored-preview-landed', 'billing')
  fs.writeFileSync(path.join(landing, '.gitignore'), IGNORES)
  gitMust(landing, 'add', '.gitignore')
  commitWork(landing, 'ignored-preview-landed: the work')
  gitMust(landing, 'push', '-q', '-u', 'origin', 'HEAD')
  seedPr({
    branch: 'feat/ignored-preview-landed-work', number: 61, state: 'MERGED', head: gitMust(landing, 'rev-parse', 'HEAD'),
    url: 'https://github.com/acme/billing/pull/61', mergedAt: '2026-09-20T00:00:00Z',
  })
  put(landing, '.auth/state.json', '{}\n')
  r = rig(['close', '--work', 'ignored-preview-landed', '--dry-run'])
  assert.equal(r.code, 0, r.out)
  assert.match(strip(r.out), /would close ignored-preview-landed[\s\S]*billing: 1 ignored folder would go with it, and nothing else holds it:\n\s+• \.auth\/\n/)
  assert.ok(fs.existsSync(path.join(landing, '.auth', 'state.json')))

  // The close it previewed, so no open work is left for the tests after this one.
  assert.equal(rig(['close', '--work', 'ignored-preview', '--abandoned']).code, 0)
  assert.equal(rig(['close', '--work', 'ignored-preview-landed']).code, 0)
})

// ------------------------------------------------- what now

test('next points a fresh work at the repo interview, then at the design gate', () => {
  assert.equal(rig(['new', 'what-now', '--title', 'What now', '--type', 'feat', '--no-ticket']).code, 0)
  let r = rig(['next', '--work', 'what-now'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /Planning/)
  assert.match(r.out, /nothing is attached yet/)
  assert.match(r.out, /rig prompt select-repos/)

  assert.equal(rig(['attach', 'billing', '--work', 'what-now']).code, 0)
  r = rig(['next', '--work', 'what-now'])
  assert.match(r.out, /Direction is still `_TODO_`/, 'the scaffolded stub is read, not guessed at')
  assert.match(r.out, /rig save -m "design agreed" --designed --adversarial/)
})

test('and stops offering the gate once it has been recorded', () => {
  assert.equal(rig(['save', '--work', 'what-now', '--designed', '--adversarial']).code, 0)
  const r = rig(['next', '--work', 'what-now'])
  assert.doesNotMatch(r.out, /design gate/)
  assert.match(r.out, /yours to write/, 'nothing is written yet, and rig is not the tool that writes it')
})

test('an unpushed branch is offered a push by name, and once pushed with no PR, a PR', () => {
  const dest = worktree('what-now', 'billing')
  fs.appendFileSync(path.join(dest, 'README.md'), 'some work\n')
  gitMust(dest, 'commit', '-qam', 'some work')

  let r = rig(['next', '--work', 'what-now'])
  assert.match(r.out, /commits that are not pushed/)
  assert.match(r.out, /git push origin feat\/what-now$/m, 'by name, since the branch\'s upstream is its base')
  assert.doesNotMatch(r.out, /no PR open/, 'one branch state, one offer')

  gitMust(dest, 'push', '-q', '-u', 'origin', 'HEAD')
  r = rig(['next', '--work', 'what-now'])
  assert.match(r.out, /billing is pushed with no PR open/)
})

test('the offer to open a PR asks for the Pull request section until the context doc has one (#314)', () => {
  assert.match(strip(rig(['next', '--work', 'what-now']).out), /no PR open — the context doc has no Pull request section/)
  const doc = path.join(dataRoot, 'work', 'what-now', 'context.md')
  const before = fs.readFileSync(doc, 'utf8')
  fs.writeFileSync(doc, `${before}\n## Pull request\n\n### Summary\n\nDelivers.\n`)
  try {
    assert.doesNotMatch(strip(rig(['next', '--work', 'what-now']).out), /Pull request section/)
  } finally {
    fs.writeFileSync(doc, before)
  }
})

test('an open PR is walked through its review: threads, then the adversarial review, then a human', () => {
  const state = github()
  state.repos['acme/billing'].prs.push({
    branch: 'feat/what-now', number: 9, state: 'OPEN', url: 'https://github.com/acme/billing/pull/9',
    openedAt: '2026-09-19T00:00:00Z', mergedAt: null, commits: [], reviewThreads: [{ resolved: false }, { resolved: true }],
  })
  setGithub(state)
  let r = rig(['next', '--work', 'what-now'])
  assert.match(r.out, /billing: 1 unresolved review thread/)
  assert.doesNotMatch(r.out, /adversarial review/, 'the review already on the PR comes first')

  state.repos['acme/billing'].prs.find(pr => pr.number === 9).reviewThreads[0].resolved = true
  setGithub(state)
  r = rig(['next', '--work', 'what-now'])
  assert.match(r.out, /the design chose an adversarial review/)
  assert.match(r.out, /rig save -m "adversarial review" --reviewed/)
  assert.doesNotMatch(r.out, /human reviewer/)

  assert.equal(rig(['save', '--work', 'what-now', '-m', 'adversarial review', '--reviewed']).code, 0)
  assert.ok(record('what-now').reviewedAt, 'the review is stored with its date')
  r = rig(['next', '--work', 'what-now'])
  assert.doesNotMatch(r.out, /human reviewer/, 'not while the PR says something the record does not')

  assert.equal(rig(['pr', '--refresh', '--work', 'what-now']).code, 0)
  r = rig(['next', '--work', 'what-now'])
  assert.match(r.out, /the PR is ready for a human reviewer/)

  const pr = state.repos['acme/billing'].prs.find(p => p.number === 9)
  pr.checks = 'PENDING'
  setGithub(state)
  assert.doesNotMatch(rig(['next', '--work', 'what-now']).out, /human reviewer/, 'not while its checks run')

  pr.checks = 'SUCCESS'
  pr.reviewUnknown = true
  setGithub(state)
  assert.doesNotMatch(rig(['next', '--work', 'what-now']).out, /human reviewer/, 'nor while GitHub will not say what the review is')
})

test('a failing check on a PR whose base moved names the base, read off a quiet fresh fetch', () => {
  const state = github()
  const pr = state.repos['acme/billing'].prs.find(p => p.number === 9)
  Object.assign(pr, { checks: 'FAILURE', reviewUnknown: false })
  setGithub(state)
  const mirror = path.join(workRoot, '.mirrors', 'acme', 'billing.git')
  try {
    assert.doesNotMatch(rig(['next', '--work', 'what-now']).out, /stale base/, 'the base has not moved yet')

    // Someone else lands on main, and only the remote knows.
    const other = path.join(workRoot, '..', 'stale-base-other')
    gitMust(path.dirname(other), 'clone', '-q', bare('billing'), other)
    fs.writeFileSync(path.join(other, 'LANDED.md'), 'landed elsewhere\n')
    gitMust(other, 'add', '-A')
    gitMust(other, 'commit', '-qm', 'landed elsewhere')
    gitMust(other, 'push', '-q', 'origin', 'HEAD:main')

    const r = rig(['next', '--work', 'what-now'])
    assert.match(r.out, /billing: the PR's checks are failing — fix them before it is handed over; main has 1 commit the branch does not, so a failure in code the diff never touched may be a stale base/)
    assert.match(r.out, /git merge origin\/main$/m)
    assert.doesNotMatch(r.out, /^(!|· fetching)/m, 'the fetch says nothing, and next never warns')

    // Offline: a mirror that cannot be fetched gives no count, so no stale base, and no warning.
    gitMust(mirror, 'remote', 'set-url', 'origin', path.join(workRoot, '..', 'nowhere.git'))
    const offline = rig(['next', '--work', 'what-now'])
    assert.equal(offline.code, 0, offline.out)
    assert.doesNotMatch(offline.out, /stale base|^!/m)
  } finally {
    gitMust(mirror, 'remote', 'set-url', 'origin', bare('billing'))
    Object.assign(pr, { checks: 'SUCCESS' })
    setGithub(state)
  }
})

test('rig next reads an errored check as failing, a required one not reported as pending, and names a word it does not understand', () => {
  const state = github()
  const pr = state.repos['acme/billing'].prs.find(p => p.number === 9)
  const nextWith = checks => {
    Object.assign(pr, { checks, reviewUnknown: false })
    setGithub(state)
    return rig(['next', '--work', 'what-now']).out
  }
  try {
    assert.match(nextWith('ERROR'), /billing: the PR's checks are failing — fix them before it is handed over/)
    const expected = nextWith('EXPECTED')
    assert.match(expected, /billing \(pending\): the PR's checks have not all reported/)
    assert.doesNotMatch(expected, /human reviewer/)
    const odd = nextWith('SHELVED')
    assert.match(odd, /billing: GitHub says the PR's checks are SHELVED, which rig does not understand — it is handed over once they pass/)
    assert.doesNotMatch(odd, /human reviewer/)
  } finally {
    Object.assign(pr, { checks: 'SUCCESS' })
    setGithub(state)
  }
})

test('a closed work refuses the adversarial review, and records nothing', () => {
  const r = rig(['save', '--work', 'squashed', '-m', 'adversarial review', '--reviewed'])
  assert.equal(r.code, 1, r.out)
  assert.match(r.out, /squashed is closed/)
  assert.equal(record('squashed').reviewedAt, undefined)
})

test('a closed work has nothing to suggest, and says so rather than inventing something', () => {
  const r = rig(['next', '--work', 'squashed'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /nothing — this work is done/)
})

test('next never reproaches, whatever state it is handed', () => {
  // The guardrail, from the outside: `rig next` only ever offers. A warning belongs in
  // `doctor`, and only for a contradiction.
  for (const id of ['what-now', 'squashed', 'given-up']) {
    const out = rig(['next', '--work', id]).out
    assert.doesNotMatch(out, /should have|you failed|must |required/i, `"${out}" reproaches`)
    assert.doesNotMatch(out, /^!/m, 'no warnings')
  }
})
