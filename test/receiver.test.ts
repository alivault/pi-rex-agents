import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import type { QueueClient, QueueRequest, QueueResult, QueueSnapshot } from "../src/queue-client.ts";
import { InboxReceiver, type DeliveryOutcome } from "../src/receiver.ts";
import { listInbox, newId, sendToInbox, takeCommandResult, type BusMessage, type MessageKind } from "../src/store.ts";

const ME = "child-1";

beforeEach(async () => {
	process.env.PI_REX_AGENTS_DIR = await mkdtemp(join(tmpdir(), "rex-agents-"));
});

/** A small stand-in for pi-queue-steer. */
function fakeQueue(options: { editing?: boolean } = {}) {
	const rows: { itemId: string; externalId?: string; from?: string; lane: "steer" | "followUp"; text: string }[] = [];
	const requests: QueueRequest[] = [];
	let next = 1;
	const client: QueueClient = {
		available: () => true,
		request(body): QueueResult | QueueSnapshot {
			requests.push(body);
			if (body.op === "enqueue") {
				const existing = rows.find((row) => row.externalId === body.externalId);
				if (existing) return { ok: true, itemId: existing.itemId, duplicate: true };
				const itemId = `${body.lane === "steer" ? "steer" : "follow-up"}-${next++}`;
				rows.push({ itemId, lane: body.lane, text: body.text, ...(body.externalId ? { externalId: body.externalId } : {}), ...(body.from ? { from: body.from } : {}) });
				return { ok: true, itemId };
			}
			if (body.op === "hello") return { ok: true };
			if (body.op === "snapshot") return snapshot();
			if (options.editing) return { ok: false, reason: "user_editing", message: "editing" };
			const index = rows.findIndex((row) => row.itemId === body.itemId || (body.externalId && row.externalId === body.externalId));
			if (index === -1) return { ok: false, reason: "not_found", message: "gone" };
			const row = rows[index]!;
			if (body.op === "remove") rows.splice(index, 1);
			if (body.op === "update") row.text = body.text;
			if (body.op === "move") row.lane = body.lane;
			return { ok: true, itemId: row.itemId };
		},
	};
	const snapshot = (): QueueSnapshot => ({
		ok: true,
		version: 1,
		paused: false,
		editing: options.editing ?? false,
		items: rows.map((row) => ({ ...row, imageCount: 0, state: "ready" })),
	});
	return { client, rows, requests, snapshot };
}

function receiverWith(queue: QueueClient | undefined, extra: { claim?: (message: BusMessage) => boolean } = {}) {
	const delivered = new Map<string, DeliveryOutcome>();
	const direct: { text: string; lane: string }[] = [];
	const receiver = new InboxReceiver({
		agentId: () => ME,
		queue: queue ?? { available: () => false, request: () => undefined },
		sendDirect: (text, lane) => direct.push({ text, lane }),
		isDelivered: (id) => delivered.has(id),
		markDelivered: (id, outcome) => delivered.set(id, outcome),
		removalGraceMs: 20,
		...extra,
	});
	return { receiver, delivered, direct };
}

async function send(kind: MessageKind, text: string, extra: Partial<BusMessage> = {}) {
	const message: BusMessage = {
		version: 1,
		id: newId(),
		from: "parent-1",
		fromLabel: "parent",
		to: ME,
		kind,
		text,
		createdAt: Date.now(),
		...extra,
	};
	await sendToInbox(message);
	return message;
}

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

test("messages go into the right lane and leave the inbox only when delivered", async () => {
	const queue = fakeQueue();
	const { receiver, delivered } = receiverWith(queue.client);
	const steer = await send("steer", "Use v2");
	const follow = await send("followUp", "Then run the tests");
	await receiver.scan();

	assert.deepEqual(
		queue.rows.map((row) => [row.lane, row.text, row.from]),
		[
			["steer", "Use v2", "parent"],
			["followUp", "Then run the tests", "parent"],
		],
	);
	assert.equal((await listInbox(ME)).length, 2);

	// A second scan does not queue them again.
	await receiver.scan();
	assert.equal(queue.rows.length, 2);

	await receiver.onDelivered({ items: [{ itemId: "steer-1", externalId: steer.id, lane: "steer" }] });
	assert.equal(delivered.get(steer.id), "delivered");
	assert.deepEqual((await listInbox(ME)).map((message) => message.id), [follow.id]);
});

test("questions and reports from subagents are follow-ups, never steers", async () => {
	const queue = fakeQueue();
	const { receiver } = receiverWith(queue.client);
	await send("question", "Which API?", { fromLabel: "sub-auth" });
	await send("done", "All tests pass.", { fromLabel: "sub-auth" });
	await receiver.scan();
	assert.deepEqual(queue.rows.map((row) => row.lane), ["followUp", "followUp"]);
	assert.match(queue.rows[0]!.text, /^Question: Which API\?/);
	assert.match(queue.rows[1]!.text, /^Done:\nAll tests pass\./);
});

