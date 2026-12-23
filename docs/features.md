# GitFlux features

[← README](../README.md) · **English** · [简体中文](features.zh-CN.md)

GitFlux provides two coordinated workspace panels: the main **GitFlux** panel (offered as a workspace tab and in the
Explorer sidebar) and the dedicated **GitFlux Diff** main-window workspace tab (`gitflux-diff`).

By default (**Main window** diff placement), wide layouts place **Navigation | Changes | Commit Graph** side by side at
full height without a permanently empty detail column, and open the right Inspector column only when a commit,
comparison, stash or file history is selected. Selecting a commit (or comparison / stash / file history) lists its
metadata and changed files without embedding a cramped diff or auto-selecting the first file; clicking any file opens
its full-width diff, merge conflict, or blame view in Paseo's main workspace window (`GitFlux Diff`) alongside the
Explorer sidebar (with previous/next file navigation). You can switch back to the classic inline-panel layout anytime
from Settings → View (**Diff display location**) or the panel's `⋯` toolbar menu. Narrower than a desktop sidebar, the
panel shows one pane at a time under tabs (Changes, Graph, Branches) and pushes the inspector over them.

Every action is a button with a hint, an entry in a row's context menu (right-click, or a long press on a phone) and,
for the common ones, a keyboard shortcut (press `?` in the panel for the list). Every list is virtualised: a repository
with a hundred thousand commits or ten thousand changed files stays responsive, and anything cut short says so.

Where it follows VS Code and where it departs from it, and why, is in [design.md](design.md).

## Repositories

The navigator lists the repositories of the workspace's folder: its own, those in its subfolders, their submodules and
the linked worktrees, nested under the repository they belong to. Which folders are scanned follows VS Code's settings
in the folder's `.vscode/settings.json` (`git.autoRepositoryDetection`, `git.repositoryScanMaxDepth`,
`git.repositoryScanIgnoredFolders`, `git.scanRepositories`, `git.ignoredRepositories`,
`git.openRepositoryInParentFolders`). Each row shows the branch, the commits to pull and to push, and marks for changed,
staged and conflicted files and for a merge or rebase under way. Selecting one shows it in the rest of the panel.
A repository git cannot read is listed with the reason. The list is refreshed periodically and cached by folder topology. In Paseo's workspace list, GitFlux also adds a compact workspace row badge showing the branch, dirty indicator, and sync state at a glance.

## Paseo native integration

GitFlux uses Paseo's native workspace layout, actions, shortcuts, provider icons and unified external links. Open File works on desktop, web, iOS and Android, and Windows drive paths preserve their drive-letter colon when encoded.

## Changes

- **Files.** Conflicts, staged and unstaged files, each a tree of folders (or a flat list) with colour-coded
  file-extension and semantic folder icons, each file's state and `+added −removed` counts. Use **Ctrl/⌘-click** to
  toggle and **Shift-click** to select a contiguous visible range across files and folders within a section (folder
  chevrons control folding; press **Escape** or Clear to exit batch selection). Stage, unstage, discard, resolve or copy
  paths for a single file, a folder, a deduplicated multi-selection (preserved across Tree/List view toggles and folder
  compaction on refresh, via the selection bar, inline buttons or context menu) or a whole group; open a file's diff,
  the file itself, its history or its blame; add it to `.gitignore`. A filter narrows the lists, shows `shown/total`
  counts per section and labels group actions with the matched count.
- **Discarding** asks first, listing the files (unless that confirmation is turned off in the settings). Untracked
  files go to the Trash; where the Trash cannot take them, the panel asks again before deleting them for good. Tracked
  changes are recorded in a safety snapshot first.
- **Committing.** The message box starts from git's `commit.template`, or from the merge's or the replayed commit's
  message, and keeps a draft per repository. It warns past 50 and 72 characters on the subject line. Commit, commit
  staged only, commit all (staging everything first), amend, add a sign-off, commit and push, commit and sync.
  Amending a commit that is already pushed asks first, since it then needs a force push. Hooks always run. ⌘Enter /
  Ctrl+Enter commits.
