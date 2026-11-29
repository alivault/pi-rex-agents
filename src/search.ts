/**
 * Search across agents: a full-text index of all Pi sessions, like Smith's.
 *
 * The index is one SQLite file, `<state>/search.sqlite`. Delete it at any
 * time: it builds again. It holds one row for each entry with text: user
 * messages, assistant text with the tool calls in short, compaction
 * summaries, and the start of each tool result. It skips thinking, images,
 * and the rest of long tool results.
 *
 * Pi only adds lines to a session file, so the index remembers how far it
 * read each file and reads only the new lines. One Pi at a time writes the
 * index (`search.lock`); every Pi can search it.
 */
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { pidAlive, stateDir } from "./store.ts";

/** Change it when the rows change: a new version builds the index again. */
const INDEX_VERSION = 1;
const TOOL_RESULT_CHARS = 1000;
const TOOL_ARGS_CHARS = 300;
const MAX_ROW_CHARS = 20_000;
/** Bytes read from one file in one step. */
const CHUNK_BYTES = 1 << 20;
/** A line longer than this is skipped. */
const MAX_LINE_BYTES = 64 << 20;

export type IndexedKind = "user" | "assistant" | "tool" | "summary";

export interface IndexedRow {
	entryId: string;
	kind: IndexedKind;
	ts: number | undefined;
	text: string;
}

export interface SessionHeader {
	sessionId?: string;
	cwd?: string;
	started?: number;
	name?: string;
}

export interface SearchHit {
	file: string;
	entryId: string;
	kind: IndexedKind;
	ts: number | undefined;
	snippet: string;
	sessionId: string | undefined;
	cwd: string | undefined;
	name: string | undefined;
}

export const MATCH_START = "«";
export const MATCH_END = "»";

// Reading session lines

type Part = { type?: string; text?: unknown; name?: unknown; arguments?: unknown };

function partsText(content: unknown, withToolCalls: boolean): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const out: string[] = [];
	for (const part of content as Part[]) {
		if (part?.type === "text" && typeof part.text === "string") out.push(part.text);
		else if (withToolCalls && part?.type === "toolCall" && typeof part.name === "string") {
			const args = JSON.stringify(part.arguments ?? {});
			out.push(`→ ${part.name}(${args.length > TOOL_ARGS_CHARS ? `${args.slice(0, TOOL_ARGS_CHARS)}…` : args})`);
		}
	}
	return out.join("\n");
}

function time(value: unknown): number | undefined {
	if (typeof value === "number") return value;
	if (typeof value !== "string") return undefined;
	const parsed = Date.parse(value);
	return Number.isNaN(parsed) ? undefined : parsed;
}

const clipRow = (text: string, max = MAX_ROW_CHARS) => (text.length > max ? `${text.slice(0, max)}…` : text);

/** The row that one session line gives, and any header facts in it. */
export function rowFromLine(line: string): { row?: IndexedRow; header?: SessionHeader } {
	let entry: Record<string, unknown>;
	try {
		entry = JSON.parse(line) as Record<string, unknown>;
	} catch {
		return {};
	}
	const id = typeof entry.id === "string" ? entry.id : "";
	const ts = time(entry.timestamp);
	switch (entry.type) {
		case "session":
			return {
				header: {
					...(typeof entry.id === "string" ? { sessionId: entry.id } : {}),
					...(typeof entry.cwd === "string" ? { cwd: entry.cwd } : {}),
					...(ts !== undefined ? { started: ts } : {}),
				},
			};
		case "session_info":
			return typeof entry.name === "string" ? { header: { name: entry.name } } : {};
		case "compaction":
		case "branch_summary": {
			const summary = typeof entry.summary === "string" ? entry.summary : "";
			return summary ? { row: { entryId: id, kind: "summary", ts, text: clipRow(summary) } } : {};
		}
		case "message": {
			const message = entry.message as Record<string, unknown> | undefined;
			if (!message || !id) return {};
			let kind: IndexedKind;
			let text: string;
			if (message.role === "user") {
				kind = "user";
				text = partsText(message.content, false);
			} else if (message.role === "assistant") {
				kind = "assistant";
				text = partsText(message.content, true);
			} else if (message.role === "toolResult") {
				kind = "tool";
				const name = typeof message.toolName === "string" ? message.toolName : "tool";
				text = `${name}: ${clipRow(partsText(message.content, false), TOOL_RESULT_CHARS)}`;
			} else if (message.role === "bashExecution") {
				kind = "tool";
				const output = typeof message.output === "string" ? message.output : "";
				text = `$ ${String(message.command ?? "")}\n${clipRow(output, TOOL_RESULT_CHARS)}`;
			} else {
				return {};
			}
			text = text.trim();
			return text ? { row: { entryId: id, kind, ts, text: clipRow(text) } } : {};
		}
		default:
			return {};
	}
}

