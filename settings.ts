/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { definePluginSettings } from "@api/Settings";
import { OptionType } from "@utils/types";

// Picked in December 2026 by timing each free model on a 430 message digest (2 to 20 seconds each).
// openrouter/free isn't on the list because it picks at random, sometimes a 1.7B model too small for this.
export const DEFAULT_MODELS = "nvidia/nemotron-3.5-super-vl:free, baidu/ernie-5.5-flash-preview:free, nvidia/nemotron-3.5-lightning:free";
export const DEFAULT_DEEP_MODELS = "nvidia/nemotron-3-ultra-550b-a55b:free, nvidia/nemotron-3.5-super-vl:free";
const DEFAULT_BATCH_SIZE = 1000;

// Old defaults that stopped working well. Settings still holding one of them get the new default instead.
const RETIRED_MODELS = ["google/gemma-4-31b-it:free, openrouter/free"];
const RETIRED_DEEP_MODELS = ["nvidia/nemotron-3-ultra-550b-a55b:free, openrouter/free"];
const RETIRED_BATCH_SIZES = [400];

export interface PanelRect {
    x: number;
    y: number;
    width: number;
    height: number;
}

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
        description: "OpenRouter model IDs, comma separated. If one is busy or down, the next gets tried. Keep them all :free, since falling back to a paid model costs money.",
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
    contextMessages: {
        type: OptionType.NUMBER,
        displayName: "Surrounding messages",
        description: "/digest also reads this many messages before and after each match, so it catches replies like \"yeah it's on the 5th\" that don't repeat your search words. 0 turns it off.",
        default: 10,
        isValid(value: number) {
            if (Number.isInteger(value) && value >= 0 && value <= 50) return true;
            return "Pick a whole number from 0 to 50";
        }
    },
    contextSpots: {
        type: OptionType.NUMBER,
        displayName: "Spots to read around",
        description: "The most matches /digest reads around, newest first. Matches close together share one spot. Each spot is one request to Discord, about a second apart.",
        default: 15,
        isValid(value: number) {
            if (Number.isInteger(value) && value >= 1 && value <= 50) return true;
            return "Pick a whole number from 1 to 50";
        }
    },
    batchSize: {
        type: OptionType.NUMBER,
        displayName: "Messages per AI call",
        description: "Past this many messages, it summarizes in batches and then merges them, which uses up more of your free requests. Lower it if summaries come back cut off or confused.",
        default: DEFAULT_BATCH_SIZE,
        isValid(value: number) {
            if (Number.isInteger(value) && value >= 50 && value <= 2000) return true;
            return "Pick a whole number from 50 to 2000";
        }
    },
    // Where you left the panel. Not shown in the settings page; it's saved when you drag or resize.
    panelRect: {
        type: OptionType.CUSTOM,
        default: null as PanelRect | null
    },
    skipFiller: {
        type: OptionType.BOOLEAN,
        displayName: "Skip filler",
        description: "Leave out messages that add nothing before they go to the AI: emoji-only, \"lol\", one-letter replies, the same long message posted twice, and bots chiming in around search matches. Search matches themselves are always kept.",
        default: true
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

// Runs on startup. Only touches settings still on an old default, never ones you changed yourself.
export function migrateSettings() {
    const { store } = settings;
    if (RETIRED_MODELS.includes(store.models)) store.models = DEFAULT_MODELS;
    if (RETIRED_DEEP_MODELS.includes(store.deepModels)) store.deepModels = DEFAULT_DEEP_MODELS;
    if (RETIRED_BATCH_SIZES.includes(store.batchSize)) store.batchSize = DEFAULT_BATCH_SIZE;
}
