/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { PluginNative } from "@utils/types";

import { FoundMessage, messageDate } from "./messages";

const Native = VencordNative.pluginHelpers.DiscordDigest as PluginNative<typeof import("./native")>;

// Past this many messages, summarize in batches and then merge the batch notes
const CHUNK_THRESHOLD = 200;
const CHUNK_SIZE = 150;

// Nobody needs a 4000 character Nitro essay verbatim to get the gist
const MAX_MESSAGE_CHARS = 1500;

const DISCORD_LIMIT = 1900;

const SYSTEM_PROMPT = "You read messages pulled from Discord and tell the user what people said. "
    + "Only use what's in the messages and never make up details. "
    + "Write for Discord: short bullets, bold used sparingly, no tables, no headings bigger than ###.";

const CITE_INSTRUCTIONS = "After each bullet, cite the messages it's based on by their number, like [#4] or [#4][#9]. "
    + "Only cite numbers that appear in the messages, and keep it to the two or three most useful ones per bullet.";

export class SummaryError extends Error { }

export interface SummaryRequest {
    // How to describe the messages to the model, e.g. 'Discord messages matching the search "foo"'
    source: string;
    // What to do with them, from digestTask or catchupTask
    task: string;
    apiKey: string;
    models: string[];
    cite: boolean;
    onProgress(text: string): void;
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
            + "- Keep it to short bullets.";
    }

    return "Summarize what people said. Cover whichever of these the messages actually support, and skip the rest:\n"
        + "- Key dates and timelines (deadlines, event dates, when people heard back)\n"
        + "- Process steps, in order\n"
        + "- What people reported: interview questions, results, offers or rejections, invites\n"
        + "- Conflicting info, and which side is more recent\n"
        + "Weight recent messages more heavily since older info may be stale, and put dates on anything time sensitive. Keep it to short bullets.";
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

function formatLine(msg: FoundMessage, index: number, cite: boolean) {
    let text = msg.content.replace(/\s*\n\s*/g, " / ");
    if (text.length > MAX_MESSAGE_CHARS) text = text.slice(0, MAX_MESSAGE_CHARS) + "…";

    const line = `[${messageDate(msg)}] ${msg.author}: ${text}`;
    if (cite) return `[#${index + 1}] ${line}`;
    return line;
}

function lineFormat(cite: boolean) {
    if (cite) return "one per line as [#number] [YYYY-MM-DD] username: text";
    return "one per line as [YYYY-MM-DD] username: text";
}

export async function summarize(messages: FoundMessage[], req: SummaryRequest): Promise<Summary> {
    // Numbered across the whole set (not per batch) so citations still point at the right message after merging
    const lines = messages.map((msg, i) => formatLine(msg, i, req.cite));

    let { task } = req;
    if (req.cite) task += "\n" + CITE_INSTRUCTIONS;

    if (lines.length <= CHUNK_THRESHOLD) {
        const prompt = `${req.source}, oldest first, ${lineFormat(req.cite)}.\n\n`
            + `<messages>\n${lines.join("\n")}\n</messages>\n\n${task}`;
        return ask(req, prompt);
    }

    const chunks: string[][] = [];
    for (let i = 0; i < lines.length; i += CHUNK_SIZE) {
        chunks.push(lines.slice(i, i + CHUNK_SIZE));
    }

    req.onProgress(`That's a lot, so summarizing in ${chunks.length} batches and then merging them (${chunks.length + 1} model calls)...`);

    let noteRules = "Keep every date, process step, reported result, and anything that contradicts something else. Bullets only.";
    if (req.cite) noteRules += " Put the [#number] of the source messages after each note.";

    const notes: string[] = [];
    for (let i = 0; i < chunks.length; i++) {
        const prompt = `This is batch ${i + 1} of ${chunks.length} of ${req.source}. `
            + `Batches go from oldest to newest, and messages are oldest first, ${lineFormat(req.cite)}.\n\n`
            + `<messages>\n${chunks[i].join("\n")}\n</messages>\n\n`
            + `Take notes on this batch that will help with the task below once all batches are merged. ${noteRules}\n\n`
            + `The task: ${req.task}`;

        const part = await ask(req, prompt);
        notes.push(`### Batch ${i + 1}\n${part.text}`);
    }

    const prompt = `These are notes from ${chunks.length} batches of ${req.source}. Batch 1 is the oldest.\n\n`
        + `<notes>\n${notes.join("\n\n")}\n</notes>\n\n${task}`;
    return ask(req, prompt);
}

async function ask(req: SummaryRequest, prompt: string): Promise<Summary> {
    const res = await Native.complete(req.apiKey, req.models, SYSTEM_PROMPT, prompt);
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

// Discord caps messages at 2000 characters, so break on line boundaries where possible
export function splitMessage(text: string) {
    const parts: string[] = [];
    let current = "";

    for (const line of text.split("\n")) {
        if (current && current.length + line.length + 1 > DISCORD_LIMIT) {
            parts.push(current.trimEnd());
            current = "";
        }

        let rest = line;
        while (rest.length > DISCORD_LIMIT) {
            parts.push(rest.slice(0, DISCORD_LIMIT));
            rest = rest.slice(DISCORD_LIMIT);
        }

        current += rest + "\n";
    }

    if (current.trim()) parts.push(current.trimEnd());
    return parts;
}
