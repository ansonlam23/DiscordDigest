/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { ChatBarButton, ChatBarButtonFactory } from "@api/ChatButtons";
import { ApplicationCommandInputType, ApplicationCommandOptionType, findOption } from "@api/Commands";
import definePlugin from "@utils/types";
import { CommandArgument, CommandContext } from "@vencord/discord-types";

import { DigestIcon } from "./panel/icons";
import { mountPanel, unmountPanel } from "./panel/mount";
import { closePanel, setPanelMounter, showNotice, startCatchup, startDigest, togglePanel } from "./panel/state";
import managedStyle from "./panel/styles.css?managed";
import { migrateSettings, settings } from "./settings";

const isMac = navigator.platform.toLowerCase().includes("mac");

// Channel and user options can come through as a bare id or as mention syntax, so just grab the id
function idFrom(value: string) {
    return value.match(/\d{17,20}/)?.[0] ?? "";
}

// Cmd+Shift+S on a Mac, Ctrl+Shift+S elsewhere. (Cmd+Shift+D was taken: it's Discord's deafen shortcut.)
function isShortcut(e: KeyboardEvent) {
    if (e.code !== "KeyS" || !e.shiftKey || e.altKey) return false;
    if (isMac) return e.metaKey && !e.ctrlKey;
    return e.ctrlKey && !e.metaKey;
}

function onKeyDown(e: KeyboardEvent) {
    if (!isShortcut(e)) return;
    e.preventDefault();
    e.stopPropagation();
    togglePanel();
}

function runDigest(args: CommandArgument[], ctx: CommandContext) {
    const guildId = ctx.guild?.id ?? ctx.channel.guild_id;
    if (!guildId) {
        showNotice("Run /digest inside a server, since Discord's search works one server at a time. In a DM, /catchup works instead.");
        return;
    }

    const days = Math.floor(Number(findOption(args, "days", 0)));
    startDigest({
        guildId,
        query: findOption(args, "query", ""),
        channelId: idFrom(findOption(args, "channel", "")),
        authorId: idFrom(findOption(args, "from", "")),
        days,
        context: Boolean(findOption(args, "context", true)),
        variants: Boolean(findOption(args, "variants", true))
    }, findOption(args, "question", "").trim(), Boolean(findOption(args, "deep", false)));
}

function runCatchup(args: CommandArgument[], ctx: CommandContext) {
    const count = Math.min(500, Math.max(10, Math.floor(Number(findOption(args, "count", 100)) || 100)));
    startCatchup({
        channelId: ctx.channel.id,
        channelName: ctx.channel.name ?? "",
        count,
        guildId: ctx.guild?.id ?? ctx.channel.guild_id ?? null
    }, findOption(args, "question", "").trim(), Boolean(findOption(args, "deep", false)));
}

const DigestButton: ChatBarButtonFactory = ({ isMainChat }) => {
    if (!isMainChat) return null;

    let shortcut = "Ctrl+Shift+S";
    if (isMac) shortcut = "⌘⇧S";

    return (
        <ChatBarButton tooltip={`DiscordDigest (${shortcut})`} onClick={togglePanel}>
            <DigestIcon />
        </ChatBarButton>
    );
};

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
    description: "Search a server for a topic and get an AI summary of what people said, in a panel you can move around. Uses free OpenRouter models.",
    tags: ["Commands", "Utility"],
    authors: [{ name: "ansonlam23", id: 0n }],
    settings,
    managedStyle,

    chatBarButton: {
        icon: DigestIcon,
        render: DigestButton
    },

    start() {
        migrateSettings();
        setPanelMounter(mountPanel);
        document.addEventListener("keydown", onKeyDown, true);
    },

    stop() {
        document.removeEventListener("keydown", onKeyDown, true);
        closePanel();
        unmountPanel();
    },

    commands: [
        {
            name: "digest",
            description: "Search this server and summarize what people said, in the DiscordDigest panel",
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
                {
                    name: "variants",
                    description: "Also search abbreviations and nicknames for it (on by default)",
                    type: ApplicationCommandOptionType.BOOLEAN,
                    required: false
                },
                deepOption
            ],
            execute: runDigest
        },
        {
            name: "catchup",
            description: "Summarize the latest messages in this channel, in the DiscordDigest panel",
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
