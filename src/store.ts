/**
 * Files on disk carry all messages between agents. Each agent has a folder:
 *
 * ```
 * <state>/agents/<agentId>/
 *   agent.json        the agent record (children only)
 *   inbox/<id>.json   messages to this agent, oldest first
 *   results/<id>.json answers to queue commands that this agent ran
 *   queue.json        a copy of its pi-queue-steer queue, for the parent
 * ```
 *
 * Writers use a temporary file and a rename, so a reader never sees half a
 * file. A message file stays until the receiver delivers it to Pi.
 */
import { randomBytes } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export type Access = "write" | "inspect" | "read";
export type Lane = "steer" | "followUp";
export type AgentStatus = "starting" | "working" | "idle" | "exited";
export type ReportKind = "question" | "done";

export interface WorktreeInfo {
	path: string;
	branch: string;
	base: string;
	repository: string;
}

export interface RexLocation {
	sessionId: string;
	blockId: string;
}

export interface AgentRecord {
	version: 1;
	id: string;
	label: string;
	/** The agent ID of the parent. See `parentAgentId`. */
	parentId: string;
	/** The parent's Pi session when it started this agent. */
	parentSessionId?: string;
	cwd: string;
	access: Access;
	askUser: boolean;
	/** Commands that its bash refuses, beside git push to main and sudo, such as `npm publish`. */
	denyCommands?: string[];
	/** 1 for a subagent of a user's Pi, 2 for its subagent, and so on. */
	depth?: number;
	/** It may start subagents of its own. */
	canSpawn?: boolean;
	model?: string;
	thinking?: string;
	worktree?: WorktreeInfo;
	rex: RexLocation | null;
	sessionFile: string | null;
	pid: number | null;
	status: AgentStatus;
	lastReport: ReportKind | null;
	createdAt: number;
	updatedAt: number;
}

export type MessageKind = "steer" | "followUp" | "question" | "done" | "queue";

/** A change to a row in the receiver's queue. */
export interface QueueCommand {
	op: "remove" | "update" | "move";
	itemId?: string;
	externalId?: string;
	text?: string;
	lane?: Lane;
}

export interface BusMessage {
	version: 1;
	id: string;
	/** Agent ID of the sender. */
	from: string;
	/** Name shown to the receiver, such as `parent` or a subagent label. */
	fromLabel: string;
	to: string;
	kind: MessageKind;
	text: string;
	command?: QueueCommand;
	createdAt: number;
}

export interface CommandResult {
	ok: boolean;
	itemId?: string;
	reason?: string;
	message?: string;
}

/** Rows of the receiver's queue, as pi-queue-steer reports them. */
export interface QueueMirror {
	updatedAt: number;
	paused: boolean;
	editing: boolean;
	items: {
		itemId: string;
		externalId?: string;
		from?: string;
		note?: string;
		lane: Lane;
		text: string;
		imageCount: number;
		state: string;
	}[];
}

const AGENT_ID = /^[A-Za-z0-9_-]{1,80}$/;
const MESSAGE_FILE = /^[A-Za-z0-9_-]+\.json$/;

export function stateDir(): string {
	const override = process.env.PI_REX_AGENTS_DIR?.trim();
	if (override) return resolve(override);
	const agentDir = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
	return join(resolve(agentDir), "rex-agents");
}

/** A new ID that sorts by creation time. */
export function newId(): string {
	return `${Date.now().toString(36).padStart(9, "0")}-${randomBytes(5).toString("hex")}`;
}

export function agentPaths(agentId: string) {
	if (!AGENT_ID.test(agentId)) throw new Error(`Invalid agent ID: ${agentId}`);
	const dir = join(stateDir(), "agents", agentId);
	return {
		dir,
		record: join(dir, "agent.json"),
		inbox: join(dir, "inbox"),
		results: join(dir, "results"),
		queue: join(dir, "queue.json"),
	};
}

