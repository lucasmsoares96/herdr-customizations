// Ctrl/Cmd-click on a pull request or issue URL in a terminal: when it belongs to the
// repo of the clicked terminal's folder (or its space's folder), open it in the space's
// repo-view tab, exactly as the Repository panel does. Anything else passes, so the
// browser opens as usual. Read-only: it only runs `git` and sets shared state.

import { spaces, panes, exec, run, shared, setShared } from "herdr";

// Forgejo: /pulls/N, /issues/N. GitHub: /pull/N, /issues/N.
const URL_RE = /^https?:\/\/([^/?#:]+)(?::\d+)?\/([^/?#]+)\/([^/?#]+)\/(pulls?|issues)\/(\d+)(?:[/?#]|$)/i;

// ssh://git@host[:port]/owner/repo.git, git@host:owner/repo.git, https://host/owner/repo
function parseRemote(url) {
  let host, path;
  const u = url.trim();
  if (/^[a-z+]+:\/\//i.test(u)) {
    const rest = u.replace(/^[a-z+]+:\/\//i, "").replace(/^[^@/]+@/, "");
    host = rest.split("/")[0].replace(/:\d+$/, "");
    path = rest.slice(rest.indexOf("/") + 1);
  } else {
    const rest = u.replace(/^[^@]+@/, "");
    host = rest.split(":")[0];
    path = rest.slice(host.length + 1);
  }
  const [owner, repo] = path.replace(/\.git$/, "").replace(/\/+$/, "").split("/").slice(-2);
  return host && owner && repo ? { host, owner, repo } : null;
}

// An ssh remote may name a Host alias from ~/.ssh/config: its HostName is the web host.
async function realHost(host) {
  if (/^[\d.]+$/.test(host) || host === "github.com") return host;
  try {
    const r = await exec("ssh", ["-G", host], { timeout: 5000 });
    return (r.code === 0 && /^hostname (\S+)$/m.exec(r.stdout)?.[1]) || host;
  } catch { return host; }
}

const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

// The repo (top folder and matching remote) of `cwd` whose forge web URL is host/owner/repo, else null.
async function repoAt(cwd, on, want) {
  const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on, timeout: 5000 });
  if (top.code !== 0) return null;
  const remotes = await exec("git", ["remote", "-v"], { cwd, on, timeout: 5000 });
  if (remotes.code !== 0) return null;
  const urls = new Set(remotes.stdout.split("\n").map((l) => l.split(/\s+/)[1]).filter(Boolean));
  for (const url of urls) {
    const r = parseRemote(url);
    if (!r || !same(r.owner, want.owner) || !same(r.repo, want.repo)) continue;
    if (same(r.host, want.host) || same(await realHost(r.host), want.host)) return { ...r, host: want.host, top: top.stdout.trim() };
  }
  return null;
}

// github.com is GitHub; /pull/N is GitHub's spelling, /pulls/N Forgejo's; otherwise a host
// `gh` is logged in to is GitHub Enterprise, anything else Forgejo (as the Repository panel).
async function forgeOf(host, kind) {
  if (host === "github.com") return "github";
  if (kind === "pull") return "github";
  if (kind === "pulls") return "forgejo";
  try { if ((await exec("gh", ["auth", "token", "--hostname", host], { timeout: 5000 })).code === 0) return "github"; } catch {}
  return "forgejo";
}

export async function handleLink({ link, source }) {
  try {
    const m = link?.kind === "url" ? URL_RE.exec(link.url ?? link.raw ?? "") : null;
    if (!m) return "pass";
    const want = { host: m[1], owner: m[2], repo: m[3].replace(/\.git$/, "") };
    const word = m[4].toLowerCase(), number = Number(m[5]);
    const space = spaces().find((s) => s.id === source?.space) ?? spaces().find((s) => s.active);
    if (!space) return "pass";
    const on = source?.machine ?? space.machine ?? null;
    const places = [...new Set([source?.cwd, space.folder].filter(Boolean))];
    let found = null;
    for (const cwd of places) { found = await repoAt(cwd, on, want); if (found) break; }
    if (!found) return "pass";

    const forge = await forgeOf(want.host, word);
    const api = forge === "github"
      ? `${want.host === "github.com" ? "https://api.github.com" : `https://${want.host}/api/v3`}/repos/${found.owner}/${found.repo}`
      : `https://${want.host}/api/v1/repos/${found.owner}/${found.repo}`;
    const repo = { api, host: want.host, forge, web: `https://${want.host}/${found.owner}/${found.repo}`, owner: found.owner, repo: found.repo, top: found.top, on };
    const pull = word.startsWith("pull");
    // repo-view reads the title (and the rest) from the forge itself.
    setShared("repository.item", { kind: pull ? "pull" : "issue", number, title: undefined, repo, at: Date.now() });

    const name = `#${number}`;
    const tabs = new Set((space.tabs ?? []).map((t) => t.id));
    const open = panes().find((p) => p.mod === "repo-view" && tabs.has(p.tab));
    if (open) { run("tab.select", { id: open.tab }); run("tab.rename", { id: open.tab, name }); }
    else run("tab.new", { space: space.id, name, mod: "repo-view", props: {} });
    return "handled";
  } catch {
    return "pass";
  }
}
