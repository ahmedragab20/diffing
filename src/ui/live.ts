/**
 * Shared live channel over a single Server-Sent Events connection.
 *
 * diffing's UI and any connected agent talk over one stable, named-event
 * protocol on `/api/live`:
 *   - `change`    the working tree / git state changed → re-read the diff
 *   - `comments`  the comment store changed (a user or agent added / replied /
 *                 resolved / deleted) → re-read comments
 *   - `agent-status` an agent connected to / disconnected from the review
 *                 handoff, or a new round was sent → update the "Send to agent"
 *                 button state
 *   - `plans`     the plan store changed (a plan was submitted/revised, or a
 *                 plan comment added / replied / resolved) → re-read plans
 *   - `plan-review-status` an agent connected to / disconnected from the plan
 *                 handoff, or a decision was sent → update plan-review UI state
 *   - `viewed`    the viewed-files set changed (another client marked/unmarked
 *                 a file) → re-read viewed state so multi-tab sessions sync
 *   - `heartbeat` keep-alive, ignored by subscribers
 *
 * One EventSource is shared across the whole app (lazily opened on first
 * subscribe, closed when the last subscriber leaves) so multiple hooks don't
 * each hold their own socket.
 */

import { liveEventSourceUrl } from "./session-auth.js";

export type LiveEvent =
	| "change"
	| "comments"
	| "agent-status"
	| "plans"
	| "plan-review-status"
	| "mockups"
	| "mockup-review-status"
	| "design-system"
	| "pr-session"
	| "agent-progress"
	| "viewed"
	| "code-intel-diagnostics"
	| "heartbeat"
	| "reconnect";

type Handler = (data: string) => void;

const RECONNECT_DELAYS_MS = [500, 1000, 2000, 4000, 5000] as const;

const handlers = new Map<LiveEvent, Set<Handler>>();
let source: EventSource | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempt = 0;
let everOpened = false;
let needsReconnectEvent = false;

function hasSubscribers(): boolean {
	return [...handlers.values()].some((set) => set.size > 0);
}

function clearReconnectTimer() {
	if (reconnectTimer !== null) {
		clearTimeout(reconnectTimer);
		reconnectTimer = null;
	}
}

function scheduleReconnect() {
	if (!hasSubscribers() || reconnectTimer !== null) return;
	const delay =
		RECONNECT_DELAYS_MS[
			Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)
		];
	reconnectAttempt += 1;
	reconnectTimer = setTimeout(() => {
		reconnectTimer = null;
		if (hasSubscribers()) ensureConnected();
	}, delay);
}

function ensureConnected() {
	if (source || reconnectTimer !== null || typeof EventSource === "undefined") {
		return;
	}
	const current = new EventSource(liveEventSourceUrl());
	source = current;
	let openedThisSource = false;
	current.addEventListener("open", () => {
		if (source !== current) return;
		reconnectAttempt = 0;
		if (openedThisSource || needsReconnectEvent) {
			needsReconnectEvent = false;
			dispatch("reconnect", "");
		}
		openedThisSource = true;
		everOpened = true;
	});
	current.addEventListener("error", () => {
		if (source !== current) return;
		const closedState =
			typeof EventSource !== "undefined" ? EventSource.CLOSED : 2;
		if (current.readyState === closedState) {
			current.close();
			source = null;
			if (everOpened) needsReconnectEvent = true;
			scheduleReconnect();
		}
	});
	for (const event of handlers.keys()) {
		attach(event);
	}
}

function dispatch(event: LiveEvent, data: string) {
	for (const handler of handlers.get(event) ?? []) {
		try { handler(data); }
		catch (err) { console.error(`live channel handler for "${event}" threw:`, err); }
	}
}

function attach(event: LiveEvent) {
	// Reconnect is local recovery, never an event supplied by the server.
	if (event === "reconnect" || !source) return;
	const current = source;
	current.addEventListener(event, (e) => {
		if (source !== current) return;
		dispatch(event, (e as MessageEvent).data as string);
	});
}

function maybeDisconnect() {
	if (!hasSubscribers()) {
		clearReconnectTimer();
		reconnectAttempt = 0;
		everOpened = false;
		needsReconnectEvent = false;
		if (source) {
			source.close();
			source = null;
		}
	}
}

/** Subscribe to a named live event. Returns an unsubscribe function. */
export function subscribeLive(event: LiveEvent, handler: Handler): () => void {
	let set = handlers.get(event);
	if (!set) {
		set = new Set();
		handlers.set(event, set);
		if (source) attach(event);
	}
	set.add(handler);
	ensureConnected();

	return () => {
		set!.delete(handler);
		maybeDisconnect();
	};
}
