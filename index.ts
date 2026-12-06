/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { ApplicationCommandInputType, ApplicationCommandOptionType, findOption, sendBotMessage } from "@api/Commands";
import { Logger } from "@utils/Logger";
import definePlugin from "@utils/types";
import { CommandArgument, CommandContext } from "@vencord/discord-types";
import { ChannelStore, SnowflakeUtils, UserStore } from "@webpack/common";

import { addContext } from "./context";
import { fetchRecent } from "./history";
import { FoundMessage, groupConversations, messageDate } from "./messages";
import { FetchError, SearchFilters, searchTerms, splitTerms, TermResult } from "./search";
import { migrateSettings, modelList, settings } from "./settings";
import { catchupTask, digestTask, freeRequestsLeft, linkCitations, splitMessage, summarize, SummaryError } from "./summarize";

const logger = new Logger("DiscordDigest");

const DAY_MS = 24 * 60 * 60 * 1000;
const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_TERMS = 5;

// One run at a time, so a double-run can't hammer Discord or burn through the free model quota
let running = false;

interface Gathered {
    // Search matches, plus the messages around them when that's on
    messages: FoundMessage[];
    terms: TermResult[];
    // Discord rate limited the surrounding-messages step before it finished
    cutShort: boolean;
}

// Recent searches, so asking a follow-up question about the same query doesn't search all over again
const searchCache = new Map<string, { at: number; gathered: Gathered; }>();

function reply(channelId: string, content: string) {
    sendBotMessage(channelId, { content, author: { username: "DiscordDigest" } });
}

// Channel and user options can come through as a bare id or as mention syntax, so just grab the id
function idFrom(value: string) {
    return value.match(/\d{17,20}/)?.[0] ?? "";
}

function plural(n: number, one: string, many = one + "s") {
    if (n === 1) return `${n} ${one}`;
    return `${n} ${many}`;
}

// "46 matches + 210 messages around them" for /digest, "100 messages" for /catchup
function describeCount(messages: FoundMessage[]) {
    const matches = messages.filter(msg => msg.match).length;
    const around = messages.length - matches;

    if (matches && around) return `${plural(matches, "match", "matches")} + ${plural(around, "message")} around them`;
    if (matches) return plural(matches, "match", "matches");
    return plural(messages.length, "message");
}

function dateRange(messages: FoundMessage[]) {
    const sorted = [...messages].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    const first = messageDate(sorted[0]);
    const last = messageDate(sorted[sorted.length - 1]);

    if (first === last) return `on ${first}`;
    return `from ${first} to ${last}`;
}

// With several alternatives, say how many each one found so you can tell which are worth keeping
function describeMatches(found: number, terms: TermResult[]) {
    const text = `Found ${plural(found, "match", "matches")}`;
    if (terms.length === 1) return text + ".";
    return `${text} (${terms.map(t => `${t.term}: ${t.found}`).join(", ")}).`;
}

function searchNotes({ terms, cutShort }: Gathered, maxPages: number) {
    const notes: string[] = [];

    for (const t of terms) {
        if (!t.complete) notes.push(`-# Only read the newest ${maxPages * 25} of ${t.totalResults} results for "${t.term}". Raise Max search pages in settings for more.`);
    }
    if (cutShort) notes.push("-# Discord started rate limiting, so only the newest matches got their surrounding messages.");

    if (!notes.length) return "";
    return "\n" + notes.join("\n");
}

async function withLock(channelId: string, work: () => Promise<void>) {
    if (!settings.store.apiKey) {
        reply(channelId, "Add your OpenRouter API key first: Settings > Vencord > Plugins > DiscordDigest. You can make a free one at https://openrouter.ai/keys");
        return;
    }

    if (running) {
        reply(channelId, "Already working on one. Give it a sec to finish.");
        return;
    }

    running = true;
    try {
        await work();
    } catch (err) {
        if (err instanceof FetchError || err instanceof SummaryError) {
            reply(channelId, err.message);
        } else {
            logger.error("Run failed", err);
            reply(channelId, `Something broke: ${String(err)}`);
        }
    } finally {
        running = false;
    }
}

function cachedSearch(key: string) {
    const now = Date.now();
    for (const [k, entry] of searchCache) {
        if (now - entry.at > CACHE_TTL_MS) searchCache.delete(k);
    }
    return searchCache.get(key);
}