export function isMissing(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export async function ensureDir(path: string): Promise<void> {
	await mkdir(path, { recursive: true, mode: 0o700 });
}

export async function atomicWriteJson(path: string, value: unknown): Promise<void> {
	const temp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	const file = await open(temp, "wx", 0o600);
	try {
		await file.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
		await file.sync();
	} finally {
		await file.close();
	}
	try {
		await rename(temp, path);
	} catch (error) {
		await unlink(temp).catch(() => undefined);
		throw error;
	}
}

async function readJson<T>(path: string): Promise<T | undefined> {
	try {
		return JSON.parse(await readFile(path, "utf8")) as T;
	} catch (error) {
		if (isMissing(error) || error instanceof SyntaxError) return undefined;
		throw error;
	}
}

async function unlinkIfThere(path: string): Promise<boolean> {
	try {
		await unlink(path);
		return true;
	} catch (error) {
		if (isMissing(error)) return false;
		throw error;
	}
}

export async function ensureAgentDirs(agentId: string): Promise<void> {
	const paths = agentPaths(agentId);
	await ensureDir(paths.inbox);
	await ensureDir(paths.results);
}

// Agent records

export async function writeRecord(record: AgentRecord): Promise<void> {
	await ensureAgentDirs(record.id);
	await atomicWriteJson(agentPaths(record.id).record, record);
}

export async function readRecord(agentId: string): Promise<AgentRecord | undefined> {
	const record = await readJson<AgentRecord>(agentPaths(agentId).record);
	return record?.version === 1 ? record : undefined;
}

/** Change a record with `change`. Returns undefined when there is no record. */
export async function updateRecord(
	agentId: string,
	change: (record: AgentRecord) => void,
): Promise<AgentRecord | undefined> {
	const record = await readRecord(agentId);
	if (!record) return undefined;
	change(record);
	record.updatedAt = Date.now();
	await writeRecord(record);
	return record;
}

export async function listRecords(): Promise<AgentRecord[]> {
	let names: string[];
	try {
		names = await readdir(join(stateDir(), "agents"));
	} catch (error) {
		if (isMissing(error)) return [];
		throw error;
	}
	const records: AgentRecord[] = [];
	for (const name of names) {
		if (!AGENT_ID.test(name)) continue;
		const record = await readRecord(name);
		if (record) records.push(record);
	}
	return records.sort((a, b) => a.createdAt - b.createdAt);
}

export async function childrenOf(parentId: string): Promise<AgentRecord[]> {
	return (await listRecords()).filter((record) => record.parentId === parentId);
}

/** Find a child of `parentId` by ID, label, or ID prefix. */
export async function findChild(parentId: string, name: string): Promise<AgentRecord | undefined> {
	const children = await childrenOf(parentId);
	const wanted = name.trim();
	return (
		children.find((child) => child.id === wanted) ??
		children.findLast((child) => child.label === wanted) ??
		children.find((child) => child.id.startsWith(wanted))
	);
}

/**
 * The agent ID of a parent Pi. In Rex it names the terminal block, so it stays
 * the same after `/new`, `/resume`, and a restart of Pi in that block.
 * Outside Rex it is the session ID.
 */
export function parentAgentId(rexBlock: string | undefined, sessionId: string): string {
	const block = rexBlock?.trim();
	if (!block) return sessionId;
	return block.replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, 80);
}

/**
 * Move the children that `sessionId` started to `parentId`, with the reports
 * that wait for them in the old parent's inbox. This happens when the user
 * resumes a conversation in another terminal block.
 */
export async function adoptChildren(sessionId: string, parentId: string): Promise<AgentRecord[]> {
	const adopted: AgentRecord[] = [];
	for (const record of await listRecords()) {
		if (record.parentSessionId !== sessionId || record.parentId === parentId) continue;
		const oldParent = record.parentId;
		const updated = await updateRecord(record.id, (current) => {
			current.parentId = parentId;
		});
		if (!updated) continue;
		for (const message of await listInbox(oldParent)) {
			if (message.from !== record.id) continue;
			await sendToInbox({ ...message, to: parentId });
			await removeFromInbox(oldParent, message.id);
		}
		adopted.push(updated);
	}
	return adopted;
}

/** How deep subagents may nest, as in Smith. */
export function maxDepth(): number {
	const value = Number(process.env.PI_REX_AGENTS_MAX_DEPTH);
	return Number.isInteger(value) && value >= 1 ? value : 3;
}

/** How many subagents of one parent may run at once, as in Smith. */
export function maxRunning(): number {
	const value = Number(process.env.PI_REX_AGENTS_MAX_RUNNING);
	return Number.isInteger(value) && value >= 1 ? value : 6;
}

const ACCESS_ORDER: Access[] = ["read", "inspect", "write"];

