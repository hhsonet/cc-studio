'use strict';

const DAY_MS = 24 * 60 * 60 * 1000;
const COMMIT_PAGE = 100;

/**
 * How far a student got with one assignment, judged from their saved files.
 * 'none': no folder for it yet. 'started': the starter files are there, untouched. 'edited': they changed something.
 * `starter` and `files` are { relative/path: text } maps; `folder` is the assignment's folder in the student's workspace.
 */
function assignmentStatus(starter, files, folder) {
  const prefix = `${folder}/`;
  const mine = Object.entries(files || {}).filter(([p]) => p.startsWith(prefix)).map(([p, text]) => [p.slice(prefix.length), text]);
  if (mine.length === 0) return { status: 'none', files: 0 };
  const same = mine.length === Object.keys(starter).length && mine.every(([p, text]) => starter[p] === text);
  return { status: same ? 'started' : 'edited', files: mine.length };
}

/**
 * A student's recent activity in their linked repository (read-only): commit count, the latest commit, and which of
 * `folders` (assignment folders) exist in the repository. `fetchImpl` is injectable so tests never talk to GitHub.
 * Resolves to { state: 'ok' | 'empty' | 'missing' | 'reconnect' | 'error', ... } and never throws on a GitHub answer.
 */
async function githubActivity({ token, login, repo, folders = [], fetchImpl = fetch, now = Date.now() }) {
  const base = `https://api.github.com/repos/${encodeURIComponent(login)}/${encodeURIComponent(repo)}`;
  const get = async (path) => {
    const res = await fetchImpl(base + path, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'cc-studio' },
    });
    let body = null;
    try { body = await res.json(); } catch { /* empty body */ }
    return { status: res.status, ok: res.ok, body };
  };

  const commits = await get(`/commits?per_page=${COMMIT_PAGE}`);
  if (commits.status === 401) return { state: 'reconnect' };
  if (commits.status === 404) return { state: 'missing' };
  if (commits.status === 409) return { state: 'empty' }; // GitHub's answer for a repository with no commits
  if (!commits.ok || !Array.isArray(commits.body)) return { state: 'error' };

  const dates = commits.body.map((c) => c.commit && c.commit.author && c.commit.author.date).filter(Boolean);
  const out = {
    state: 'ok',
    commits: commits.body.length,
    more: commits.body.length >= COMMIT_PAGE, // there may be older commits than the ones counted
    last7: dates.filter((d) => now - Date.parse(d) <= 7 * DAY_MS).length,
    lastCommitAt: dates[0] || null,
    folders: [],
  };

  // Which assignment folders made it to GitHub. A failure here only leaves the list empty.
  if (folders.length) {
    const tree = await get('/git/trees/HEAD?recursive=1');
    if (tree.ok && tree.body && Array.isArray(tree.body.tree)) {
      const paths = tree.body.tree.filter((e) => e.type === 'blob').map((e) => e.path);
      out.folders = folders.filter((f) => paths.some((p) => p.startsWith(`${f}/`)));
    }
  }
  return out;
}

/** Run `fn` over `items` with at most `limit` in flight. Results keep the order of `items`. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

module.exports = { assignmentStatus, githubActivity, mapLimit };
