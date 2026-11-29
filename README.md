# pi-rex-agents

Subagents for [Pi](https://pi.dev) that run in [Rex](https://www.superlogical.com/rex) tabs and talk both ways.

- The parent starts subagents and sends them **steers** and **follow-ups**. It can **read and edit a subagent's queue** before the subagent gets the messages.
- A subagent **asks its parent** questions. Each of its turns ends with a report to the parent: a question or done.
- Each subagent is a real, interactive Pi in a background Rex tab. You can watch it, type in it, or take it over.
- Subagents can start their own subagents, with limits no wider than their parent's.
- `agent_search` searches the messages of all Pi sessions on the machine, also old ones.

> **Status:** experimental. Tested on macOS with Pi 1.7 and Rex 0.1 preview. The API and the state files can change.

## Example

You ask Pi:

> Start a subagent in a worktree to fix the flaky login test. It must not change the public API without asking.

Pi calls `subagent`. A new Rex tab opens in the background, and the subagent works there. When it needs a decision, it calls `ask_parent`, and the question comes to your Pi as a follow-up:

```
● auth-fix › Question: The fix needs a new optional field on LoginResult. May I add it?
```

Your Pi (or you) answers with `subagent_send`. When the subagent is done, its report comes the same way, with a summary of its worktree. While it works, you or your Pi can steer it, queue more work, or change what waits in its queue.

## Requirements

- [Pi](https://pi.dev) 1.7 or later, running in a [Rex](https://www.superlogical.com/rex) terminal (Rex sets `REX_SESSION`).
- Node.js 22.13 or later. Search uses `node:sqlite`.
- `git`, for subagents with `worktree: true`.
- Recommended: [pi-queue-steer](https://github.com/alivault/pi-queue-steer). See [Without pi-queue-steer](#without-pi-queue-steer).

## Install

```bash
pi install git:https://github.com/alivault/pi-queue-steer   # recommended
pi install git:https://github.com/alivault/pi-rex-agents
```

Then start Pi in a Rex tab, or run `/reload`.

To try a checkout for one session: `pi -e ./src/index.ts`.

## Tools

| Tool | Who has it | What it does |
|---|---|---|
| `subagent` | parent | Start a subagent in a background tab. Options: `task`, `label`, `cwd`, `worktree`, `access` (`write`, `inspect`, `read`), `model`, `thinking`, `askUser`, `denyCommands`, `allowSubagents`, `wait`. |
| `subagent_send` | parent | Send a `followUp` (default) or a `steer`. An idle subagent starts at once. A closed subagent opens its session again in a new tab. `wait: true` returns its next report. |
| `subagent_queue` | parent | `list` a subagent's queue (your rows, the parent's, and messages not yet delivered), or `remove`, `edit`, or `move` one item. |
| `subagent_control` | parent | `list` subagents, `wait` for the next report, `interrupt` a turn, or `close` a subagent and the subagents below it. |
| `ask_parent` | subagent | Ask the parent, then end the turn. The answer comes as `[from parent] …`. |
| `agent_search` | all | Search the messages of all Pi sessions. Filter by `agent`, `cwd`, `sinceDays`, or `kinds`. |
| `agent_read` | all | Read the messages around a search hit. |

A subagent gets the parent tools only when its parent sets `allowSubagents: true`.

Commands: `/agents` lists your subagents, `/agents go <name>` shows a subagent's tab, and `/agents search <words>` searches all sessions.

## Without pi-queue-steer

pi-rex-agents works without pi-queue-steer. It then gives messages straight to Pi's own steer and follow-up queues, with a `[from <sender>]` tag. You lose these parts:

| With pi-queue-steer | Without it |
|---|---|
| Each message waits in a visible steer or follow-up box, with its sender, such as `parent › Use the v2 API`. You can edit, reorder, or delete it before Pi gets it. | Pi gets the message at once. You see it only when it arrives. |
| The parent can list, edit, move, and remove items in a subagent's queue. | `subagent_queue` sees only messages that wait in the inbox of a closed subagent. |
| A message file stays until Pi gets the message, so a crash does not lose it. | The file goes away when the message goes to Pi. A crash at that moment can lose it. |

## How it works

```
parent Pi                                   subagent Pi (Rex tab)
  subagent_send ──► agents/<child>/inbox/ ──► queue box ──► Pi
  subagent_queue ─► queue command ──────────► queue API ──► result file
  follow-up box ◄── agents/<parent>/inbox/ ◄── question or done at each turn end
```

1. Files carry all messages. A sender writes a message file to the receiver's inbox, in `~/.pi/agent/rex-agents/agents/<id>/inbox/`.
2. Each Pi watches its own inbox and queues each message with its sender's name. Pi records the IDs of delivered messages in its session, so no message arrives twice.
3. Messages from a subagent never steer its parent. They are follow-ups, in order with your own.
4. A report holds the subagent's last answer to each prompt of its run, and a summary of its worktree.
5. `wait` takes the next report of a subagent and removes it from the follow-up queue, so the parent does not see it twice.
6. A subagent writes a copy of its queue to `queue.json` for `subagent_queue list`. A change goes to the subagent as a command. pi-queue-steer applies it and adds a note such as `edited by parent`.
7. In Rex, a parent's inbox belongs to its terminal tab, not its Pi session. After `/new`, its subagents still report to that tab. When you `/resume` a conversation in another tab, the subagents it started, and their waiting reports, move to that tab.

## Limits and safety

- **You go first.** A queue change from another agent fails while you edit that queue.
- **Access levels remove tools. They are not a sandbox.** `inspect` removes `edit` and `write`. `read` allows only `read`, `grep`, `find`, `ls`, `ask_parent`, and the search tools, and turns off MCP. Bash in `inspect` can still change files.
- **Bash guard.** A subagent's bash refuses `git push` to main or master, `sudo`, and the commands in `denyCommands`, such as `npm publish`. It also checks `bash -c '…'`, chains such as `a && b`, and bash calls from codemode. It stops mistakes, not a script that tries to get around it.
- A subagent cannot ask you with `ask_user` unless its parent sets `askUser: true`. It asks its parent.
- **Nesting:** subagents nest up to 3 levels deep, and one parent runs up to 6 subagents at once. A subagent never gives its subagents more than it has: the lower access level, its denied commands plus new ones, and `ask_user` only when it has it.
- **One machine.** Agents talk through local files. Subagents on other Rex hosts are not supported.
- **A crash ends the turn in progress.** The messages survive, and the subagent's session opens again on its next message, but Pi does not continue a turn that a crash cut off.

## Search across agents

`agent_search` uses a full-text index (SQLite FTS5) of all Pi sessions in `~/.pi/agent/sessions` and of the subagents' sessions.

- **What goes in:** user messages, assistant text with tool calls in short form, compaction summaries, and the first 1,000 characters of each tool result. Thinking and images do not go in.
- **Where:** `~/.pi/agent/rex-agents/search.sqlite`. You can delete it at any time; it builds again.
- **Updates:** Pi only adds lines to a session file, so the index reads only the new lines. One Pi at a time updates it in the background, 25 ms at a time. Every Pi can search it.
- **Matching:** every word must match, and the last word matches as a prefix. Other forms of a word match too: `reconnect` finds `reconnecting`. When no message has all the words, the search shows messages that have some of them.
- **Speed:** on one MacBook with 634 sessions (2.66 GB), the first build took 11 s, the index was 102 MB, and searches took 2 to 14 ms.

## Configuration

| Variable | Use |
|---|---|
| `PI_REX_AGENTS_DIR` | State folder. Default: `~/.pi/agent/rex-agents`. |
| `PI_REX_AGENTS_PI` | The `pi` command for subagents. Default: `pi`. |
| `PI_REX_AGENTS_PI_ARGS` | More Pi arguments for each subagent, as a JSON array. |
| `PI_REX_AGENTS_MAX_DEPTH` | How deep subagents may nest. Default: 3. |
| `PI_REX_AGENTS_MAX_RUNNING` | Running subagents per parent. Default: 6. |
| `PI_REX_AGENTS_SEARCH` | `0` turns off the search index. |
| `PI_REX_AGENTS_REX` | The `rex` command. Default: `rex`. |
| `PI_REX_AGENTS_DEBUG` | Print debug lines. |

## Development

```bash
npm install
npm test
npm run typecheck
```

To try checkouts of both extensions, without the installed ones:

```bash
PI_REX_AGENTS_PI_ARGS='["--no-extensions","-e","/path/to/pi-queue-steer/index.ts"]' \
pi --no-extensions -e /path/to/pi-queue-steer/index.ts -e ./src/index.ts
```

## Credits

- [pi-rex-subagents](https://github.com/mattpjohnston/pi-rex-subagents) by mattpjohnston: subagents as Pi in Rex tabs, and files as the channel.
- [Smith](https://github.com/alivault/smith), a web workspace for durable Pi agents: question and done reports, the parent's follow-up queue, editing a subagent's queue, the bash guard, nesting limits, and search across agents.

## Licence

MIT. See [LICENSE](LICENSE).
