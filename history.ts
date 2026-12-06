/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { sleep } from "@utils/misc";
import { RestAPI } from "@webpack/common";

import { FoundMessage, isChatMessage, RawMessage, toFoundMessage } from "./messages";
import { FetchError, retryAfterMs } from "./search";
import { checkStop, StopSignal } from "./stop";

// Discord's max for the channel messages endpoint
const PAGE_SIZE = 100;
const PAGE_DELAY_MS = 1000;

// Pulls the latest `count` messages from a channel, oldest first. Used by /catchup.
export async function fetchRecent(channelId: string, count: number, signal?: StopSignal): Promise<FoundMessage[]> {
    const raw: RawMessage[] = [];
    let before = "";

    while (raw.length < count) {
        if (before) await sleep(PAGE_DELAY_MS);
        checkStop(signal);

        const limit = Math.min(PAGE_SIZE, count - raw.length);
        const query: Record<string, string | number> = { limit };
        if (before) query.before = before;

        const page = await fetchPage(channelId, query);
        raw.push(...page);

        // A short page means we hit the start of the channel
        if (page.length < limit) break;
        before = page[page.length - 1].id;
    }

    return raw
        .filter(isChatMessage)
        .map(toFoundMessage)
        .reverse();
}

async function fetchPage(channelId: string, query: Record<string, string | number>): Promise<RawMessage[]> {
    let res = await requestMessages(channelId, query);

    if (res.status === 429) {
        await sleep(retryAfterMs(res.body));
        res = await requestMessages(channelId, query);
    }

    if (res.status === 429)
        throw new FetchError("Discord is rate limiting message fetches right now. Wait a minute and try again.");

    if (res.status === 403)
        throw new FetchError("Discord won't let you read this channel's history (403).");

    if (res.status >= 400)
        throw new FetchError(`Fetching messages failed with HTTP ${res.status}.`);

    return res.body;
}

// Same as in search.ts: RestAPI throws on non-2xx, and this hands those back as plain responses
export async function requestMessages(channelId: string, query: Record<string, string | number>): Promise<{ status: number; body: any; }> {
    try {
        return await RestAPI.get({ url: `/channels/${channelId}/messages`, query });
    } catch (err: any) {
        if (typeof err?.status === "number") return err;
        throw new FetchError(`Couldn't reach Discord: ${err?.message ?? String(err)}`);
    }
}
