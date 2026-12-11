# Herdr customizations

Personal layout and mods for the [Herdr app](https://herdr.dev), kept in the
Herdr home folder (`~/.config/herdr-app`). Only the files listed in
`.gitignore` are tracked; the rest of the folder belongs to Herdr.

## What is here

| Path | What it does |
|---|---|
| `layouts/my-main.json` | Clone of the shipped `main` layout, wired to the mods below. |
| `mods/my-changes/` | Clone of `changes`, VS Code style: uncommitted files on top, the branch's commits below; picking a commit lists its files, picking a file opens its diff. Lists are virtual, so large change sets stay fast. |
| `mods/diff-view/` | The space's Diff tab: the diff of the file picked in Changes (working tree or a commit), with old and new line numbers. |
| `mods/my-spaces/` | Clone of `spaces`: lists every git worktree of a repo, also those without a space (dimmed; a click opens one), and nests a worktree under another when its folder is inside that one's. A space whose worktree was removed (all its terminals in deleted folders inside a git repo) is closed. Right-click opens `git-menu`. |
| `mods/my-tabs/` | Clone of `tabs`: adds the Branches and Repository panel buttons, keeps the most-recently-focused terminal order for Ctrl+Tab, and toggles focus mode (Cmd+Shift+Enter: sidebar to its rail, side panel hidden, focused pane zoomed in a split tab). |
| `mods/repository/` | Repository panel: only lists Issues, Pull requests, Branches and Actions of the space's repo, from Forgejo or GitHub, cached and refreshed in the background, with search (Enter or Down moves into the results). Picking a row (click or Enter) opens it in the main area through `repo-view`. Issue timers (start, pause, stop) send the time to Forgejo as tracked time; the only other writes are the ones you click in `repo-view` (comment, approve, request changes, merge). `link.js` is a terminal link handler (`link_handlers` in `mod.json` and in the root of `layouts/my-main.json`): Cmd/Ctrl-click a PR or issue URL (Forgejo `/pulls/N`, `/issues/N`; GitHub `/pull/N`, `/issues/N`) whose host/owner/repo matches a git remote of the clicked terminal's folder (or its space's folder) and it opens in the space's `repo-view` tab; any other link passes to the browser. |
| `mods/repo-view/` | The space's one Repository tab (reused, retitled per item): an issue or PR (body, comments, dependencies, spent time, timer controls), a workflow run with its jobs and durations, or a branch (PR, worktree, latest commit). A PR also shows its reviews (verdict, author, text) and review line comments (file:line) with the comments, chronologically; a comment box (issues and PRs) with Comment, Approve and Request changes (the box is the review message); and Merge with method merge/squash/rebase behind a confirmation step (disabled with the reason when closed, merged, draft or conflicting). One write at a time; the detail is re-read after it and the API's message is notified. Reads shared `repository.item`; timers are shared as `repository.timers`; the token is read at run time, never stored or shared. |
| `mods/branches/` | Branches panel: local branches from git, with worktree, space, ahead/behind and remote state. |
| `mods/git-menu/` | Right-click menu and dialogs: rename branch, move worktree folder, delete worktree and/or branch. Never touches the main checkout or the remote. |
| `mods/agent-switcher/` | Firefox-style Ctrl+Tab switcher across every terminal of every space (MRU by focus). |
| `keys.json` | Key bindings; `layout:my-main` binds Ctrl+Tab / Ctrl+Shift+Tab to the switcher and Cmd+Shift+Enter to focus mode. |
| `claude-code-plugins/queue-prompts/` | Claude Code plugin (not a Herdr mod): a message typed while a turn is running waits and is delivered once it ends, instead of interrupting it. |

## Install on another machine

1. Copy these files into `~/.config/herdr-app/` (or clone this repo there:
   `git clone <url> /tmp/hc && cp -R /tmp/hc/. ~/.config/herdr-app/`).
2. Check each mod: `herdr-app check ~/.config/herdr-app/mods/<name>`.
3. Switch to the layout: `herdr-app do layout.switch --name my-main`.

Copy `mod.json` together with each mod folder: a mod folder without it is docked
into the shown layout by Herdr on first sight.

## Claude Code plugin

`queue-prompts` is a Claude Code plugin, installed separately from the Herdr
mods above, at the prompt of a terminal session:

```
/plugin install queue-prompts --marketplace lucasmsoares96/herdr-customizations
```

(`y` to add the marketplace, then pick the user scope.)

## Tokens

- GitHub: `$GH_TOKEN` / `$GITHUB_TOKEN`, else `gh auth token`.
- Forgejo: `$FORGEJO_TOKEN`, else the token `fj auth login` saved.

Tokens are read at run time and never written to the cache.

## License

`mods/my-spaces` and `mods/my-tabs` are modified copies of Herdr's shipped mods
(Apache License 2.0).
