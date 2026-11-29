/**
 * Delivers an agent's inbox to its Pi, through pi-queue-steer when it is
 * loaded, so the user sees each message in the steer or follow-up box and
 * can edit it before Pi gets it.
 *
 * A message file stays in the inbox until pi-queue-steer reports it as
 * delivered, or until the user removes its row. After a reload, the queue is
 * empty again, and the receiver queues the files again. Delivered IDs are
 * kept in the session, so a message never arrives twice.
 */
import { deliveredText, directText, laneFor } from "./messages.ts";
import {
	isSnapshot,
	type DeliveredEvent,
	type QueueClient,
	type QueueRequest,
	type QueueResult,
	type QueueSnapshot,
} from "./queue-client.ts";
import {
	listInbox,
	readInboxMessage,
	removeFromInbox,
	rewriteInboxMessage,
	writeCommandResult,
	type BusMessage,
	type CommandResult,
	type Lane,
} from "./store.ts";

export type DeliveryOutcome = "delivered" | "removed" | "consumed";

export interface ReceiverDeps {
	agentId(): string | undefined;
	queue: QueueClient;
	/** Deliver a message without pi-queue-steer. */
	sendDirect(text: string, lane: Lane): void;
	isDelivered(messageId: string): boolean;
	markDelivered(messageId: string, outcome: DeliveryOutcome): void;
	/** Called for each question or done. Return true when a waiting tool took it. */
	claim?(message: BusMessage): boolean;
	log?(text: string): void;
	/** How long a row may be missing from the queue before it counts as removed. */
	removalGraceMs?: number;
}

export class InboxReceiver {
	private readonly deps: ReceiverDeps;
	/** Messages that wait in pi-queue-steer, by message ID. */
	private readonly pending = new Map<string, BusMessage>();
	private chain: Promise<void> = Promise.resolve();
	private lastSnapshot: QueueSnapshot | undefined;
	private readonly timers = new Set<ReturnType<typeof setTimeout>>();
	private stopped = false;

	constructor(deps: ReceiverDeps) {
		this.deps = deps;
	}

	/** Read the inbox and deliver what is new. Calls run one at a time. */
	scan(): Promise<void> {
		const next = this.chain.then(() => this.scanNow());
		this.chain = next.catch((error) => this.deps.log?.(`scan failed: ${String(error)}`));
		return this.chain;
	}

	pendingIds(): string[] {
		return [...this.pending.keys()];
	}

	/** pi-queue-steer started again: its queue is empty. */
	onReady(): Promise<void> {
		this.pending.clear();
		return this.scan();
	}

	onDelivered(event: DeliveredEvent): Promise<void> {
		const next = this.chain.then(async () => {
			const agentId = this.deps.agentId();
			if (!agentId) return;
			for (const item of event.items) {
				if (!item.externalId || !this.pending.has(item.externalId)) continue;
				this.pending.delete(item.externalId);
				this.deps.markDelivered(item.externalId, "delivered");
				await removeFromInbox(agentId, item.externalId);
			}
		});
		this.chain = next.catch((error) => this.deps.log?.(`delivery failed: ${String(error)}`));
		return this.chain;
	}

	/**
	 * pi-queue-steer drops a row from its snapshot just before it reports the
	 * delivery. So a missing row counts as removed by the user only when it
	 * stays missing for a short time.
	 */
	onChanged(snapshot: unknown): void {
		if (!isSnapshot(snapshot)) return;
		this.lastSnapshot = snapshot;
		const present = new Set(snapshot.items.map((item) => item.externalId).filter(Boolean));
		for (const id of this.pending.keys()) {
			if (present.has(id)) continue;
			const timer = setTimeout(() => {
				this.timers.delete(timer);
				void this.confirmRemoved(id);
			}, this.deps.removalGraceMs ?? 2_000);
			this.timers.add(timer);
		}
	}

	stop(): void {
		this.stopped = true;
		for (const timer of this.timers) clearTimeout(timer);
		this.timers.clear();
	}

	private confirmRemoved(id: string): Promise<void> {
		const next = this.chain.then(async () => {
			if (this.stopped || !this.pending.has(id)) return;
			if (this.lastSnapshot?.items.some((item) => item.externalId === id)) return;
			const agentId = this.deps.agentId();
			if (!agentId) return;
			this.pending.delete(id);
			this.deps.markDelivered(id, "removed");
			await removeFromInbox(agentId, id);
			this.deps.log?.(`message ${id} was removed from the queue before delivery`);
		});
		this.chain = next.catch(() => undefined);
		return this.chain;
	}