interface ReplyOptions {
    channelId: string;
    // Guild id for jump links, or "@me" in DMs
    linkGuildId: string;
    messages: FoundMessage[];
    source: string;
    task: string;
    deep: boolean;
    title: string;
}

async function summarizeAndReply({ channelId, linkGuildId, messages, source, task, deep, title }: ReplyOptions) {
    const cite = settings.store.citeSources;

    // Citation numbers follow this order, so the links have to use it too
    const conversations = groupConversations(messages);
    const ordered = conversations.flat();

    const summary = await summarize(conversations, {
        source,
        task,
        cite,
        batchSize: settings.store.batchSize,
        apiKey: settings.store.apiKey,
        models: modelList(deep),
        onProgress: text => reply(channelId, text)
    });

    let { text } = summary;
    if (cite) text = linkCitations(text, ordered, linkGuildId);

    let footer = `-# ${describeCount(messages)} ${dateRange(messages)}`;
    if (summary.model) footer += ` · ${summary.model}`;

    const left = await freeRequestsLeft(settings.store.apiKey);
    if (left !== null) footer += ` · ${plural(left, "free request")} left today`;

    for (const part of splitMessage(`**${title}**\n${text}\n${footer}`)) {
        reply(channelId, part);
    }
}

async function runDigest(args: CommandArgument[], ctx: CommandContext) {
    const channelId = ctx.channel.id;
    const guildId = ctx.guild?.id ?? ctx.channel.guild_id;

    if (!guildId) {
        reply(channelId, "Run /digest inside a server. Discord's search works one server at a time. In a DM, /catchup works instead.");
        return;
    }

    const terms = splitTerms(findOption(args, "query", ""));
    const question = findOption(args, "question", "").trim();
    const inChannel = idFrom(findOption(args, "channel", ""));
    const fromUser = idFrom(findOption(args, "from", ""));
    const days = Math.floor(Number(findOption(args, "days", 0)));
    const withContext = Boolean(findOption(args, "context", true));
    const deep = Boolean(findOption(args, "deep", false));

    if (!terms.length) {
        reply(channelId, "Give /digest something to search for.");
        return;
    }

    if (terms.length > MAX_TERMS) {
        reply(channelId, `That's ${terms.length} searches. Keep it to ${MAX_TERMS} alternatives at a time, since each one is its own set of requests to Discord.`);
        return;
    }

    if (days < 0) {
        reply(channelId, "days has to be a positive number.");
        return;
    }

    await withLock(channelId, async () => {
        const { maxPages, contextSpots } = settings.store;
        let perSide = 0;
        if (withContext) perSide = settings.store.contextMessages;

        const filters: SearchFilters = { channel_id: inChannel, author_id: fromUser };
        if (days) filters.min_id = SnowflakeUtils.fromTimestamp(Date.now() - days * DAY_MS);

        // What we searched for, once in Discord markup for you and once in plain text for the model
        let shown = terms.map(term => `**${term}**`).join(" or ");
        let source = `Discord messages matching the search ${terms.map(term => `"${term}"`).join(" or ")}`;
        if (inChannel) {
            shown += ` in <#${inChannel}>`;
            source += ` in #${ChannelStore.getChannel(inChannel)?.name ?? "a channel"}`;
        }
        if (fromUser) {
            shown += ` from <@${fromUser}>`;
            source += ` sent by ${UserStore.getUser(fromUser)?.username ?? "one person"}`;
        }
        if (days) {
            shown += ` from the last ${plural(days, "day")}`;
            source += ` from the last ${plural(days, "day")}`;
        }

        const cacheKey = JSON.stringify([guildId, terms.map(term => term.toLowerCase()), inChannel, fromUser, days, maxPages, perSide, contextSpots]);
        const cached = cachedSearch(cacheKey);

        let gathered: Gathered;
        let status: string;
        if (cached) {
            gathered = cached.gathered;
            const minutes = Math.max(1, Math.round((Date.now() - cached.at) / 60000));
            status = `Reusing the search from ${minutes} min ago (${describeCount(gathered.messages)}), summarizing...`;
        } else {
            reply(channelId, `Searching for ${shown}...`);
            const found = await searchTerms(guildId, terms, filters, maxPages);
            gathered = { messages: found.messages, terms: found.terms, cutShort: false };
            status = `${describeMatches(found.messages.length, found.terms)} Summarizing...`;

            if (found.messages.length && perSide > 0) {
                reply(channelId, `${describeMatches(found.messages.length, found.terms)} Reading the conversations around them...`);
                const context = await addContext(found.messages, { perSide, maxSpots: contextSpots });
                gathered = { messages: context.messages, terms: found.terms, cutShort: context.cutShort };
                status = `Summarizing ${describeCount(gathered.messages)}...`;
            }

            searchCache.set(cacheKey, { at: Date.now(), gathered });
        }

        const { messages } = gathered;
        if (!messages.length) {
            reply(channelId, `Found nothing for ${shown}. Discord search only matches messages with every word in them, so try fewer words, or a few alternatives separated by commas.`);
            return;
        }

        reply(channelId, status + searchNotes(gathered, maxPages));

        if (messages.some(msg => !msg.match)) source += ", plus the messages around each match";

        let title = `Digest: ${terms.join(", ")}`;
        if (question) title = question;

        await summarizeAndReply({ channelId, linkGuildId: guildId, messages, source, task: digestTask(question), deep, title });
    });
}