- **AI commit message generation & refinement.** An inline AI bar inside the composer generates commit messages through any enabled
  Paseo provider on the host — built-in (`Claude`, `Codex`, `Copilot`, `Oh My Pi`, `OpenCode`, `Pi`), plugin
  (`Antigravity`, `Muse Code`, and other ACP/plugin providers), or custom/derived providers (including slash-separated
  custom model IDs and thinking effort options) — using per-adapter read-only/restricted launch options on Paseo
  0.22.0+. A scope selector lets you explicitly choose **Auto** (staged changes when present, otherwise all changes),
  **Staged**, **All**, **Unstaged**, or **Amend HEAD** (which includes `HEAD`'s previous message and amended diff). Inside the
  non-destructive preview card, quick-refine chips (**Shorter**, **Add body**, **Conventional**, **EN / 中文**) request transient
  revisions without modifying saved global settings, and a bounded in-memory candidate stepper (`1/N`) lets you flip between
  recent suggestions. Sensitive files (`.env`, keys, credentials) are withheld and diff evidence is redacted and isolated from
  instructions. Alt+G triggers generation.
- **Pre-commit secret check & AI diff review.** Accessible from both the AI utility strip and the commit button's dropdown menu
  (**Check Changes & Secrets…**). The **Local Secret Check** runs strictly inside the daemon over added lines, untracked text
  files (`O_NOFOLLOW`), and sensitive filenames — working offline with zero token cost even when AI is disabled, and returning
  only redacted snippets (`***`). Below it, **AI Diff Review** runs on demand with an isolated, tool-free Paseo agent and lists
  clickable risk-rated findings that jump directly to the file's diff.
- **Operations under way.** During a merge, rebase, cherry-pick or revert, a banner says what is happening (step 3 of
  7, the commit being applied) with Continue, Skip and Abort. Continue waits until no file is in conflict; Abort says
  what it discards and takes a snapshot first.
- **Very large working trees.** As in VS Code, status is read for 10 000 files at most; past that a notice says so and
  offers to add the folders that cause it (`node_modules`…) to `.gitignore`.

## Toolbar

A compact VS Code-style repository header bar: active repository on the left (opens a quick repository switcher when multiple repositories are discovered), and on the right the branch switcher (with VS Code dirty indicators: `*` unstaged, `+` staged, `!` conflict or operation in progress), a unified **Sync** action (`↻ 0↓ 3↑`, or **Publish Branch** when no upstream is set), and `⋯`. Clicking `⋯` opens a categorized menu with top-level **Pull**, **Push** (or **Publish Branch**), **Checkout to…** and **Fetch**, followed by full VS Code-style **Commit**, **Changes** (tree/list toggle, stage/unstage/discard all), **Pull, Push** (pull/sync modes, fetch all & prune, and force push with lease), **Branch** (merge, rebase, create, create from ref/tag, switch, **Compare with Base**, rename, delete, delete remote branch, publish, and set upstream via quick-pick dialogs using unambiguous full refnames), **Remote** (add, rename, edit URL, remove, fetch all & prune), **Stash** (stash, include untracked, stash staged, apply/pop latest or pick, drop, drop all, view stash), **Tags** (create, push, delete, delete remote) and **Worktrees** (add, remove, prune) submenus, plus panel diff-placement, refresh, safety snapshots and shortcuts. Open menus update live while background operations run or settle, preserve expanded/focused items by stable ID across list changes, collapse repeated disabled reasons (such as busy-operation notices) into a single compact top banner, and reserve clearance so shortcut labels never clip. On wide panels with side room (`>= 176 px`), submenus expand on hover as a clamped side flyout; on narrow sidebars (inline accordions) and nested submenus, hover only highlights rows and expanding requires explicit click, tap or keyboard so vertical reflow never shifts items beneath the pointer. On narrow layouts, the tab strip sits on one row with a live `Changes` count badge (capped at `99+`) and unified right-aligned contextual actions across all three tabs (`Changes`, `Graph`, `Branches`), each opening a matching top-of-pane collapsible search/filter bar (hiding the redundant single-repository **Repositories** section on narrow views while keeping it for wide/medium layouts and multi-repo workspaces). It stays on a single clean row across desktop and sidebar widths, wrapping onto two compact rows only below 256 px. Force push is always with lease, only when the host's settings allow it, never to a protected branch, and after a confirmation naming the remote branch it replaces. Running sync operations show a spinner right inside the Sync button.
The selected repository is fetched in the background every few minutes when auto-fetch is on (a setting), paused while
the host is offline or the window is in the background. Pull and push results, and failures such as an unknown host
key, a refused login, a rejected push or a missing upstream, are explained in words, with the next step offered (pull
first, publish).

## Branches, remotes and tags

- **Branches**: a tree by `/` (`feature/login` under `feature`), the current one marked, with upstream, ahead/behind,
  a gone upstream, a protected branch (lock) and a branch checked out in another worktree. Check out (with local
  changes in the way, the panel offers to stash them, switch, and re-apply them), create (from any commit, branch or
  tag), rename, delete (an unmerged branch only when the settings allow force deletion), merge into the current branch
  (fast-forward when possible, always a merge commit, fast-forward only, or squash), rebase the current branch onto it,
  set or unset its upstream, compare it with the current branch, a quick branch switcher (Alt+B).
- **Remotes**: each with its URL (credentials never shown) and its branches. Add, rename, change the URL, remove,
  fetch; check out a remote branch as a local one; delete a branch on the remote (when allowed). A URL that embeds a
  password or token is refused.
- **Tags**: newest first, annotated ones marked with their message. Create (lightweight or annotated) at any commit,
  check out, push one or all, delete here, delete on the remote (when allowed).

## Stashes, worktrees and submodules

- **Stashes**: message, branch and age. Stash changes (with untracked files, keeping the index, or only what is
  staged), apply/pop (latest or chosen via picker), drop, and clear all (when allowed). **Clear All** lists every
  reviewed stash in a virtualised scrollable dialog, verifies the full reflog atomically against the reviewed snapshot
  under Git's ref lock (`git update-ref --stdin -z --no-deref`), reloads and requires reconfirmation if the stack
  changed externally, and fails closed past 5,000 stashes. Selecting a stash shows its files and their diffs.
- **Worktrees**: path, branch, and whether it is the main, the current, a locked or a prunable one. Add one (on an
  existing branch, a new branch, or detached), open it, remove it (with changes only when allowed), prune.
- **Submodules**: path, recorded commit and state (not initialised, clean, modified, at another commit, in conflict).
  Initialise and update (also recursively), sync their URLs, open one.

## Commit graph

One row per commit with its lanes, merges, branches, remote branches and tags, coloured as VS Code colours them (the
current branch, its upstream and the branch it was made from). All branches, or only the current one with its upstream
and base. When the branch and its upstream have parted, Incoming and Outgoing rows show what a pull would bring and a
push would send. Search by message, author, hash, path or content; hide merges. Resting on a commit shows a card with
its whole message and, when the host has an authenticated `gh` (GitHub.com Actions) or `glab` (GitLab.com pipelines)
CLI for the repository's remote, a compact CI status badge inline on the row plus clickable run links inside the hover
card and commit detail view (reusing the CLI's own login with zero credentials passed through the plugin; omitted
silently when unavailable or turned off via **Show CI status**). Ctrl/⌘-click and Shift-click select several commits.

From a commit: check it out, create a branch or tag there, cherry-pick or revert it (several at once, with a mainline
for a merge commit, optionally without committing or recording the origin), reset the current branch to it (soft,
mixed, keep, or hard — hard only when allowed, never on a protected branch, after typing the branch name, with a safety
snapshot), start an interactive rebase from it, merge or rebase onto its branch, compare two commits, copy its hash.

Pressing a branch, remote branch or tag badge opens the same menu as its row in the navigation (Git Graph's ref menus):
check out, merge into or rebase the current branch, **pull a remote branch into the current one**, create a branch or
tag from it, rename, delete (on a remote too, when allowed), push, set or unset the upstream, compare with the current
branch, copy its name, and **show only it in the graph** — then add other refs to the graph, take them out again, or
show every branch from the strip above the list.

**Interactive rebase** lists the commits after the chosen base, oldest first, to pick, reword (with the new message
written in place), edit, squash, fixup or drop, and reorder. It checks the plan as you go, warns about commits already
pushed (and requires saying so explicitly), about merge commits in the range, and about a protected branch. A rebase
that stops on a conflict or at an `edit` continues from the banner in the Changes pane.

**Safety snapshots** — taken before a hard reset, a rebase, a discard, an abort — are listed from the graph's menu,
with their reason and time, and restore with one press.

## Details

- **Diff**: VS Code's diff algorithm and layout, side by side or inline, the changed words marked, syntax colours for
  some 40 languages, long lines wrapped or scrolled, unchanged regions folded, whitespace changes shown or ignored, an
  overview ruler, and next / previous change (F7, Shift+F7). Click gutter line numbers directly inside Split or Inline
  views (or switch to **Hunks** mode) to stage, unstage or discard selected lines without changing views. Toggle
  **Mark Reviewed** on any file to track review checkmarks across file trees (stored per host/repository/scope and
  auto-invalidated when the file's diff signature changes). Binary, very large and one-sided files have their own views.
- **Conflicts**: the current and incoming sides under git's own labels, the common base (`Use Base` on `diff3` blocks),
  and the result with its conflict blocks — arranged side by side on wide views (`>= 860 px`), with continuous
  previous/next conflict navigation (`↑` / `↓`) and a live remaining conflict counter. Accept a side for the whole file,
  choose current, incoming, base or both block by block and save, or edit the result as text; mark it resolved once no
  markers are left.
- **Commit**: subject, body, author and committer with their times, parents (open them), refs, signature status, review
  progress count, optional **AI Explain** dialog (structured summary, key changes, risks, references, and Copy Markdown),
  and the files with their diffs. Actions as in the graph.
- **Comparison** of two commits or branches, switching between **Merge-base** (`A...B`, PR-style since common ancestor)
  and **Direct** (`A..B`) modes, with ahead/behind counts, reviewed progress badge, optional **AI Explain**, and editable
  **PR / Changelog** Markdown drafts with one-click copy.
- **File history**, following renames, each commit with the path the file had then and its diff.
- **Blame**: each line's commit, author and age, runs of a commit shaded, uncommitted lines marked; open the commit, or
  blame the file as it was before that commit.

## Settings

Per host, in Paseo's settings under GitFlux:

- **Safety**: allow force push, allow hard reset, allow force deletion, allow deleting on remotes (all off by default),
  safety snapshots (on), and the protected branches (`main`, `master`, `develop`, `release/*`).
- **View**: diff display location (main Paseo workspace tab or classic inline panel), diff layout, word wrap, folding
  unchanged regions, whitespace, syntax colours, code font size, graph scope, **Show CI status** (default on), relative
  or absolute dates, auto-fetch and its interval, and whether discarding asks first.
- **AI Commit Message**: enable/disable AI bar, Paseo provider and catalog or custom model ID, thinking effort, default
  scope (`auto`, `staged`, `all`, `unstaged`), commit style, output language, custom prompt injection, and whether to
  include untracked file contents.

## Language

English and Simplified Chinese, following Paseo's language (including "Follow system"); any other language falls back
to English. Git's own output, commit messages, names and paths are never translated.
