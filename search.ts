/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { sleep } from "@utils/misc";
import { RestAPI } from "@webpack/common";

import { FoundMessage, RawMessage, toFoundMessage } from "./messages";

const PAGE_SIZE = 25;
const PAGE_DELAY_MS = 1500;

// Error messages here get shown to the user directly, so keep them readable
export class FetchError extends Error { }

export interface SearchResult {
    messages: FoundMessage[];
    totalResults: number;
}

// Passed straight through as query params to Discord's search endpoint
export interface SearchFilters {
    content: string;
    channel_id?: string;
    author_id?: string;
    // Only messages newer than this snowflake
    min_id?: string;
}

interface SearchResponse {
    total_results?: number;
    messages?: RawMessage[][];
}

interface RawResponse {
    status: number;
    body: any;
}

export async function searchGuild(guildId: string, filters: SearchFilters, maxPages: number): Promise<SearchResult> {
    const found = new Map<string, FoundMessage>();
    let totalResults = 0;

    for (let page = 0; page < maxPages; page++) {
        if (page > 0) await sleep(PAGE_DELAY_MS);

        const body = await fetchPage(guildId, {
            ...withoutEmpty(filters),
            sort_by: "timestamp",
            sort_order: "desc",
            offset: page * PAGE_SIZE
        });

        totalResults = body.total_results ?? 0;
        const groups = body.messages ?? [];

        for (const group of groups) {
            // Discord used to wrap each hit in a few messages of context. It doesn't anymore, but older responses had a hit flag.
            const msg = group.find(m => m.hit) ?? group[0];
            if (!msg?.content?.trim()) continue;

            // Keyed by id because results can shift between pages if someone posts mid-search
            found.set(msg.id, toFoundMessage(msg));
        }

        // Discord's docs say pages can come back short, so go by total_results instead of page length
        if (!groups.length || (page + 1) * PAGE_SIZE >= totalResults) break;
    }

    const messages = [...found.values()].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    return { messages, totalResults };
}

async function fetchPage(guildId: string, query: Record<string, string | number>): Promise<SearchResponse> {
    let res = await request(guildId, query);

    // 202 means Discord is still indexing the server, 429 means we're going too fast. Both get one retry.
    if (res.status === 202 || res.status === 429) {
        await sleep(retryAfterMs(res.body));
        res = await request(guildId, query);
    }

    if (res.status === 202)
        throw new FetchError("Discord is still indexing this server for search. Give it a minute and try again.");

    if (res.status === 429)
        throw new FetchError("Discord is rate limiting searches right now. Wait a minute, or lower Max search pages in the plugin settings.");

    if (res.status === 403)
        throw new FetchError("Discord won't let you search there (403). You might not have Read Message History in that channel.");

    if (res.status >= 400)
        throw new FetchError(`Discord search failed with HTTP ${res.status}.`);

    return res.body;
}

// RestAPI throws on non-2xx responses. Catching that and handing it back as a normal response keeps the retry logic above flat.
async function request(guildId: string, query: Record<string, string | number>): Promise<RawResponse> {
    try {
        return await RestAPI.get({ url: `/guilds/${guildId}/messages/search`, query });
    } catch (err: any) {
        if (typeof err?.status === "number") return err;
        throw new FetchError(`Couldn't reach Discord search: ${err?.message ?? String(err)}`);
    }
}

export function retryAfterMs(body: any) {
    // retry_after is in seconds, and the docs say 0 means "retry after a short delay"
    const seconds = Number(body?.retry_after);
    if (seconds > 0) return Math.min(seconds, 30) * 1000 + 250;
    return 2000;
}

function withoutEmpty(filters: SearchFilters) {
    const query: Record<string, string> = {};
    for (const [key, value] of Object.entries(filters)) {
        if (value) query[key] = value;
    }
    return query;
}
