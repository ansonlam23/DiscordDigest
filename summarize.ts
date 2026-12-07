/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { PluginNative } from "@utils/types";

import { channelName, FoundMessage, messageDate } from "./messages";
import { checkStop, StopSignal } from "./stop";

const Native = VencordNative.pluginHelpers.DiscordDigest as PluginNative<typeof import("./native")>;

// Nobody needs a 4000 character Nitro essay verbatim to get the gist
export const MAX_MESSAGE_CHARS = 1500;
const REPLY_QUOTE_CHARS = 150;

const SYSTEM_PROMPT = "You read messages pulled from Discord and tell the user what people said. "
    + "Only use what's in the messages and never make up details. "
    + "Write for a narrow side panel: short bullets, bold used sparingly, no headings bigger than ###. "
    + "When the user asks to compare things, or asks for a chart or table, use a markdown table instead: one row per thing, "
    + "two to four short columns, and a plain verdict like \"slightly prefer X\" rather than a score.";

const CITE_INSTRUCTIONS = "After each bullet, or in the last column of each table row, cite the messages it's based on by their number, like [#4] or [#4][#9]. "
    + "Only cite numbers you were actually given, and keep it to the two or three most useful ones per bullet.";

export class SummaryError extends Error { }

export interface SummaryRequest {
    // How to describe the messages to the model, e.g. 'Discord messages matching the search "foo"'
    source: string;
    // What to do with them, from digestTask or catchupTask
    task: string;
    apiKey: string;
    models: string[];
    cite: boolean;
    // Past this many messages, summarize in batches and then merge the batch notes
    batchSize: number;
    // Where citation numbers start. A refresh only sends the new messages, numbered on from the old ones.
    firstNumber?: number;
    onProgress(text: string): void;
    signal?: StopSignal;
}

export interface Summary {
    text: string;
    model?: string;
}

export function digestTask(question: string) {
    if (question) {
        return `Answer this question: "${question}"\n`
            + "- Use only what's in the messages. If they don't answer it, say so plainly.\n"
            + "- Include dates, and when newer messages disagree with older ones, go with the newer ones but mention the conflict.\n"
            + "- Keep it to short bullets, or a table if the question asks for a comparison, chart or table.";
    }

    return "Summarize what people said. Cover whichever of these the messages actually support, and skip the rest:\n"
        + "- Key dates and timelines (deadlines, event dates, when people heard back)\n"
        + "- Process steps, in order\n"
        + "- What people reported: interview questions, results, offers or rejections, invites\n"
        + "- Conflicting info, and which side is more recent\n"
        + "Weight recent messages more heavily since older info may be stale, and put dates on anything time sensitive. Keep it to short bullets.";
}

// For a refresh: the model gets the last summary plus only the messages that are new since then
export function updateTask(previous: string, question: string) {
    let earlier = "summary";
    if (question) earlier = `answer to "${question}"`;

    return `Here's an earlier ${earlier}, written before these new messages were posted:\n<earlier>\n${previous}\n</earlier>\n\n`
        + "Update it with the new messages. Start with a short ### What's new section covering what they add or change, "
        + "then a ### Updated summary section with the full, current version. Keep earlier points that still hold, along with their "
        + "[#number] citations (those point at older messages that aren't shown here). When a new message contradicts an earlier point, "
        + "go with the newer one and say what changed. If the new messages add nothing on this topic, say so in one line and repeat the earlier version.";
}

export function catchupTask(question: string, me: string) {
    if (question) return digestTask(question);

    return `Catch me (${me}) up on this conversation. Cover whichever of these come up, most important first:\n`
        + "- The main topics and where each one landed\n"
        + "- Decisions, plans, and anything with a date or time attached\n"
        + "- Questions that are still unanswered\n"
        + `- Anything that mentions or is aimed at @${me}\n`
        + "- Useful links or resources people shared\n"
        + "Keep it to short bullets and skip small talk.";
}

interface LineFormat {
    cite: boolean;
    // Whether to flag search matches, which only helps when there are other messages around them
    marked: boolean;
    numbers: Map<string, number>;
}

function oneLine(text: string, max: number) {
    let line = text.replace(/\s*\n\s*/g, " / ");
    if (line.length > max) line = line.slice(0, max) + "…";
    return line;
}

// "(replying to #12)" when the parent is in the set, otherwise a short quote of it if Discord sent one
function replyNote(msg: FoundMessage, format: LineFormat) {
    const reply = msg.replyTo;
    if (!reply) return "";

    const n = format.numbers.get(reply.id);
    if (format.cite && n) return ` (replying to #${n})`;

    if (!reply.author) return "";
    const quoted = oneLine(reply.content ?? "", REPLY_QUOTE_CHARS);
    if (!quoted) return ` (replying to ${reply.author})`;
    return ` (replying to ${reply.author}: "${quoted}")`;
}

function formatLine(msg: FoundMessage, format: LineFormat) {
    let line = `[${messageDate(msg)}] ${msg.author}${replyNote(msg, format)}: ${oneLine(msg.content, MAX_MESSAGE_CHARS)}`;
    if (format.cite) line = `[#${format.numbers.get(msg.id)}] ${line}`;
    if (format.marked && msg.match) line = `* ${line}`;
    return line;
}