async function runCatchup(args: CommandArgument[], ctx: CommandContext) {
    const channelId = ctx.channel.id;
    const linkGuildId = ctx.guild?.id ?? ctx.channel.guild_id ?? "@me";

    const count = Math.min(500, Math.max(10, Math.floor(Number(findOption(args, "count", 100)) || 100)));
    const question = findOption(args, "question", "").trim();
    const deep = Boolean(findOption(args, "deep", false));

    await withLock(channelId, async () => {
        reply(channelId, `Reading the last ${count} messages here...`);

        const messages = await fetchRecent(channelId, count);
        if (!messages.length) {
            reply(channelId, "There's nothing with text in it to summarize here.");
            return;
        }

        reply(channelId, `Got ${plural(messages.length, "message")}, summarizing...`);

        let source = "the latest messages in a Discord DM conversation";
        if (ctx.channel.name) source = `the latest messages in the Discord channel #${ctx.channel.name}`;

        const me = UserStore.getCurrentUser()?.username ?? "me";

        let title = "Catch-up";
        if (question) title = question;

        await summarizeAndReply({ channelId, linkGuildId, messages, source, task: catchupTask(question, me), deep, title });
    });
}

const questionOption = {
    name: "question",
    description: "Ask something specific instead of getting a general summary",
    type: ApplicationCommandOptionType.STRING,
    required: false
};

const deepOption = {
    name: "deep",
    description: "Use your Deep models setting, for harder questions",
    type: ApplicationCommandOptionType.BOOLEAN,
    required: false
};

export default definePlugin({
    name: "DiscordDigest",
    description: "Search a server for a topic and get an AI summary of what people said (/digest), or catch up on a channel (/catchup). Uses free OpenRouter models.",
    tags: ["Commands", "Utility"],
    authors: [{ name: "ansonlam23", id: 0n }],
    settings,

    start() {
        migrateSettings();
    },

    commands: [
        {
            name: "digest",
            description: "Search this server and summarize what people said (only you see the reply)",
            inputType: ApplicationCommandInputType.BUILT_IN,
            options: [
                {
                    name: "query",
                    description: "What to search for. Separate alternatives with commas, like: career fair, job fair",
                    type: ApplicationCommandOptionType.STRING,
                    required: true
                },
                questionOption,
                {
                    name: "channel",
                    description: "Only search this channel",
                    type: ApplicationCommandOptionType.CHANNEL,
                    required: false
                },
                {
                    name: "from",
                    description: "Only messages from this person",
                    type: ApplicationCommandOptionType.USER,
                    required: false
                },
                {
                    name: "days",
                    description: "Only messages from the last this-many days",
                    type: ApplicationCommandOptionType.INTEGER,
                    required: false
                },
                {
                    name: "context",
                    description: "Also read the messages around each match (on by default)",
                    type: ApplicationCommandOptionType.BOOLEAN,
                    required: false
                },
                deepOption
            ],
            execute: runDigest
        },
        {
            name: "catchup",
            description: "Summarize the latest messages in this channel (only you see the reply)",
            inputType: ApplicationCommandInputType.BUILT_IN,
            options: [
                {
                    name: "count",
                    description: "How many recent messages to read (10 to 500, default 100)",
                    type: ApplicationCommandOptionType.INTEGER,
                    required: false
                },
                questionOption,
                deepOption
            ],
            execute: runCatchup
        }
    ]
});
