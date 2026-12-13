// A chat's replay buffer (src/desktop/chats.js): the events that rebuild its
// view after a switch or a renderer reload. Independent of Electron.
import { appendTail } from "../step-progress.js";

// Replay buffer per chat: enough to rebuild the view after a switch or a
// renderer reload, bounded so a long-running chat cannot grow without limit.
export const REPLAY_LIMITS = Object.freeze({ events: 5000, chars: 3_000_000 });
// One-off view nudges that must not repeat when a chat is shown again. A side
// answer (/btw) is not part of the conversation, so it is not replayed either.
const TRANSIENT_EVENTS = new Set(["restore-input", "focus", "follow", "activity-visible", "side", "open-help", "open-schedule"]);

// Rough size of an event for the replay budget.
function eventSize(event) {
  if (event.type === "append") return event.text.length;
  if (event.type === "message") return event.entry.text.length + 64;
  if (event.type === "step-finish") return String(event.detail ?? "").length + String(event.summary ?? "").length + 64;
  if (event.type === "step-start") return String(event.target ?? "").length + 128;
  return 128;
}

// What the events trimmed from a replay buffer left in effect, so a trimmed
// snapshot still starts from the chat's real state: the latest of each state
// event (the command list and meta are sent once, at start), the start of a
// run whose end was not trimmed, its steps still running, a prompt still
// open and a follow-up still queued. Bounded: one event per kind and at most
// MAX_CARRIED_STEPS running steps.
const STATE_EVENTS = new Set(["initialize", "meta", "state", "plan", "usage", "reasoning-visible", "continuation", "context-window"]);
const MAX_CARRIED_STEPS = 64;
function createCarriedState() {
  const kept = new Map();
  const stepKeys = () => [...kept.keys()].filter((key) => key.startsWith("step:"));
  const forget = (keys) => { for (const key of keys) kept.delete(key); };
  return {
    // An event left the buffer: it may replace or end what is kept.
    trimmed(event) {
      switch (event.type) {
        case "run-start": case "prompt": kept.set(event.type, event); break;
        case "dismiss-prompt": if (kept.get("prompt")?.id === event.id) kept.delete("prompt"); break;
        case "follow-up": if (event.status === "queued") kept.set(event.type, event); else kept.delete(event.type); break;
        case "step-start":
          kept.set(`step:${event.id}`, event);
          forget(stepKeys().slice(0, -MAX_CARRIED_STEPS));
          break;
        case "step-finish": kept.delete(`step:${event.id}`); break;
        case "finished":
          // The run is over: its start and steps are history. A paused task
          // continues by itself and still reads its queued follow-up.
          forget(["run-start", ...stepKeys(), ...(event.outcome === "Paused" ? [] : ["follow-up"])]);
          break;
        default: if (STATE_EVENTS.has(event.type)) kept.set(event.type, event);
      }
    },
    // The conversation was replaced: only the command list still applies.
    reset() { forget([...kept.keys()].filter((key) => key !== "initialize")); },
    // Oldest first; every one is older than the events still in the buffer.
    events: () => [...kept.values()].sort((a, b) => a.seq - b.seq),
  };
}

// A running step's live output is kept apart from the event list, as one
// bounded tail per step, so a chatty command cannot push the conversation
// out of the replay budget. It is dropped when the step finishes.
export function createReplayBuffer(limits = REPLAY_LIMITS) {
  let events = [], chars = 0, truncated = false;
  const live = new Map();
  const carried = createCarriedState();
  const dropOldest = () => {
    const event = events.shift();
    chars -= eventSize(event);
    carried.trimmed(event);
    truncated = true;
  };
  return {
    push(event) {
      if (TRANSIENT_EVENTS.has(event.type)) return;
      if (event.type === "step-progress") {
        live.set(event.id, { ...event, text: appendTail(live.get(event.id)?.text ?? "", event.text) });
        return;
      }
      if (event.type === "step-finish") live.delete(event.id);
      if (event.type === "finished") live.clear();
      if (event.type === "reset") {
        // The command list is sent once, when the chat starts. A /resume
        // right after must not lose it for a view that hydrates later.
        events = events.filter((earlier) => earlier.type === "initialize").slice(-1);
        carried.reset();
        chars = events.reduce((sum, earlier) => sum + eventSize(earlier), 0);
        truncated = false;
        live.clear();
      }
      const last = events.at(-1);
      // Consecutive streamed text for one entry is stored as one event.
      if (event.type === "append" && last?.type === "append" && last.id === event.id) {
        events[events.length - 1] = { ...last, text: last.text + event.text, seq: event.seq };
      } else events.push(event);
      chars += eventSize(event);
      while (events.length > 1 && (events.length > limits.events || chars > limits.chars)) dropOldest();
    },
    view: () => ({ events: [...carried.events(), ...events, ...live.values()], truncated }),
  };
}
