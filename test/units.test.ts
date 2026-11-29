import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { accessArgs, buildChildArgv } from "../src/launch.ts";
import { classifyTurnEnd, deliveredText, lastAnswer, laneFor, questionText, runReport } from "../src/messages.ts";
import { adoptChildren, childLimits, descendantsOf, findChild, isRunning, listInbox, newId, parentAgentId, readRecord, sendToInbox, writeRecord, type AgentRecord } from "../src/store.ts";

beforeEach(async () => {
	process.env.PI_REX_AGENTS_DIR = await mkdtemp(join(tmpdir(), "rex-agents-"));
	delete process.env.PI_REX_AGENTS_PI_ARGS;
});

function record(extra: Partial<AgentRecord> = {}): AgentRecord {
	return {
		version: 1,
		id: newId(),
		label: "auth",
		parentId: "parent-1",
		cwd: "/tmp",
		access: "write",
		askUser: false,
		rex: null,
		sessionFile: null,
		pid: null,
		status: "idle",
		lastReport: null,
		createdAt: Date.now(),
		updatedAt: Date.now(),
		...extra,
	};
}

test("a turn end is a question when the subagent asked or starts with Question", () => {
	assert.equal(classifyTurnEnd({ askedParent: true, text: "Working on it" }), "question");
	assert.equal(classifyTurnEnd({ askedParent: false, text: "**Question:** v1 or v2?" }), "question");
	assert.equal(classifyTurnEnd({ askedParent: false, text: "Done. The question was easy." }), "done");
	assert.equal(questionText("**Question:** v1 or v2?"), "v1 or v2?");
});

test("only steers steer", () => {
	assert.equal(laneFor({ kind: "steer" }), "steer");
	for (const kind of ["followUp", "question", "done"] as const) assert.equal(laneFor({ kind }), "followUp");
	assert.match(deliveredText({ kind: "question", text: "Which?", fromLabel: "auth" }), /subagent_send to "auth"/);
});

test("access maps to Pi tool flags, and only some subagents get the parent tools", () => {
	const parentTools = "subagent,subagent_send,subagent_queue,subagent_control";
	assert.deepEqual(accessArgs({ access: "write", askUser: false }), ["--exclude-tools", `ask_user,${parentTools}`]);
	assert.deepEqual(accessArgs({ access: "write", askUser: true, canSpawn: true }), []);
	assert.deepEqual(accessArgs({ access: "inspect", askUser: false }), ["--exclude-tools", `ask_user,${parentTools},edit,write`]);
	assert.deepEqual(accessArgs({ access: "read", askUser: false }), ["--tools", "read,grep,find,ls,ask_parent,agent_search,agent_read", "--no-mcp"]);
	assert.deepEqual(accessArgs({ access: "read", askUser: false, canSpawn: true }), [
		"--tools",
		`read,grep,find,ls,ask_parent,agent_search,agent_read,${parentTools}`,
		"--no-mcp",
	]);
});

test("the child command line names the agent and passes the task", async () => {
	process.env.PI_REX_AGENTS_PI_ARGS = JSON.stringify(["--no-extensions"]);
	const r = record({ model: "anthropic/claude", thinking: "low" });
	const argv = await buildChildArgv({ record: r, entry: "/x/index.ts", task: "Fix the login" });
	assert.equal(argv[0], "/usr/bin/env");
	assert.ok(argv.includes(`PI_REX_AGENT_ID=${r.id}`));
	assert.deepEqual(argv.slice(-2), ["--", "Fix the login"]);
	assert.ok(argv.includes("--no-extensions"));
	assert.equal(argv[argv.indexOf("--model") + 1], "anthropic/claude");

	const slash = await buildChildArgv({ record: r, entry: "/x/index.ts", task: "/review this" });
	assert.match(slash.at(-1)!, /^@.*task\.md$/);

	const reopen = await buildChildArgv({ record: r, entry: "/x/index.ts", sessionFile: "/s/file.jsonl" });
	assert.deepEqual(reopen.slice(-2), ["--session", "/s/file.jsonl"]);
});

test("findChild matches ID, label, and ID prefix, only among the parent's children", async () => {
	const a = record({ label: "auth" });
	const b = record({ label: "docs", parentId: "someone-else" });
	await writeRecord(a);
	await writeRecord(b);
	assert.equal((await findChild("parent-1", "auth"))?.id, a.id);
	assert.equal((await findChild("parent-1", a.id.slice(0, 12)))?.id, a.id);
	assert.equal(await findChild("parent-1", "docs"), undefined);
});

