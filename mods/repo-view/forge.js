// Forge helpers for repo-view: the REST differences between GitHub and Forgejo, run
// and job timing, the small formatters, and how a token is found. Tokens are never
// stored or shared: they are read when needed and held in memory only.

import { exec, readTextFile, home } from "herdr";

export const FJ_KEYS = "Library/Application Support/Cyborus.forgejo-cli/keys.json";

export const FORGES = {
  github: {
    name: "GitHub",
    headers: (token) => ({ Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "herdr-forge-panel" }),
    blockers: (n) => `/issues/${n}/dependencies/blocked_by`,
    blocks: (n) => `/issues/${n}/dependencies/blocking`,
    jobs: (run) => `/actions/runs/${run.id}/jobs?per_page=100`,
    jobsOf: (json) => (json?.jobs ?? []).map((j) => ({ name: j.name, state: ghState(j.status, j.conclusion), url: j.html_url,
      started_at: j.started_at ?? null, ended_at: j.completed_at ?? null })),
    login: (host) => `run gh auth login${host === "github.com" ? "" : ` --hostname ${host}`}`,
    webBranch: (web, name) => `${web}/tree/${name}`,
    approve: "APPROVE",
    lineComments: (n) => `/pulls/${n}/comments?per_page=100`,
    mergeVerb: "PUT",
    mergeBody: (method) => ({ merge_method: method }),
  },
  forgejo: {
    name: "Forgejo",
    headers: (token) => ({ Authorization: `token ${token}`, Accept: "application/json" }),
    blockers: (n) => `/issues/${n}/dependencies`,
    blocks: (n) => `/issues/${n}/blocks`,
    jobs: null, // a Forgejo run's jobs come with the list
    login: () => "set FORGEJO_TOKEN or run fj auth login",
    webBranch: (web, name) => `${web}/src/branch/${name}`,
    approve: "APPROVED",
    lineComments: null, // Forgejo lists them per review
    mergeVerb: "POST",
    mergeBody: (method) => ({ Do: method }),
  },
};
export const forgeOf = (repo) => FORGES[repo?.forge] ?? FORGES.forgejo;

export const RUN_ORDER = ["running", "waiting", "failure", "cancelled", "success", "skipped"];
export const RUN_LABEL = { running: "running", waiting: "queued", failure: "failed", cancelled: "cancelled", success: "success", skipped: "skipped" };
export function ghState(status, conclusion) {
  if (status !== "completed") return status === "in_progress" ? "running" : "waiting";
  if (["failure", "timed_out", "startup_failure", "action_required"].includes(conclusion)) return "failure";
  if (conclusion === "cancelled" || conclusion === "stale") return "cancelled";
  if (conclusion === "skipped") return "skipped";
  return "success";
}
export const runState = (r) => r.state ?? RUN_ORDER.find((s) => (r.jobs ?? []).some((j) => j.state === s) || (s === "waiting" && r.pending)) ?? "waiting";

