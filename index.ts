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

import { fetchRecent } from "./history";
import { FoundMessage, messageDate } from "./messages";
import { FetchError, SearchFilters, searchGuild, SearchResult } from "./search";
import { modelList, settings } from "./settings";
import { catchupTask, digestTask, freeRequestsLeft, linkCitations, splitMessage, summarize, SummaryError } from "./summarize";

const logger = new Logger("DiscordDigest");

const DAY_MS = 24 * 60 * 60 * 1000;
const CACHE_TTL_MS = 10 * 60 * 1000;

// One run at a time, so a double-run can't hammer Discord or burn through the free model quota
let running = false;

// Recent searches, so asking a follow-up question about the same query doesn't search all over again
const searchCache = new Map<string, { at: number; result: SearchResult; }>();

function reply(channelId: string, content: string) {
    sendBotMessage(channelId, { content, author: { username: "DiscordDigest" } });
}

// Channel and user options can come through as a bare id or as mention syntax, so just grab the id
function idFrom(value: string) {
    return value.match(/\d{17,20}/)?.[0] ?? "";
}

function plural(n: number, word: string) {
    if (n === 1) return `${n} ${word}`;
    return `${n} ${word}s`;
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

    const summary = await summarize(messages, {
        source,
        task,
        cite,
        apiKey: settings.store.apiKey,
        models: modelList(deep),
        onProgress: text => reply(channelId, text)
    });

    let { text } = summary;
    if (cite) text = linkCitations(text, messages, linkGuildId);

    const first = messageDate(messages[0]);
    const last = messageDate(messages[messages.length - 1]);
    let footer = `-# ${plural(messages.length, "message")} from ${first} to ${last}`;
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

    const query = findOption(args, "query", "").trim();
    const question = findOption(args, "question", "").trim();
    const inChannel = idFrom(findOption(args, "channel", ""));
    const fromUser = idFrom(findOption(args, "from", ""));
    const days = Math.floor(Number(findOption(args, "days", 0)));
    const deep = Boolean(findOption(args, "deep", false));

    if (!query) {
        reply(channelId, "Give /digest something to search for.");
        return;
    }

    if (days < 0) {
        reply(channelId, "days has to be a positive number.");
        return;
    }

    await withLock(channelId, async () => {
        const filters: SearchFilters = { content: query, channel_id: inChannel, author_id: fromUser };
        if (days) filters.min_id = SnowflakeUtils.fromTimestamp(Date.now() - days * DAY_MS);

        // What we searched for, once in Discord markup for you and once in plain text for the model
        let shown = `**${query}**`;
        let source = `Discord messages matching the search "${query}"`;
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

        const cacheKey = JSON.stringify([guildId, query.toLowerCase(), inChannel, fromUser, days, settings.store.maxPages]);
        const cached = cachedSearch(cacheKey);

        let result: SearchResult;
        if (cached) {
            result = cached.result;
        } else {
            reply(channelId, `Searching for ${shown}...`);
            result = await searchGuild(guildId, filters, settings.store.maxPages);
            searchCache.set(cacheKey, { at: Date.now(), result });
        }
        const { messages, totalResults } = result;

        if (!messages.length) {
            reply(channelId, `Found nothing for ${shown}. Discord search matches whole words, so try fewer or different ones.`);
            return;
        }

        let status = `Got ${plural(messages.length, "message")}, summarizing...`;
        if (totalResults > messages.length) {
            status = `Got the newest ${messages.length} of ${totalResults} matches (raise Max search pages in settings for more), summarizing...`;
        }
        if (cached) {
            const minutes = Math.max(1, Math.round((Date.now() - cached.at) / 60000));
            status = `Reusing the search from ${minutes} min ago (${plural(messages.length, "message")}), summarizing...`;
        }
        reply(channelId, status);

        let title = `Digest: ${query}`;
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

    commands: [
        {
            name: "digest",
            description: "Search this server and summarize what people said (only you see the reply)",
            inputType: ApplicationCommandInputType.BUILT_IN,
            options: [
                {
                    name: "query",
                    description: "What to search for, like you'd type in Discord's search bar",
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
