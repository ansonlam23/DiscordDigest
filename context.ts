/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { sleep } from "@utils/misc";

import { requestMessages } from "./history";
import { FoundMessage, isChatMessage, RawMessage, toFoundMessage } from "./messages";
import { FetchError, retryAfterMs } from "./search";
import { checkStop, StopSignal } from "./stop";

const FETCH_DELAY_MS = 1000;
// Discord's max for one channel messages request
const MAX_LIMIT = 100;

export interface ContextOptions {
    // Messages to read on each side of a match
    perSide: number;
    // Most spots to read around, newest first
    maxSpots: number;
    signal?: StopSignal;
}

export interface ContextResult {
    messages: FoundMessage[];
    // True when Discord started rate limiting (or dropped off) before every spot got read
    cutShort: boolean;
}

interface Window {
    channelId: string;
    first: bigint;
    last: bigint;
}

// Search only finds messages that contain the words, but the answer is often a reply like "yeah it's on the 5th".
// So for each match, starting with the newest, read the messages around it. Matches that landed inside a spot we
// already read are skipped, which means a busy thread about the topic costs one request instead of twenty.
export async function addContext(matches: FoundMessage[], { perSide, maxSpots, signal }: ContextOptions): Promise<ContextResult> {
    const all = new Map<string, FoundMessage>();
    for (const msg of matches) all.set(msg.id, msg);

    const windows: Window[] = [];
    const limit = Math.min(MAX_LIMIT, perSide * 2 + 1);
    const newestFirst = [...matches].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));

    let spots = 0;
    for (const hit of newestFirst) {
        if (spots >= maxSpots) break;
        if (isCovered(windows, hit)) continue;

        if (spots > 0) await sleep(FETCH_DELAY_MS);
        checkStop(signal);
        spots++;

        let page: RawMessage[];
        try {
            page = await fetchAround(hit, limit);
        } catch (err) {
            // The search already worked, so summarize what we have instead of failing the whole run
            if (err instanceof FetchError) return { messages: [...all.values()], cutShort: true };
            throw err;
        }

        let first = BigInt(hit.id);
        let last = first;
        for (const raw of page) {
            const id = BigInt(raw.id);
            if (id < first) first = id;
            if (id > last) last = id;

            if (all.has(raw.id) || !isChatMessage(raw)) continue;
            all.set(raw.id, toFoundMessage(raw));
        }

        windows.push({ channelId: hit.channelId, first, last });
    }

    return { messages: [...all.values()], cutShort: false };
}

function isCovered(windows: Window[], msg: FoundMessage) {
    const id = BigInt(msg.id);
    return windows.some(w => w.channelId === msg.channelId && w.first <= id && id <= w.last);
}

// Returns an empty page for channels we can't read, and throws FetchError when it's time to stop altogether
async function fetchAround(hit: FoundMessage, limit: number): Promise<RawMessage[]> {
    const query = { around: hit.id, limit };
    let res = await requestMessages(hit.channelId, query);

    if (res.status === 429) {
        await sleep(retryAfterMs(res.body));
        res = await requestMessages(hit.channelId, query);
    }

    if (res.status === 429) throw new FetchError("rate limited");

    // A thread you can search but not open, or a message deleted since the search. Not worth stopping over.
    if (res.status >= 400) return [];

    return res.body ?? [];
}