export const pad = (n) => String(n).padStart(2, "0");
export const secs = (from, to) => { const a = Date.parse(from ?? ""), b = to ? Date.parse(to) : Date.now(); return Number.isFinite(a) && Number.isFinite(b) && b >= a ? (b - a) / 1000 : null; };
export const took = (s) => { s = Math.round(s); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60; return h ? `${h}h ${pad(m)}m` : m ? `${m}m ${pad(s % 60)}s` : `${s}s`; };
export const clock = (s) => { s = Math.max(0, Math.floor(s)); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60; return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`; };
export const duration = (s) => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60); return h ? `${h}h ${pad(m)}m` : m ? `${m}m` : `${s}s`; };
export const hex = (c) => `#${(c ?? "888888").replace(/^#/, "").slice(0, 6)}`;
export const ago = (iso) => {
  const d = (Date.now() - Date.parse(iso)) / 1000;
  if (!(d >= 0)) return "";
  return d < 3600 ? `${Math.max(1, Math.round(d / 60))}m` : d < 86400 ? `${Math.round(d / 3600)}h` : d < 86400 * 60 ? `${Math.round(d / 86400)}d` : `${Math.round(d / 86400 / 30)}mo`;
};
export const parentOf = (body) => Number(/^\s*Parte de #(\d+)/m.exec(body ?? "")?.[1]) || null;

// Seconds during which at least one job ran (the union of the jobs' spans).
function busyTime(jobs) {
  const spans = jobs.map((j) => [Date.parse(j.started_at), j.ended_at ? Date.parse(j.ended_at) : Date.now()])
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b >= a).sort((x, y) => x[0] - y[0]);
  if (!spans.length) return null;
  let total = 0, cur = spans[0].slice();
  for (const [a, b] of spans.slice(1)) {
    if (a > cur[1]) { total += cur[1] - cur[0]; cur = [a, b]; } else cur[1] = Math.max(cur[1], b);
  }
  return (total + cur[1] - cur[0]) / 1000;
}
export function runTime(r) {
  const state = runState(r);
  const jobs = (r.jobs ?? []).filter((j) => j.started_at && j.state !== "skipped" && j.state !== "waiting");
  const first = jobs.length ? jobs.map((j) => j.started_at).sort()[0] : r.started_at;
  if (state === "running") return { kind: "running", s: secs(first), exec: jobs.length ? busyTime(jobs) : null };
  if (state === "waiting") {
    const ends = jobs.map((j) => j.ended_at).filter(Boolean).sort();
    return { kind: "queued", s: secs(ends.pop() ?? r.created_at) };
  }
  const end = (jobs.length ? jobs.map((j) => j.ended_at).filter(Boolean).sort().pop() : r.ended_at) ?? r.updated_at;
  return { kind: "took", s: secs(first, end), exec: jobs.length ? busyTime(jobs) : null };
}

export function stored(name, fallback) {
  try { const v = JSON.parse(localStorage.getItem(name) ?? "null"); return v && typeof v === "object" ? v : fallback; } catch { return fallback; }
}
export function store(name, value) {
  try { localStorage.setItem(name, JSON.stringify(value)); } catch {}
}

const person = (u) => (u ? { login: u.login } : null);
export const slim = (i, body = false) => ({
  number: i.number, title: i.title, state: i.state, draft: i.draft, merged: i.merged ?? Boolean(i.merged_at),
  html_url: i.html_url, created_at: i.created_at, updated_at: i.updated_at, comments: i.comments,
  user: person(i.user), assignees: (i.assignees ?? []).map(person),
  labels: (i.labels ?? []).map((l) => ({ name: l.name, color: l.color })),
  milestone: i.milestone ? { title: i.milestone.title } : null,
  pull_request: i.pull_request ? {} : null,
  mergeable: i.mergeable, mergeable_state: i.mergeable_state,
  head: i.head ? { ref: i.head.ref, label: i.head.label, repo: { full_name: i.head.repo?.full_name } } : undefined,
  base: i.base ? { ref: i.base.ref, repo: { full_name: i.base.repo?.full_name } } : undefined,
  ...(body ? { body: i.body } : {}),
});
export const slimRef = (n) => ({ number: n.number, title: n.title, state: n.state });
export const slimComment = (c) => ({ id: c.id, body: c.body, created_at: c.created_at, updated_at: c.updated_at, user: person(c.user) });

// Reviews and review line comments, in one shape for both forges.
const REVIEW_STATE = { APPROVED: "approved", REQUEST_CHANGES: "changes", CHANGES_REQUESTED: "changes", COMMENT: "comment", COMMENTED: "comment", DISMISSED: "dismissed" };
export const slimReview = (r) => ({ k: "review", id: r.id, state: r.dismissed ? "dismissed" : REVIEW_STATE[r.state] ?? null, body: r.body ?? "",
  at: r.submitted_at ?? r.created_at, user: person(r.user), count: r.comments_count ?? null });
export const slimLine = (c) => ({ k: "line", id: c.id, body: c.body ?? "", path: c.path, line: c.line ?? c.original_line ?? c.position ?? c.original_position ?? null,
  at: c.created_at, user: person(c.user), review: c.pull_request_review_id ?? null });
export const evComment = (c) => ({ k: "comment", id: c.id, body: c.body ?? "", at: c.created_at, upd: c.updated_at, user: person(c.user) });
// Issue comments, reviews and line comments in one chronological list (reviews with
// neither a verdict nor text are just wrappers of line comments: left out).
export const timelineOf = (comments, reviews, lines) => [...comments.map(evComment),
  ...reviews.filter((r) => r.state && (r.state !== "comment" || r.body.trim())), ...lines]
  .sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));

async function env(name) {
  try {
    const r = await exec("sh", ["-c", `printf %s "$${name}"`]);
    return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
  } catch { return null; }
}
async function fjToken(host) {
  try {
    const raw = await readTextFile(`${home()}/${FJ_KEYS}`);
    return (raw && JSON.parse(raw)?.hosts?.[host]?.token) || null;
  } catch { return null; }
}
export async function findToken(forge, host) {
  let token = null;
  if (forge === "github") {
    if (host === "github.com") token = (await env("GH_TOKEN")) || (await env("GITHUB_TOKEN"));
    if (!token) {
      try {
        const r = await exec("gh", ["auth", "token", "--hostname", host]);
        if (r.code === 0 && r.stdout.trim()) token = r.stdout.trim();
      } catch {}
    }
  } else token = (await env("FORGEJO_TOKEN")) || (await fjToken(host));
  return token;
}
