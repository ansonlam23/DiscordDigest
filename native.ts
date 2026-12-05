/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// This file runs in Discord's main process, so the request isn't subject to Discord's CSP.

import { IpcMainInvokeEvent } from "electron";

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const TIMEOUT_MS = 4 * 60 * 1000;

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
    let failure = "There are no models set in the plugin settings.";

    for (let i = 0; i < models.length; i++) {
        const isLast = i === models.length - 1;
        const attempt = await tryModel(apiKey, models[i], system, prompt, isLast);

        if (attempt.ok) return { ok: true, text: attempt.text, model: attempt.model };
        if (attempt.fatal) return { ok: false, text: attempt.text };
        failure = attempt.text;
    }

    if (models.length > 1) failure += `\n-# Tried ${models.join(", ")}`;
    return { ok: false, text: failure };
}

async function tryModel(apiKey: string, model: string, system: string, prompt: string, isLast: boolean): Promise<Attempt> {
    const body = {
        model,
        messages: [
            { role: "system", content: system },
            { role: "user", content: prompt }
        ],
        temperature: 0.3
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

        const text = data?.choices?.[0]?.message?.content?.trim();
        if (!text) return { ok: false, text: `${model} sent back an empty reply. Try again, or put a different model first in the plugin settings.` };

        return { ok: true, text, model: data.model ?? model };
    } catch (err) {
        if (err instanceof Error && err.name === "TimeoutError")
            return { ok: false, fatal: true, text: `${model} took over 4 minutes to answer. Free models slow down when they're busy, so try again in a bit or switch models.` };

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
        return { ok: false, text: `OpenRouter wants credits for ${model}. Free models end in :free (or use openrouter/free).` };

    if (status === 429) {
        let text = "OpenRouter is rate limiting you. Free models allow 20 requests a minute and 50 a day (1000 a day once you've bought $10 of credits).";
        if (detail) text += `\n> ${detail}`;
        // The daily cap covers every free model, so falling back won't help
        return { ok: false, fatal: /per.day/i.test(detail), text };
    }

    if (/data policy|privacy|training/i.test(detail))
        return { ok: false, text: `OpenRouter: ${detail}\nFree models usually need the free-endpoint options turned on at https://openrouter.ai/settings/privacy` };

    if (detail) return { ok: false, text: `OpenRouter error ${status} from ${model}: ${detail}` };
    return { ok: false, text: `OpenRouter error ${status} from ${model}` };
}