/** Turn plain words into an FTS5 query: every word must match, the last one as a prefix. */
export function ftsQuery(input: string, mode: "all" | "any" = "all"): string | undefined {
	const words = input.match(/[\p{L}\p{N}_]+/gu) ?? [];
	if (words.length === 0) return undefined;
	return words.map((word, index) => `"${word}"${index === words.length - 1 ? "*" : ""}`).join(mode === "all" ? " " : " OR ");
}

// The index

export function sessionDirs(): string[] {
	const agentDir = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
	const dirs = [join(resolve(agentDir), "sessions")];
	try {
		for (const agent of readdirSync(join(stateDir(), "agents"))) dirs.push(join(stateDir(), "agents", agent, "sessions"));
	} catch {
		// No subagents yet.
	}
	return dirs;
}

/** All session files under `dirs`, one folder deep, as Pi stores them. */
export function sessionFiles(dirs: readonly string[]): string[] {
	const files: string[] = [];
	const visit = (dir: string, depth: number) => {
		let names: string[];
		try {
			names = readdirSync(dir);
		} catch {
			return;
		}
		for (const name of names) {
			const path = join(dir, name);
			if (name.endsWith(".jsonl")) files.push(path);
			else if (depth > 0) {
				try {
					if (statSync(path).isDirectory()) visit(path, depth - 1);
				} catch {
					// Gone.
				}
			}
		}
	};
	for (const dir of dirs) visit(dir, 1);
	return files;
}

export class SearchIndex {
	readonly path: string;
	private readonly db: DatabaseSync;
	private readonly insert: StatementSync;
	private readonly fileRow: StatementSync;
	private readonly saveFile: StatementSync;

