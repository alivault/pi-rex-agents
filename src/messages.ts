/** What a message looks like to the agent that receives it. */
import type { BusMessage, Lane, ReportKind } from "./store.ts";

export const MAX_REPORT_CHARS = 20_000;

/**
 * Messages from a subagent never steer its parent (as in Smith): they wait
 * for the end of the parent's run, in order with the user's follow-ups.
 */
export function laneFor(message: Pick<BusMessage, "kind">): Lane {
	return message.kind === "steer" ? "steer" : "followUp";
}

export function clip(text: string, max = MAX_REPORT_CHARS): string {
	if (text.length <= max) return text;
	return `${text.slice(0, max)}\n… (${text.length - max} more characters; read the subagent's tab or session)`;
}

/** The text that Pi receives. pi-queue-steer adds `[from <label>]` in front. */
export function deliveredText(message: Pick<BusMessage, "kind" | "text" | "fromLabel">): string {
	switch (message.kind) {
		case "question":
			return `Question: ${message.text}\n\n(Answer with subagent_send to "${message.fromLabel}". It waits for you.)`;
		case "done":
			return `Done:\n${clip(message.text)}`;
		default:
			return message.text;
	}
}

/** The fallback text when pi-queue-steer is not loaded. */
export function directText(message: Pick<BusMessage, "kind" | "text" | "fromLabel">): string {
	return `[from ${message.fromLabel}] ${deliveredText(message)}`;
}

const QUESTION_START = /^(?:[*_#>\s]*)question\b/i;

/**
 * Each turn end of a subagent is a question or done. A turn is a question
 * when the subagent called ask_parent, or when its last message starts with
 * "Question".
 */
export function classifyTurnEnd(input: { askedParent: boolean; text: string }): ReportKind {
	if (input.askedParent || QUESTION_START.test(input.text)) return "question";
	return "done";
}

/** The question without its "Question:" lead. */
export function questionText(text: string): string {
	return text.replace(/^(?:[*_#>\s]*)question\b[*_:\s]*/i, "").trim() || text.trim();
}

export function subagentPrompt(input: {
	label: string;
	askUser: boolean;
	worktree?: string;
	limits?: string;
	spawn?: { depth: number; maxDepth: number };
}): string {
	const lines = [
		"<subagent>",
		`You are the subagent "${input.label}". A parent agent gave you your task.`,
		"- When you finish a turn, your last message goes to the parent as your report. Make it complete: what you did, what you found, and what is left.",
		"- To ask the parent, call ask_parent, then end your turn. The answer comes as a new message that starts with [from parent].",
		"- Messages that start with [from parent] come from the parent. Messages without it come from the user, who can type in your tab.",
		input.askUser
			? "- You may also ask the user with ask_user."
			: "- Do not ask the user. Ask the parent instead.",
	];
	if (input.worktree) lines.push(`- You work in your own git worktree: ${input.worktree}. Commit your work there.`);
	if (input.spawn) {
		lines.push(
			`- You may start subagents of your own with the subagent tool (you are at depth ${input.spawn.depth} of ${input.spawn.maxDepth}). Their reports come to you, not to your parent. They get no more access than you have. Close them when their work is done.`,
		);
	}
	if (input.limits) lines.push(`- ${input.limits} Do not try to get around this; ask the parent when you need it.`);
	lines.push("</subagent>");
	return lines.join("\n");
}

type BranchEntry = { type?: string; message?: { role?: string; content?: unknown } };

function messageText(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type: "text"; text: string } => part?.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("\n")
		.trim();
}

/**
 * The answers of one run, from entry `start` on. A follow-up continues the
 * run, so a run can hold several prompts: take the last answer to each one.
 */
export function runReport(branch: readonly unknown[], start: number): string {
	const answers: string[] = [];
	let last = "";
	for (const item of branch.slice(Math.max(0, start))) {
		const entry = item as BranchEntry;
		if (entry?.type !== "message" || !entry.message) continue;
		if (entry.message.role === "user") {
			if (last) answers.push(last);
			last = "";
		} else if (entry.message.role === "assistant") {
			const value = messageText(entry.message.content);
			if (value) last = value;
		}
	}
	if (last) answers.push(last);
	return answers.join("\n\n---\n\n");
}

/** The last answer, for telling a question from a report. */
export function lastAnswer(branch: readonly unknown[]): string {
	for (let index = branch.length - 1; index >= 0; index -= 1) {
		const entry = branch[index] as BranchEntry;
		if (entry?.type !== "message" || !entry.message) continue;
		if (entry.message.role === "user") return "";
		if (entry.message.role === "assistant") {
			const value = messageText(entry.message.content);
			if (value) return value;
		}
	}
	return "";
}
