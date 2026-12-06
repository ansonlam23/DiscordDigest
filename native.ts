/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// This file runs in Discord's main process, so the request isn't subject to Discord's CSP.

import { IpcMainInvokeEvent } from "electron";

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
// Free models answer a full digest in seconds when they're healthy, so a model this slow is stuck in a queue
const TIMEOUT_MS = 2 * 60 * 1000;

export interface CompletionResult {
    ok: boolean;
    // The reply when ok is true, otherwise an error that's fine to show the user as-is
    text: string;
    model?: string;
}

interface Attempt extends CompletionResult {
    // Errors that switching models won't fix, like a bad key or the daily free cap
    fatal?: boolean;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// Tries each model in order until one answers. Free models get busy a lot, so the fallback matters.
export async function complete(_: IpcMainInvokeEvent, apiKey: string, models: string[], system: string, prompt: string): Promise<CompletionResult> {
    if (!models.length) return { ok: false, text: "There are no models set in the plugin settings." };

    const failures: string[] = [];
    for (let i = 0; i < models.length; i++) {
        const isLast = i === models.length - 1;
        const attempt = await tryModel(apiKey, models[i], system, prompt, isLast);

        if (attempt.ok) return { ok: true, text: attempt.text, model: attempt.model };
        if (attempt.fatal) return { ok: false, text: attempt.text };
        failures.push(attempt.text);
    }

    if (failures.length === 1) return { ok: false, text: failures[0] };

    // Say what went wrong with each one, since "busy" and "needs a privacy setting" have different fixes
    return {
        ok: false,
        text: "None of the models answered:\n" + failures.map(f => `- ${f}`).join("\n")
            + "\nTry again in a minute, or change the Models setting. Free ones that are up right now: https://openrouter.ai/models?pricing=free"
    };
}

async function tryModel(apiKey: string, model: string, system: string, prompt: string, isLast: boolean): Promise<Attempt> {
    const body = {
        model,
        messages: [
            { role: "system", content: system },
            { role: "user", content: prompt }
        ],
        temperature: 0.3,
        // Most free models "think" before answering by default. That's slow, and on a big prompt the thinking can eat
        // the whole token budget and leave the answer empty. Summaries don't need it.
        reasoning: { enabled: false }
    };

    try {
        let res = await post(apiKey, body);

        // With nothing left to fall back to, a rate limit is worth one more try after waiting
        if (res.status === 429 && isLast) {
            await sleep(retryDelay(res));
            res = await post(apiKey, body);
        }

        const data = await res.json().catch(() => null);
        if (!res.ok) return describeError(res.status, data, model);

        // Provider errors sometimes come back as a 200 with an error object inside
        if (data?.error) return describeError(Number(data.error.code) || 500, data, model);

        const choice = data?.choices?.[0];
        const text = choice?.message?.content?.trim();
        if (!text) {
            if (choice?.finish_reason === "length") return { ok: false, text: `${model} ran out of room before it finished answering.` };
            return { ok: false, text: `${model} sent back an empty reply.` };
        }

        return { ok: true, text, model: data.model ?? model };
    } catch (err) {
        if (err instanceof Error && err.name === "TimeoutError")
            return { ok: false, text: `${model} didn't answer within 2 minutes, so it's probably stuck in a queue.` };

        return { ok: false, fatal: true, text: `Couldn't reach OpenRouter: ${String(err)}` };
    }
}

// How many free-model requests the key has left today, or null if OpenRouter doesn't say
export async function freeRequestsLeft(_: IpcMainInvokeEvent, apiKey: string): Promise<number | null> {
    try {
        const res = await fetch("https://openrouter.ai/api/v1/key", {
            headers: { "Authorization": `Bearer ${apiKey}` },
            signal: AbortSignal.timeout(10_000)
        });
        if (!res.ok) return null;

        const data = await res.json();
        const remaining = data?.data?.free_model_daily_requests?.remaining;
        if (typeof remaining === "number") return remaining;
        return null;
    } catch {
        return null;
    }
}

function post(apiKey: string, body: object) {
    return fetch(OPENROUTER_URL, {
        method: "POST",
        headers: {
            "Authorization": `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            // Optional attribution headers OpenRouter asks apps to send
            "HTTP-Referer": "https://github.com/ansonlam23/DiscordDigest",
            "X-Title": "DiscordDigest"
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS)
    });
}

function retryDelay(res: Response) {
    const seconds = Number(res.headers.get("retry-after"));
    if (seconds > 0) return Math.min(seconds, 20) * 1000;
    return 5000;
}

function describeError(status: number, data: any, model: string): Attempt {
    const detail: string = data?.error?.message ?? "";

    if (status === 401)
        return { ok: false, fatal: true, text: "OpenRouter rejected the API key. Double-check it in the plugin settings." };

    if (status === 402)
        return { ok: false, text: `${model} needs credits. Free models end in :free.` };

    if (status === 429) {
        // The model's provider being swamped is a different problem from you hitting your own limits, and the next model fixes it
        const raw = `${data?.error?.metadata?.raw ?? ""} ${data?.error?.metadata?.limit_source ?? ""}`;
        if (/upstream/i.test(raw)) return { ok: false, text: `${model} is overloaded at its provider right now.` };

        let text = "OpenRouter is rate limiting you. Free models allow 20 requests a minute and 50 a day (1000 a day once you've bought $10 of credits).";
        if (detail) text += `\n> ${detail}`;
        // The daily cap covers every free model, so falling back won't help
        return { ok: false, fatal: /per.day/i.test(detail), text };
    }

    if (/data policy|privacy|training/i.test(detail))
        return { ok: false, text: `${model}: ${detail}. Free models usually need the free-endpoint options turned on at https://openrouter.ai/settings/privacy` };

    if (detail) return { ok: false, text: `OpenRouter error ${status} from ${model}: ${detail}` };
    return { ok: false, text: `OpenRouter error ${status} from ${model}` };
}
