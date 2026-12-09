// The two shapes a ticket key comes in. `PROJ-42` is held by Jira and Linear alike, so its shape
// cannot say which tracker holds it (bin/trackers.mjs routes it by rig.json). `owner/repo#n` is
// GitHub's, and names the repo it lives in.
export const isProjectKey = k => /^[A-Z][A-Z0-9]+-\d+$/.test(k)
export const isGithubKey = k => /^[\w.-]+\/[\w.-]+#\d+$/.test(k)
