// The VCS host port's contract (docs/adr/0006-providers-are-ports.md, "The host is a port
// too"): the cases every host in bin/hosts/ passes, whichever adapter it stands on. Run once per
// host over its in-memory adapter and once over the real adapter fed canned answers of the real
// tool's shape, so a fake that drifts from the adapter it stands in for fails here. The cases are
// the calls the core makes: a repo and its visibility, a pull request opened, found and edited,
// its readiness and checks, its merge, and the repo's labels.
//
// `setup()` answers a fresh world each call:
//   host                 the host, made over the adapter under test
//   org, name            a repo the host has: private, with the labels `release:minor` and `bug`
//   seedPr({ branch, base, head, checks, unresolved, firstCommitAt, state, decision, mergeable })
//                        puts a pull request on that repo and answers its number: `checks` its
//                        head's rollup state, `unresolved` how many review threads are open on
//                        it, `firstCommitAt` when its first commit was made, and `state`,
//                        `decision` and `mergeable` what the host says of it (open, no review
//                        rule and clean when left out). Every state is in the host's own words
//   words                every word the host says, by what it describes (state, checks,
//                        decision, mergeable), each to the rig word it means
//   said(kind, word)     a host word that `words` maps to rig's `word`, for a seed. `SHELVED`
//                        is a word no host says, for the cases of a word rig cannot read
//   site                 the repo's Pages site, as pagesSite answers it
//   pageWritten(path)    what putPage last wrote at `path` on the repo, or undefined
//   commit, noCommit     a sha the repo has, and one it does not
//   cloneTarget()        a directory that does not exist yet, for a clone
//   refusing()           the same host over an adapter whose every call the host refuses, as
//                        a signed-out or rate-limited `gh` is refused
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { TrackerError } from '../bin/errors.mjs'
import { PR_STATES, CHECKS_STATES, DECISIONS, MERGEABLE } from '../bin/hosts/index.mjs'

