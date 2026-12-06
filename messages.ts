/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { ChannelStore } from "@webpack/common";

// Two messages in the same channel this far apart count as separate conversations
const CONVERSATION_GAP_MS = 3 * 60 * 60 * 1000;

const REPLY_TYPE = 19;
// Regular messages, replies, and slash command output. Everything else is a join, pin, boost and so on.
const CHAT_TYPES = [0, REPLY_TYPE, 20, 23];
// The replied-to message only gets quoted in short, so there's no point keeping all of it
const REPLY_QUOTE_CHARS = 300;

// The trimmed-down message shape that both /digest and /catchup hand to the summarizer
export interface FoundMessage {
    id: string;
    channelId: string;
    timestamp: string;
    author: string;
    content: string;
    // Set on messages that came straight from the search, as opposed to ones pulled in around them
    match?: boolean;
    bot?: boolean;
    replyTo?: {
        id: string;
        // Only there when Discord sent the replied-to message along
        author?: string;
        content?: string;
    };
}

// Just the fields we use from Discord's raw API message objects
export interface RawMessage {
    id: string;
    channel_id: string;
    timestamp: string;
    content: string;
    type?: number;
    hit?: boolean;
    author: { username: string; bot?: boolean; };
    mentions?: { id: string; username: string; }[];
    message_reference?: { message_id?: string; };
    referenced_message?: RawMessage | null;
}

// Swap raw mention syntax for names so the model (and you) can read it
export function readableContent(msg: RawMessage) {
    let text = msg.content ?? "";

    for (const user of msg.mentions ?? []) {
        text = text.replace(new RegExp(`<@!?${user.id}>`, "g"), `@${user.username}`);
    }

    text = text.replace(/<#(\d+)>/g, (match, id) => {
        const name = channelName(id);
        if (name) return `#${name}`;
        return match;
    });

    // Custom emoji like <:pog:1234> become :pog:
    return text.replace(/<a?(:\w+:)\d+>/g, "$1");
}

// Thread-created notices have text in them (the thread name), so going by content alone isn't enough
export function isChatMessage(msg: RawMessage) {
    if (!msg.content?.trim()) return false;
    return CHAT_TYPES.includes(msg.type ?? 0);
}

export function toFoundMessage(msg: RawMessage): FoundMessage {
    const found: FoundMessage = {
        id: msg.id,
        channelId: msg.channel_id,
        timestamp: msg.timestamp,
        author: msg.author.username,
        content: readableContent(msg)
    };
    if (msg.author.bot) found.bot = true;

    // message_reference is also used for forwards and crossposts, so check the type too
    const replyId = msg.message_reference?.message_id;
    if (msg.type === REPLY_TYPE && replyId) {
        found.replyTo = { id: replyId };

        const ref = msg.referenced_message;
        if (ref?.author) {
            found.replyTo.author = ref.author.username;
            found.replyTo.content = readableContent(ref).slice(0, REPLY_QUOTE_CHARS);
        }
    }

    return found;
}

export function channelName(id: string): string {
    return ChannelStore.getChannel(id)?.name ?? "";
}

// YYYY-MM-DD in your local timezone (that's what en-CA happens to format as)
export function messageDate(msg: FoundMessage) {
    return new Date(msg.timestamp).toLocaleDateString("en-CA");
}

function time(msg: FoundMessage) {
    return Date.parse(msg.timestamp);
}

export function sameConversation(a: FoundMessage, b: FoundMessage) {
    if (a.channelId !== b.channelId) return false;
    return Math.abs(time(b) - time(a)) <= CONVERSATION_GAP_MS;
}

// Splits messages into conversations (same channel, no long silence), each oldest first, oldest conversation first.
// Search results from different channels interleave by time, and reading them that way makes it hard to tell who's replying to what.
export function groupConversations(messages: FoundMessage[]): FoundMessage[][] {
    const sorted = [...messages].sort((a, b) => {
        if (a.channelId !== b.channelId) return a.channelId.localeCompare(b.channelId);
        return time(a) - time(b);
    });

    const groups: FoundMessage[][] = [];
    for (const msg of sorted) {
        const current = groups[groups.length - 1];
        if (current && sameConversation(current[current.length - 1], msg)) {
            current.push(msg);
        } else {
            groups.push([msg]);
        }
    }

    return groups.sort((a, b) => time(a[0]) - time(b[0]));
}
