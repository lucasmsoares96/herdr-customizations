// The detail of what is picked in the Repository panel (mod "repository"), shown as a
// tab in the main area: an issue or pull request (body, comments, dependencies, time
// tracking), a workflow run (its jobs and durations) or a branch. What to show comes
// through shared "repository.item":
// { kind: "issue" | "pull" | "run" | "branch", repo: {api, host, forge, web, owner, repo, top, on},
//   number?, title?, run?, branch?: {name, pr, tree}, at }.
// Issue timers live in shared "repository.timers" (the panel's rows and this tab both drive them).

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, TextView, TextareaState, Textarea } from "gpui-base";
import { spaces, panes, exec, theme, run, openOverlay, checking, window, notify, shared, setShared } from "herdr";
import { FORGES, forgeOf, runState, runTime, RUN_LABEL, secs, took, clock, duration, hex, ago, parentOf, stored, store, slim, slimRef, slimComment, slimReview, slimLine, evComment, timelineOf, findToken } from "./forge.js";

const KEEP_DETAILS = 120;

export default class RepoView extends View {
  init(_props, cx) {
    this.shown = null; // `at` of the item on screen
    this.d = null; // issue/PR detail: { item, pull, comments, blockers, blocks, spent, loading, cached, error }
    this.runData = null; this.info = null; this.trees = {};
    this.tokens = {};
    this.timers = shared("repository.timers") ?? {};
    this.sending = new Set();
    this.busy = null; // the write in flight (one at a time): "comment" | "approve" | "changes" | "merge"
    this.method = "merge"; this.confirm = false; // merge method chosen, and whether its confirmation is showing
    this.box = TextareaState.new({ placeholder: "Write a comment or a review message…", rows: 4 });
    if (checking()) return;
    // A running timer's clock, or a running run's: data, once a second, only while one runs.
    cx.timer.every(1000, (cx) => {
      const it = shared("repository.item");
      if (Object.values(this.timers).some((x) => x.started) || (it?.kind === "run" && this.runData && runState(this.runData) === "running")) cx.notify();
    });
    cx.timer.every(30000, (cx) => { const it = shared("repository.item"); if (it && (it.kind === "issue" || it.kind === "pull")) this.load(it, cx, true); });
  }

  // ---- forge access ----

  get(repo, path) { return this.call(repo, "GET", path); }

