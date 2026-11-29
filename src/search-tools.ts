/**
 * The search tools: `agent_search` and `agent_read`, and the background
 * indexer that keeps `search.sqlite` up to date. Set PI_REX_AGENTS_SEARCH=0
 * to turn the indexer off.
 */
import { statSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	readAround,
	releaseLock,
	SearchIndex,
	sessionDirs,
	sessionFiles,
	takeLock,
	type IndexedKind,
	type SearchHit,
} from "./search.ts";
import { ensureDir, listRecords, stateDir, type AgentRecord } from "./store.ts";

/** Time for one indexing step, before other work runs. */
const STEP_MS = 25;
/** Pause between steps while the index catches up. */
const BUSY_PAUSE_MS = 15;
/** Pause when the index is up to date, or another Pi writes it. */
const IDLE_PAUSE_MS = 5_000;
/** How often the indexer looks for new session files. */
const RESCAN_MS = 30_000;
/** How long a search may catch up before it runs. */
const SEARCH_CATCH_UP_MS = 1_500;

const enabled = () => process.env.PI_REX_AGENTS_SEARCH?.trim() !== "0";

function text(value: string, details: Record<string, unknown> = {}) {
	return { content: [{ type: "text" as const, text: value }], details };
}

function day(ts: number | undefined): string {
	return ts === undefined ? "?" : new Date(ts).toISOString().slice(0, 16).replace("T", " ");
}

/** Newest files first, so recent work is searchable first. */
function newestFirst(files: string[]): string[] {
	const mtime = new Map<string, number>();
	for (const file of files) {
		try {
			mtime.set(file, statSync(file).mtimeMs);
		} catch {
			mtime.set(file, 0);
		}
	}
	return files.sort((a, b) => (mtime.get(b) ?? 0) - (mtime.get(a) ?? 0));
}

