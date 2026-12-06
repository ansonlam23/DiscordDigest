/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// The actual work behind a digest or catch-up, kept apart from the panel so it can be tested in plain Node.
// Progress comes out as short steps ("Found 46 matches") that the panel lists while it runs.

import { ChannelStore, SnowflakeUtils, UserStore } from "@webpack/common";

import { addContext } from "./context";
import { fetchRecent } from "./history";
import { FoundMessage, groupConversations, messageDate } from "./messages";
import { FetchError, SearchFilters, searchTerms, splitTerms, TermResult } from "./search";
import { StopSignal } from "./stop";
import { catchupTask, digestTask, summarize, Summary } from "./summarize";

const DAY_MS = 24 * 60 * 60 * 1000;
const CACHE_TTL_MS = 10 * 60 * 1000;
export const MAX_TERMS = 5;

export interface DigestParams {
    guildId: string;
    // Comma separated alternatives, like "career fair, cfair"
    query: string;
    channelId?: string;
    authorId?: string;
    days?: number;
    context: boolean;
}

export interface CatchupParams {
    channelId: string;
    // "" in DMs
    channelName: string;
    count: number;
}

export interface JobConfig {
    apiKey: string;
    models: string[];
    maxPages: number;
    contextMessages: number;
    contextSpots: number;
    batchSize: number;
    cite: boolean;
}

export interface Gathered {
    kind: "digest" | "catchup";
    // Grouped by conversation, oldest first. Citation numbers count through conversations.flat().
    conversations: FoundMessage[][];
    messages: FoundMessage[];
    // How the messages get described to the model
    source: string;
    terms: TermResult[];
    // Worth telling you about, like a search that ran out of pages before it ran out of results
    notes: string[];
}

type Progress = (step: string) => void;

// Recent searches, so a second digest on the same query within 10 minutes doesn't search all over again
const searchCache = new Map<string, { at: number; gathered: Gathered; }>();

export function plural(n: number, one: string, many = one + "s") {
    if (n === 1) return `${n} ${one}`;
    return `${n} ${many}`;
}

// "46 matches + 210 around them" for a digest, "100 messages" for a catch-up
export function describeCount(messages: FoundMessage[]) {
    const matches = messages.filter(msg => msg.match).length;
    const around = messages.length - matches;

    if (matches && around) return `${plural(matches, "match", "matches")} + ${around} around them`;
    if (matches) return plural(matches, "match", "matches");
    return plural(messages.length, "message");
}

export function dateRange(messages: FoundMessage[]) {
    if (!messages.length) return "";

    const sorted = [...messages].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    const first = messageDate(sorted[0]);
    const last = messageDate(sorted[sorted.length - 1]);

    if (first === last) return first;
    return `${first} to ${last}`;
}

// Returns a message to show instead of running, or "" when the params are fine
export function checkDigest(params: DigestParams) {
    const terms = splitTerms(params.query);
    if (!terms.length) return "Type something to search for.";
    if (terms.length > MAX_TERMS) return `That's ${terms.length} searches. Keep it to ${MAX_TERMS} alternatives at a time, since each one is its own set of requests to Discord.`;
    if (params.days && params.days < 0) return "Days has to be a positive number.";
    return "";
}