	private async scanNow(): Promise<void> {
		const agentId = this.deps.agentId();
		if (!agentId || this.stopped) return;
		for (const message of await listInbox(agentId)) {
			if (message.to !== agentId) continue;
			if (this.deps.isDelivered(message.id)) {
				await removeFromInbox(agentId, message.id);
				continue;
			}
			if (message.kind === "queue") {
				const result = await this.applyCommand(agentId, message);
				await writeCommandResult(agentId, message.id, result);
				this.deps.markDelivered(message.id, "consumed");
				await removeFromInbox(agentId, message.id);
				continue;
			}
			if (this.pending.has(message.id)) continue;
			if ((message.kind === "question" || message.kind === "done") && this.deps.claim?.(message)) {
				this.deps.markDelivered(message.id, "consumed");
				await removeFromInbox(agentId, message.id);
				continue;
			}
			this.deliver(agentId, message);
			if (this.deps.isDelivered(message.id)) await removeFromInbox(agentId, message.id);
		}
	}

	private deliver(agentId: string, message: BusMessage): void {
		const lane = laneFor(message);
		const result = this.deps.queue.request({
			op: "enqueue",
			lane,
			text: deliveredText(message),
			externalId: message.id,
			from: message.fromLabel,
		});
		if (result === undefined) {
			this.deps.sendDirect(directText(message), lane);
			this.deps.markDelivered(message.id, "delivered");
			return;
		}
		if (result.ok) {
			this.pending.set(message.id, message);
			return;
		}
		// Leave the file. The next scan tries again.
		this.deps.log?.(`could not queue ${message.id} for ${agentId}: ${"message" in result ? result.message : ""}`);
	}

	/**
	 * Run a queue command from the parent. The target is a row in
	 * pi-queue-steer, or a message that still waits in the inbox.
	 */
	private async applyCommand(agentId: string, message: BusMessage): Promise<CommandResult> {
		const command = message.command;
		if (!command) return { ok: false, reason: "invalid", message: "The message has no command" };
		const ref = {
			...(command.itemId ? { itemId: command.itemId } : {}),
			...(command.externalId ? { externalId: command.externalId } : {}),
		};
		let request: QueueRequest;
		if (command.op === "remove") request = { op: "remove", ...ref };
		else if (command.op === "update") {
			if (!command.text?.trim()) return { ok: false, reason: "invalid", message: "update needs text" };
			request = { op: "update", ...ref, text: command.text, by: message.fromLabel };
		} else {
			if (command.lane !== "steer" && command.lane !== "followUp") {
				return { ok: false, reason: "invalid", message: "move needs lane steer or followUp" };
			}
			request = { op: "move", ...ref, lane: command.lane, by: message.fromLabel };
		}

		const result = this.deps.queue.request(request) as QueueResult | undefined;
		if (result && (result.ok || result.reason !== "not_found")) return toCommandResult(result);

		if (command.externalId && !this.pending.has(command.externalId)) {
			const target = await readInboxMessage(agentId, command.externalId);
			if (target && target.kind !== "queue") return this.applyToFile(agentId, target, command.op, command);
		}
		return result
			? toCommandResult(result)
			: { ok: false, reason: "not_found", message: "No such message. It was delivered or removed." };
	}

	private async applyToFile(
		agentId: string,
		target: BusMessage,
		op: "remove" | "update" | "move",
		command: { text?: string; lane?: Lane },
	): Promise<CommandResult> {
		if (op === "remove") {
			this.deps.markDelivered(target.id, "removed");
			await removeFromInbox(agentId, target.id);
		} else if (op === "update") {
			await rewriteInboxMessage({ ...target, text: command.text ?? target.text });
		} else {
			if (target.kind !== "steer" && target.kind !== "followUp") {
				return { ok: false, reason: "invalid", message: "Only steer and follow-up messages can move" };
			}
			await rewriteInboxMessage({ ...target, kind: command.lane ?? target.kind });
		}
		return { ok: true, itemId: target.id };
	}
}

function toCommandResult(result: QueueResult): CommandResult {
	return {
		ok: result.ok,
		...(result.itemId ? { itemId: result.itemId } : {}),
		...(result.reason ? { reason: result.reason } : {}),
		...(result.message ? { message: result.message } : {}),
	};
}
