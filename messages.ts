/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { ChannelStore } from "@webpack/common";

// The trimmed-down message shape that both /digest and /catchup hand to the summarizer
export interface FoundMessage {
    id: string;
    channelId: string;
    timestamp: string;
    author: string;
    content: string;
}

// Just the fields we use from Discord's raw API message objects
export interface RawMessage {
    id: string;
    channel_id: string;
    timestamp: string;
    content: string;
    hit?: boolean;
    author: { username: string; };
    mentions?: { id: string; username: string; }[];
}

// Swap raw mention syntax for names so the model (and you) can read it
export function readableContent(msg: RawMessage) {
    let text = msg.content;

    for (const user of msg.mentions ?? []) {
        text = text.replace(new RegExp(`<@!?${user.id}>`, "g"), `@${user.username}`);
    }

    text = text.replace(/<#(\d+)>/g, (match, id) => {
        const channel = ChannelStore.getChannel(id);
        if (channel?.name) return `#${channel.name}`;
        return match;
    });

    // Custom emoji like <:pog:1234> become :pog:
    return text.replace(/<a?(:\w+:)\d+>/g, "$1");
}

export function toFoundMessage(msg: RawMessage): FoundMessage {
    return {
        id: msg.id,
        channelId: msg.channel_id,
        timestamp: msg.timestamp,
        author: msg.author.username,
        content: readableContent(msg)
    };
}

// YYYY-MM-DD in your local timezone (that's what en-CA happens to format as)
export function messageDate(msg: FoundMessage) {
    return new Date(msg.timestamp).toLocaleDateString("en-CA");
}