export function hostContract (name, setup) {
  test(`${name}: auth answers ok for a host it is signed in to`, () => {
    const { host } = setup()
    assert.equal(host.auth(), 'ok')
  })

  test(`${name}: repo answers the canonical name and visibility, and null for a repo the host does not have`, () => {
    const { host, org, name: repo } = setup()
    assert.deepEqual(host.repo(org, repo.toUpperCase()), { name: repo, language: '', visibility: 'private' })
    assert.equal(host.repo(org, 'absent'), null)
  })

  test(`${name}: repoExists says whether a repo is there`, () => {
    const { host, org, name: repo } = setup()
    assert.equal(host.repoExists(`${org}/${repo}`), true)
    assert.equal(host.repoExists(`${org}/absent`), false)
  })

  test(`${name}: createPr opens a pull request that prForBranch, prByNumber and prsOnto then find`, () => {
    const { host, org, name: repo } = setup()
    const made = host.createPr(org, repo, { branch: 'feat/x', base: 'main', title: 'Add x', body: 'Why x.' })
    assert.equal(host.prFromUrl(made.url).number, made.number)
    const found = host.prForBranch(org, repo, 'feat/x')
    assert.equal(found.number, made.number)
    assert.equal(found.state, 'open')
    assert.equal(found.base, 'main')
    assert.equal(found.title, 'Add x')
    assert.equal(found.body, 'Why x.')
    assert.equal(host.prByNumber(org, repo, made.number).branch, 'feat/x')
    assert.deepEqual(host.prsOnto(org, repo, 'main'), [{ number: made.number, branch: 'feat/x', url: made.url }])
    assert.equal(host.prForBranch(org, repo, 'feat/none'), null)
    assert.equal(host.prByNumber(org, repo, made.number + 100), null)
  })

  test(`${name}: editPr rewrites the title and body prForBranch then reads, and keeps a title left out`, () => {
    const { host, org, name: repo } = setup()
    const made = host.createPr(org, repo, { branch: 'feat/x', base: 'main', title: 'Add x', body: 'Why x.' })
    host.editPr(org, repo, made.number, { title: 'Add x, resumably', body: 'Why x, now.' })
    assert.deepEqual([host.prForBranch(org, repo, 'feat/x').title, host.prForBranch(org, repo, 'feat/x').body], ['Add x, resumably', 'Why x, now.'])
    host.editPr(org, repo, made.number, { body: 'Only the body.' })
    assert.deepEqual([host.prForBranch(org, repo, 'feat/x').title, host.prForBranch(org, repo, 'feat/x').body], ['Add x, resumably', 'Only the body.'])
  })

  test(`${name}: prReadiness and prReview read a pull request's head, its review and its checks rollup`, () => {
    const { host, org, name: repo, seedPr, said } = setup()
    const number = seedPr({ branch: 'feat/y', base: 'main', head: 'abc123', checks: said('checks', 'passing'), unresolved: 2 })
    assert.deepEqual(host.prReadiness(org, repo, number), { draft: false, decision: null, requested: 0, mergeable: 'mergeable', head: 'abc123', checks: 'passing' })
    assert.deepEqual(host.prReview(org, repo, number), { unresolved: 2, checks: 'passing' })
    const unchecked = seedPr({ branch: 'feat/z', base: 'main', head: 'def456', unresolved: 0 })
    assert.deepEqual(host.prReview(org, repo, unchecked), { unresolved: 0, checks: null })
    assert.equal(host.mergeQueue(org, repo, 'main'), false)
  })

  test(`${name}: mergePr merges an open pull request at the head checked, which prForBranch then reads as merged`, () => {
    const { host, org, name: repo, seedPr, said } = setup()
    const number = seedPr({ branch: 'feat/y', base: 'main', head: 'abc123', checks: said('checks', 'passing'), unresolved: 0 })
    host.mergePr(org, repo, number, { head: 'abc123' })
    assert.equal(host.prForBranch(org, repo, 'feat/y').state, 'merged')
    assert.deepEqual(host.prsOnto(org, repo, 'main'), [])
  })

  test(`${name}: labels lists every label's name`, () => {
    const { host, org, name: repo } = setup()
    assert.deepEqual(host.labels(org, repo), ['release:minor', 'bug'])
  })

  test(`${name}: prTimeline dates a pull request's first commit, and no review where none was made`, () => {
    const { host, org, name: repo, seedPr } = setup()
    const number = seedPr({ branch: 'feat/y', base: 'main', head: 'abc123', unresolved: 0, firstCommitAt: '2026-01-02T03:04:05Z' })
    assert.deepEqual(host.prTimeline(org, repo, number), { firstCommitAt: '2026-01-02T03:04:05Z', firstReviewAt: null, approvedAt: null })
  })

  test(`${name}: linkStack makes a stack that stacks lists, and mergeStack lands it up to the PR named`, () => {
    const { host, org, name: repo, seedPr } = setup()
    const lower = seedPr({ branch: 'feat/one', base: 'feat/work', head: 'a1', unresolved: 0 })
    const upper = seedPr({ branch: 'feat/two', base: 'feat/one', head: 'a2', unresolved: 0 })
    const url = n => host.prByNumber(org, repo, n).url
    assert.deepEqual(host.stacks(org, repo), [])
    host.linkStack(org, repo, { base: 'feat/work', urls: [url(lower), url(upper)] })
    const [stack] = host.stacks(org, repo)
    assert.deepEqual([stack.open, stack.base, stack.prs, stack.openPrs], [true, 'feat/work', [lower, upper], [lower, upper]])
    host.mergeStack(org, repo, upper)
    assert.deepEqual([host.prForBranch(org, repo, 'feat/one').state, host.prForBranch(org, repo, 'feat/two').state], ['merged', 'merged'])
  })

  test(`${name}: stackTool says the stack tool is there, with the command asked of it`, () => {
    const { host } = setup()
    assert.equal(host.stackTool(), 'ok')
    assert.equal(host.stackTool('merge'), 'ok')
  })

  test(`${name}: pagesSite answers the repo's site, and putPage writes a page onto it`, () => {
    const { host, org, name: repo, site, pageWritten } = setup()
    assert.deepEqual(host.pagesSite(org, repo), site)
    assert.equal(host.pagesSite(org, 'absent'), null)
    host.putPage(org, repo, { branch: site.branch, path: 'pr/7/index.html', content: '<p>page</p>', message: 'Reading page' })
    assert.equal(pageWritten('pr/7/index.html'), '<p>page</p>')
  })

  test(`${name}: commitExists says whether the repo has a commit`, () => {
    const { host, org, name: repo, commit, noCommit } = setup()
    assert.equal(host.commitExists(org, repo, commit), true)
    assert.equal(host.commitExists(org, repo, noCommit), false)
  })

  test(`${name}: createRepo makes a repo repoExists then finds, and clone checks one out`, () => {
    const { host, org, name: repo, cloneTarget } = setup()
    host.createRepo(`${org}/made`, { source: cloneTarget(), description: 'a data root' })
    assert.equal(host.repoExists(`${org}/made`), true)
    const target = cloneTarget()
    host.clone(`${org}/${repo}`, target)
    assert.ok(fs.existsSync(target), 'cloned')
    assert.throws(() => host.clone(`${org}/absent`, cloneTarget()), TrackerError)
  })

  test(`${name}: every state a pull request lookup answers is one of rig's words, whichever word the host said`, () => {
    const { host, org, name: repo, seedPr, words } = setup()
    for (const [said, meant] of Object.entries(words.state)) {
      const number = seedPr({ branch: `feat/state-${said}`, base: 'main', head: 'abc123', unresolved: 0, state: said })
      const found = [host.prForBranch(org, repo, `feat/state-${said}`).state, host.prByNumber(org, repo, number).state]
      assert.deepEqual(found, [meant, meant], said)
      assert.ok(PR_STATES.includes(meant), meant)
    }
    for (const [said, meant] of Object.entries(words.checks)) {
      const number = seedPr({ branch: `feat/checks-${said}`, base: 'main', head: 'abc123', unresolved: 0, checks: said })
      assert.deepEqual([host.prReview(org, repo, number).checks, host.prReadiness(org, repo, number).checks], [meant, meant], said)
      assert.ok(CHECKS_STATES.includes(meant), meant)
    }
    for (const [said, meant] of Object.entries(words.decision)) {
      const number = seedPr({ branch: `feat/decision-${said}`, base: 'main', head: 'abc123', unresolved: 0, decision: said })
      assert.equal(host.prReadiness(org, repo, number).decision, meant, said)
      assert.ok(DECISIONS.includes(meant), meant)
    }
    for (const [said, meant] of Object.entries(words.mergeable)) {
      const number = seedPr({ branch: `feat/mergeable-${said}`, base: 'main', head: 'abc123', unresolved: 0, mergeable: said })
      assert.equal(host.prReadiness(org, repo, number).mergeable, meant, said)
      assert.ok(MERGEABLE.includes(meant), meant)
    }
    // Every rig word is one some host word reaches, so the vocabulary has no word nothing says.
    assert.deepEqual([...new Set(Object.values(words.state))].sort(), [...PR_STATES].sort())
    assert.deepEqual([...new Set(Object.values(words.checks))].sort(), [...CHECKS_STATES].sort())
    assert.deepEqual([...new Set(Object.values(words.decision))].sort(), [...DECISIONS].sort())
    assert.deepEqual([...new Set(Object.values(words.mergeable))].sort(), [...MERGEABLE].sort())
  })

  test(`${name}: a PR state the host has no rig word for fails the lookup`, () => {
    const { host, org, name: repo, seedPr } = setup()
    const number = seedPr({ branch: 'feat/odd', base: 'main', head: 'abc123', unresolved: 0, state: 'SHELVED' })
    assert.throws(() => host.prForBranch(org, repo, 'feat/odd'), err => err instanceof TrackerError && /SHELVED/.test(err.message))
    assert.throws(() => host.prByNumber(org, repo, number), TrackerError)
  })

  test(`${name}: a review or readiness field the host says in a word rig has none for is null, named in unread, and the rest is kept`, () => {
    const { host, org, name: repo, seedPr, said } = setup()
    const number = seedPr({ branch: 'feat/odd', base: 'main', head: 'abc123', unresolved: 2, checks: 'SHELVED' })
    assert.deepEqual(host.prReview(org, repo, number), { unresolved: 2, checks: null, unread: { checks: 'SHELVED' } })
    assert.deepEqual(host.prReadiness(org, repo, number), { draft: false, decision: null, requested: 0, mergeable: 'mergeable', head: 'abc123', checks: null, unread: { checks: 'SHELVED' } })
    const odd = seedPr({ branch: 'feat/odd-merge', base: 'main', head: 'def456', unresolved: 0, checks: said('checks', 'passing'), decision: 'SHELVED', mergeable: 'SHELVED' })
    assert.deepEqual(host.prReadiness(org, repo, odd), { draft: false, decision: null, requested: 0, mergeable: null, head: 'def456', checks: 'passing', unread: { decision: 'SHELVED', mergeable: 'SHELVED' } })
    assert.deepEqual(host.prReview(org, repo, odd), { unresolved: 0, checks: 'passing' }, 'unread only where a word was not read')
  })

  test(`${name}: a host that will not answer throws a TrackerError, and never reads as not found`, () => {
    const { org, name: repo, refusing } = setup()
    const host = refusing()
    for (const call of [
      () => host.repo(org, repo), () => host.repoExists(`${org}/${repo}`), () => host.prForBranch(org, repo, 'feat/x'),
      () => host.prsOnto(org, repo, 'main'), () => host.labels(org, repo), () => host.stacks(org, repo),
      () => host.pagesSite(org, repo), () => host.commitExists(org, repo, 'abc123'),
      () => host.createPr(org, repo, { branch: 'feat/x', base: 'main', title: 't', body: 'b' }),
    ]) assert.throws(call, TrackerError, String(call))
    // The two that have no not-found answer say they could not tell.
    assert.equal(host.prReview(org, repo, 1), null)
    assert.equal(host.prReadiness(org, repo, 1), null)
  })
}