test("an agent runs while its process lives", () => {
	assert.equal(isRunning(record({ status: "idle", pid: process.pid })), true);
	assert.equal(isRunning(record({ status: "exited", pid: process.pid })), false);
	assert.equal(isRunning(record({ status: "idle", pid: 999_999 })), false);
	assert.equal(isRunning(record({ status: "starting", pid: null })), true);
});

test("a run report holds the last answer to each prompt of the run", () => {
	const user = (text: string) => ({ type: "message", message: { role: "user", content: text } });
	const assistant = (text: string) => ({ type: "message", message: { role: "assistant", content: [{ type: "text", text }] } });
	const branch = [user("old"), assistant("old answer"), user("task"), assistant("thinking aloud"), assistant("slept"), user("[from parent] say X"), assistant("X")];
	assert.equal(runReport(branch, 2), "slept\n\n---\n\nX");
	assert.equal(lastAnswer(branch), "X");
	assert.equal(lastAnswer([...branch, user("next")]), "");
});

test("a parent in Rex keeps one agent ID for its block", () => {
	assert.equal(parentAgentId("block:01a2-xyz", "s1"), "block-01a2-xyz");
	assert.equal(parentAgentId("block:01a2-xyz", "s2"), "block-01a2-xyz");
	assert.equal(parentAgentId(undefined, "s1"), "s1");
});

test("resuming a conversation in another block adopts its children and their reports", async () => {
	const mine = record({ label: "mine", parentId: "block-old", parentSessionId: "conv-a" });
	const other = record({ label: "other", parentId: "block-old", parentSessionId: "conv-b" });
	await writeRecord(mine);
	await writeRecord(other);
	const report = { version: 1 as const, id: newId(), from: mine.id, fromLabel: "mine", to: "block-old", kind: "done" as const, text: "ok", createdAt: Date.now() };
	const unrelated = { ...report, id: newId(), from: other.id, fromLabel: "other" };
	await sendToInbox(report);
	await sendToInbox(unrelated);

	const adopted = await adoptChildren("conv-a", "block-new");
	assert.deepEqual(adopted.map((r) => r.label), ["mine"]);
	assert.equal((await readRecord(mine.id))?.parentId, "block-new");
	assert.equal((await readRecord(other.id))?.parentId, "block-old");
	assert.deepEqual((await listInbox("block-new")).map((m) => [m.id, m.to]), [[report.id, "block-new"]]);
	assert.deepEqual((await listInbox("block-old")).map((m) => m.id), [unrelated.id]);
	assert.deepEqual(await adoptChildren("conv-a", "block-new"), []);
});

test("a subagent never gives its subagents more than it has", () => {
	delete process.env.PI_REX_AGENTS_MAX_DEPTH;
	const top = childLimits(undefined, { allowSubagents: true, askUser: true, denyCommands: ["npm publish"] });
	assert.deepEqual(top, { depth: 1, access: "write", askUser: true, denyCommands: ["npm publish"], canSpawn: true });

	const reader = { access: "inspect" as const, askUser: false, denyCommands: ["npm publish"], depth: 2, canSpawn: true };
	const grand = childLimits(reader, { access: "write", askUser: true, denyCommands: ["rm"], allowSubagents: true });
	assert.equal(grand.access, "inspect", "no more access than the parent");
	assert.equal(grand.askUser, false);
	assert.deepEqual(grand.denyCommands, ["npm publish", "rm"]);
	assert.equal(grand.depth, 3);
	assert.equal(grand.canSpawn, false, "depth 3 is the last level");
	assert.equal(childLimits(reader, { access: "read" }).access, "read");

	assert.throws(() => childLimits({ ...reader, canSpawn: false }, {}), /may not start/);
	assert.throws(() => childLimits({ ...reader, depth: 3 }, {}), /3 levels/);
	process.env.PI_REX_AGENTS_MAX_DEPTH = "1";
	assert.equal(childLimits(undefined, { allowSubagents: true }).canSpawn, false);
	delete process.env.PI_REX_AGENTS_MAX_DEPTH;
});

test("descendants come deepest first", async () => {
	const a = record({ label: "a", parentId: "top" });
	const b = record({ label: "b", parentId: a.id });
	const c = record({ label: "c", parentId: b.id });
	const other = record({ label: "x", parentId: "elsewhere" });
	for (const r of [a, b, c, other]) await writeRecord(r);
	assert.deepEqual((await descendantsOf("top")).map((r) => r.label), ["c", "b", "a"]);
	assert.deepEqual((await descendantsOf(a.id)).map((r) => r.label), ["c", "b"]);
});