test("a row that the user removes counts as removed after the grace time", async () => {
	const queue = fakeQueue();
	const { receiver, delivered } = receiverWith(queue.client);
	const message = await send("followUp", "Maybe later");
	await receiver.scan();
	queue.rows.splice(0, 1);
	receiver.onChanged(queue.snapshot());
	await wait(60);
	await receiver.scan();
	assert.equal(delivered.get(message.id), "removed");
	assert.equal((await listInbox(ME)).length, 0);
});

test("a row that is delivered within the grace time is not counted as removed", async () => {
	const queue = fakeQueue();
	const { receiver, delivered } = receiverWith(queue.client);
	const message = await send("steer", "Now");
	await receiver.scan();
	queue.rows.splice(0, 1);
	receiver.onChanged(queue.snapshot());
	await receiver.onDelivered({ items: [{ itemId: "steer-1", externalId: message.id, lane: "steer" }] });
	await wait(60);
	assert.equal(delivered.get(message.id), "delivered");
});

test("after pi-queue-steer restarts, waiting messages are queued again", async () => {
	const first = fakeQueue();
	const { receiver } = receiverWith(first.client);
	await send("followUp", "Keep me");
	await receiver.scan();
	first.rows.splice(0);
	await receiver.onReady();
	assert.equal(first.rows.length, 1);
});

test("without pi-queue-steer, messages go straight to Pi with a sender tag", async () => {
	const { receiver, delivered, direct } = receiverWith(undefined);
	const message = await send("steer", "Stop and commit");
	await receiver.scan();
	assert.deepEqual(direct, [{ text: "[from parent] Stop and commit", lane: "steer" }]);
	assert.equal(delivered.get(message.id), "delivered");
	assert.equal((await listInbox(ME)).length, 0);
});

test("delivered messages are not delivered again", async () => {
	const queue = fakeQueue();
	const { receiver, delivered } = receiverWith(queue.client);
	const message = await send("followUp", "Once");
	delivered.set(message.id, "delivered");
	await receiver.scan();
	assert.equal(queue.rows.length, 0);
	assert.equal((await listInbox(ME)).length, 0);
});

test("a waiting tool can take a report before it is queued", async () => {
	const queue = fakeQueue();
	let taken: BusMessage | undefined;
	const { receiver, delivered } = receiverWith(queue.client, {
		claim: (message) => {
			taken = message;
			return true;
		},
	});
	const message = await send("done", "Finished", { fromLabel: "sub-a" });
	await receiver.scan();
	assert.equal(taken?.id, message.id);
	assert.equal(queue.rows.length, 0);
	assert.equal(delivered.get(message.id), "consumed");
});

test("queue commands change rows and write a result", async () => {
	const queue = fakeQueue();
	const { receiver } = receiverWith(queue.client);
	const target = await send("followUp", "old text");
	await receiver.scan();

	const edit = await send("queue", "", { command: { op: "update", externalId: target.id, text: "new text" } });
	await receiver.scan();
	assert.deepEqual(await takeCommandResult(ME, edit.id), { ok: true, itemId: "follow-up-1" });
	assert.equal(queue.rows[0]?.text, "new text");
	assert.deepEqual(queue.requests.at(-1), { op: "update", externalId: target.id, text: "new text", by: "parent" });

	const move = await send("queue", "", { command: { op: "move", itemId: "follow-up-1", lane: "steer" } });
	await receiver.scan();
	assert.equal((await takeCommandResult(ME, move.id))?.ok, true);
	assert.equal(queue.rows[0]?.lane, "steer");

	const missing = await send("queue", "", { command: { op: "remove", itemId: "steer-99" } });
	await receiver.scan();
	assert.equal((await takeCommandResult(ME, missing.id))?.reason, "not_found");

	// The command messages themselves are gone from the inbox.
	assert.deepEqual((await listInbox(ME)).map((message) => message.kind), ["followUp"]);
});

test("queue commands fail while the user edits", async () => {
	const queue = fakeQueue({ editing: true });
	const { receiver } = receiverWith(queue.client);
	const target = await send("followUp", "text");
	await receiver.scan();
	const remove = await send("queue", "", { command: { op: "remove", externalId: target.id } });
	await receiver.scan();
	assert.equal((await takeCommandResult(ME, remove.id))?.reason, "user_editing");
	assert.equal(queue.rows.length, 1);
});

test("without pi-queue-steer, queue commands change messages that still wait in the inbox", async () => {
	// Nothing is queued: a fake that refuses enqueue leaves the files waiting.
	const refusing: QueueClient = {
		available: () => true,
		request: (body) => (body.op === "enqueue" ? { ok: false, reason: "invalid", message: "no" } : undefined),
	};
	const { receiver } = receiverWith(refusing);
	const target = await send("followUp", "draft");
	await receiver.scan();
	const edit = await send("queue", "", { command: { op: "update", externalId: target.id, text: "final" } });
	await receiver.scan();
	assert.equal((await takeCommandResult(ME, edit.id))?.ok, true);
	assert.equal((await listInbox(ME)).find((message) => message.id === target.id)?.text, "final");
});
