[简体中文](README.md) · [繁體中文](README.zh-Hant.md) · [English](README.en.md)

# Bot dashboard

See when bots worked, what they are doing and how much time they have logged today on local and paired Orca hosts. Each bot has one row covering its main chat, subchats, group chats and dispatched tasks whose ownership can be verified.

## What’s new in v1.7.2

**Topology stays horizontal** when you resize the sidebar or add or remove tracked items. Scroll horizontally inside the graph to see columns that extend beyond the panel.

## What’s new in v1.7.1

**Workflow** connects every retained turn in a local chat from left to right. Cards show what each Bot did. The wires let you inspect calls, prompts and replies.

**Topology** lets you switch to open chats, workers and terminal panes on your local host. Select an item to open its linked chat. Select **×** on an eligible idle local chat and confirm to close it while keeping its history.

Review the new `workspace:read` permission in Orca when upgrading from v1.6.4 or earlier. The plugin uses it to identify the local workspace and selected tab when you open the current chat’s workflow.

## What’s new in v1.6.4

**Find bots by avatar.** Gantt, Overview, Topology and member profiles show the local Orca avatar to the left of the bot name. Uploaded pictures, built-in mascots and emoji are supported. The status dot or concurrency count sits on the bottom right of the avatar. Paired bots and bots without a usable avatar get a default icon.

**Roster coverage.** Since v1.5.6, the dashboard combines Orca’s `bots` and `botsNewerAgents` lists by bot ID, including DSH and CodeBuddy on Windows. Version 1.6.4 raised the shared 30-day history limit from 1,800 to 3,600 records. If a snapshot exceeds the size limit, the dashboard shows a warning and keeps the newest records first.

## Views and Overview

Use **Gantt** to review today’s work history and **Topology** to see **Bot → Chats / Workers → Tracked items**. **Workflow** opens the current chat’s canvas separately and keeps your selected view. Each chat appears once and stays connected to its items even when idle. An unread chat matches the Unread badge. Click it to open the conversation. Idle background bots without items or unread replies are collapsed at the bottom. Bots with unverified status are grouped separately. In narrow panels, scroll horizontally within the graph to reach chats and items on the right.

Topology shows all open tabs for the current local bot and for bots with activity, tracked items or unread replies. On paired hosts, it includes the idle chats that Orca lists in each bot’s workspace. Only the selected tab in the foreground workspace is marked **Current**. Expand a group at the bottom to see one row per bot. Click a row with an **Open** count to show the connected chats. Click the bot again to collapse them. Custom tab names take precedence over conversation titles from the same workspace. An open tab alone adds no running time or activity. On this computer, click a chat to focus its tab or an item to open its current chat. The panel tries to reopen closed direct chats by ID and reports when it cannot locate the chat. Group chats open their group workspace.

**Paired hosts** still show chat, worker and terminal names, statuses and host labels. Select a remote activity in Topology or on a member profile to see the host name. Find that bot in the Orca sidebar to open its tab. The panel does not switch or close remote windows.

**Standalone terminals** appear by workspace and pane. Click a local terminal card to focus its pane. Only confirmed live activity counts. Unknown status is marked as unverified. Terminal snapshots lack complete turn records, so the panel does not estimate historical hours.

**To close a local chat**, hover over an idle card or focus it with the keyboard, choose **×** and confirm. Orca keeps the history. The chat stops receiving messages until reopened. Home chats, current or busy chats, terminals and paired chats have no close button. Orca also checks for open items, unread mail, automations and other protected uses. The panel reports when Orca declines to close a chat.

Solid lines lead to workers. Dashed lines lead to chats, groups and terminals. Green indicates a running worker. Blue indicates a running chat or an unread reply. Only running sessions have moving dots. Gray dashes indicate idle or unverified sessions. Amber lines indicate waiting or blocked sessions. Gray arrows connect each item to its owning chat and any explicitly linked workers. Each item appears once, even when several arrows point to it.

The board refreshes automatically. Open **Customize** to check local and paired host sync times or refresh manually. Gantt, Overview, Topology and member profiles show local Orca avatars, including uploads, built-in mascots and emoji. Paired bots and bots without a usable avatar display the default icon.

Once a complete local roster confirms a bot was removed, the dashboard drops it from the list and counts. Existing work history follows the usual retention period. A failed roster read preserves the previous records.

