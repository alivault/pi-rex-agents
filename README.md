# pi-rex-agents

Subagents for [Pi](https://pi.dev) in [Rex](https://www.superlogical.com/rex) tabs that talk both ways.

- The parent starts subagents, sends them **steers** and **follow-ups**, and **reads and edits their queues** before they get the messages.
- A subagent **asks its parent** questions. Each of its turn ends goes to the parent as a question or as done.
- Each subagent is a real, interactive Pi in a background Rex tab. You can watch it, type in it, and edit its queue yourself.
- Messages show in [pi-queue-steer](https://github.com/alivault/pi-queue-steer)'s steer and follow-up boxes, with the sender: `parent › Use the v2 API`.

It takes ideas from [pi-rex-subagents](https://github.com/mattpjohnston/pi-rex-subagents) (subagents as Pi in Rex tabs, files as the channel) and from Smith (the parent's follow-up queue, question and done reports, and editing a subagent's queue).

## Requirements

- Pi 1.7 or later, started in a Rex terminal (`REX_SESSION` set).
- pi-queue-steer with its event API (branch `agent-api`). Without it, messages go straight to Pi, and the queue tools can change only messages that wait in the inbox.
- `git`, for `worktree: true`.

## Install

```bash
pi install git:github.com/alivault/pi-rex-agents
```

Or try a checkout: `pi -e ./src/index.ts`.

## Tools

The parent gets four tools to manage subagents. A subagent gets `ask_parent`, and the four parent tools only when its parent sets `allowSubagents: true`. Everyone gets the two search tools.

| Tool | What it does |
|---|---|
| `subagent` | Start a subagent in a background tab. `task`, `label`, `cwd`, `worktree`, `access` (`write`, `inspect`, `read`), `model`, `thinking`, `askUser`, `denyCommands`, `allowSubagents`, `wait`. |
| `subagent_send` | Send a `followUp` (default) or a `steer` to a subagent. An idle subagent starts at once. A closed subagent opens its session again in a new tab. `wait: true` returns its next report. |
| `subagent_queue` | `list` the subagent's queue (the user's rows, the parent's, and messages not yet delivered), or `remove`, `edit`, or `move` one item. |
| `subagent_control` | `list` subagents, `wait` for the next report, `interrupt` a turn (Escape), or `close` a subagent. Close removes a clean worktree. |
| `ask_parent` | Only in a subagent: ask the parent, then end the turn. The answer comes as `[from parent] …`. |
| `agent_search` | Search the messages of all Pi sessions on this machine: yours, other agents', subagents', also old ones. Filter by `agent`, `cwd`, `sinceDays`, or `kinds`. |
| `agent_read` | Read the messages around a hit (`session`, `entry`, `before`, `after`). |

`/agents` lists the subagents. `/agents go <name>` shows a subagent's tab. `/agents search <words>` searches all sessions.

## Search across agents

A full-text index (SQLite FTS5, like Smith's) of all Pi sessions in `~/.pi/agent/sessions` and of the subagents' sessions. It holds user messages, assistant text with tool calls in short, compaction summaries, and the first 1,000 characters of each tool result; not thinking or images.

- The index is `~/.pi/agent/rex-agents/search.sqlite`. Delete it at any time; it builds again.
- Pi only adds lines to a session, so the index reads only new lines. One Pi at a time writes it (`search.lock`), in steps of 25 ms in the background. Every Pi can search it.
- A search needs every word, the last one as a prefix, with stemming (`reconnect` finds `reconnecting`). When no message has all the words, it shows messages with some of them.
- Measured on this Mac: 634 sessions, 2.66 GB, full build in 11 s, index 102 MB, searches in 2 to 14 ms.
- Set `PI_REX_AGENTS_SEARCH=0` to turn it off.

## How messages flow

```
parent Pi                                   subagent Pi (Rex tab)
  subagent_send ──► agents/<child>/inbox/ ──► pi-queue-steer box ──► Pi
  subagent_queue ─► queue command ──────────► pi-queue-steer API ──► result file
  follow-up box ◄── agents/<parent>/inbox/ ◄── question or done at each turn end
```

1. A sender writes a message file to the receiver's inbox, `~/.pi/agent/rex-agents/agents/<id>/inbox/`.
2. The receiver's Pi watches its inbox. It queues each message in pi-queue-steer with the sender's name. The file stays until pi-queue-steer reports it as delivered, so a reload or crash does not lose it. Delivered message IDs go into the session, so nothing arrives twice.
3. Messages from subagents never steer the parent. They are follow-ups, in order with the user's own.
4. A subagent's report holds its last answer to each prompt of the run, and a worktree summary.
5. `wait` (on `subagent`, `subagent_send`, and `subagent_control`) takes the next report of that subagent and removes it from the follow-up queue, so the parent does not see it twice.
6. The subagent writes a copy of its queue to `queue.json`; `subagent_queue list` reads it. A change goes to the subagent as a command, and pi-queue-steer applies it with a note such as `edited by parent`.

## Rules

- **The user goes first.** A queue change fails while the user edits that queue in the subagent's tab.
- A message that Pi already took cannot change.
- `access: inspect` removes `edit` and `write`; `access: read` allows only `read`, `grep`, `find`, `ls`, and `ask_parent`, without MCP. These are tool limits, not a sandbox.
- A subagent's bash refuses `git push` to main or master, `sudo`, and the parent's `denyCommands` (such as `npm publish`). It also checks `bash -c`, chains such as `a && b`, and bash calls from codemode. This guard is ported from Smith. It stops mistakes, not a determined script.
- A subagent cannot ask the user unless the parent sets `askUser: true`.
- **Nesting (as in Smith):** with `allowSubagents: true`, a subagent can start its own subagents, up to 3 levels deep. Their reports and questions go to it, not to the top parent. A subagent never gives its subagents more than it has: the lower access level, its denied commands plus the new ones, and `ask_user` only when it has it. One parent may run 6 subagents at once. `close` also closes the subagents below, deepest first.
- In Rex, the parent's inbox belongs to its terminal block, not its Pi session. After `/new` in that tab, its subagents still report there. When you `/resume` a conversation in another tab, the subagents it started, and their waiting reports, move to that tab. Outside Rex, the inbox is the session ID.

## Configuration

| Variable | Use |
|---|---|
| `PI_REX_AGENTS_DIR` | State folder. Default: `~/.pi/agent/rex-agents`. |
| `PI_REX_AGENTS_PI` | The `pi` command for subagents. |
| `PI_REX_AGENTS_PI_ARGS` | More Pi arguments for each subagent, as a JSON array. |
| `PI_REX_AGENTS_MAX_DEPTH` | How deep subagents may nest. Default 3. |
| `PI_REX_AGENTS_MAX_RUNNING` | Running subagents per parent. Default 6. |
| `PI_REX_AGENTS_SEARCH` | `0` turns off the search index. |
| `PI_REX_AGENTS_DEBUG` | Print debug lines. |

## Development

```bash
npm install
npm test
npm run typecheck
```

To test with checkouts of both extensions, without the installed ones:

```bash
PI_REX_AGENTS_PI_ARGS='["--no-extensions","-e","/path/to/pi-queue-steer/index.ts"]' \
pi --no-extensions -e /path/to/pi-queue-steer/index.ts -e ./src/index.ts
```

## Licence

MIT.
