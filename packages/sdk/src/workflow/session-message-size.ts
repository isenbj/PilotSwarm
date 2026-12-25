import { normalizeMessageSender, type MessageSender } from "../message-sender.js";
import { utf8ByteLength } from "./json.js";

/**
 * The largest message a Workflow can queue for an agent session (an agent state's prompt, a send's message, a
 * request), in UTF-8 bytes of the item the session's queue keeps for it: orchestration/state.ts MAX_FIFO_ITEM_BYTES,
 * which a test checks this against. The session refuses a larger item when it drains its queue (a
 * session.fifo_overflow event on the session) and nothing tells the Workflow, so an agent state would wait for a
 * prompt its session never got until its deadline. The Workflow measures every message before it queues it and
 * fails the state invalid_input instead.
 */
export const WORKFLOW_SESSION_MESSAGE_MAX_BYTES = 60 * 1024;

/** What a Workflow queues for an agent session besides its text. */
export interface WorkflowSessionMessage {
    clientMessageId?: string;
    sender: MessageSender;
    requiredTool?: string;
}

/**
 * The UTF-8 bytes of the queue item a session keeps for this prompt, measured as the session's drain measures it
 * (orchestration/queue.ts isFifoItemTooLarge over the prompt item it builds from the queued message).
 */
export function workflowSessionMessageBytes(prompt: string, message: WorkflowSessionMessage): number {
    const sender = normalizeMessageSender(message.sender);
    return utf8ByteLength(JSON.stringify([{
        kind: "prompt", prompt, bootstrap: false,
        ...(message.requiredTool ? { requiredTool: message.requiredTool } : {}),
        ...(message.clientMessageId ? { clientMessageIds: [message.clientMessageId] } : {}),
        ...(sender ? { sender } : {}),
    }]));
}

/**
 * Null when the session can take the message; otherwise its size, the limit, and the words of the invalid_input
 * error that fails the state: what it was (`what`), how large, the limit, that nothing was sent, and what to do.
 */
export function workflowSessionMessageTooLarge(what: string, prompt: string, message: WorkflowSessionMessage)
    : { bytes: number; limit: number; message: string } | null {
    const bytes = workflowSessionMessageBytes(prompt, message);
    const limit = WORKFLOW_SESSION_MESSAGE_MAX_BYTES;
    if (bytes <= limit) return null;
    return {
        bytes, limit,
        message: `${what} is ${bytes} bytes, over the ${limit}-byte limit of one message to an agent session. `
            + "Nothing was sent. Pass large data as an artifact or a fact and give its key instead, or keep only the fields the step needs.",
    };
}
