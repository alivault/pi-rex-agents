/**
 * A client for the pi-queue-steer API on Pi's event bus. See `agent-api.ts`
 * in pi-queue-steer. When it is not loaded, requests return `undefined`.
 */
import type { Lane, QueueMirror } from "./store.ts";

export const REQUEST_CHANNEL = "queue-steer:request";
export const READY_CHANNEL = "queue-steer:ready";
export const CHANGED_CHANNEL = "queue-steer:changed";
export const DELIVERED_CHANNEL = "queue-steer:delivered";

export interface EventBus {
	emit(channel: string, data: unknown): void;
	on(channel: string, handler: (data: unknown) => void): () => void;
}

export interface QueueResult {
	ok: boolean;
	itemId?: string;
	duplicate?: boolean;
	reason?: string;
	message?: string;
}

export interface QueueSnapshot extends Omit<QueueMirror, "updatedAt"> {
	ok: true;
	version: number;
}

export interface DeliveredEvent {
	items: { itemId: string; externalId?: string; from?: string; lane: Lane }[];
}

export type QueueRequest =
	| { op: "hello" }
	| { op: "snapshot" }
	| { op: "enqueue"; lane: Lane; text: string; externalId?: string; from?: string }
	| { op: "remove"; itemId?: string; externalId?: string }
	| { op: "update"; itemId?: string; externalId?: string; text: string; by?: string }
	| { op: "move"; itemId?: string; externalId?: string; lane: Lane; by?: string };

export interface QueueClient {
	request(body: QueueRequest): QueueResult | QueueSnapshot | undefined;
	available(): boolean;
}

export function createQueueClient(events: EventBus): QueueClient {
	const request = (body: QueueRequest) => {
		let result: QueueResult | QueueSnapshot | undefined;
		events.emit(REQUEST_CHANNEL, {
			...body,
			reply: (value: QueueResult | QueueSnapshot) => {
				result = value;
			},
		});
		return result;
	};
	return {
		request,
		available: () => request({ op: "hello" })?.ok === true,
	};
}

export function isSnapshot(value: unknown): value is QueueSnapshot {
	return !!value && typeof value === "object" && "items" in value && Array.isArray(value.items);
}

export function isDeliveredEvent(value: unknown): value is DeliveredEvent {
	return !!value && typeof value === "object" && "items" in value && Array.isArray(value.items);
}