/** The limits of a new subagent: never more than its parent has. */
export function childLimits(
	parent: Pick<AgentRecord, "access" | "askUser" | "denyCommands" | "depth" | "canSpawn"> | undefined,
	request: { access?: Access; askUser?: boolean; denyCommands?: string[]; allowSubagents?: boolean },
): { depth: number; access: Access; askUser: boolean; denyCommands: string[]; canSpawn: boolean } {
	const depth = (parent?.depth ?? 0) + 1;
	if (parent && !parent.canSpawn) throw new Error("This subagent may not start subagents.");
	if (depth > maxDepth()) throw new Error(`Subagents may nest only ${maxDepth()} levels deep.`);
	const wanted = request.access ?? parent?.access ?? "write";
	const ceiling = parent?.access ?? "write";
	const access = ACCESS_ORDER[Math.min(ACCESS_ORDER.indexOf(wanted), ACCESS_ORDER.indexOf(ceiling))]!;
	return {
		depth,
		access,
		askUser: (request.askUser ?? false) && (parent ? parent.askUser : true),
		denyCommands: [...new Set([...(parent?.denyCommands ?? []), ...(request.denyCommands ?? [])])],
		canSpawn: (request.allowSubagents ?? false) && depth < maxDepth(),
	};
}

/** All agents below `agentId`, deepest first. */
export async function descendantsOf(agentId: string): Promise<AgentRecord[]> {
	const all = await listRecords();
	const out: AgentRecord[] = [];
	const visit = (id: string) => {
		for (const record of all.filter((candidate) => candidate.parentId === id)) {
			visit(record.id);
			out.push(record);
		}
	};
	visit(agentId);
	return out;
}

export function pidAlive(pid: number | null): boolean {
	if (!pid) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "EPERM";
	}
}

/** True when the agent's Pi still runs. */
export function isRunning(record: AgentRecord): boolean {
	if (record.status === "exited") return false;
	if (record.status === "starting") return Date.now() - record.updatedAt < 60_000 || pidAlive(record.pid);
	return pidAlive(record.pid);
}

// Inbox

export async function sendToInbox(message: BusMessage): Promise<void> {
	const paths = agentPaths(message.to);
	await ensureDir(paths.inbox);
	await atomicWriteJson(join(paths.inbox, `${message.id}.json`), message);
}

export async function listInbox(agentId: string): Promise<BusMessage[]> {
	let names: string[];
	try {
		names = await readdir(agentPaths(agentId).inbox);
	} catch (error) {
		if (isMissing(error)) return [];
		throw error;
	}
	const messages: BusMessage[] = [];
	for (const name of names.filter((candidate) => MESSAGE_FILE.test(candidate)).sort()) {
		const message = await readJson<BusMessage>(join(agentPaths(agentId).inbox, name));
		if (message?.version === 1 && typeof message.id === "string") messages.push(message);
	}
	return messages;
}

export async function readInboxMessage(agentId: string, messageId: string): Promise<BusMessage | undefined> {
	if (!MESSAGE_FILE.test(`${messageId}.json`)) return undefined;
	return readJson<BusMessage>(join(agentPaths(agentId).inbox, `${messageId}.json`));
}

export async function rewriteInboxMessage(message: BusMessage): Promise<void> {
	await atomicWriteJson(join(agentPaths(message.to).inbox, `${message.id}.json`), message);
}

export async function removeFromInbox(agentId: string, messageId: string): Promise<boolean> {
	if (!MESSAGE_FILE.test(`${messageId}.json`)) return false;
	return unlinkIfThere(join(agentPaths(agentId).inbox, `${messageId}.json`));
}

// Queue command results and the queue mirror

export async function writeCommandResult(agentId: string, commandId: string, result: CommandResult): Promise<void> {
	const paths = agentPaths(agentId);
	await ensureDir(paths.results);
	await atomicWriteJson(join(paths.results, `${commandId}.json`), result);
}

export async function takeCommandResult(agentId: string, commandId: string): Promise<CommandResult | undefined> {
	const path = join(agentPaths(agentId).results, `${commandId}.json`);
	const result = await readJson<CommandResult>(path);
	if (result) await unlinkIfThere(path);
	return result;
}

export async function writeQueueMirror(agentId: string, mirror: QueueMirror): Promise<void> {
	await ensureDir(agentPaths(agentId).dir);
	await atomicWriteJson(agentPaths(agentId).queue, mirror);
}

export async function readQueueMirror(agentId: string): Promise<QueueMirror | undefined> {
	return readJson<QueueMirror>(agentPaths(agentId).queue);
}
