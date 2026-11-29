/** The command line that starts (or reopens) a subagent's Pi. */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { agentPaths, ensureDir, type AgentRecord } from "./store.ts";

export const ENV_AGENT_ID = "PI_REX_AGENT_ID";

const INLINE_TASK_MAX_BYTES = 8_000;

/** Extra Pi arguments for every child, as a JSON array (for example to load extensions from a checkout). */
export function extraPiArgs(): string[] {
	const raw = process.env.PI_REX_AGENTS_PI_ARGS?.trim();
	if (!raw) return [];
	const parsed = JSON.parse(raw) as unknown;
	if (!Array.isArray(parsed) || parsed.some((value) => typeof value !== "string")) {
		throw new Error("PI_REX_AGENTS_PI_ARGS must be a JSON array of strings");
	}
	return parsed as string[];
}

export const PARENT_TOOLS = ["subagent", "subagent_send", "subagent_queue", "subagent_control"];

export function accessArgs(record: Pick<AgentRecord, "access" | "askUser" | "canSpawn">): string[] {
	const excluded = record.askUser ? [] : ["ask_user"];
	if (!record.canSpawn) excluded.push(...PARENT_TOOLS);
	if (record.access === "read") {
		// Built-in read tools only, plus ask_parent and search. No MCP.
		const tools = ["read", "grep", "find", "ls", "ask_parent", "agent_search", "agent_read"];
		if (record.canSpawn) tools.push(...PARENT_TOOLS);
		return ["--tools", tools.join(","), "--no-mcp"];
	}
	if (record.access === "inspect") excluded.push("edit", "write");
	return excluded.length > 0 ? ["--exclude-tools", excluded.join(",")] : [];
}

export async function buildChildArgv(input: {
	record: AgentRecord;
	entry: string;
	task?: string;
	/** Reopen this session instead of starting a new one. */
	sessionFile?: string;
}): Promise<string[]> {
	const { record } = input;
	const env = [`${ENV_AGENT_ID}=${record.id}`];
	for (const name of ["PI_REX_AGENTS_DIR", "PI_CODING_AGENT_DIR", "PI_REX_AGENTS_PI_ARGS"]) {
		const value = process.env[name]?.trim();
		if (value) env.push(`${name}=${value}`);
	}
	const args = [process.env.PI_REX_AGENTS_PI?.trim() || "pi", "--name", record.label];
	if (record.model) args.push("--model", record.model);
	if (record.thinking) args.push("--thinking", record.thinking);
	args.push(...accessArgs(record), ...extraPiArgs(), "-e", input.entry);

	if (input.sessionFile) {
		args.push("--session", input.sessionFile);
	} else {
		args.push("--session-dir", join(agentPaths(record.id).dir, "sessions"));
		const task = input.task ?? "";
		const inline =
			Buffer.byteLength(task) <= INLINE_TASK_MAX_BYTES &&
			!task.trimStart().startsWith("/") &&
			!task.startsWith("@") &&
			!task.includes("\0");
		if (inline) {
			args.push("--", task);
		} else {
			const path = join(agentPaths(record.id).dir, "task.md");
			await ensureDir(agentPaths(record.id).dir);
			await writeFile(path, task, { mode: 0o600 });
			args.push(`@${path}`);
		}
	}
	return ["/usr/bin/env", ...env, ...args];
}