  // Any request to the forge. Writes are never retried after a network failure (they
  // may have gone through); a 401 re-reads the token once.
  async call(repo, method, path, body) {
    const f = forgeOf(repo), k = `${repo.forge}|${repo.host}`, write = method !== "GET";
    const send = async (token) => fetch(`${repo.api}${path}`, write
      ? { method, headers: { ...f.headers(token), "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) }
      : { headers: f.headers(token) });
    this.tokens[k] ??= await findToken(repo.forge ?? "forgejo", repo.host);
    if (!this.tokens[k]) throw new Error(`No ${f.name} token for ${repo.host}: ${f.login(repo.host)}`);
    let res;
    for (let attempt = 1; ; attempt++) {
      try {
        res = await send(this.tokens[k]);
        if (res.status === 401 && attempt === 1) {
          const old = this.tokens[k];
          this.tokens[k] = await findToken(repo.forge ?? "forgejo", repo.host);
          if (this.tokens[k] && this.tokens[k] !== old) continue;
        }
        break;
      } catch (e) {
        if (!write && attempt < 3) continue;
        throw new Error(`Couldn't reach ${repo.host}`);
      }
    }
    if (!res.ok) {
      let why = "";
      try { why = JSON.parse(await res.text())?.message ?? ""; } catch {}
      if (res.status === 401) { delete this.tokens[k]; throw new Error(`${f.name} refused the token (401)`); }
      throw new Error(`${f.name} answered ${res.status}${why ? `: ${why}` : ""}`);
    }
    if (!write) return res.json();
    const text = await res.text();
    try { return text ? JSON.parse(text) : null; } catch { return null; }
  }

  async readDetail(repo, n, isPull) {
    const f = forgeOf(repo), k = `${repo.api}#${n}`;
    const [item, comments, blockers, blocks, early] = await Promise.all([
      this.get(repo, `/issues/${n}`), this.get(repo, `/issues/${n}/comments`),
      this.get(repo, f.blockers(n)).catch(() => []), this.get(repo, f.blocks(n)).catch(() => []),
      isPull === true ? this.get(repo, `/pulls/${n}`).catch(() => null) : Promise.resolve(undefined),
    ]);
    const times = repo.forge === "forgejo" ? await this.get(repo, `/issues/${n}/times`).catch(() => null) : null;
    let pull = early;
    if (pull === undefined) pull = isPull !== false && item.pull_request ? await this.get(repo, `/pulls/${n}`).catch(() => null) : null;
    const spent = {};
    for (const x of times ?? []) spent[x.user_name ?? "?"] = (spent[x.user_name ?? "?"] ?? 0) + (x.time ?? 0);
    let events = timelineOf(comments, [], []);
    if (pull || item.pull_request) {
      const reviews = await this.get(repo, `/pulls/${n}/reviews`).then((r) => r.map(slimReview)).catch(() => []);
      let lines = [];
      if (f.lineComments) lines = await this.get(repo, f.lineComments(n)).then((r) => r.map(slimLine)).catch(() => []);
      else lines = (await Promise.all(reviews.filter((r) => r.count > 0).slice(0, 30).map((r) =>
        this.get(repo, `/pulls/${n}/reviews/${r.id}/comments`).then((c) => c.map(slimLine)).catch(() => [])))).flat();
      events = timelineOf(comments, reviews, lines);
    }
    const d = { item: slim(item, true), pull: pull ? slim(pull) : null, comments: comments.map(slimComment), events, blockers: blockers.map(slimRef), blocks: blocks.map(slimRef),
      spent: times ? Object.entries(spent).map(([user, seconds]) => ({ user, seconds })).sort((a, b) => b.seconds - a.seconds) : null };
    store(`detail:${k}`, d);
    const seen = stored("details", {});
    delete seen[k]; seen[k] = Date.now();
    for (const old of Object.keys(seen).slice(0, -KEEP_DETAILS)) { delete seen[old]; try { localStorage.removeItem(`detail:${old}`); } catch {} }
    store("details", seen);
    return d;
  }

  async readTrees(repo) {
    const list = await exec("git", ["worktree", "list", "--porcelain"], { cwd: repo.top, on: repo.on });
    const out = {};
    if (list.code === 0) for (const block of list.stdout.split(/\n\n+/)) {
      const lines = block.split("\n");
      const path = lines.find((l) => l.startsWith("worktree "))?.slice(9);
      const branch = lines.find((l) => l.startsWith("branch "))?.slice(7).replace(/^refs\/heads\//, "");
      if (path && branch) out[branch] = path;
    }
    this.trees = out;
  }

  // quiet: a background refresh, which keeps what is shown until the answer comes.
  load(it, cx, quiet = false) {
    const at = it.at, repo = it.repo;
    const alive = () => shared("repository.item")?.at === at;
    if (!quiet) { this.d = null; this.runData = null; this.info = null; this.confirm = false; this.box.set_value(""); }
    if (it.kind === "issue" || it.kind === "pull") {
      if (!quiet) {
        const cached = stored(`detail:${repo.api}#${it.number}`, null);
        this.d = cached ? { ...cached, loading: true, cached: true } : { item: null, pull: null, comments: [], blockers: [], blocks: [], loading: true, cached: false };
      }
      cx.spawn(async (cx) => {
        try {
          const d = await this.readDetail(repo, it.number, it.kind === "pull" ? true : undefined);
          if (!alive()) return;
          this.d = { ...d, loading: false, cached: true };
          if (d.pull?.head?.ref) await this.readTrees(repo).catch(() => {});
        } catch (e) { if (alive()) this.d = { ...(this.d ?? { item: null, pull: null, comments: [], blockers: [], blocks: [] }), loading: false, error: String(e.message ?? e) }; }
        cx.notify();
      });
    } else if (it.kind === "run") {
      this.runUpd = it.run?.updated_at;
      this.runData = it.run;
    } else if (it.kind === "branch") {
      this.info = { loading: true, commit: null };
      cx.spawn(async (cx) => {
        await this.readTrees(repo).catch(() => {});
        try {
          const b = await this.get(repo, `/branches/${encodeURIComponent(it.branch.name).replace(/%2F/g, "/")}`);
          if (!alive()) return;
          const c = b.commit ?? {};
          this.info = { loading: false, commit: {
            sha: (c.sha ?? c.id ?? "").slice(0, 8), message: (c.commit?.message ?? c.message ?? "").split("\n")[0],
            author: c.commit?.author?.name ?? c.author?.name ?? "", at: c.commit?.author?.date ?? c.timestamp ?? null } };
        } catch (e) { if (alive()) this.info = { loading: false, commit: null, error: String(e.message ?? e) }; }
        cx.notify();
      });
    }
    // GitHub's runs list has no jobs: read them for the run on screen.
    if (it.kind === "run" && it.run?.jobs === null && forgeOf(repo).jobs) {
      cx.spawn(async (cx) => {
        try {
          const jobs = forgeOf(repo).jobsOf(await this.get(repo, forgeOf(repo).jobs(it.run)));
          if (alive()) this.runData = { ...it.run, jobs };
        } catch {}
        cx.notify();
      });
    }
  }

  // ---- opening another item in this same tab ----

  openRef(it, name, cx) {
    const cur = shared("repository.item");
    if (!cur) return;
    setShared("repository.item", { ...it, repo: cur.repo, at: Date.now() });
    const space = spaces().find((s) => s.active), tabs = new Set((space?.tabs ?? []).map((t) => t.id));
    const mine = panes().find((p) => p.mod === "repo-view" && tabs.has(p.tab));
    if (mine) run("tab.rename", { id: mine.tab, name });
  }

  browse(url) {
    const p = window()?.platform;
    if (p === "windows") exec("cmd", ["/c", "start", "", url]);
    else exec(p === "macos" ? "open" : "xdg-open", [url]);
  }

  // The space whose first terminal is in this checkout (or below it).
  spaceAt(path, repo) {
    const first = {};
    for (const p of panes()) if (p.cwd && !(p.tab in first)) first[p.tab] = p.cwd;
    const inside = (p) => p === path || p?.startsWith(path + "/");
    const nested = Object.values(this.trees).filter((p) => p !== path && p.startsWith(path + "/"));
    return spaces().find((s) => {
      const at = (s.tabs ?? []).map((t) => first[t.id]).find(Boolean) || s.folder;
      return (s.machine ?? null) === (repo.on ?? null) && inside(at) && !nested.some((n) => at === n || at.startsWith(n + "/"));
    }) ?? null;
  }

  // A branch: go to its space, open one at its worktree, or make the worktree
  // (fetching the branch first so the shipped dialog checks it out instead of a new one).
  workOn(ref, repo, cx) {
    if (!ref) return;
    const path = this.trees[ref];
    if (path) {
      const s = this.spaceAt(path, repo);
      if (s) run("space.select", { id: s.id });
      else run("space.new", { folder: path, machine: repo.on ?? "" });
      return;
    }
    this.note = `Fetching ${ref}…`;
    cx.spawn(async (cx) => {
      const fetched = await exec("git", ["fetch", "origin", `${ref}:${ref}`], { cwd: repo.top, on: repo.on, timeout: 120000 });
      const local = await exec("git", ["show-ref", "--verify", "--quiet", `refs/heads/${ref}`], { cwd: repo.top, on: repo.on });
      if (local.code !== 0) { this.note = `Couldn't fetch ${ref}: ${(fetched.stderr || fetched.stdout).trim()}`; cx.notify(); return; }
      this.note = null;
      const space = spaces().find((s) => s.active);
      openOverlay({ mod: "worktree", kind: "dialog", width: 440, height: 260, props: { space: space?.id, folder: repo.top, action: "new", branch: ref } });
      cx.spawn(async (cx) => { await this.readTrees(repo).catch(() => {}); cx.notify(); });
      cx.notify();
    });
    cx.notify();
  }

  // ---- writes: comment, review, merge ----

  // One at a time. After it, the PR's detail is read again and the result notified.
  write(kind, it, cx) {
    if (this.busy) return;
    const repo = it.repo, n = it.number, f = forgeOf(repo), text = this.box.value().trim();
    let method = "POST", path, body, ok, what, clear = true;
    if (kind === "comment") {
      if (!text) return;
      path = `/issues/${n}/comments`; body = { body: text }; ok = "Comment posted"; what = "post the comment";
    } else if (kind === "approve" || kind === "changes") {
      if (kind === "changes" && !text) { notify({ title: "Say what to change", body: "Write it in the box first: a change request needs a message.", level: "warning", timeout: 5000 }); return; }
      path = `/pulls/${n}/reviews`; body = { event: kind === "approve" ? f.approve : "REQUEST_CHANGES", ...(text ? { body: text } : {}) };
      ok = kind === "approve" ? "Approved" : "Changes requested"; what = kind === "approve" ? "approve" : "request changes";
    } else if (kind === "merge") {
      method = f.mergeVerb; path = `/pulls/${n}/merge`; body = f.mergeBody(this.method); ok = "Merged"; what = "merge"; clear = false;
    } else return;
    this.busy = kind; this.confirm = false;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await this.call(repo, method, path, body);
        if (clear) this.box.set_value("");
        notify({ title: typeof r?.message === "string" && r.message ? r.message : ok, body: `#${n}${it.title ? ` ${it.title}` : ""}`, level: "success", timeout: 4000 });
        const cur = shared("repository.item");
        if (cur?.at === it.at) this.load(cur, cx, true);
      } catch (e) {
        notify({ title: `Couldn't ${what}`, body: String(e.message ?? e), level: "error", timeout: 8000 });
      }
      this.busy = null;
      cx.notify();
    });
  }

