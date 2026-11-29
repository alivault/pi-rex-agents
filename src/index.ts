/**
 * pi-rex-agents: subagents for Pi in Rex tabs that talk both ways.
 *
 * - The parent starts subagents (`subagent`), sends them steers and
 *   follow-ups (`subagent_send`), reads and edits their queues
 *   (`subagent_queue`), and waits for, stops, or closes them
 *   (`subagent_control`).
 * - A subagent asks its parent with `ask_parent`. Each turn end of a subagent
 *   goes to the parent as a question or done.
 *
 * Messages go through files (see `store.ts`). Each Pi delivers its own inbox
 * through pi-queue-steer, so they show in its steer and follow-up boxes.
 * A subagent stays open after its turn, so the parent can send it more work.
 * When its Pi is gone, `subagent_send` opens its session again in a new tab.
 */
import { watch, type FSWatcher } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isToolCallEventType, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { bashGuard, guardSummary } from "./guard.ts";
import { registerSearch } from "./search-tools.ts";
import { Type } from "typebox";
import { buildChildArgv, ENV_AGENT_ID } from "./launch.ts";
import { classifyTurnEnd, clip, lastAnswer, questionText, runReport, subagentPrompt } from "./messages.ts";
import { CHANGED_CHANNEL, createQueueClient, DELIVERED_CHANNEL, isDeliveredEvent, isSnapshot, READY_CHANNEL } from "./queue-client.ts";
import { InboxReceiver, type DeliveryOutcome } from "./receiver.ts";
import { closeBlock, focusBlock, interrupt, openTab, run, screenTail } from "./rex.ts";
import {
	adoptChildren,
	agentPaths,
	childLimits,
	childrenOf,
	descendantsOf,
	maxDepth,
	maxRunning,
	ensureAgentDirs,
	findChild,
	isRunning,
	listInbox,
	listRecords,
	newId,
	parentAgentId,
	readQueueMirror,
	readRecord,
	removeFromInbox,
	sendToInbox,
	takeCommandResult,
	updateRecord,
	writeQueueMirror,
	writeRecord,
	type AgentRecord,
	type BusMessage,
	type CommandResult,
	type Lane,
	type MessageKind,
	type QueueCommand,
} from "./store.ts";
import { createWorktree, removeWorktreeIfClean, worktreeSummary } from "./worktree.ts";

const RUNTIME_CHANNEL = "pi-rex-agents:runtime";
const DELIVERED_ENTRY = "rex-agents-delivered";
const STATUS_KEY = "rex-agents";
const DEFAULT_WAIT_SECONDS = 600;
const COMMAND_TIMEOUT_MS = 5_000;

type Events = ExtensionAPI["events"];

/** Load once per Pi, also when the package and `-e` both name this file. */
function claimRuntime(events: Events): boolean {
	let claimed = false;
	const probe = events.on(RUNTIME_CHANNEL, (data) => {
		if ((data as { pong?: boolean } | undefined)?.pong) claimed = true;
	});
	events.emit(RUNTIME_CHANNEL, { ping: true });
	probe();
	if (claimed) return false;
	events.on(RUNTIME_CHANNEL, (data) => {
		if ((data as { ping?: boolean } | undefined)?.ping) events.emit(RUNTIME_CHANNEL, { pong: true });
	});
	return true;
}

function text(value: string, details: Record<string, unknown> = {}) {
	return { content: [{ type: "text" as const, text: value }], details };
}

function describe(record: AgentRecord): string {
	const running = isRunning(record);
	const state = !running ? "closed" : record.status === "starting" ? "starting" : record.status;
	const report = record.lastReport ? `, last report: ${record.lastReport}` : "";
	const worktree = record.worktree ? `, worktree ${record.worktree.path}` : "";
	const nesting = record.canSpawn ? `, may start subagents (depth ${record.depth ?? 1})` : "";
	return `${record.label} (${record.id}): ${state}, access ${record.access}${nesting}${report}${worktree}`;
}