function renderConversations(conversations: FoundMessage[][], format: LineFormat) {
    return conversations.map(messages => {
        let header = "---";
        const name = channelName(messages[0].channelId);
        if (name) header = `--- #${name}`;
        return [header, ...messages.map(msg => formatLine(msg, format))].join("\n");
    }).join("\n");
}

function describeFormat(format: LineFormat) {
    let text = "They're grouped into conversations, oldest first, and each conversation starts with a --- line naming the channel. ";
    if (format.cite) text += "One message per line: [#number] [YYYY-MM-DD] username: text.";
    else text += "One message per line: [YYYY-MM-DD] username: text.";

    if (format.marked) {
        text += " Lines starting with * matched the search. The others are the messages around them, there so you can see replies and follow-ups. "
            + "Use them when they're about the topic and ignore them when they aren't.";
    }
    return text;
}

// Fills batches conversation by conversation so a thread doesn't get cut in half. Only a conversation too big for
// a batch of its own gets split.
function packBatches(conversations: FoundMessage[][], size: number) {
    const batches: FoundMessage[][][] = [];
    let current: FoundMessage[][] = [];
    let count = 0;

    const flush = () => {
        if (!count) return;
        batches.push(current);
        current = [];
        count = 0;
    };

    for (const conversation of conversations) {
        let rest = conversation;
        while (rest.length) {
            if (count + rest.length > size && rest.length <= size) flush();

            const piece = rest.slice(0, size - count);
            current.push(piece);
            count += piece.length;
            rest = rest.slice(piece.length);

            if (count >= size) flush();
        }
    }

    flush();
    return batches;
}

// Takes conversations from groupConversations. Citation numbers follow conversations.flat(), so pass that same order to linkCitations.
export async function summarize(conversations: FoundMessage[][], req: SummaryRequest): Promise<Summary> {
    const all = conversations.flat();

    // Numbered across the whole set (not per batch) so citations still point at the right message after merging
    const numbers = new Map<string, number>();
    const first = req.firstNumber ?? 1;
    all.forEach((msg, i) => numbers.set(msg.id, first + i));

    const format: LineFormat = {
        cite: req.cite,
        marked: all.some(msg => msg.match) && all.some(msg => !msg.match),
        numbers
    };

    let { task } = req;
    if (req.cite) task += "\n" + CITE_INSTRUCTIONS;

    if (all.length <= req.batchSize) {
        const prompt = `These are ${req.source}. ${describeFormat(format)}\n\n`
            + `<messages>\n${renderConversations(conversations, format)}\n</messages>\n\n${task}`;
        return ask(req, prompt);
    }

    const batches = packBatches(conversations, req.batchSize);
    req.onProgress(`That's a lot, so summarizing in ${batches.length} batches and then merging them (${batches.length + 1} model calls)...`);

    let noteRules = "Keep every date, process step, reported result, and anything that contradicts something else. Bullets only.";
    if (req.cite) noteRules += " Put the [#number] of the source messages after each note.";

    const notes: string[] = [];
    for (let i = 0; i < batches.length; i++) {
        checkStop(req.signal);
        const prompt = `This is batch ${i + 1} of ${batches.length} of ${req.source}. Batches go from oldest to newest. ${describeFormat(format)}\n\n`
            + `<messages>\n${renderConversations(batches[i], format)}\n</messages>\n\n`
            + `Take notes on this batch that will help with the task below once all batches are merged. ${noteRules}\n\n`
            + `The task: ${req.task}`;

        const part = await ask(req, prompt);
        notes.push(`### Batch ${i + 1}\n${part.text}`);
        req.onProgress(`Batch ${i + 1} of ${batches.length} done`);
    }

    checkStop(req.signal);

    const prompt = `These are notes from ${batches.length} batches of ${req.source}. Batch 1 is the oldest.\n\n`
        + `<notes>\n${notes.join("\n\n")}\n</notes>\n\n${task}`;
    return ask(req, prompt);
}

export function askModel(apiKey: string, models: string[], system: string, prompt: string) {
    return Native.complete(apiKey, models, system, prompt);
}

async function ask(req: SummaryRequest, prompt: string): Promise<Summary> {
    const res = await askModel(req.apiKey, req.models, SYSTEM_PROMPT, prompt);
    if (!res.ok) throw new SummaryError(res.text);
    return { text: res.text, model: res.model };
}

export function freeRequestsLeft(apiKey: string) {
    return Native.freeRequestsLeft(apiKey);
}

// Turns [#4] and [#4, #9] into links that jump to the message. Numbers the model made up are left as plain text.
export function linkCitations(text: string, messages: FoundMessage[], guildId: string) {
    return text.replace(/\[(#\d+(?:\s*,\s*#?\d+)*)\](?!\()/g, (_, inner: string) => {
        const links = inner.split(",").map(part => {
            const n = Number(part.replace(/[^\d]/g, ""));
            const msg = messages[n - 1];
            if (!msg) return "";
            return `[#${n}](https://discord.com/channels/${guildId}/${msg.channelId}/${msg.id})`;
        });
        return links.filter(Boolean).join(" ");
    });
}