export async function gatherDigest(params: DigestParams, config: JobConfig, onProgress: Progress, signal?: StopSignal): Promise<Gathered> {
    const terms = splitTerms(params.query);
    const { maxPages, contextSpots } = config;

    let perSide = 0;
    if (params.context) perSide = config.contextMessages;

    const filters: SearchFilters = { channel_id: params.channelId, author_id: params.authorId };
    if (params.days) filters.min_id = SnowflakeUtils.fromTimestamp(Date.now() - params.days * DAY_MS);

    // The same search described twice: briefly for the progress list, in full for the model
    const quoted = terms.map(term => `"${term}"`).join(" or ");
    let where = "";
    let source = `Discord messages matching the search ${quoted}`;
    if (params.channelId) {
        const name = ChannelStore.getChannel(params.channelId)?.name ?? "one channel";
        where += ` in #${name}`;
        source += ` in #${name}`;
    }
    if (params.authorId) {
        const name = UserStore.getUser(params.authorId)?.username ?? "one person";
        where += ` from ${name}`;
        source += ` sent by ${name}`;
    }
    if (params.days) {
        where += `, last ${plural(params.days, "day")}`;
        source += ` from the last ${plural(params.days, "day")}`;
    }

    const cacheKey = JSON.stringify([params.guildId, terms.map(term => term.toLowerCase()), params.channelId ?? "", params.authorId ?? "", params.days ?? 0, maxPages, perSide, contextSpots]);
    const cached = cachedSearch(cacheKey);
    if (cached) {
        const minutes = Math.max(1, Math.round((Date.now() - cached.at) / 60000));
        onProgress(`Reusing the search from ${minutes} min ago`);
        return cached.gathered;
    }

    onProgress(`Searching for ${quoted}${where}`);
    const found = await searchTerms(params.guildId, terms, filters, maxPages, signal);

    if (!found.messages.length)
        throw new FetchError(`Found nothing for ${quoted}${where}. Discord search only matches messages with every word in them, so try fewer words, or a few alternatives separated by commas.`);

    let matchLine = `Found ${plural(found.messages.length, "match", "matches")}`;
    if (terms.length > 1) matchLine += ` (${found.terms.map(t => `${t.term}: ${t.found}`).join(", ")})`;
    onProgress(matchLine);

    const notes: string[] = [];
    for (const t of found.terms) {
        if (!t.complete) notes.push(`Only read the newest ${maxPages * 25} of ${t.totalResults} results for "${t.term}". Raise Max search pages in settings for more.`);
    }

    let { messages } = found;
    if (perSide > 0) {
        onProgress("Reading the conversations around them");
        const context = await addContext(found.messages, { perSide, maxSpots: contextSpots, signal });
        messages = context.messages;
        onProgress(`Added ${plural(messages.length - found.messages.length, "message")} from around them`);
        if (context.cutShort) notes.push("Discord started rate limiting, so only the newest matches got their surrounding messages.");
    }

    if (messages.some(msg => !msg.match)) source += ", plus the messages around each match";

    const conversations = groupConversations(messages);
    const gathered: Gathered = { kind: "digest", conversations, messages: conversations.flat(), source, terms: found.terms, notes };
    searchCache.set(cacheKey, { at: Date.now(), gathered });
    return gathered;
}

export async function gatherCatchup(params: CatchupParams, onProgress: Progress, signal?: StopSignal): Promise<Gathered> {
    let where = "this DM";
    let source = "the latest messages in a Discord DM conversation";
    if (params.channelName) {
        where = `#${params.channelName}`;
        source = `the latest messages in the Discord channel #${params.channelName}`;
    }

    onProgress(`Reading the last ${params.count} messages in ${where}`);
    const recent = await fetchRecent(params.channelId, params.count, signal);
    if (!recent.length) throw new FetchError("There's nothing with text in it to summarize here.");

    onProgress(`Got ${plural(recent.length, "message")}`);

    const conversations = groupConversations(recent);
    return { kind: "catchup", conversations, messages: conversations.flat(), source, terms: [], notes: [] };
}

// Runs once for the first answer and again for every follow-up, on the same gathered messages
export function summarizeGathered(gathered: Gathered, question: string, config: JobConfig, onProgress: Progress, signal?: StopSignal): Promise<Summary> {
    let task = digestTask(question);
    if (gathered.kind === "catchup") {
        const me = UserStore.getCurrentUser()?.username ?? "me";
        task = catchupTask(question, me);
    }

    onProgress(`Summarizing ${describeCount(gathered.messages)}`);

    return summarize(gathered.conversations, {
        source: gathered.source,
        task,
        cite: config.cite,
        batchSize: config.batchSize,
        apiKey: config.apiKey,
        models: config.models,
        onProgress,
        signal
    });
}

function cachedSearch(key: string) {
    const now = Date.now();
    for (const [k, entry] of searchCache) {
        if (now - entry.at > CACHE_TTL_MS) searchCache.delete(k);
    }
    return searchCache.get(key);
}