export function registerSearch(pi: ExtensionAPI): { command(query: string, context: ExtensionContext): Promise<void> } {
	let index: SearchIndex | undefined;
	let files: string[] = [];
	let lastScan = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let running = false;
	let caughtUp = false;

	const open = async () => {
		if (!index) {
			await ensureDir(stateDir());
			index = new SearchIndex();
		}
		return index;
	};

	const rescan = (force = false) => {
		if (!force && Date.now() - lastScan < RESCAN_MS) return;
		files = newestFirst(sessionFiles(sessionDirs()));
		lastScan = Date.now();
		index?.forgetMissing(files);
	};

	const tick = async () => {
		timer = undefined;
		if (!running) return;
		let pause = IDLE_PAUSE_MS;
		try {
			const db = await open();
			if (takeLock()) {
				const before = caughtUp;
				rescan(!before);
				caughtUp = db.step(files, STEP_MS);
				if (!caughtUp) pause = BUSY_PAUSE_MS;
			}
		} catch (error) {
			if (process.env.PI_REX_AGENTS_DEBUG) console.error(`[pi-rex-agents] index: ${String(error)}`);
		}
		if (running) {
			timer = setTimeout(() => void tick(), pause);
			timer.unref?.();
		}
	};

	pi.on("session_start", () => {
		if (!enabled() || running) return;
		running = true;
		timer = setTimeout(() => void tick(), 2_000);
		timer.unref?.();
	});

	pi.on("session_shutdown", () => {
		running = false;
		clearTimeout(timer);
		timer = undefined;
		releaseLock();
		index?.close();
		index = undefined;
	});

	/** Names for hits: subagent labels from the agent records. */
	const labels = async () => {
		const byFile = new Map<string, AgentRecord>();
		for (const record of await listRecords()) if (record.sessionFile) byFile.set(resolve(record.sessionFile), record);
		return byFile;
	};

	const describeHit = (hit: SearchHit, records: Map<string, AgentRecord>) => {
		const record = records.get(resolve(hit.file));
		const who = record ? `subagent ${record.label}` : hit.name ? `"${hit.name}"` : "session";
		const where = hit.cwd ? ` in ${hit.cwd}` : "";
		return `${who}${where}, ${day(hit.ts)} (session ${hit.sessionId ?? basename(hit.file)}, entry ${hit.entryId}, ${hit.kind})`;
	};

	/** Catch up a little, when no other Pi writes the index. Returns what is left. */
	const catchUp = async () => {
		const db = await open();
		if (takeLock()) {
			rescan(true);
			caughtUp = db.step(files, SEARCH_CATCH_UP_MS);
		} else if (files.length === 0) {
			rescan(true);
		}
		return caughtUp ? { bytes: 0, files: 0 } : db.backlog(files);
	};

	const runSearch = async (params: {
		query: string;
		agent?: string;
		cwd?: string;
		sinceDays?: number;
		kinds?: IndexedKind[];
		limit?: number;
	}) => {
		if (!enabled()) throw new Error("Search is off (PI_REX_AGENTS_SEARCH=0).");
		const left = await catchUp();
		const db = await open();
		const records = await labels();
		let searchFiles: string[] | undefined;
		if (params.agent) {
			const wanted = params.agent.trim();
			const matches = [...records.values()].filter(
				(record) => record.label === wanted || record.id === wanted || record.id.startsWith(wanted),
			);
			searchFiles = matches.flatMap((record) => (record.sessionFile ? [record.sessionFile] : []));
			if (searchFiles.length === 0) {
				const file = db.fileOfSession(wanted);
				if (!file) throw new Error(`No subagent or session "${wanted}".`);
				searchFiles = [file];
			}
		}
		const hits = db.search(params.query, {
			...(searchFiles ? { files: searchFiles } : {}),
			...(params.cwd ? { cwd: resolve(params.cwd) } : {}),
			...(params.sinceDays ? { since: Date.now() - params.sinceDays * 86_400_000 } : {}),
			...(params.kinds?.length ? { kinds: params.kinds } : {}),
			...(params.limit ? { limit: params.limit } : {}),
		});
		const lines = hits.map((hit, n) => `${n + 1}. ${describeHit(hit, records)}\n   ${hit.snippet.replace(/\s+/g, " ")}`);
		const building =
			left.bytes > 0
				? `\n\n(The index is still building: ${Math.round(left.bytes / 1e6)} MB in ${left.files} files left. Search again later for more.)`
				: "";
		const partial = hits.partial ? "No message has all the words. These have some of them:\n" : "";
		return { hits, report: `${partial}${lines.length > 0 ? lines.join("\n") : "No hits."}${building}` };
	};

	pi.registerTool({
		name: "agent_search",
		label: "Search agents",
		description: [
			"Search the messages of all Pi sessions on this machine: your conversations, other agents', and subagents', also old ones.",
			"Use it to find earlier work, decisions, and fixes. Every word must match; the last word matches as a prefix.",
			"Each hit names its session and entry: read the messages around it with agent_read.",
		].join(" "),
		parameters: Type.Object({
			query: Type.String({ description: "Words to find, such as websocket reconnect." }),
			agent: Type.Optional(Type.String({ description: "Only this subagent (label or ID) or session ID." })),
			cwd: Type.Optional(Type.String({ description: "Only sessions in this folder or below it." })),
			sinceDays: Type.Optional(Type.Number({ description: "Only messages from the last N days." })),
			kinds: Type.Optional(
				Type.Array(Type.Union([Type.Literal("user"), Type.Literal("assistant"), Type.Literal("tool"), Type.Literal("summary")])),
			),
			limit: Type.Optional(Type.Number({ description: "Hits, 1 to 50. Default 10." })),
		}),
		async execute(_toolCallId, params) {
			const { hits, report } = await runSearch(params);
			return text(report, { hits: hits.map((hit) => ({ file: hit.file, entry: hit.entryId, session: hit.sessionId })) });
		},
	});

	pi.registerTool({
		name: "agent_read",
		label: "Read agent session",
		description: "Read the messages around an entry of a session, from an agent_search hit.",
		parameters: Type.Object({
			session: Type.String({ description: "Session ID from the hit, or a subagent label." }),
			entry: Type.String({ description: "Entry ID from the hit." }),
			before: Type.Optional(Type.Number({ description: "Messages before it. Default 3." })),
			after: Type.Optional(Type.Number({ description: "Messages after it. Default 3." })),
		}),
		async execute(_toolCallId, params) {
			const db = await open();
			const wanted = params.session.trim();
			const record = (await listRecords()).find(
				(candidate) => candidate.label === wanted || candidate.id === wanted || candidate.id.startsWith(wanted),
			);
			const file = record?.sessionFile ?? db.fileOfSession(wanted) ?? (wanted.endsWith(".jsonl") ? wanted : undefined);
			if (!file) throw new Error(`No session "${wanted}". Use the session ID from agent_search.`);
			const before = Math.max(0, Math.min(params.before ?? 3, 20));
			const after = Math.max(0, Math.min(params.after ?? 3, 20));
			const messages = readAround(file, params.entry, before, after);
			if (!messages) throw new Error(`Entry ${params.entry} is not in ${file}.`);
			const clip = (value: string) => (value.length > 4_000 ? `${value.slice(0, 4_000)}…` : value);
			const body = messages
				.map((message) => `## ${message.hit ? "▶ " : ""}${message.kind} · ${day(message.ts)} · ${message.entryId}\n${clip(message.text)}`)
				.join("\n\n");
			return text(`Session file: ${file}\n\n${body}`);
		},
	});

	return {
		command: async (query, context) => {
			if (!query.trim()) {
				context.ui.notify("Usage: /agents search <words>", "info");
				return;
			}
			const { report } = await runSearch({ query, limit: 15 });
			context.ui.notify(report, "info");
		},
	};
}
