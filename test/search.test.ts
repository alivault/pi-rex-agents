import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ftsQuery, readAround, rowFromLine, SearchIndex, sessionFiles } from "../src/search.ts";

const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const header = (id: string, cwd: string) => line({ type: "session", version: 3, id, timestamp: "2026-11-01T10:00:00.000Z", cwd });
const user = (id: string, text: string) =>
	line({ type: "message", id, timestamp: "2026-11-01T10:01:00.000Z", message: { role: "user", content: [{ type: "text", text }] } });
const assistant = (id: string, text: string, tool?: { name: string; arguments: unknown }) =>
	line({
		type: "message",
		id,
		timestamp: "2026-11-01T10:02:00.000Z",
		message: {
			role: "assistant",
			content: [{ type: "thinking", thinking: "secret plan" }, { type: "text", text }, ...(tool ? [{ type: "toolCall", id: "c1", ...tool }] : [])],
		},
	});
const toolResult = (id: string, name: string, text: string) =>
	line({ type: "message", id, timestamp: "2026-11-01T10:03:00.000Z", message: { role: "toolResult", toolName: name, content: [{ type: "text", text }] } });

test("rows hold user text, assistant text with tool calls, and tool result starts, but not thinking", () => {
	assert.deepEqual(rowFromLine(user("u1", "fix the websocket").trim()).row?.text, "fix the websocket");
	const a = rowFromLine(assistant("a1", "Reading it.", { name: "read", arguments: { path: "ws.ts" } }).trim()).row!;
	assert.equal(a.kind, "assistant");
	assert.match(a.text, /Reading it\.\n→ read\(\{"path":"ws\.ts"\}\)/);
	assert.doesNotMatch(a.text, /secret/);
	const t = rowFromLine(toolResult("t1", "bash", "x".repeat(5000)).trim()).row!;
	assert.ok(t.text.length < 1100);
	assert.equal(rowFromLine(line({ type: "compaction", id: "c", summary: "## Goal\nShip it" }).trim()).row?.kind, "summary");
	assert.deepEqual(rowFromLine(line({ type: "session_info", id: "i", name: "auth work" }).trim()).header, { name: "auth work" });
	assert.equal(rowFromLine(line({ type: "message", id: "s", message: { role: "system", content: "x" } }).trim()).row, undefined);
	assert.deepEqual(rowFromLine("{not json"), {});
});

test("queries need every word, with the last as a prefix, and ignore FTS syntax", () => {
	assert.equal(ftsQuery("websocket reconn"), '"websocket" "reconn"*');
	assert.equal(ftsQuery('foo" OR (bar'), '"foo" "OR" "bar"*');
	assert.equal(ftsQuery("  ** "), undefined);
	assert.equal(ftsQuery("a b", "any"), '"a" OR "b"*');
});

test("the index reads new lines only, finds hits, and reads around them", () => {
	const dir = mkdtempSync(join(tmpdir(), "rex-search-"));
	const file = join(dir, "s1.jsonl");
	writeFileSync(file, header("sess-1", "/repo") + user("u1", "Please fix the websocket reconnect bug") + assistant("a1", "I fixed reconnecting in ws.ts"));
	const index = new SearchIndex(join(dir, "search.sqlite"));
	assert.equal(index.step([file], 1000), true);

	let hits = index.search("websocket");
	assert.equal(hits.length, 1);
	assert.equal(hits[0]?.entryId, "u1");
	assert.equal(hits[0]?.sessionId, "sess-1");
	assert.equal(hits[0]?.cwd, "/repo");
	assert.match(hits[0]!.snippet, /«websocket»/);
	assert.equal(index.search("reconnect").length, 2, "porter stemming matches reconnecting");

	// A half-written line waits until it is complete.
	appendFileSync(file, toolResult("t1", "bash", "tests pass for flaky").slice(0, 30));
	index.step([file], 1000);
	assert.equal(index.search("flaky").length, 0);
	appendFileSync(file, toolResult("t1", "bash", "tests pass for flaky").slice(30));
	index.step([file], 1000);
	assert.equal(index.search("flaky").length, 1);
	assert.equal(index.search("websocket").length, 1, "old lines are not indexed twice");

	hits = index.search("fixed", { cwd: "/repo", kinds: ["assistant"] });
	assert.equal(hits[0]?.entryId, "a1");
	assert.equal(index.search("fixed", { cwd: "/other" }).length, 0);
	assert.equal(index.fileOfSession("sess"), file);

	const some = index.search("websocket nonexistentword");
	assert.equal(some.partial, true);
	assert.equal(some[0]?.entryId, "u1");
	assert.equal(index.search("websocket").partial, undefined);

	const around = readAround(file, "a1", 1, 1)!;
	assert.deepEqual(around.map((m) => [m.entryId, m.hit]), [["u1", false], ["a1", true], ["t1", false]]);

	// A rewritten, shorter file is read again from the start.
	writeFileSync(file, header("sess-1", "/repo") + user("u9", "something else"));
	index.step([file], 1000);
	assert.equal(index.search("websocket").length, 0);
	assert.equal(index.search("something").length, 1);

	// A deleted file leaves the index.
	assert.equal(index.forgetMissing([]), 1);
	assert.equal(index.search("something").length, 0);
	index.close();
});

test("session files are found one folder deep", () => {
	const dir = mkdtempSync(join(tmpdir(), "rex-files-"));
	const sub = join(dir, "--repo--");
	writeFileSync(join(dir, "top.jsonl"), "");
	mkdirSync(sub);
	writeFileSync(join(sub, "a.jsonl"), "");
	writeFileSync(join(sub, "note.txt"), "");
	assert.deepEqual(sessionFiles([dir]).map((file) => file.slice(dir.length)).sort(), ["/--repo--/a.jsonl", "/top.jsonl"]);
});
