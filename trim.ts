/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Drops messages that add nothing to a summary before they go to the model: emoji or punctuation only, laughing,
// one-letter reactions, the same long message posted twice, and (around search matches) bots.
// Fewer messages means a faster answer and fewer batches on big topics.

import { FoundMessage } from "./messages";

// Checked against the message with emoji, punctuation and spaces removed, so "LOL 😂😂" and "lmaooo!!" count
const LAUGHING = /^((lo+l)+|(lmf?a+o+)+|(a?ha)+h?|(he)+h?|(xd)+|rofl|kek)$/;
// Shorter repeats are often real answers ("yes", "same") that happen to match, so only long ones count as copies
const MIN_REPEAT_LENGTH = 20;

export interface TrimOptions {
    // Around search matches, bot messages are mostly level-ups and reminders. In a catch-up they might be the
    // whole point of the channel, like a job postings feed.
    dropBots: boolean;
}

export interface Trimmed {
    messages: FoundMessage[];
    skipped: number;
}

function letters(text: string) {
    return text
        .toLowerCase()
        .replace(/:\w+:/g, "")
        .replace(/[^\p{L}\p{N}]+/gu, "");
}

export function isFiller(msg: FoundMessage) {
    const rest = letters(msg.content);
    if (!rest) return true;
    if (rest.length === 1 && /[a-z]/.test(rest)) return true;
    return LAUGHING.test(rest);
}

export function trimMessages(messages: FoundMessage[], { dropBots }: TrimOptions): Trimmed {
    const dropped = new Set<string>();
    const seen = new Set<string>();

    const oldestFirst = [...messages].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    for (const msg of oldestFirst) {
        // A match had the search words in it, so it's never filler, but it can still be a copy
        if (!msg.match && isFiller(msg)) {
            dropped.add(msg.id);
            continue;
        }
        if (!msg.match && dropBots && msg.bot) {
            dropped.add(msg.id);
            continue;
        }

        const text = msg.content.toLowerCase().replace(/\s+/g, " ").trim();
        if (text.length < MIN_REPEAT_LENGTH) continue;

        const key = `${msg.author}\n${text}`;
        if (seen.has(key)) dropped.add(msg.id);
        seen.add(key);
    }

    return {
        messages: messages.filter(msg => !dropped.has(msg.id)),
        skipped: dropped.size
    };
}