Hover over a node or focus it with Tab to highlight its upstream and downstream connections. For a worker running in a project worktree, the plugin first tries to focus the session in that worktree.

**Overview** now groups **Active**, **Needs you** and **Unread** in one card. The status badges and **Expand** or **Collapse** button stay at the top. **Customize** moved to the board toolbar and stays available when the chart is collapsed. In Gantt, hover over a bot’s name or focus it with Tab to see up to three compact rows of live activity. Click a local activity to jump to its window.

Topology and member profiles show task titles for workers linked to a bot on a paired host. If the host provides no title, the label is **Worker**. The plugin keeps these titles, session names and links in memory only. It never writes them to `storage.json`. Topology and member profiles require no additional permissions. Local workflows use `workspace:read` to identify the current chat.

## Interface language

Both the right sidebar and standalone view read Orca’s UI language from `orca.locale`. No separate language selection or download is needed. Simplified Chinese, Traditional Chinese and English use the same data. Explicit `zh-Hans` and `zh-Hant` scripts take precedence over regions. Without a script, Taiwan, Hong Kong and Macao use Traditional Chinese. Other Chinese tags, including `zh`, `zh-CN` and `zh-SG`, use Simplified Chinese. Case variants, underscores and older Chinese tags with an extended language subtag such as `zh-cmn-Hant-TW` are supported. Missing or unsupported locales and missing translations fall back to English. Dates, numbers, duration units and prompts follow the UI language. The timeline always uses Beijing time (UTC+8) and a 24-hour clock. Totals use `HH:MM:SS`. Bot, folder and group names, conversation names, item titles and role descriptions keep their original text.

Orca 1.4.320 supplies the language during the frame’s initial handshake and has no separate language-change event. The panel checks once a second while visible, on theme updates and when shown again. When the host updates the value, the panel switches in place and retains filters, zoom and open details. If you still see the old language, close and reopen the affected sidebar panel or standalone view. Saved preferences return on reopen. Temporary zoom and hover cards may reset.

### Static host labels

The marketplace name and description, sidebar entry, editor title, command and initial status bar labels come from the Chinese manifest. The standalone placeholder filename also remains in Chinese. The worker has no independent locale API. Dynamic status text and open-command feedback start in English and follow the latest language reported by a visible panel, ordered by when the view opened or its host language changed. Routine refreshes from an older view cannot switch it back. If you change Orca’s language with all panels closed, open one again. The plugin does not store a language preference or change Orca settings.

## Install and update

Requires Orca 1.4.311 or later on **macOS** or **Windows**. The plugin uses Node.js’s built-in `node:sqlite` for read-only queries and processes results in memory. No separate `sqlite3` or `jq` installation is needed.

Open **Settings → Plugins → Marketplace** in Orca. Search for “Bot工作面板”, “Bot 工作面板” or “工作面板”. Check the publisher OtherWow and requested access before installing. You can also install v1.7.2 from GitHub. Omit `@v1.7.2` to install the latest stable release.

```sh
orca plugin install OtherWow/orca-bot-attendance@v1.7.2
```

