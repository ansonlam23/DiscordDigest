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
import { checkStop, StopSignal } from "./stop";
import { catchupTask, digestTask, summarize, Summary, updateTask } from "./summarize";
import { trimMessages } from "./trim";
import { variantsFor } from "./variants";

const DAY_MS = 24 * 60 * 60 * 1000;
const CACHE_TTL_MS = 10 * 60 * 1000;
// Search results can lag a little behind new messages, so a refresh looks back a bit before the last check
const INDEX_LAG_MS = 10 * 60 * 1000;
export const MAX_TERMS = 5;
// Typed alternatives plus spelling variants. Each one is at least one more request to Discord.
export const MAX_SEARCHES = 8;

export interface DigestParams {
    guildId: string;
    // Comma separated alternatives, like "career fair, cfair"
    query: string;
    channelId?: string;
    authorId?: string;
    days?: number;
    context: boolean;
    // Also search other ways people write it (abbreviations, nicknames), looked up once per search
    variants: boolean;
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
    skipFiller: boolean;
}

export interface Gathered {
    kind: "digest" | "catchup";
    // Grouped by conversation. Citation numbers count through conversations.flat().
    conversations: FoundMessage[][];
    messages: FoundMessage[];
    // How the messages get described to the model
    source: string;
    // Every search that ran, typed or variant. A refresh runs the same ones again.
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

function quote(terms: string[]) {
    return terms.map(term => `"${term}"`).join(" or ");
}

// Returns a message to show instead of running, or "" when the params are fine
export function checkDigest(params: DigestParams) {
    const terms = splitTerms(params.query);
    if (!terms.length) return "Type something to search for.";
    if (terms.length > MAX_TERMS) return `That's ${terms.length} searches. Keep it to ${MAX_TERMS} alternatives at a time, since each one is its own set of requests to Discord.`;
    if (params.days && params.days < 0) return "Days has to be a positive number.";
    return "";
}

async function withVariants(typed: string[], config: JobConfig, onProgress: Progress, signal?: StopSignal) {
    const found = await variantsFor(typed, config.apiKey, config.models, () => onProgress("Looking up other ways people write it"));
    checkStop(signal);

    if (!found) {
        onProgress("Couldn't look up other spellings, so searching just what you typed");
        return typed;
    }

    const extra = found.slice(0, Math.max(0, MAX_SEARCHES - typed.length));
    if (extra.length) onProgress(`Also searching ${extra.map(variant => `"${variant}"`).join(", ")}`);
    return [...typed, ...extra];
}

function trim(messages: FoundMessage[], kind: Gathered["kind"], config: JobConfig, onProgress: Progress) {
    if (!config.skipFiller) return messages;

    const trimmed = trimMessages(messages, { dropBots: kind === "digest" });
    if (trimmed.skipped) onProgress(`Left out ${plural(trimmed.skipped, "filler message")} (emoji, "lol", bots, repeats)`);
    return trimmed.messages;
}

// " in #general from someone, last 30 days" for the progress list, and the longer version for the model
function describeFilters(params: DigestParams) {
    let where = "";
    let source = "";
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
    return { where, source };
}

export async function gatherDigest(params: DigestParams, config: JobConfig, onProgress: Progress, signal?: StopSignal): Promise<Gathered> {
    let terms = splitTerms(params.query);
    if (params.variants) terms = await withVariants(terms, config, onProgress, signal);

    const { maxPages, contextSpots } = config;
    let perSide = 0;
    if (params.context) perSide = config.contextMessages;

    const filters: SearchFilters = { channel_id: params.channelId, author_id: params.authorId };
    if (params.days) filters.min_id = SnowflakeUtils.fromTimestamp(Date.now() - params.days * DAY_MS);

    const quoted = quote(terms);
    const described = describeFilters(params);
    const { where } = described;
    let source = `Discord messages matching the search ${quoted}${described.source}`;

    const cacheKey = JSON.stringify([params.guildId, terms.map(term => term.toLowerCase()), params.channelId ?? "", params.authorId ?? "", params.days ?? 0, maxPages, perSide, contextSpots, config.skipFiller]);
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

    messages = trim(messages, "digest", config, onProgress);
    if (messages.some(msg => !msg.match)) source += ", plus the messages around each match";

    const conversations = groupConversations(messages);
    const gathered: Gathered = { kind: "digest", conversations, messages: conversations.flat(), source, terms: found.terms, notes };
    searchCache.set(cacheKey, { at: Date.now(), gathered });
    return gathered;
}

function catchupWhere(params: CatchupParams) {
    if (params.channelName) return `#${params.channelName}`;
    return "this DM";
}

export async function gatherCatchup(params: CatchupParams, config: JobConfig, onProgress: Progress, signal?: StopSignal): Promise<Gathered> {
    let source = "the latest messages in a Discord DM conversation";
    if (params.channelName) source = `the latest messages in the Discord channel #${params.channelName}`;

    onProgress(`Reading the last ${params.count} messages in ${catchupWhere(params)}`);
    const recent = await fetchRecent(params.channelId, params.count, signal);
    if (!recent.length) throw new FetchError("There's nothing with text in it to summarize here.");

    onProgress(`Got ${plural(recent.length, "message")}`);
    const messages = trim(recent, "catchup", config, onProgress);
    if (!messages.length) throw new FetchError("It's all emoji and filler, so there's nothing to summarize.");

    const conversations = groupConversations(messages);
    return { kind: "catchup", conversations, messages: conversations.flat(), source, terms: [], notes: [] };
}

// For a refresh: runs the same searches again, but only for messages newer than the last check.
// Returns just the new messages, or null when there aren't any.
export async function gatherNewDigest(params: DigestParams, old: Gathered, since: number, config: JobConfig, onProgress: Progress, signal?: StopSignal): Promise<Gathered | null> {
    const terms = old.terms.map(t => t.term);
    const filters: SearchFilters = {
        channel_id: params.channelId,
        author_id: params.authorId,
        min_id: SnowflakeUtils.fromTimestamp(since - INDEX_LAG_MS)
    };

    onProgress(`Searching for anything new since ${new Date(since).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`);
    const found = await searchTerms(params.guildId, terms, filters, config.maxPages, signal);

    const seen = new Set(old.messages.map(msg => msg.id));
    const matches = found.messages.filter(msg => !seen.has(msg.id));
    if (!matches.length) return null;
    onProgress(`Found ${plural(matches.length, "new match", "new matches")}`);

    const notes: string[] = [];
    let messages = matches;
    if (params.context && config.contextMessages > 0) {
        onProgress("Reading the conversations around them");
        const context = await addContext(matches, { perSide: config.contextMessages, maxSpots: config.contextSpots, signal });
        messages = context.messages.filter(msg => !seen.has(msg.id));
        if (context.cutShort) notes.push("Discord started rate limiting, so only the newest matches got their surrounding messages.");
    }

    messages = trim(messages, "digest", config, onProgress);
    const conversations = groupConversations(messages);
    return { ...old, conversations, messages: conversations.flat(), terms: found.terms, notes };
}

export async function gatherNewCatchup(params: CatchupParams, old: Gathered, config: JobConfig, onProgress: Progress, signal?: StopSignal): Promise<Gathered | null> {
    onProgress(`Checking ${catchupWhere(params)} for new messages`);
    const recent = await fetchRecent(params.channelId, params.count, signal);

    let newest = 0n;
    for (const msg of old.messages) {
        const id = BigInt(msg.id);
        if (id > newest) newest = id;
    }

    const fresh = recent.filter(msg => BigInt(msg.id) > newest);
    if (!fresh.length) return null;
    onProgress(`Got ${plural(fresh.length, "new message")}`);

    const notes: string[] = [];
    if (fresh.length === recent.length && recent.length >= params.count)
        notes.push(`There were more than ${params.count} new messages, so only the latest ${params.count} got read.`);

    const messages = trim(fresh, "catchup", config, onProgress);
    if (!messages.length) return null;

    const conversations = groupConversations(messages);
    return { ...old, conversations, messages: conversations.flat(), terms: [], notes };
}

// New messages go after the old ones, so every citation number in an earlier summary still points at the same message
export function mergeGathered(old: Gathered, fresh: Gathered): Gathered {
    const conversations = [...old.conversations, ...fresh.conversations];
    const notes = [...old.notes, ...fresh.notes.filter(note => !old.notes.includes(note))];
    return { ...old, conversations, messages: conversations.flat(), notes };
}

function taskFor(gathered: Gathered, question: string) {
    if (gathered.kind === "catchup") {
        const me = UserStore.getCurrentUser()?.username ?? "me";
        return catchupTask(question, me);
    }
    return digestTask(question);
}

// Runs once for the first answer and again for every follow-up, on the same gathered messages
export function summarizeGathered(gathered: Gathered, question: string, config: JobConfig, onProgress: Progress, signal?: StopSignal): Promise<Summary> {
    onProgress(`Summarizing ${describeCount(gathered.messages)}`);

    return summarize(gathered.conversations, {
        source: gathered.source,
        task: taskFor(gathered, question),
        cite: config.cite,
        batchSize: config.batchSize,
        apiKey: config.apiKey,
        models: config.models,
        onProgress,
        signal
    });
}

// A refresh only sends the earlier summary and the new messages, a much smaller prompt than starting over
export function summarizeUpdate(old: Gathered, fresh: Gathered, previous: string, question: string, config: JobConfig, onProgress: Progress, signal?: StopSignal): Promise<Summary> {
    onProgress(`Updating the summary with ${describeCount(fresh.messages)}`);

    return summarize(fresh.conversations, {
        source: `${old.source}. These are only the ones that are new since the last summary`,
        task: updateTask(previous, question),
        firstNumber: old.messages.length + 1,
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
