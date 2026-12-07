import { View, div, svg, image } from "gpui-kit";
import { h_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, run, openOverlay, theme, window, shared, setShared, layout, settings, agents, nextCommand, checking } from "herdr";
import { AgentResume } from "./resume.js";

// Ctrl+Tab opens agent-switcher (Firefox-style, across every space). This copy keeps
// the most-recently-focused order: the agent you land on goes on top, the one you
// left right under it.
const KEEP_RECENT = 200;

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// Same as the agents mod: drops a status glyph, keeps a leading bracket or quote.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

// A tab Herdr named (unnamed, or after its program) follows its agent's live
// title, as the agents list does; a name the person gave stays.
function label(tab, lead) {
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : prog ?? "Terminal";
  if (!lead?.program?.agent) return base;
  const live = clean(lead.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== lead.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named) && telling ? live : base;
}

export default class Tabs extends View {
  init(_props, cx) {
    // Agents lost with their terminals (a reboot) come back with `claude --resume`.
    if (!checking()) {
      this.resume = new AgentResume();
      cx.timer.after(3000, (cx) => cx.spawn(async () => this.resume.tick()));
      cx.timer.every(10000, (cx) => cx.spawn(async () => this.resume.tick()));
    }
    try { this.zoomed = JSON.parse(localStorage.getItem("zoom.saved") ?? "null"); } catch { this.zoomed = null; }
    if (this.zoomed) this.zoomed.seen = true;
    try { this.recent = JSON.parse(localStorage.getItem("terminals.recent") ?? "[]"); } catch { this.recent = []; }
    if (!Array.isArray(this.recent)) this.recent = [];
    if (!checking()) cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "zoom") this.zoom();
        else if (c === "agent-recent") this.step(1);
        else if (c === "agent-recent-back") this.step(-1);
      }
    });
    this.pressed = null;
    this.scroll = ScrollHandle.new();
    try { this.panels = JSON.parse(localStorage.getItem("panels") ?? "{}"); } catch { this.panels = {}; }
    if (!this.panels || typeof this.panels !== "object" || Array.isArray(this.panels)) this.panels = {};
    // The Repository panel's block was called "forgejo" before.
    for (const k of Object.keys(this.panels)) if (this.panels[k] === "forgejo") this.panels[k] = "repository";
    this.swipe = { acc: 0, steps: 0, at: 0, last: 0 };
  }

  // One tab per wheel notch. A touchpad or smooth-scrolling mouse sends many
  // small events per gesture: a short swipe or one smoothed notch (about
  // 25 px) switches one tab, a longer swipe keeps going a tab per 60 px, at
  // most one every 100 ms so each shows.
  wheel(e) {
    if (e.delta_lines) {
      if (e.delta_lines.y) run(e.delta_lines.y > 0 ? "tab.prev" : "tab.next");
      return;
    }
    const s = this.swipe, now = Date.now();
    // Phases often arrive only as moves (a macOS touchpad included): a pause
    // or a turn starts a new gesture.
    if (e.touch_phase === "started" || now - s.at > 250 || e.delta.y * s.acc < 0) Object.assign(s, { acc: 0, steps: 0 });
    s.at = now;
    s.acc += e.delta.y;
    const need = s.steps ? 60 : 20;
    if (Math.abs(s.acc) < need || now - s.last < 100) return;
    s.acc -= Math.sign(s.acc) * need;
    s.steps++;
    s.last = now;
    run(e.delta.y > 0 ? "tab.prev" : "tab.next");
  }

  // The side panel is remembered per space: switching shows that space's choice
  // (closed if it never had one), and opening or closing it records it.
  syncPanel(space, panel, body, enabled) {
    if (!space || !panel) return;
    const now = panel.hidden ? null : body?.active ?? null;
    if (space.id !== this.space) {
      const first = this.space === undefined;
      this.space = space.id; this.pending = null;
      if (!(first && !(space.id in this.panels))) {
        const stored = this.panels[space.id] ?? null, want = enabled.includes(stored) ? stored : null;
        if (want !== now) {
          this.pending = { want, until: Date.now() + 1000 };
          if (want) { run("layout.select", { stack: "panel-body", child: want }); run("layout.show", { id: "panel" }); }
          else run("layout.hide", { id: "panel" });
          return;
        }
      }
    }
    // Until the restore lands (or something else won), the old state isn't a choice.
    if (this.pending) {
      if (this.pending.want !== now && Date.now() < this.pending.until) return;
      this.pending = null;
    }
    if (this.panels[space.id] === now) return;
    this.panels[space.id] = now;
    localStorage.setItem("panels", JSON.stringify(this.panels));
  }

  // Every terminal pane (any program, any space) in space/tab order; mod panes are skipped.
  reachable(all = panes()) {
    const order = new Map();
    spaces().forEach((sp) => sp.tabs.forEach((t) => order.set(t.id, sp.index * 1000 + t.index)));
    return all.filter((p) => p.terminal && order.has(p.tab)).sort((x, y) => order.get(x.tab) - order.get(y.tab));
  }

  // Cmd+Shift+Enter toggles focus mode: the sidebar folds to its rail, the side panel
  // hides and, in a split tab, the focused pane is zoomed. Pressing it again (or
  // unzooming that pane any other way, or showing another tab) puts everything back.
  // Whether it is on is this mod's own state, not the pane's zoom: a one-pane tab
  // has nothing to zoom but still folds its sides.
  zoom() {
    if (this.zoomed) { this.unfold(true); return; }
    const tab = spaces().find((s) => s.active)?.tabs?.find((x) => x.active);
    if (!tab) return;
    // A tab already zoomed (from its pane header, or left that way) is undone, not folded further.
    if (tab.zoomed) { run("pane.zoom", { pane: this.zoomedPane(tab.id) }); return; }
    const root = layout(), sidebar = find(root, "sidebar"), panel = find(root, "panel");
    const px = sidebar?.size?.px ?? 268;
    const zoomPane = tab.panes > 1;
    const focusedPane = panes().find((p) => p.tab === tab.id && p.focused)?.pane ?? null;
    this.zoomed = { tab: tab.id, pane: zoomPane, paneId: focusedPane, seen: false, at: Date.now(),
      sidebar: !sidebar?.hidden && px >= 160 ? px : null, panel: Boolean(panel && !panel.hidden) };
    try { localStorage.setItem("zoom.saved", JSON.stringify(this.zoomed)); } catch {}
    if (zoomPane) run("pane.zoom");
    if (this.zoomed.sidebar !== null) {
      setShared("sidebar.width", px);
      setShared("sidebar.collapsed", true);
      run("layout.resize", { id: "sidebar", px: window()?.platform === "macos" ? 76 : 44 });
    }
    if (this.zoomed.panel) run("layout.hide", { id: "panel" });
  }

  // The pane a tab is zoomed on (pane.zoom on it again unzooms it).
  zoomedPane(tabId) {
    const ps = panes().filter((p) => p.tab === tabId);
    return (ps.find((p) => p.zoomed) ?? ps.find((p) => p.focused) ?? ps[0])?.pane ?? null;
  }

  // Back from focus mode: asked for (force), another tab shown, or the pane it zoomed
  // was unzoomed some other way.
  unfold(force = false) {
    const z = this.zoomed;
    if (!z) return;
    const tab = spaces().find((s) => s.active)?.tabs?.find((x) => x.active);
    if (!force) {
      if (tab?.id === z.tab) {
        if (!z.pane) return; // nothing was zoomed: only the key ends it
        if (tab.zoomed) { z.seen = true; return; }
        // Until the zoom lands, an unzoomed tab is the moment before it.
        if (!z.seen && Date.now() - z.at < 2000) return;
      }
    }
    this.zoomed = null;
    try { localStorage.removeItem("zoom.saved"); } catch {}
    // Unzoom the tab focus mode zoomed, wherever it is now (another tab or space may be shown).
    if (z.pane) {
      const zoomedTab = spaces().flatMap((s) => s.tabs ?? []).find((x) => x.id === z.tab);
      if (zoomedTab?.zoomed) run("pane.zoom", { pane: this.zoomedPane(z.tab) ?? z.paneId });
    }
    if (z.sidebar !== null && z.sidebar >= 160) {
      setShared("sidebar.collapsed", false);
      run("layout.resize", { id: "sidebar", px: z.sidebar });
    }
    if (z.panel) run("layout.show", { id: "panel" });
  }

  // The focused terminal (any program) goes on top of the history.
  track() {
    if (shared("agent-switcher.open")) return;
    const now = panes().find((p) => p.focused && p.terminal)?.pane;
    if (!now || this.recent[0] === now) return;
    this.recent = [now, ...this.recent.filter((a) => a !== now)].slice(0, KEEP_RECENT);
    try { localStorage.setItem("terminals.recent", JSON.stringify(this.recent)); } catch {}
  }

  // First press opens the switcher on the previous agent (or the oldest, going back);
  // presses while it is open only move its highlight.
  step(dir) {
    const open = shared("agent-switcher.open");
    if (open) {
      const prev = shared("agent-switcher.step") ?? { seq: 0, dirs: {} };
      const seq = prev.seq + 1;
      setShared("agent-switcher.step", { seq, dirs: { ...prev.dirs, [seq]: dir } });
      return;
    }
    const live = this.reachable();
    const known = new Set(live.map((p) => p.pane));
    const visited = this.recent.filter((a) => known.has(a));
    const rest = live.filter((p) => !visited.includes(p.pane)).map((p) => p.pane);
    const current = live.find((p) => p.focused)?.pane;
    const order = [...visited, ...rest];
    const list = current ? [current, ...order.filter((a) => a !== current)] : order;
    if (list.length < 2) return;
    setShared("agent-switcher.step", { seq: 0, dirs: {} });
    setShared("agent-switcher.open", true);
    const height = Math.min(12 + list.length * 42, 520);
    openOverlay({ mod: "agent-switcher", kind: "dialog", width: 440, height, props: { list, at: dir > 0 ? 1 : list.length - 1 } });
  }

  render() {
    this.track();
    this.unfold();
    const t = theme();
    const space = spaces().find(p => p.active);
    const shown = space?.tabs ?? [];
    const active = shown.findIndex(tab => tab.active);
    const selected = shown[active]?.id;
    if (selected !== this.selected || active !== this.selectedIndex) {
      this.selected = selected;
      this.selectedIndex = active;
      if (active >= 0) this.scroll.scroll_to_item(active);
    }
    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, label, action) => div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", stop).on_click(action).child(label);
    const item = (c, i) => {
      const lead = panes().find(p => p.tab === c.id && p.program?.agent) ?? panes().find(p => p.tab === c.id);
      const program = lead?.program;
      const name = label(c, lead);
      return h_flex().id(`tab-${c.id}`).h(29).px(10).gap(7).rounded(7).items_center().flex_none().text_size(12.8)
        // A rename or status dot on this or an earlier tab can push the active one out.
        .when(i <= active, el => el.on_size_change((_size, cx) => { this.scroll.scroll_to_item(active); cx.notify(); }))
        .border(1).border_color(c.active ? t.border : t.chrome).bg(c.active ? t.raised : t.chrome).text_color(c.active ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover))
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressed = i; if (e.click_count === 2) run("tab.rename", { id: c.id }); })
        .on_mouse_up("left", () => {
          const from = this.pressed; this.pressed = null;
          if (from !== null && from !== i) run("tab.move", { id: shown[from].id, index: space.tabs.findIndex(x => x.id === c.id) + 1 });
          else run("tab.select", { id: c.id });
        })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: c.id, space: space.id } } }); })
        .when(Boolean(program?.icon), el => el.child(program.tint ? svg(program.icon).size(14).text_color(t.muted) : image(program.icon).size(14)))
        .child(div().max_w(170).truncate().child(c.zoomed ? `${name} Z` : name))
        .when(c.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .when(c.status === "blocked" || c.status === "done", el => el.child(div().size(6).rounded(3).bg(t[c.status])))
        .when(c.active, el => el.child(div().id(`close-${c.id}`).text_color(t.dim).on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); }).child(svg("mods/pane/close.svg").size(12))));
    };
    const root = layout(), sidebar = find(root, "sidebar"), w = window();
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(10, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 10;
    const panel = find(root, "panel"), body = find(root, "panel-body");
    // The welcome screen's choice holds files/changes only; Forgejo is always offered here.
    const enabled = [...new Set([...(shared("workspace.panels") ?? ["files", "changes"]), "branches", "repository"])];
    this.syncPanel(space, panel, body, enabled);
    const panelButton = (id, label, icon) => {
      const on = panel && !panel.hidden && body?.active === id;
      return h_flex().id(`panel-${id}`).h(26).px(8).gap(5).flex_none().items_center().rounded(6)
        .text_size(12).bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover)).on_mouse_down("left", stop)
        .on_click(() => {
          if (on) run("layout.hide", { id: "panel" });
          else { run("layout.select", { stack: "panel-body", child: id }); run("layout.show", { id: "panel" }); }
        }).child(svg(icon).size(14)).child(label);
    };
    return h_flex().size_full().min_w(0).px(10).pl(lightsPadding).gap(3).items_center().bg(t.chrome).border_b(1).border_color(t.border)
      .on_mouse_up("left", () => { this.pressed = null; })
      .on_scroll_wheel(e => this.wheel(e))
      .child(h_flex().id("tab-scroll").flex_1().min_w(0).h_full().items_center().gap(3).overflow_x_scrollbar().track_scroll(this.scroll)
        .on_size_change((_size, cx) => { if (active >= 0) { this.scroll.scroll_to_item(active); cx.notify(); } })
        .children(shown.map(item)))
      .child(button("tab-new", "+", () => openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 })))
      .when(enabled.includes("files"), el => el.child(panelButton("files", "Files", "mods/files/file.svg")))
      .when(enabled.includes("changes"), el => el.child(panelButton("changes", "Changes", "mods/changes/changes.svg")))
      .child(panelButton("branches", "Branches", "mods/workspace-chrome/git-branch.svg"))
      .child(panelButton("repository", "Repository", "mods/repository/repository.svg"))
      .when(w?.buttons, el => el.child(button("minimize", w.platform === "windows" ? svg("mods/my-tabs/win-min.svg").size(16) : "−", () => run("window.minimize")))
        .child(button("maximize", w.platform === "windows" ? svg(`mods/my-tabs/${w.maximized ? "win-restore" : "win-max"}.svg`).size(16) : "□", () => run("window.maximize")))
        .child(button("close-window", w.platform === "windows" ? svg("mods/my-tabs/win-close.svg").size(16) : svg("mods/pane/close.svg").size(13), () => run("window.close"))));
  }
}