export default function piRexAgents(pi: ExtensionAPI): void {
	if (!claimRuntime(pi.events)) return;

	const entry = fileURLToPath(import.meta.url);
	const queue = createQueueClient(pi.events);
	const delivered = new Set<string>();
	const waiters = new Set<{ from: Set<string> | null; resolve: (message: BusMessage | undefined) => void }>();
	let ctx: ExtensionContext | undefined;
	let selfId: string | undefined;
	let child: AgentRecord | undefined;
	let askedParent = false;
	let runStart = 0;
	let watcher: FSWatcher | undefined;
	let safetyTimer: ReturnType<typeof setInterval> | undefined;
	let mirrorTimer: ReturnType<typeof setTimeout> | undefined;

	const log = (line: string) => {
		if (process.env.PI_REX_AGENTS_DEBUG) console.error(`[pi-rex-agents] ${line}`);
	};

	const markDelivered = (id: string, outcome: DeliveryOutcome) => {
		if (delivered.has(id)) return;
		delivered.add(id);
		pi.appendEntry(DELIVERED_ENTRY, { id, outcome });
	};

	const receiver = new InboxReceiver({
		agentId: () => selfId,
		queue,
		sendDirect: (message, lane) => {
			if (!ctx || ctx.isIdle()) pi.sendUserMessage(message);
			else pi.sendUserMessage(message, { deliverAs: lane });
		},
		isDelivered: (id) => delivered.has(id),
		markDelivered,
		claim: (message) => {
			for (const waiter of waiters) {
				if (waiter.from && !waiter.from.has(message.from)) continue;
				waiters.delete(waiter);
				waiter.resolve(message);
				return true;
			}
			return false;
		},
		log,
	});

	const refreshStatus = async () => {
		if (!ctx || (child && !child.canSpawn) || !selfId) return;
		const children = await childrenOf(selfId);
		const running = children.filter(isRunning);
		if (children.length === 0) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
			return;
		}
		const working = running.filter((record) => record.status === "working" || record.status === "starting").length;
		const asking = running.filter((record) => record.status === "idle" && record.lastReport === "question").length;
		const parts = [`${running.length} subagent${running.length === 1 ? "" : "s"}`];
		if (working) parts.push(`${working} working`);
		if (asking) parts.push(`${asking} asking`);
		ctx.ui.setStatus(STATUS_KEY, parts.join(" · "));
	};

	const startWatching = async () => {
		watcher?.close();
		clearInterval(safetyTimer);
		if (!selfId) return;
		await ensureAgentDirs(selfId);
		try {
			watcher = watch(agentPaths(selfId).inbox, () => {
				void receiver.scan().then(refreshStatus);
			});
		} catch (error) {
			log(`watch failed: ${String(error)}`);
		}
		// A safety net for missed file events. It only reads one folder.
		safetyTimer = setInterval(() => void receiver.scan(), 5_000);
		await receiver.scan();
	};

	const sendMessage = async (input: { to: string; kind: MessageKind; text: string; fromLabel: string; command?: QueueCommand }) => {
		if (!selfId) throw new Error("No agent ID yet");
		const message: BusMessage = {
			version: 1,
			id: newId(),
			from: selfId,
			fromLabel: input.fromLabel,
			to: input.to,
			kind: input.kind,
			text: input.text,
			...(input.command ? { command: input.command } : {}),
			createdAt: Date.now(),
		};
		await sendToInbox(message);
		return message;
	};

	// pi-queue-steer events

	pi.events.on(READY_CHANNEL, () => void receiver.onReady());
	pi.events.on(DELIVERED_CHANNEL, (data) => {
		if (isDeliveredEvent(data)) void receiver.onDelivered(data);
	});
	pi.events.on(CHANGED_CHANNEL, (data) => {
		receiver.onChanged(data);
		if (!child || !isSnapshot(data)) return;
		const id = child.id;
		clearTimeout(mirrorTimer);
		mirrorTimer = setTimeout(() => {
			void writeQueueMirror(id, {
				updatedAt: Date.now(),
				paused: data.paused,
				editing: data.editing,
				items: data.items,
			}).catch((error) => log(`mirror failed: ${String(error)}`));
		}, 100);
	});

	// Session lifecycle

	pi.on("session_start", async (_event, context) => {
		ctx = context;
		delivered.clear();
		for (const item of context.sessionManager.getEntries()) {
			const custom = item as { type?: string; customType?: string; data?: { id?: unknown } };
			if (custom.type === "custom" && custom.customType === DELIVERED_ENTRY && typeof custom.data?.id === "string") {
				delivered.add(custom.data.id);
			}
		}

		// A subagent knows its ID from the environment. After Rex reopens a
		// tab, the environment can be gone: then the session file names it.
		const sessionFile = context.sessionManager.getSessionFile() ?? null;
		const envId = process.env[ENV_AGENT_ID]?.trim();
		child = envId ? await readRecord(envId) : undefined;
		if (!child && sessionFile) {
			child = (await listRecords()).find((record) => record.sessionFile && resolve(record.sessionFile) === resolve(sessionFile));
		}
		if (child) {
			const rexSession = process.env.REX_SESSION;
			const rexBlock = process.env.REX_BLOCK;
			child =
				(await updateRecord(child.id, (record) => {
					record.pid = process.pid;
					record.sessionFile = sessionFile ?? record.sessionFile;
					if (record.status === "exited" || record.status === "starting") record.status = "idle";
					if (rexSession && rexBlock) record.rex = { sessionId: rexSession, blockId: rexBlock };
				})) ?? child;
			selfId = child.id;
		} else {
			const sessionId = context.sessionManager.getSessionId();
			selfId = parentAgentId(process.env.REX_BLOCK, sessionId);
			const adopted = await adoptChildren(sessionId, selfId);
			if (adopted.length > 0) {
				context.ui.notify(`Subagents of this conversation now report here: ${adopted.map((record) => record.label).join(", ")}`, "info");
			}
		}
		await startWatching();
		await refreshStatus();
	});

	pi.on("session_shutdown", async (event) => {
		watcher?.close();
		watcher = undefined;
		clearInterval(safetyTimer);
		clearTimeout(mirrorTimer);
		receiver.stop();
		for (const waiter of waiters) waiter.resolve(undefined);
		waiters.clear();
		if (child && event.reason !== "reload") {
			await updateRecord(child.id, (record) => {
				record.status = "exited";
				record.pid = null;
			}).catch(() => undefined);
		}
		ctx = undefined;
	});

	// Subagent side

	pi.on("before_agent_start", (event) => {
		if (!child) return;
		return {
			systemPrompt: `${event.systemPrompt}\n\n${subagentPrompt({
				label: child.label,
				askUser: child.askUser,
				...(child.worktree ? { worktree: child.worktree.path } : {}),
				limits: guardSummary(child.denyCommands),
				...(child.canSpawn ? { spawn: { depth: child.depth ?? 1, maxDepth: maxDepth() } } : {}),
			})}`,
		};
	});

	// The bash guard (as in Smith). It also sees bash calls from codemode scripts.
	pi.on("tool_call", async (event, context) => {
		if (!child || !isToolCallEventType("bash", event)) return;
		const reason = await bashGuard(event.input.command, {
			cwd: context.cwd,
			...(child.denyCommands ? { denyCommands: child.denyCommands } : {}),
			currentBranch: async (dir) => (await run("git", ["-C", dir, "branch", "--show-current"]).catch(() => "")).trim() || undefined,
		});
		if (reason) return { block: true, reason: `${reason}. Ask the parent with ask_parent if you need it.` };
	});

	pi.on("agent_start", async (_event, context) => {
		if (!child) return;
		runStart = context.sessionManager.getBranch().length;
		await updateRecord(child.id, (record) => {
			record.status = "working";
		});
	});

	pi.on("agent_settled", async (event, context) => {
		if (!child || !selfId) return;
		const record = (await readRecord(child.id)) ?? child;
		const asked = askedParent;
		askedParent = false;
		const branch = context.sessionManager.getBranch();
		const last = lastAnswer(branch);
		const kind = classifyTurnEnd({ askedParent: asked, text: last });
		let reply = kind === "question" ? last : runReport(branch, runStart);

		// ask_parent already sent the question. Otherwise the turn's last
		// message is the report.
		if (!asked) {
			if (event.aborted) reply = `(The user stopped this turn.)${reply ? `\n\n${reply}` : ""}`;
			if (kind === "done" && record.worktree) reply = `${reply}\n\n${await worktreeSummary(record.worktree)}`;
			await sendMessage({
				to: record.parentId,
				kind,
				text: kind === "question" ? questionText(reply) : reply || "(No answer.)",
				fromLabel: record.label,
			});
		}
		child =
			(await updateRecord(child.id, (current) => {
				current.status = "idle";
				current.lastReport = kind;
			})) ?? child;
	});

	pi.registerTool({
		name: "ask_parent",
		label: "Ask parent",
		description:
			"Only for subagents: ask your parent agent a question. After the call, end your turn. The answer comes as a new message that starts with [from parent].",
		parameters: Type.Object({
			question: Type.String({ description: "The question, with the context the parent needs to answer it." }),
		}),
		async execute(_toolCallId, params) {
			if (!child) throw new Error("ask_parent works only in a subagent.");
			await sendMessage({ to: child.parentId, kind: "question", text: params.question, fromLabel: child.label });
			askedParent = true;
			return text("Your question went to the parent. End your turn now; the answer comes as a new message.");
		},
	});

	// Parent side

	const requireParent = () => {
		if (child && !child.canSpawn) throw new Error("This subagent may not start or manage subagents.");
		if (!selfId || !ctx) throw new Error("The session did not start yet.");
		return { parentId: selfId, context: ctx };
	};

	const requireChild = async (parentId: string, name: string) => {
		const record = await findChild(parentId, name);
		if (record) return record;
		const names = (await childrenOf(parentId)).map((candidate) => candidate.label);
		throw new Error(`No subagent "${name}". Subagents: ${names.join(", ") || "none"}.`);
	};

	/** Open the subagent's session again in a new tab. */
	const reopen = async (record: AgentRecord): Promise<AgentRecord> => {
		if (!record.sessionFile) throw new Error(`${record.label} has no saved session to open again.`);
		const sessionId = process.env.REX_SESSION ?? record.rex?.sessionId;
		if (!sessionId) throw new Error("Start Pi in Rex to open subagents.");
		const argv = await buildChildArgv({ record, entry, sessionFile: record.sessionFile });
		const rex = await openTab({ sessionId, label: record.label, cwd: record.cwd, argv });
		return (
			(await updateRecord(record.id, (current) => {
				current.rex = rex;
				current.status = "starting";
			})) ?? record
		);
	};

	/** The next question or done from `from` (or any subagent), or undefined after the timeout. */
	const waitForReport = async (from: string[] | null, timeoutSeconds: number, signal?: AbortSignal) => {
		const { parentId } = requireParent();
		const wanted = from ? new Set(from) : null;
		// A report may already wait in the inbox or in the follow-up queue.
		for (const message of await listInbox(parentId)) {
			if (message.kind !== "question" && message.kind !== "done") continue;
			if (wanted && !wanted.has(message.from)) continue;
			if (receiver.pendingIds().includes(message.id)) {
				const removed = queue.request({ op: "remove", externalId: message.id });
				if (!removed?.ok) continue;
			}
			markDelivered(message.id, "consumed");
			await removeFromInbox(parentId, message.id);
			return message;
		}
		return new Promise<BusMessage | undefined>((resolvePromise) => {
			const waiter = {
				from: wanted,
				resolve: (message: BusMessage | undefined) => {
					clearTimeout(timer);
					signal?.removeEventListener("abort", onAbort);
					resolvePromise(message);
				},
			};
			const timer = setTimeout(() => {
				waiters.delete(waiter);
				waiter.resolve(undefined);
			}, timeoutSeconds * 1000);
			const onAbort = () => {
				waiters.delete(waiter);
				waiter.resolve(undefined);
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			waiters.add(waiter);
		});
	};

	const formatReport = async (message: BusMessage | undefined, timeoutSeconds: number) => {
		if (!message) return text(`No report within ${timeoutSeconds}s. The subagents keep working; their reports come as follow-ups.`);
		const record = await readRecord(message.from);
		const name = record?.label ?? message.fromLabel;
		const head = message.kind === "question" ? `${name} asks (answer with subagent_send):` : `${name} is done:`;
		return text(`${head}\n${clip(message.text)}`, { agent: message.from, kind: message.kind });
	};

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Start a subagent: a new Pi in a background Rex tab that works on a task. It runs in the background and stays open after each turn.",
			"Each of its turn ends comes to you as a follow-up message: a question (answer it with subagent_send) or done (its report).",
			"Use worktree: true for subagents that change files in parallel. access: write (default), inspect (no edit or write), or read (read tools only).",
			"Set wait: true to get its first report as the result.",
		].join(" "),
		parameters: Type.Object({
			task: Type.String({ description: "A complete task. The subagent does not see your conversation." }),
			label: Type.Optional(Type.String({ description: "A short name, such as auth-fix. Also the tab name." })),
			cwd: Type.Optional(Type.String({ description: "Working directory. Default: yours." })),
			worktree: Type.Optional(Type.Boolean({ description: "Work in a new git worktree and branch." })),
			access: Type.Optional(Type.Union([Type.Literal("write"), Type.Literal("inspect"), Type.Literal("read")])),
			model: Type.Optional(Type.String({ description: "Model, such as anthropic/claude-sonnet-4-5. Default: yours." })),
			thinking: Type.Optional(Type.String({ description: "Thinking level. Default: yours." })),
			askUser: Type.Optional(Type.Boolean({ description: "Let it ask the user with ask_user. Default: false; it asks you." })),
			denyCommands: Type.Optional(
				Type.Array(Type.String(), {
					description: "Commands its bash refuses, such as npm publish. git push to main and sudo are always refused.",
				}),
			),
			allowSubagents: Type.Optional(
				Type.Boolean({
					description: `Let it start subagents of its own, up to ${maxDepth()} levels deep. Default: false.`,
				}),
			),
			wait: Type.Optional(Type.Boolean()),
			timeoutSeconds: Type.Optional(Type.Number()),
		}),
		async execute(_toolCallId, params, signal) {
			const { parentId, context } = requireParent();
			const sessionId = process.env.REX_SESSION;
			if (!sessionId) throw new Error("Start Pi in a Rex terminal to use subagents.");
			if (!params.task.trim()) throw new Error("The task is empty.");
			// A subagent never gives its subagents more than it has.
			const limits = childLimits(child ? ((await readRecord(child.id)) ?? child) : undefined, params);
			const running = (await childrenOf(parentId)).filter(isRunning).length;
			if (running >= maxRunning()) {
				throw new Error(`You already have ${running} running subagents. Wait for one, or close one.`);
			}

			const id = newId();
			const taken = new Set((await childrenOf(parentId)).map((record) => record.label));
			let label = params.label?.trim() || `sub-${id.slice(-4)}`;
			for (let n = 2; taken.has(label); n += 1) label = `${params.label?.trim() || "sub"}-${n}`;

			let cwd = resolve(context.cwd, params.cwd ?? ".");
			const record: AgentRecord = {
				version: 1,
				id,
				label,
				parentId,
				parentSessionId: context.sessionManager.getSessionId(),
				cwd,
				access: limits.access,
				askUser: limits.askUser,
				...(limits.denyCommands.length ? { denyCommands: limits.denyCommands } : {}),
				depth: limits.depth,
				canSpawn: limits.canSpawn,
				...(params.model ? { model: params.model } : context.model ? { model: `${context.model.provider}/${context.model.id}` } : {}),
				thinking: params.thinking ?? pi.getThinkingLevel(),
				rex: null,
				sessionFile: null,
				pid: null,
				status: "starting",
				lastReport: null,
				createdAt: Date.now(),
				updatedAt: Date.now(),
			};
			if (params.worktree) {
				const created = await createWorktree(cwd, label, id);
				record.worktree = created.worktree;
				record.cwd = cwd = created.cwd;
			}
			await writeRecord(record);
			const argv = await buildChildArgv({ record, entry, task: params.task });
			record.rex = await openTab({ sessionId, label, cwd, argv });
			await writeRecord(record);
			await refreshStatus();

			const started = `Started ${label} (${id}) in a Rex tab${record.worktree ? `, in worktree ${record.worktree.path}` : ""}.`;
			if (!params.wait) {
				return text(`${started} Its reports come to you as follow-ups; keep working.`, { agent: id, label });
			}
			const timeout = params.timeoutSeconds ?? DEFAULT_WAIT_SECONDS;
			const report = await waitForReport([id], timeout, signal);
			const formatted = await formatReport(report, timeout);
			return text(`${started}\n\n${formatted.content[0]!.text}`, { agent: id, label });
		},
	});

	pi.registerTool({
		name: "subagent_send",
		label: "Message subagent",
		description: [
			"Send a message to one of your subagents.",
			"mode followUp (default) waits until its current turn ends; steer reaches it at its next step while it works. An idle subagent starts at once.",
			"The message shows in the subagent's queue until it gets it; you can change it with subagent_queue. A closed subagent opens again.",
		].join(" "),
		parameters: Type.Object({
			agent: Type.String({ description: "Label or ID of the subagent." }),
			text: Type.String(),
			mode: Type.Optional(Type.Union([Type.Literal("followUp"), Type.Literal("steer")])),
			wait: Type.Optional(Type.Boolean({ description: "Wait for its next report." })),
			timeoutSeconds: Type.Optional(Type.Number()),
		}),
		async execute(_toolCallId, params, signal) {
			const { parentId } = requireParent();
			let record = await requireChild(parentId, params.agent);
			const mode: Lane = params.mode ?? "followUp";
			const message = await sendMessage({ to: record.id, kind: mode, text: params.text, fromLabel: "parent" });
			let note = "";
			if (!isRunning(record)) {
				record = await reopen(record);
				note = " It was closed, so it opened again in a new tab.";
			}
			await refreshStatus();
			const sent = `Sent to ${record.label} as ${mode === "steer" ? "a steer" : "a follow-up"} (message ${message.id}).${note}`;
			if (!params.wait) return text(sent, { message: message.id });
			const timeout = params.timeoutSeconds ?? DEFAULT_WAIT_SECONDS;
			const report = await waitForReport([record.id], timeout, signal);
			return text(`${sent}\n\n${(await formatReport(report, timeout)).content[0]!.text}`, { message: message.id });
		},
	});

	const runQueueCommand = async (record: AgentRecord, command: QueueCommand): Promise<CommandResult> => {
		const message = await sendMessage({ to: record.id, kind: "queue", text: "", fromLabel: "parent", command });
		const deadline = Date.now() + COMMAND_TIMEOUT_MS;
		while (Date.now() < deadline) {
			const result = await takeCommandResult(record.id, message.id);
			if (result) return result;
			await new Promise((done) => setTimeout(done, 100));
		}
		await removeFromInbox(record.id, message.id);
		return { ok: false, reason: "timeout", message: `${record.label} did not answer in time.` };
	};

	pi.registerTool({
		name: "subagent_queue",
		label: "Subagent queue",
		description: [
			"Read or change the messages that wait in a subagent's queue, before it gets them: yours, the user's, and other agents'.",
			"list shows each item with its ID. remove takes it out, edit replaces its text, move puts it in the steer or followUp lane.",
			"A change fails while the user edits that queue in the subagent's tab.",
		].join(" "),
		parameters: Type.Object({
			agent: Type.String({ description: "Label or ID of the subagent." }),
			action: Type.Union([Type.Literal("list"), Type.Literal("remove"), Type.Literal("edit"), Type.Literal("move")]),
			item: Type.Optional(Type.String({ description: "Item ID from list: a queue row such as steer-2, or a message ID." })),
			text: Type.Optional(Type.String({ description: "New text, for edit." })),
			lane: Type.Optional(Type.Union([Type.Literal("steer"), Type.Literal("followUp")])),
		}),
		async execute(_toolCallId, params) {
			const { parentId } = requireParent();
			const record = await requireChild(parentId, params.agent);
			const running = isRunning(record);

			if (params.action === "list") {
				const mirror = running ? await readQueueMirror(record.id) : undefined;
				const inQueue = new Set(mirror?.items.map((item) => item.externalId).filter(Boolean));
				const lines: string[] = [];
				for (const item of mirror?.items ?? []) {
					const from = item.from ? `from ${item.from}` : "from the user";
					const note = item.note ? `, ${item.note}` : "";
					lines.push(`- ${item.itemId} [${item.lane}] ${from} (${item.state}${note}): ${clip(item.text, 300)}`);
				}
				for (const message of await listInbox(record.id)) {
					if (message.kind === "queue" || inQueue.has(message.id)) continue;
					lines.push(`- ${message.id} [${message.kind}] from ${message.fromLabel} (not delivered yet): ${clip(message.text, 300)}`);
				}
				const head = `${describe(record)}${mirror?.editing ? " · the user is editing this queue" : ""}${mirror?.paused ? " · queue paused" : ""}`;
				return text(lines.length > 0 ? `${head}\n${lines.join("\n")}` : `${head}\nThe queue is empty.`);
			}

			if (!params.item) throw new Error(`${params.action} needs item: an ID from list.`);
			const ref = /^(steer|follow-up)-\d+$/.test(params.item) ? { itemId: params.item } : { externalId: params.item };
			const command: QueueCommand =
				params.action === "remove"
					? { op: "remove", ...ref }
					: params.action === "edit"
						? { op: "update", ...ref, ...(params.text !== undefined ? { text: params.text } : {}) }
						: { op: "move", ...ref, ...(params.lane ? { lane: params.lane } : {}) };

			let result: CommandResult;
			if (running) {
				result = await runQueueCommand(record, command);
			} else {
				// Nobody runs the inbox now: change the message file.
				const target = ref.externalId ? (await listInbox(record.id)).find((message) => message.id === ref.externalId) : undefined;
				if (!target) result = { ok: false, reason: "not_found", message: `${record.label} is closed, and its inbox has no ${params.item}.` };
				else if (command.op === "remove") {
					await removeFromInbox(record.id, target.id);
					result = { ok: true, itemId: target.id };
				} else {
					const changed: BusMessage =
						command.op === "update" ? { ...target, text: command.text ?? target.text } : { ...target, kind: command.lane ?? target.kind };
					await sendToInbox(changed);
					result = { ok: true, itemId: target.id };
				}
			}
			if (!result.ok) return text(`Could not ${params.action} ${params.item}: ${result.message ?? result.reason}`, { ...result });
			return text(`Done: ${params.action} ${params.item} in ${record.label}'s queue.`, { ...result });
		},
	});

	pi.registerTool({
		name: "subagent_control",
		label: "Subagent control",
		description: [
			"Manage your subagents. list: all of them with their state.",
			"wait: block until a subagent (or any, without agent) asks or is done, and get that report instead of a follow-up.",
			"interrupt: stop its current turn (Escape). close: end its Pi and tab; a clean worktree is removed.",
		].join(" "),
		parameters: Type.Object({
			action: Type.Union([Type.Literal("list"), Type.Literal("wait"), Type.Literal("interrupt"), Type.Literal("close")]),
			agent: Type.Optional(Type.String({ description: "Label or ID. Needed for interrupt and close." })),
			timeoutSeconds: Type.Optional(Type.Number()),
		}),
		async execute(_toolCallId, params, signal) {
			const { parentId } = requireParent();
			if (params.action === "list") {
				const children = await childrenOf(parentId);
				return text(children.length > 0 ? children.map((record) => `- ${describe(record)}`).join("\n") : "No subagents.");
			}
			if (params.action === "wait") {
				const from = params.agent ? [(await requireChild(parentId, params.agent)).id] : null;
				const timeout = params.timeoutSeconds ?? DEFAULT_WAIT_SECONDS;
				return formatReport(await waitForReport(from, timeout, signal), timeout);
			}
			if (!params.agent) throw new Error(`${params.action} needs agent.`);
			const record = await requireChild(parentId, params.agent);
			if (!isRunning(record) || !record.rex) return text(`${record.label} is not running.`);
			if (params.action === "interrupt") {
				await interrupt(record.rex);
				return text(`Sent Escape to ${record.label}. It stops its turn and reports to you.`);
			}
			const tail = await screenTail(record.rex, 5);
			// Close its own subagents first, deepest first.
			const notes: string[] = [];
			for (const target of [...(await descendantsOf(record.id)), record]) {
				if (target.rex && isRunning(target)) await closeBlock(target.rex).catch(() => undefined);
				await updateRecord(target.id, (current) => {
					current.status = "exited";
					current.pid = null;
				});
				if (target.id !== record.id) notes.push(`Closed its subagent ${target.label}.`);
				if (target.worktree) {
					const removed = await removeWorktreeIfClean(target.worktree);
					notes.push(
						removed.removed
							? `The worktree of ${target.label} was clean and is removed.`
							: `The worktree of ${target.label} stays at ${target.worktree.path}: ${removed.reason}.`,
					);
				}
			}
			await refreshStatus();
			return text(`Closed ${record.label}.${notes.length ? ` ${notes.join(" ")}` : ""}${tail ? `\nLast lines:\n${tail}` : ""}`);
		},
	});

	const search = registerSearch(pi);

	pi.registerCommand("agents", {
		description: "List subagents, /agents go <name> to show one, /agents search <words> to search all sessions",
		handler: async (args, context) => {
			if (!selfId) return;
			const [action, ...rest] = args.trim().split(/\s+/);
			if (action === "search") {
				await search.command(rest.join(" "), context);
				return;
			}
			if (action === "go" && rest.length > 0) {
				const record = await findChild(selfId, rest.join(" "));
				if (!record?.rex || !isRunning(record)) {
					context.ui.notify(`No running subagent "${rest.join(" ")}"`, "warning");
					return;
				}
				await focusBlock(record.rex);
				return;
			}
			const children = await childrenOf(selfId);
			context.ui.notify(children.length > 0 ? children.map(describe).join("\n") : "No subagents.", "info");
		},
	});
}
