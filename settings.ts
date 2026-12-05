/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { definePluginSettings } from "@api/Settings";
import { OptionType } from "@utils/types";

export const DEFAULT_MODELS = "google/gemma-4-31b-it:free, openrouter/free";
export const DEFAULT_DEEP_MODELS = "nvidia/nemotron-3-ultra-550b-a55b:free, openrouter/free";

export const settings = definePluginSettings({
    apiKey: {
        type: OptionType.STRING,
        displayName: "OpenRouter API key",
        description: "Make a free one at openrouter.ai/keys. It's saved in your local Vencord settings.",
        placeholder: "sk-or-v1-...",
        default: ""
    },
    models: {
        type: OptionType.STRING,
        displayName: "Models",
        description: "OpenRouter model IDs, comma separated. If one is busy or down, the next gets tried. Keep them all :free (or openrouter/free), since falling back to a paid model costs money.",
        default: DEFAULT_MODELS
    },
    deepModels: {
        type: OptionType.STRING,
        displayName: "Deep models",
        description: "Used when you pass deep:True, for harder questions. Defaults to a big free model. Put a paid one like anthropic/claude-sonnet-5.5 here if you have credits.",
        default: DEFAULT_DEEP_MODELS
    },
    maxPages: {
        type: OptionType.NUMBER,
        displayName: "Max search pages",
        description: "How many pages of search results /digest pulls. Each page is 25 messages.",
        default: 8,
        isValid(value: number) {
            if (Number.isInteger(value) && value >= 1 && value <= 40) return true;
            return "Pick a whole number from 1 to 40";
        }
    },
    citeSources: {
        type: OptionType.BOOLEAN,
        displayName: "Link sources",
        description: "Have the model cite which messages each point came from, as clickable links that jump to the message",
        default: true
    }
});

function parseList(value: string, fallback: string) {
    const models = value.split(",").map(m => m.trim()).filter(Boolean);
    if (models.length) return models;
    return fallback.split(",").map(m => m.trim());
}

export function modelList(deep: boolean) {
    if (deep) return parseList(settings.store.deepModels, DEFAULT_DEEP_MODELS);
    return parseList(settings.store.models, DEFAULT_MODELS);
}