	constructor(path = join(stateDir(), "search.sqlite")) {
		this.path = path;
		this.db = new DatabaseSync(path);
		this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 2000; PRAGMA synchronous = NORMAL;");
		this.db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)");
		const version = this.db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as { value?: string } | undefined;
		if (version?.value !== String(INDEX_VERSION)) {
			this.db.exec("DROP TABLE IF EXISTS entries; DROP TABLE IF EXISTS files;");
			this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('version', ?)").run(String(INDEX_VERSION));
		}
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS files (
				path TEXT PRIMARY KEY, session_id TEXT, cwd TEXT, name TEXT, started INTEGER,
				offset INTEGER NOT NULL DEFAULT 0, size INTEGER NOT NULL DEFAULT 0
			);
			CREATE VIRTUAL TABLE IF NOT EXISTS entries USING fts5(
				text, file UNINDEXED, entry_id UNINDEXED, kind UNINDEXED, ts UNINDEXED,
				tokenize = 'porter unicode61 remove_diacritics 2'
			);
		`);
		this.insert = this.db.prepare("INSERT INTO entries (text, file, entry_id, kind, ts) VALUES (?, ?, ?, ?, ?)");
		this.fileRow = this.db.prepare("SELECT * FROM files WHERE path = ?");
		this.saveFile = this.db.prepare(`
			INSERT INTO files (path, session_id, cwd, name, started, offset, size) VALUES (?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(path) DO UPDATE SET session_id = excluded.session_id, cwd = excluded.cwd,
				name = excluded.name, started = excluded.started, offset = excluded.offset, size = excluded.size
		`);
	}

	close(): void {
		this.db.close();
	}

	/** Bytes left to read, over all known files: 0 when the index is up to date. */
	backlog(files: readonly string[]): { bytes: number; files: number } {
		let bytes = 0;
		let count = 0;
		for (const file of files) {
			let size: number;
			try {
				size = statSync(file).size;
			} catch {
				continue;
			}
			const row = this.fileRow.get(file) as { offset?: number } | undefined;
			const left = size - (row?.offset ?? 0);
			if (left > 0) {
				bytes += left;
				count += 1;
			}
		}
		return { bytes, files: count };
	}

	/** Drop the rows of files that are gone. */
	forgetMissing(files: readonly string[]): number {
		const known = new Set(files);
		let dropped = 0;
		for (const row of this.db.prepare("SELECT path FROM files").all() as { path: string }[]) {
			if (known.has(row.path)) continue;
			this.db.prepare("DELETE FROM entries WHERE file = ?").run(row.path);
			this.db.prepare("DELETE FROM files WHERE path = ?").run(row.path);
			dropped += 1;
		}
		return dropped;
	}

	/**
	 * Read new lines of `files` for at most `budgetMs`. Returns true when all
	 * files are read to their end.
	 */
	step(files: readonly string[], budgetMs: number): boolean {
		const deadline = Date.now() + budgetMs;
		for (const file of files) {
			while (true) {
				if (Date.now() >= deadline) return false;
				const more = this.readChunk(file);
				if (!more) break;
			}
		}
		return true;
	}

	/** Index the next part of one file. Returns true when the file has more to read. */
	readChunk(file: string): boolean {
		let size: number;
		try {
			size = statSync(file).size;
		} catch {
			return false;
		}
		const row = this.fileRow.get(file) as
			| { session_id: string | null; cwd: string | null; name: string | null; started: number | null; offset: number }
			| undefined;
		let offset = row?.offset ?? 0;
		const header: SessionHeader = {
			...(row?.session_id ? { sessionId: row.session_id } : {}),
			...(row?.cwd ? { cwd: row.cwd } : {}),
			...(row?.name ? { name: row.name } : {}),
			...(row?.started ? { started: row.started } : {}),
		};
		if (size < offset) {
			// The file got shorter: Pi wrote it again. Read it from the start.
			this.db.prepare("DELETE FROM entries WHERE file = ?").run(file);
			offset = 0;
		}
		if (size === offset) return false;

		let length = Math.min(CHUNK_BYTES, size - offset);
		let text: string | undefined;
		let consumed = 0;
		const fd = openSync(file, "r");
		try {
			while (true) {
				const buffer = Buffer.alloc(length);
				const read = readSync(fd, buffer, 0, length, offset);
				const end = buffer.subarray(0, read).lastIndexOf(10);
				if (end >= 0) {
					text = buffer.subarray(0, end + 1).toString("utf8");
					consumed = end + 1;
					break;
				}
				if (offset + read >= size) break; // The last line is not complete yet.
				if (length >= MAX_LINE_BYTES) {
					// Skip a giant line: find its end and go on after it.
					const skip = this.skipLine(fd, offset + read, size);
					if (skip === undefined) break;
					consumed = skip - offset;
					text = "";
					break;
				}
				length = Math.min(length * 4, MAX_LINE_BYTES, size - offset);
			}
		} finally {
			closeSync(fd);
		}
		if (text === undefined) return false;

		this.db.exec("BEGIN");
		try {
			for (const line of text.split("\n")) {
				if (!line) continue;
				const { row: indexed, header: facts } = rowFromLine(line);
				if (facts) Object.assign(header, facts);
				if (indexed) this.insert.run(indexed.text, file, indexed.entryId, indexed.kind, indexed.ts ?? null);
			}
			this.saveFile.run(
				file,
				header.sessionId ?? null,
				header.cwd ?? null,
				header.name ?? null,
				header.started ?? null,
				offset + consumed,
				size,
			);
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
		return offset + consumed < size;
	}

	private skipLine(fd: number, from: number, size: number): number | undefined {
		const buffer = Buffer.alloc(CHUNK_BYTES);
		for (let position = from; position < size; position += CHUNK_BYTES) {
			const read = readSync(fd, buffer, 0, CHUNK_BYTES, position);
			const end = buffer.subarray(0, read).indexOf(10);
			if (end >= 0) return position + end + 1;
		}
		return undefined;
	}

	/**
	 * Hits with every word. When there are none, hits with some of the words,
	 * best first, and `partial` is true.
	 */
	search(
		query: string,
		options: { files?: readonly string[]; cwd?: string; since?: number; kinds?: readonly IndexedKind[]; limit?: number } = {},
	): SearchHit[] & { partial?: boolean } {
		const all = this.searchMode(query, "all", options);
		if (all.length > 0 || (query.match(/[\p{L}\p{N}_]+/gu) ?? []).length < 2) return all;
		return Object.assign(this.searchMode(query, "any", options), { partial: true });
	}

	private searchMode(
		query: string,
		mode: "all" | "any",
		options: { files?: readonly string[]; cwd?: string; since?: number; kinds?: readonly IndexedKind[]; limit?: number },
	): SearchHit[] {
		const match = ftsQuery(query, mode);
		if (!match) return [];
		const where = ["entries MATCH ?"];
		const params: (string | number)[] = [match];
		if (options.files?.length) {
			where.push(`e.file IN (${options.files.map(() => "?").join(", ")})`);
			params.push(...options.files);
		}
		if (options.cwd) {
			where.push("(f.cwd = ? OR f.cwd LIKE ?)");
			params.push(options.cwd, `${options.cwd.replace(/[%_]/g, "")}/%`);
		}
		if (options.since !== undefined) {
			where.push("e.ts >= ?");
			params.push(options.since);
		}
		if (options.kinds?.length) {
			where.push(`e.kind IN (${options.kinds.map(() => "?").join(", ")})`);
			params.push(...options.kinds);
		}
		params.push(Math.max(1, Math.min(options.limit ?? 10, 50)));
		const rows = this.db
			.prepare(
				`SELECT e.file AS file, e.entry_id AS entryId, e.kind AS kind, e.ts AS ts,
					snippet(entries, 0, '${MATCH_START}', '${MATCH_END}', '…', 24) AS snippet,
					f.session_id AS sessionId, f.cwd AS cwd, f.name AS name
				FROM entries e LEFT JOIN files f ON f.path = e.file
				WHERE ${where.join(" AND ")}
				ORDER BY bm25(entries) LIMIT ?`,
			)
			.all(...params) as unknown as (Omit<SearchHit, "ts"> & { ts: number | null })[];
		return rows.map((row) => ({ ...row, ts: row.ts ?? undefined }));
	}

	/** The session file of a session ID or ID prefix. */
	fileOfSession(sessionId: string): string | undefined {
		const row = this.db.prepare("SELECT path FROM files WHERE session_id = ? OR session_id LIKE ? LIMIT 1").get(
			sessionId,
			`${sessionId.replace(/[%_]/g, "")}%`,
		) as { path?: string } | undefined;
		return row?.path;
	}
}

// One writer at a time

const lockPath = () => join(stateDir(), "search.lock");

/** Take the writer lock, or return false when another live Pi has it. */
export function takeLock(): boolean {
	try {
		const holder = Number(readFileSync(lockPath(), "utf8").trim());
		if (holder && holder !== process.pid && pidAlive(holder)) return false;
	} catch {
		// No lock yet.
	}
	writeFileSync(lockPath(), String(process.pid));
	return Number(readFileSync(lockPath(), "utf8").trim()) === process.pid;
}

export function releaseLock(): void {
	try {
		if (Number(readFileSync(lockPath(), "utf8").trim()) === process.pid) unlinkSync(lockPath());
	} catch {
		// Gone.
	}
}

// Reading around a hit

export interface ContextMessage {
	entryId: string;
	kind: IndexedKind;
	ts: number | undefined;
	text: string;
	hit: boolean;
}

/** The messages around `entryId` in a session file, in file order. */
export function readAround(file: string, entryId: string, before: number, after: number): ContextMessage[] | undefined {
	const rows: IndexedRow[] = [];
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line) continue;
		const { row } = rowFromLine(line);
		if (row) rows.push(row);
	}
	const index = rows.findIndex((row) => row.entryId === entryId);
	if (index === -1) return undefined;
	return rows
		.slice(Math.max(0, index - before), index + after + 1)
		.map((row) => ({ ...row, hit: row.entryId === entryId }));
}
