/** A thin wrapper around the `rex` CLI. */
import { execFile } from "node:child_process";
import type { RexLocation } from "./store.ts";

function rexBin(): string {
	return process.env.PI_REX_AGENTS_REX?.trim() || "rex";
}

export function run(command: string, args: string[], timeout = 15_000): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(command, args, { encoding: "utf8", timeout, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
			if (error) reject(new Error(`${command} ${args[0] ?? ""}: ${stderr.trim() || error.message}`));
			else resolve(stdout);
		});
	});
}

export function rex(args: string[]): Promise<string> {
	return run(rexBin(), args);
}

/** Open a background tab in `sessionId` that runs `argv`. */
export async function openTab(input: {
	sessionId: string;
	label: string;
	cwd: string;
	argv: string[];
}): Promise<RexLocation> {
	const out = await rex([
		"window",
		"new",
		"-s",
		input.sessionId,
		input.label,
		"-c",
		input.cwd,
		"--focus=false",
		"--json",
		"--",
		...input.argv,
	]);
	const parsed = JSON.parse(out) as { block_ids?: string[] };
	const blockId = parsed.block_ids?.[0];
	if (!blockId) throw new Error(`Rex did not return a block ID: ${out.trim()}`);
	return { sessionId: input.sessionId, blockId };
}

export async function blockExists(location: RexLocation): Promise<boolean> {
	try {
		await rex(["block", "inspect", "-s", location.sessionId, location.blockId, "--json"]);
		return true;
	} catch {
		return false;
	}
}

export async function focusBlock(location: RexLocation): Promise<void> {
	await rex(["block", "focus", "-s", location.sessionId, location.blockId]);
}

export async function closeBlock(location: RexLocation): Promise<void> {
	await rex(["block", "close", "-s", location.sessionId, location.blockId]);
}

/** Press Escape in the block: Pi stops its current turn. */
export async function interrupt(location: RexLocation): Promise<void> {
	await rex(["send-key", "-s", location.sessionId, "-b", location.blockId, "escape"]);
}

export async function screenTail(location: RexLocation, lines = 15): Promise<string> {
	try {
		const out = await rex(["capture", "-s", location.sessionId, "-b", location.blockId, "--trim"]);
		return out.trimEnd().split("\n").slice(-lines).join("\n");
	} catch {
		return "";
	}
}