If Orca requests approval, read [Permissions and privacy](#permissions-and-privacy) and review the prompt.

The current version is in the lower right. The plugin queries GitHub tags only when you choose **Check for updates** or **Check again**. There is no background polling for releases. For community marketplace or Git installations, choose **Update to v…** to let Orca update the plugin. The dialog shows the current step, elapsed time and progress during checks and installation. If the marketplace version still trails GitHub, the plugin refreshes the community catalog (about 30–60 seconds) and retries once.

To update from v1.6.4 to v1.7.2, use the Plugins page or run these commands. Replace the example key `otherwow.bot-attendance` with the exact key and casing from the list. Check the version in the lower right of the panel after updating.

```sh
orca plugin list
orca plugin update otherwow.bot-attendance
```

Marketplace installations track the catalog. Git tag installations track the latest version tag, branch installations track that branch and commit pins stay fixed. For a local development folder, pull the latest code and reload it in Orca. If a check fails, verify your connection, proxy and Git authentication before retrying.

## View work history

Click **Dashboard** in the status bar for a standalone view, or open **Bot 工作面板** in the right sidebar. Orca remembers whether the sidebar is open. Routine refreshes leave that state unchanged. If the standalone view fails to open, the plugin asks Orca to open the sidebar instead.

**Overview** starts collapsed and **Timeline** starts expanded. Toggle them independently under **Customize** or use **Expand** and **Collapse** on the right of each section. Both preferences are saved locally and shared between the sidebar and standalone view.

Expand the overview to see **Active**, **Needs you** and **Unread** side by side in a wide window or stacked in a narrow sidebar. The badges then show status and counts only. Use **Go to** to open a local conversation. You can also ignore an item or mark a reply as read directly in the lists.

- **Timeline and concurrency.** Choose 24h, Work hours (08:00–20:00), Last 3h or Last 6h in Beijing time. When several sessions or subtasks run together, the green dot becomes a small count in the same space. The summary shows active bots and concurrent tasks. Three shades indicate 1, 2 or 3+ concurrent tasks. Turn off **Shading** under **Customize** for a single color. Overlaps still count once. Click to cycle 1×/2×/4×. Use **Ctrl/⌘ + wheel**, pinch or scroll over the top ruler for smooth 1×–8× zoom around the pointer. Use **Shift + wheel** to pan. The range and toggles are saved locally and shared by both views.
- **Needs you** is a pinned local-only row for current and past `needs_you` intervals. Three amber shades show 1, 2 or 3+ simultaneous waits. The row contributes neither bots nor work time. Hide it under **Customize**. Hover over or click a segment to see item titles and waiting or resolved status. When the overview is collapsed, the top badge also opens this card. Titles stay in memory. Drag the right edge to resize. The width is saved locally. Double-click to reset. **Ignore** removes an item from the count and track immediately. **Restore** brings it back from the Needs you drawer.
- **Unread replies** lists local conversations from the last seven days where you sent a message, a bot replied and you have yet to view it. Direct chats use `admitted_personal` and `personTurns`. Group chats check the timing of your messages. This filters out bot-to-bot traffic, subtasks and standalone scheduled jobs. Conversation names stay in memory. When the overview is collapsed, hover over or click the badge for a resizable card. Go to a conversation or mark it read. Opening its window clears the unread marker automatically. Choosing **Go to** in the unread list or on the card marks the reply as read locally before attempting to switch windows. The marker stays cleared even if navigation fails.
- **Window navigation.** Use **Go to** or **Open window** in the overview or on a Needs you card, unread card or member profile to switch to a local bot chat tab or group workspace. If the full list of live sessions has no match for a direct chat, the plugin may use the local Orca CLI and the chat ID to open or focus it when permissions allow. This can reopen a closed tab. If the plugin cannot locate or focus the chat, it may open the bot’s home workspace instead and display a notice.
- **Segment details.** Hover, touch or focus with Tab to see start, end and duration per segment. Concurrent intervals under the pointer are highlighted. Gaps and blocked time are excluded. Click a merged bar and choose **View all** for the full breakdown.
- **Member profiles.** In Gantt, hover over a name or focus it with Tab to see the full name, host, model, role description, groups, today’s total and current work duration. Selecting a group limits totals to that group.
- **Incomplete records.** Click **Incomplete** to inspect missing start or end times and gaps.
- **Customize and filter.** Use **Customize** in the board toolbar to search, filter by folder, group, host or status, choose a sort order and toggle **Overview**, **Timeline**, **Needs you**, **Shading** and **Merge nearby**. Preferences are local and shared across views. A group selection counts only that group’s work. The × next to Customize clears filters and restores the default sort.
- **Paired hosts** are discovered from saved Orca environments. The panel shows the host name, or the first eight characters of its ID when unnamed. Hosts omitted from the local aggregate are queried separately. Remote terminal subtask heartbeats, queued refreshes on events and brief disconnect handling help reduce gaps.
- **One-way host sync.** Changing the host scope in Orca’s left Bots sidebar updates this panel and the status bar. The plugin reads the choice from `profile-state.db`. Changes or resets in the right panel leave the left sidebar alone and persist until you change the host on the left again.

Each bot counts once even with multiple tasks. Work from 09:00–09:30 and 09:20–09:40 totals 40 minutes. Time waiting for confirmation or input, unverified intervals and gaps bridged by merged bars are excluded.

### Bot folders

Since **v1.6.1**, **Customize → Folder** lists the folders from Orca’s Bots sidebar (Orca 1.4.315+). Counts follow the selected host. A folder includes bots added directly and members of groups in that folder. Paired bots need a unique directory match. You can search for bots by folder name. The folder controls stay hidden until you create a folder in Orca.

With **Folder** set to **All**, turn on **Group by folder** to see collapsible sections in sidebar order. Each bot appears once, in the first folder that contains it directly or, failing that, through a group. **Ungrouped** appears last. Sections start expanded, and collapsing them leaves the Orca sidebar unchanged. The folder filter and grouping preference sync across dashboard views.

## Status bar counts

The status bar follows the saved host selection. Search, folder, group and status filters affect only the panel. With **All** selected and local bots present, the status bar skips offline paired hosts that have gone unverified for over ten minutes without recent activity. Hover to see how many were skipped. They return when reconnected. Selecting an offline host alone still shows **Unverified**.

“≥” is a confirmed lower bound on the active count. Paired hosts are checked using snapshots. Short tasks that start and finish between samples can be missed.

## Permissions and privacy

| Execution, permission or event | Purpose |
| --- | --- |
| `trusted-worker` | Runs in a separate Node.js process with the local access of your system account. Approve only code you trust. |
| `workspace:read` | Identify the focused local workspace and its active tab when you click Current chat workflow. |
| `agent:read` | Receives `agent.status.changed` and reads live workspace sessions to update status, timing and exact tab targeting. |
| `storage:own` | Saves work records, filters, ignored items and display preferences in local plugin storage. |
| `workspace:write` | The plugin calls `workspace.open` or `terminal.focus` to switch local windows only when you choose Go to or Open window, select a local task, worker or chat in Topology, or select a local activity on a member profile. If the full list of live sessions has no matching direct chat, the plugin may use the local chat ID to open or focus its tab. Direct chats and items in Topology target only the linked chat. Other entry points can fall back to the bot’s home workspace. Paired cards only show a location hint. Selecting a local terminal uses `orca terminal switch`. Only explicit confirmation after choosing **×** invokes `orca bot chats close` for a single local chat by bot and chat ID. |

The plugin reads avatar information on demand from the local roster, the bot’s `avatar.png` and Orca’s built-in assets. Avatars stay in memory. The plugin never downloads external pictures or saves avatars or their file paths in work history.

Each entry in `orca-plugin.json`’s `capabilities` array accepts only `kind`. Orca rejects additional fields, so the table explains their uses.

- Read-only local database queries retrieve the bot roster, model, reasoning effort, paused state, groups, turn boundaries, blocked state, `needs_you` timestamps and titles (up to 120 characters), task and worker titles, open chat and terminal labels for each local bot workspace and `conversationName` (up to 80 characters each), view timestamps and task ownership metadata. Titles and conversation names are displayed only in local memory. They are never written to plugin storage, logged or uploaded. Topology and member profiles do not read item descriptions, comments or conversation bodies. Paired status uses saved Orca connections and CLI tools. Subprocesses inherit a minimal environment. The plugin trusts the running Orca host’s path and checks installation metadata (`app-update.yml` on Windows or `CFBundleIdentifier` on macOS) without verifying its signature. Only paths specified via `ORCA_APP` or found through automatic discovery require signature verification.
- The read-only `orca bot list --json` command supplies the public role description (`specialty`, up to 240 characters). Other fields taken from this command are identifiers, names, hosts, agent types and pause status. The plugin does not read memory files or save chat lists or associations from this command.
- The plugin does not read, open, change or delete project files, persist message bodies, terminal output or credentials, call models or change bot settings or paired hosts. Orca handles local navigation and confirmed chat closures. The plugin never writes directly to Orca databases.
- Local plugin storage holds work records, filters including search text, ignored and read markers, card width and display preferences. It retains up to 3,600 records and 600 blocked intervals from the last 30 days. The first standalone launch creates an empty document for Orca in `~/Library/Application Support/Bot 工作面板/` on macOS or `%APPDATA%\Bot 工作面板\` on Windows. The document contains no work records.

## Contribute translations

Edit or add a [local dictionary](src/locales.ts) against the English keys. Preserve placeholders such as `{count}` and `{version}` and singular/plural key pairs. For a new language, register the locale, matching rules and formats in [the localization module](src/i18n.ts). Pass UI messages as keys and arguments. Keep translations out of work records. Update all three READMEs, run the dictionary, documentation and browser checks in the [local test guide](tests/README.md), and inspect narrow and standalone layouts in light and dark themes. Use only synthetic examples in submissions.

## Local workflows

Open a workflow from a local segment card (Alt+↓) or **Workflow** next to **Topology**. Orca’s official `orca.shell.openExternal` API opens the canvas in your default browser. If the browser is unavailable, Orca opens its built-in editor. Cancelling the prompt stops the request. The Command Palette still opens the editor, where you can select **Open in browser ↗**.

**Bots & workflows** shows each local bot’s avatar and name, open tab count and items that need your attention. Expand a bot to see its home chat, other conversations and standalone terminals. Select the home chat or another chat by name to see all its retained rounds and calls, even without an item. The left chevron toggles the records below it. Click ↗ to return to the tab in Orca. Standalone terminals open directly in Orca.

Each chat groups its **Items** and **Collab** entries by session ID, so chats with the same title stay separate. Records without a matching open tab appear under **Outside open tabs**. **History** starts collapsed. Search by title or number to find older records. Unanswered requests without an explicit waiting flag move from **Open** to **History** after 24 hours.

The ComfyUI-style canvas expands all retained turns by default. A blue context line connects successive turns in each chat from left to right. Execution cards show the Bot or worker, context usage when available, scripts and check results. Summaries use only structured actions. Colored slots list Skills and writes to memory, items and files. Select a Skill to highlight every execution that used it. Turn on **Module cards** to see Skills above each card and writes below it.

Each call wire shows the number, type, time, sender and recipient. Select **Prompt** or **Reply** to load the text on demand. You can compare prompts across repeated calls. A dashed amber wire points to the turn a reply woke only when the delivery record identifies it. Otherwise, the saved reply stays on the call wire. Use the arrows to step through calls or enter a number and press Enter. Drag cards to move them, drag the background to pan and use the wheel to zoom. Large graphs include a minimap at the bottom left. Use **Auto-layout** to restore the layout.

**All nodes** is the default. It includes activity before item creation and other work in the same chat. The totals in the upper left count retained turns and calls. Older updates without a turn record appear separately. **Item and shared turns** shows explicitly linked calls and calls from turns that updated the item. A shared turn covers several items, so a call in that turn may belong to another item. Filter further by chat, caller or recipient.

**Concurrent calls** shows independent receiving turns in different chats whose processing intervals overlap. Select a call to see the intervals and how long they overlapped. Parent and child calls and overlaps within one chat have a separate label. **Overlapping requests** can include queueing and waits for replies. Requests recorded in the same second have no known order within that second. If a local chat cannot be verified, the canvas keeps the known nodes and links.

The local server starts on demand and listens only on `127.0.0.1`. The browser exchanges a single-use ticket for an `HttpOnly` cookie. After all browser canvases disconnect, the server shuts down after 15 minutes of inactivity.

Read-only queries link local items, dispatches, request IDs and structured delivery metadata. Opening a message loads only the authorized Bot message, delivered text, worker assignment or result for that chat or item, with common credentials masked. Missing originals are labelled as summary only or unavailable. Steps omit command arguments and terminal output. Rule drafts for the current node or first item stay in local plugin storage and never change history or production runs. Keep sensitive information out of rule names.

Optional receipts go in `bot-attendance-receipts` under the Orca data directory. Use one object per JSON file or JSONL line. Provide `node` (item UID or dispatch ID) and `script`. Optional fields include `revision`, `args` (string[]), `exit` (integer), `result`, `rules` ([{name, result}]). `result` ∈ `passed | failed | unknown | notRun`.

## Contributors

[![OtherWow](https://github.com/OtherWow.png?size=64)](https://github.com/OtherWow) [OtherWow](https://github.com/OtherWow) · Author and maintainer

[![nlzx01](https://github.com/nlzx01.png?size=64)](https://github.com/nlzx01) [nlzx01](https://github.com/nlzx01) · Three-column overview and independent timeline toggle ([#5](https://github.com/OtherWow/orca-bot-attendance/pull/5)) · Reopening past local chats with Go to ([#4](https://github.com/OtherWow/orca-bot-attendance/pull/4))

[Local test guide](tests/README.md) · [MIT license](LICENSE)
