/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Discord search is exact-word, so a search for one spelling misses every other way people write it. The model
// knows most abbreviations and nicknames, so it gets asked once per search and the answer is remembered for next time.

import * as DataStore from "@api/DataStore";

import { askModel } from "./summarize";

const KEY = "DiscordDigest_variants";
const MAX_VARIANTS = 6;
// Plenty, and the whole thing stays a few KB
const MAX_REMEMBERED = 300;

const SYSTEM_PROMPT = "You help people search Discord. Reply with only what's asked for, no explanations.";

let remembered: Record<string, string[]> | null = null;

function keyFor(terms: string[]) {
    return terms.map(term => term.toLowerCase()).sort().join(", ");
}

export async function loadVariants() {
    remembered ??= (await DataStore.get<Record<string, string[]>>(KEY)) ?? {};
    return remembered;
}

// For the search form, which can't wait. Undefined until loaded, or when nobody has searched this before.
export function knownVariants(terms: string[]) {
    return remembered?.[keyFor(terms)];
}

export async function rememberVariants(terms: string[], variants: string[]) {
    const all = await loadVariants();
    const key = keyFor(terms);

    // Deleting first moves it to the end, so the oldest ones are first in line to go
    delete all[key];
    all[key] = variants;

    const keys = Object.keys(all);
    for (const old of keys.slice(0, Math.max(0, keys.length - MAX_REMEMBERED))) delete all[old];

    await DataStore.set(KEY, all);
}

export async function forgetVariant(terms: string[], variant: string) {
    const list = knownVariants(terms);
    if (!list) return;
    await rememberVariants(terms, list.filter(v => v !== variant));
}

function variantPrompt(terms: string[]) {
    return `Someone is searching a Discord server for messages about: ${terms.map(term => `"${term}"`).join(" or ")}\n\n`
        + "Discord's search only finds messages that contain every word of a search, so list other ways people in a group chat "
        + "would write the same thing: abbreviations, acronyms, nicknames, the full name, and spelling, spacing or punctuation variants.\n\n"
        + "Rules:\n"
        + "- Same specific meaning only, nothing broader. For \"career fair\", \"cfair\" and \"career expo\" are right, but \"fair\" or \"career\" alone are too broad.\n"
        + "- Nothing that's an ordinary word on its own, since it would match unrelated messages.\n"
        + `- At most ${MAX_VARIANTS}, each one to four words, lowercase.\n`
        + "- Reply with only a comma separated list. If there's nothing worth adding, reply: none";
}

// Models don't always stick to a bare list, so this takes "Variants: a, b", bullets, or one per line
export function parseVariants(text: string, terms: string[]) {
    const taken = new Set(terms.map(term => term.toLowerCase()));
    const variants: string[] = [];

    for (const line of text.split("\n")) {
        let list = line;
        const colon = line.indexOf(":");
        if (colon >= 0) list = line.slice(colon + 1);

        for (const part of list.split(",")) {
            const variant = part
                .toLowerCase()
                .replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "")
                .replace(/^["'`\s]+|["'`\s]+$/g, "")
                .replace(/(\w{2,})\.$/, "$1");

            if (variant.length < 2 || variant.length > 40) continue;
            if (variant.split(/\s+/).length > 4) continue;
            if (variant === "none" || !/[a-z0-9]/.test(variant) || taken.has(variant)) continue;

            taken.add(variant);
            variants.push(variant);
            if (variants.length === MAX_VARIANTS) return variants;
        }
    }

    return variants;
}

// The remembered variants, or the model's answer the first time. Null when the model couldn't be reached, so the
// search goes ahead with just what you typed and asks again next time.
export async function variantsFor(terms: string[], apiKey: string, models: string[], onAsk: () => void): Promise<string[] | null> {
    await loadVariants();
    const known = knownVariants(terms);
    if (known) return known;

    onAsk();
    const res = await askModel(apiKey, models, SYSTEM_PROMPT, variantPrompt(terms));
    if (!res.ok) return null;

    const variants = parseVariants(res.text, terms);
    await rememberVariants(terms, variants);
    return variants;
}