  // Cancel a queued or running run. Forgejo's list knows runs by number: its id is looked up.
  cancelRun(it, cx) {
    if (this.busy) return;
    const repo = it.repo, r = it.run;
    this.busy = "cancel"; this.confirm = false;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        let id = r.id;
        if (repo.forge !== "github") {
          const got = await this.call(repo, "GET", `/actions/runs?run_number=${r.number}&limit=1`);
          id = got?.workflow_runs?.find((x) => (x.index_in_repo ?? x.run_number) === r.number)?.id ?? got?.workflow_runs?.[0]?.id;
          if (!id) throw new Error(`Run #${r.number} not found`);
        }
        await this.call(repo, "POST", `/actions/runs/${id}/cancel`);
        notify({ title: "Run cancelled", body: `#${r.number} ${r.title ?? r.workflow ?? ""}`, level: "success", timeout: 4000 });
        setShared("repository.reload", Date.now());
      } catch (e) {
        notify({ title: "Couldn't cancel the run", body: String(e.message ?? e), level: "error", timeout: 8000 });
      }
      this.busy = null;
      cx.notify();
    });
  }

  // ---- time tracking (Forgejo): timers are shared with the panel ----

  elapsed(x) { return (x.acc ?? 0) + (x.started ? (Date.now() - x.started) / 1000 : 0); }
  saveTimers() { setShared("repository.timers", this.timers); }

  startTimer(i, repo, cx) {
    const now = Date.now();
    for (const x of Object.values(this.timers)) if (x.started) { x.acc = this.elapsed(x); x.started = null; }
    const k = `${repo.api}#${i.number}`;
    const x = this.timers[k] ?? { key: k, api: repo.api, host: repo.host, forge: repo.forge ?? "forgejo", web: repo.web, number: i.number, title: i.title, first: now, acc: 0 };
    x.started = now; x.error = null; x.title = i.title ?? x.title;
    this.timers[k] = x;
    this.saveTimers();
    cx.notify();
  }

  pauseTimer(k, cx) {
    const x = this.timers[k];
    if (!x?.started) return;
    x.acc = this.elapsed(x); x.started = null;
    this.saveTimers();
    cx.notify();
  }

  discardTimer(k, cx) { delete this.timers[k]; this.saveTimers(); cx.notify(); }

  // Stop it and send its whole time to the issue as one tracked-time entry.
  finishTimer(k, cx) {
    const x = this.timers[k];
    if (!x || this.sending.has(k)) return;
    if (x.started) { x.acc = this.elapsed(x); x.started = null; }
    const seconds = Math.round(x.acc);
    this.saveTimers();
    if (seconds < 1) { this.discardTimer(k, cx); return; }
    this.sending.add(k);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const send = async (token) => fetch(`${x.api}/issues/${x.number}/times`, {
          method: "POST",
          headers: { ...FORGES.forgejo.headers(token), "Content-Type": "application/json" },
          body: JSON.stringify({ time: seconds, created: new Date(x.first).toISOString() }),
        });
        const tk = `${x.forge}|${x.host}`;
        this.tokens[tk] ??= await findToken(x.forge, x.host);
        const token = this.tokens[tk];
        if (!token) throw new Error(`No Forgejo token for ${x.host}`);
        let res = await send(token);
        if (res.status === 401) {
          const fresh = await findToken(x.forge, x.host);
          this.tokens[tk] = fresh;
          if (fresh && fresh !== token) res = await send(fresh);
        }
        if (!res.ok) {
          let why = "";
          try { why = JSON.parse(await res.text())?.message ?? ""; } catch {}
          throw new Error(`Forgejo answered ${res.status}${why ? `: ${why}` : ""}`);
        }
        delete this.timers[k];
        this.saveTimers();
        notify({ title: `${duration(seconds)} sent to #${x.number}`, body: x.title, level: "success", timeout: 4000 });
        const it = shared("repository.item");
        if (it?.repo?.api === x.api && it.number === x.number) this.load(it, cx, true);
      } catch (e) {
        if (this.timers[k]) { this.timers[k].error = String(e.message ?? e); this.saveTimers(); }
      }
      this.sending.delete(k);
      cx.notify();
    });
  }

  // ---- drawing ----

  iconButton(id, icon, tip, color, t, action) {
    return div().id(id).size(22).flex().flex_none().items_center().justify_center().rounded(5).cursor_pointer().text_color(color)
      .hover((s) => s.bg(t.raised)).tooltip(tip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); action(cx); })
      .child(svg(`mods/repository/${icon}.svg`).size(12));
  }

  timerControls(i, repo, t) {
    const k = `${repo.api}#${i.number}`, x = this.timers[k];
    if (!x) return h_flex().flex_none().child(this.iconButton("tm-start", "play", "Start tracking time", t.dim, t, (cx) => this.startTimer(i, repo, cx)));
    const sending = this.sending.has(k);
    return h_flex().flex_none().gap(1).items_center()
      .child(div().flex_none().px(4).text_size(11).font_family("JetBrains Mono").text_color(x.error ? t.ansi1 : x.started ? t.accent : t.muted)
        .tooltip(x.error ? `Not sent: ${x.error}` : x.started ? "Tracking" : "Paused").child(sending ? "sending…" : clock(this.elapsed(x))))
      .child(x.started
        ? this.iconButton("tm-pause", "pause", "Pause", t.accent, t, (cx) => this.pauseTimer(k, cx))
        : this.iconButton("tm-resume", "play", "Resume", t.muted, t, (cx) => this.startTimer(i, repo, cx)))
      .child(this.iconButton("tm-stop", "stop", "Stop and send the time to Forgejo", t.ansi1, t, (cx) => this.finishTimer(k, cx)));
  }

  chip(label, t) {
    const c = hex(label.color);
    return div().flex_none().px(5).h(16).flex().items_center().rounded(4).text_size(10)
      .border_1().border_color(c + "88").bg(c + "26").text_color(t.foreground).child(label.name);
  }

  button(id, label, t, action, primary = false) {
    return div().id(id).h(26).px(10).flex().flex_none().items_center().rounded(6).text_size(11.5).cursor_pointer()
      .bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground)
      .hover((s) => s.bg(primary ? t.solid : t.hover)).on_click(action).child(label);
  }

  // A button that does nothing, with why (tooltip) when given.
  off(id, label, t, why) {
    return div().id(id).h(26).px(10).flex().flex_none().items_center().rounded(6).text_size(11.5).opacity(0.45).cursor_not_allowed()
      .bg(t.raised).text_color(t.foreground).when(Boolean(why), (el) => el.tooltip(why)).child(label);
  }

  // Active unless `blocked` (a reason string, or true for no reason).
  act(id, label, t, blocked, action, primary = false) {
    return blocked ? this.off(id, label, t, typeof blocked === "string" ? blocked : null) : this.button(id, label, t, action, primary);
  }

  // Merge: method, then a confirmation step before anything is sent.
  mergeBox(it, i, pull, t) {
    const closed = pull.merged || i.state !== "open", busy = Boolean(this.busy);
    const why = pull.merged ? "Already merged" : i.state !== "open" ? "Closed" : pull.draft ? "Draft: mark it ready first"
      : pull.mergeable === false ? "Not mergeable: conflicts with the base branch" : null;
    const hint = !why && pull.mergeable_state === "blocked" ? "GitHub reports the merge as blocked (required reviews or checks); it may refuse." : !why && pull.mergeable_state === "behind" ? "Behind the base branch." : null;
    const METHODS = ["merge", "squash", "rebase"];
    return v_flex().gap(6)
      .child(h_flex().gap(6).items_center().flex_wrap()
        .child(h_flex().flex_none().rounded(6).border_1().border_color(t.border).overflow_hidden()
          .children(METHODS.map((m) => div().id(`mm-${m}`).h(24).px(9).flex().items_center().text_size(11.5)
            .bg(this.method === m ? t.solid : t.background).text_color(this.method === m ? t.solid_foreground : t.muted)
            .when(!closed && !busy, (el) => el.cursor_pointer().on_click((_e, cx) => { this.method = m; this.confirm = false; cx.notify(); }))
            .child(m))))
        .child(this.confirm && !why ? null : this.act("merge", "Merge…", t, why ?? (busy ? "Another request is in flight" : false), (_e, cx) => { this.confirm = true; cx.notify(); }, true))
        .when(Boolean(why), (el) => el.child(div().min_w(0).text_size(11).text_color(closed ? t.dim : t.ansi1).child(why))))
      .when(this.confirm && !why, (el) => el.child(h_flex().gap(6).items_center().flex_wrap().p(6).rounded(6).bg(t.raised)
        .child(div().min_w(0).text_size(11.5).child(`${this.method === "merge" ? "Merge" : this.method === "squash" ? "Squash and merge" : "Rebase and merge"} #${i.number} into ${pull.base?.ref ?? "base"}? This can't be undone.`))
        .child(this.act("merge-go", busy ? "Merging…" : "Confirm merge", t, busy, (_e, cx) => this.write("merge", it, cx), true))
        .child(this.button("merge-no", "Cancel", t, (_e, cx) => { this.confirm = false; cx.notify(); }))))
      .when(Boolean(hint), (el) => el.child(div().text_size(11).text_color(t.dim).child(hint)));
  }

  // Comment box with Comment, Approve, Request changes.
  replyBox(it, i, pull, t) {
    const busy = Boolean(this.busy), review = Boolean(pull) && i.state === "open" && !pull.merged;
    const wait = busy ? "Another request is in flight" : false;
    return v_flex().mt(12).gap(6)
      .child(div().p(6).rounded(7).border_1().border_color(t.input).bg(t.surface)
        .child(Textarea.new(this.box).w_full().h(84).text_size(12.5).text_color(t.foreground)))
      .child(h_flex().gap(6).items_center().flex_wrap()
        .child(this.act("comment", this.busy === "comment" ? "Sending…" : "Comment", t, wait, (_e, cx) => this.write("comment", it, cx), true))
        .when(review, (el) => el
          .child(this.act("approve", this.busy === "approve" ? "Sending…" : "Approve", t, wait, (_e, cx) => this.write("approve", it, cx)))
          .child(this.act("changes", this.busy === "changes" ? "Sending…" : "Request changes", t, wait, (_e, cx) => this.write("changes", it, cx)))));
  }

  event(e, t) {
    const who = e.user?.login ?? "";
    const verdict = { approved: ["approved", t.ansi2], changes: ["requested changes", t.ansi1], comment: ["reviewed", t.dim], dismissed: ["review dismissed", t.dim] }[e.state];
    return v_flex().mt(6).p(8).gap(4).rounded(7).border_1().border_color(e.state === "changes" ? t.ansi1 + "88" : e.state === "approved" ? t.ansi2 + "88" : t.border).text_size(13)
      .child(h_flex().gap(6).items_center().flex_wrap().text_size(11).text_color(t.dim)
        .child(div().child(who))
        .when(e.k === "review" && Boolean(verdict), (el) => el.child(div().font_semibold().text_color(verdict[1]).child(verdict[0])))
        .when(e.k === "line", (el) => el.child(div().min_w(0).truncate().font_family("JetBrains Mono").text_color(t.muted).child(`${e.path ?? ""}${e.line ? `:${e.line}` : ""}`)))
        .child(div().child(`· ${ago(e.at)}`)))
      .when(Boolean(e.body?.trim()), (el) => el.child(TextView.markdown(`ev-${e.k}-${e.id}-${e.upd ?? ""}`, e.body).w_full()));
  }

  section(title, t) { return div().pt(10).pb(3).text_size(10.5).font_semibold().text_color(t.dim).child(title); }

  ref(n, t) {
    return h_flex().id(`ref-${n.number ?? n}`).gap(6).px(6).h(22).items_center().rounded(5).cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { this.openRef({ kind: "issue", number: n.number ?? n, title: n.title }, `#${n.number ?? n}${n.title ? ` ${n.title}` : ""}`, cx); cx.notify(); })
      .child(div().flex_none().text_color(n.state === "closed" ? t.dim : t.foreground).child(`#${n.number ?? n}`))
      .child(div().flex_1().min_w(0).truncate().text_color(n.state === "closed" ? t.dim : t.foreground).child(n.title ?? ""))
      .when(Boolean(n.state), (el) => el.child(div().flex_none().text_size(10).text_color(n.state === "closed" ? t.ansi2 : t.blocked).child(n.state)));
  }

  stateMark(state, t, size = 12) {
    if (state === "running") return svg("mods/workspace-chrome/spinner.svg").size(size).flex_none().text_color(t.working).spin(900);
    const glyph = { success: "✓", failure: "✕", cancelled: "⊘", skipped: "–", waiting: "○" }[state] ?? "○";
    const color = { success: t.ansi2, failure: t.ansi1, waiting: t.blocked }[state] ?? t.dim;
    return div().w(size).flex_none().text_size(size).text_color(color).child(glyph);
  }

  // The bar on top: what it is, plus its actions.
  bar(t, title, ...actions) {
    return h_flex().h(36).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border)
      .child(div().flex_1().min_w(0).truncate().font_semibold().child(title))
      .children(actions.filter(Boolean));
  }

  body(t, id, ...children) {
    return div().flex_1().min_h(0).relative()
      .child(v_flex().id(id).absolute().inset_0().overflow_y_scroll().px(20).py(14).gap(2).children(children.filter(Boolean)))
      .child(Scrollbar.vertical(id).absolute().inset_0());
  }

  issueView(it, t) {
    const repo = it.repo, d = this.d ?? { item: null, comments: [], blockers: [], blocks: [] }, i = d.item, pull = d.pull;
    const parent = parentOf(i?.body);
    const openBlockers = d.blockers.filter((b) => b.state === "open");
    const ref = pull?.head?.ref;
    const sameRepo = pull && pull.head?.repo?.full_name === pull.base?.repo?.full_name;
    const tree = ref ? this.trees[ref] : null;
    const space = tree ? this.spaceAt(tree, repo) : null;
    const head = i ?? { number: it.number, title: it.title };
    const events = d.events ?? d.comments.map(evComment);
    const tracks = repo.forge === "forgejo" && Boolean(i) && !pull && !i.pull_request;
    return v_flex().size_full().min_h(0)
      .child(this.bar(t, `#${head.number} ${head.title ?? ""}`,
        d.loading ? svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.dim).spin(900) : null,
        tracks ? this.timerControls(i, repo, t) : null,
        this.button("copy", "Copy #", t, (_e, cx) => cx.write_to_clipboard(`#${head.number}`)),
        i ? this.button("browser", "Open in browser", t, () => this.browse(i.html_url)) : null))
      .child(this.body(t, "repo-view-detail",
        !i ? div().text_color(t.dim).child(d.error || "Loading…") : null,
        i ? h_flex().gap(6).items_start().text_size(16).font_semibold()
          .child(div().flex_none().text_color(t.dim).child(`#${i.number}`))
          .child(div().flex_1().min_w(0).child(i.title)) : null,
        i ? h_flex().pt(4).gap(6).items_center().flex_wrap().text_size(11).text_color(t.dim)
          .child(div().px(6).h(18).flex().items_center().rounded(9).text_size(10.5)
            .bg(pull?.merged ? t.ansi5 + "33" : i.state === "open" ? t.ansi2 + "33" : t.raised)
            .child(pull?.merged ? "merged" : i.state))
          .child(div().child(`${i.user?.login ?? ""} · ${ago(i.created_at)}`))
          .when((i.assignees ?? []).length > 0, (el) => el.child(div().child(`→ ${(i.assignees ?? []).map((a) => a.login).join(", ")}`)))
          .when(Boolean(i.milestone), (el) => el.child(div().child(`◇ ${i.milestone.title}`))) : null,
        i && (i.labels ?? []).length > 0 ? h_flex().pt(6).gap(4).flex_wrap().children(i.labels.map((l) => this.chip(l, t))) : null,
        d.spent?.length ? h_flex().pt(6).gap(6).items_center().flex_wrap().text_size(11).text_color(t.dim)
          .child(div().flex_none().child(`Spent ${duration(d.spent.reduce((n, x) => n + x.seconds, 0))}`))
          .when(d.spent.length > 1 || d.spent[0].user, (el) => el.children(d.spent.map((x) => div().flex_none().text_color(t.muted).child(`${x.user} ${duration(x.seconds)}`)))) : null,
        pull ? v_flex().mt(10).p(8).gap(6).rounded(7).border_1().border_color(t.border)
          .child(h_flex().gap(6).items_center().text_size(11.5)
            .child(svg("mods/workspace-chrome/git-branch.svg").size(12).flex_none().text_color(t.dim))
            .child(div().min_w(0).truncate().child(`${pull.head?.label ?? ref} → ${pull.base?.ref ?? ""}`)))
          .when(sameRepo && Boolean(ref) && !pull.merged, (el) => el.child(h_flex().gap(6).items_center()
            .child(this.button("work", space ? `Go to ${space.name}` : tree ? "Open space at worktree" : "Create worktree", t, (_e, cx) => this.workOn(ref, repo, cx), true))
            .when(Boolean(this.note), (el) => el.child(div().flex_1().min_w(0).text_size(11).text_color(t.dim).child(this.note)))))
          .child(this.mergeBox(it, i, pull, t)) : null,
        parent ? this.section("PART OF", t) : null,
        parent ? this.ref(parent, t) : null,
        d.blockers.length > 0 ? this.section(openBlockers.length ? `BLOCKED BY · ${openBlockers.length} open` : "BLOCKED BY · all closed", t) : null,
        ...d.blockers.map((b) => this.ref(b, t)),
        d.blocks.length > 0 ? this.section("BLOCKS", t) : null,
        ...d.blocks.map((b) => this.ref(b, t)),
        i ? div().mt(12).pt(10).border_t(1).border_color(t.border).text_size(13)
          .child(i.body?.trim() ? TextView.markdown(`body-${i.number}-${i.updated_at}`, i.body).w_full() : div().text_color(t.dim).child("No description.")) : null,
        d.loading && !d.cached ? div().pt(10).text_color(t.dim).child("Loading comments…") : null,
        d.error && i ? div().pt(10).text_size(11).text_color(t.ansi1).child(d.error) : null,
        events.length > 0 ? this.section(`${pull ? "REVIEWS AND COMMENTS" : "COMMENTS"} · ${events.length}`, t) : null,
        ...events.map((e) => this.event(e, t)),
        i ? this.replyBox(it, i, pull, t) : null));
  }

  runView(it, t) {
    const r = this.runData && this.runData.updated_at === it.run.updated_at ? this.runData : it.run, state = runState(r), tm = runTime(r);
    const color = tm.kind === "queued" ? t.blocked : tm.kind === "running" ? t.working : t.muted;
    const exec_ = tm.exec ?? tm.s;
    return v_flex().size_full().min_h(0)
      .child(this.bar(t, `${r.title ?? r.workflow} · #${r.number}`,
        state === "running" || state === "waiting"
          ? this.busy === "cancel" ? this.off("run-cancel", "Cancelling…", t)
          : this.confirm ? h_flex().gap(6).items_center()
            .child(this.button("run-cancel-yes", "Cancel run", t, (_e, cx) => this.cancelRun(it, cx), true))
            .child(this.button("run-cancel-no", "Keep", t, (_e, cx) => { this.confirm = false; cx.notify(); }))
          : this.button("run-cancel", "Cancel…", t, (_e, cx) => { this.confirm = true; cx.notify(); })
          : null,
        this.button("browser", "Open in browser", t, () => this.browse(r.url))))
      .child(this.body(t, "repo-view-run",
        h_flex().gap(8).items_center().text_size(16).font_semibold()
          .child(this.stateMark(state, t, 16))
          .child(div().flex_1().min_w(0).child(r.title ?? r.workflow)),
        h_flex().pt(4).gap(8).items_center().flex_wrap().text_size(11).text_color(t.dim)
          .child(div().child(RUN_LABEL[state]))
          .child(div().child(r.workflow ?? ""))
          .child(div().child(r.event ?? ""))
          .when(Boolean(r.branch), (el) => el.child(div().child(r.branch)))
          .when(Boolean(it.pr), (el) => el.child(div().id("run-pr").px(5).h(16).flex().items_center().rounded(4).bg(t.raised).text_color(t.foreground)
            .cursor_pointer().hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => { this.openRef({ kind: "pull", number: it.pr }, `#${it.pr}`, cx); cx.notify(); }).child(`#${it.pr}`)))
          .when(tm.s !== null, (el) => el.child(div().text_color(color)
            .child(tm.kind === "queued" ? `○ waiting ${took(tm.s)}` : `⏱ ${took(exec_)} executing · ${took(tm.s)} total`)))
          .child(div().child(`updated ${ago(r.updated_at)} ago`)),
        this.section(`JOBS · ${(r.jobs ?? []).length}`, t),
        r.jobs === null ? div().h(22).flex().items_center().text_size(11).text_color(t.dim).child("Loading jobs…") : null,
        Array.isArray(r.jobs) && !r.jobs.length ? div().h(22).flex().items_center().text_size(11).text_color(t.dim).child(r.pending ? "Waiting for a runner" : "No jobs") : null,
        ...(r.jobs ?? []).map((j, n) => h_flex().id(`job-${n}`).h(28).px(6).gap(8).items_center().rounded(5).text_size(12.5).cursor_pointer()
          .hover((s) => s.bg(t.hover)).tooltip("Open in browser").on_click(() => this.browse(j.url))
          .child(this.stateMark(j.state, t, 12))
          .child(div().flex_1().min_w(0).truncate().child(j.name))
          .when(j.state !== "skipped" && Boolean(j.started_at) && secs(j.started_at, j.ended_at) !== null, (el) => el.child(div().flex_none().text_size(11)
            .text_color(j.ended_at ? t.dim : t.working).child(took(secs(j.started_at, j.ended_at))))))));
  }

  branchView(it, t) {
    const repo = it.repo, b = it.branch, tree = this.trees[b.name] ?? b.tree, space = tree ? this.spaceAt(tree, repo) : null;
    const c = this.info?.commit;
    return v_flex().size_full().min_h(0)
      .child(this.bar(t, b.name,
        this.button("copy", "Copy name", t, (_e, cx) => cx.write_to_clipboard(b.name)),
        this.button("browser", "Open in browser", t, () => this.browse(forgeOf(repo).webBranch(repo.web, b.name)))))
      .child(this.body(t, "repo-view-branch",
        h_flex().gap(8).items_center().text_size(16).font_semibold()
          .child(svg("mods/workspace-chrome/git-branch.svg").size(16).flex_none().text_color(tree ? t.accent : t.dim))
          .child(div().flex_1().min_w(0).child(b.name)),
        b.pr ? this.section("PULL REQUEST", t) : null,
        b.pr ? this.ref({ number: b.pr.number, title: b.pr.title, state: "open" }, t) : null,
        this.section("WORKTREE", t),
        h_flex().gap(8).items_center().text_size(12.5)
          .child(div().min_w(0).truncate().text_color(tree ? t.foreground : t.dim).child(tree ? `${tree}${space ? ` · ${space.name}` : ""}` : "No worktree for this branch here"))
          .child(this.button("work", space ? `Go to ${space.name}` : tree ? "Open space at worktree" : "Create worktree", t, (_e, cx) => this.workOn(b.name, repo, cx), true)),
        this.note ? div().text_size(11).text_color(t.dim).child(this.note) : null,
        this.section("LATEST COMMIT", t),
        this.info?.loading ? div().text_color(t.dim).child("Loading…") : null,
        c ? h_flex().gap(8).items_center().text_size(12.5)
          .child(div().flex_none().font_family("JetBrains Mono").text_color(t.dim).child(c.sha))
          .child(div().flex_1().min_w(0).truncate().child(c.message))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(`${c.author}${c.at ? ` · ${ago(c.at)}` : ""}`)) : null,
        this.info?.error ? div().text_size(11).text_color(t.ansi1).child(this.info.error) : null));
  }

  render(cx) {
    const it = shared("repository.item");
    if (!checking() && it && it.at !== this.shown) { this.shown = it.at; this.note = null; this.trees = {}; this.load(it, cx); }
    if (!checking() && it?.kind === "run" && it.at === this.shown && it.run.updated_at !== this.runUpd) this.load(it, cx, true);
    const live = shared("repository.timers");
    if (live) this.timers = live;
    const t = theme();
    if (!it) return v_flex().size_full().items_center().justify_center().bg(t.background).text_color(t.dim).text_size(13)
      .child("Pick an item in the Repository panel to see it here.");
    const view = it.kind === "run" ? this.runView(it, t) : it.kind === "branch" ? this.branchView(it, t) : this.issueView(it, t);
    return v_flex().id("repo-view").size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(12.5).child(view);
  }
}
