/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Everything the panel shows lives here: whether it's open, which view, and the digests from this session.
// Components subscribe with useDigestState and re-render whenever something calls emit().

import { Logger } from "@utils/Logger";
import { useForceUpdater } from "@utils/react";
import { ChannelStore, GuildStore, NavigationRouter, showToast, useEffect } from "@webpack/common";

import { CatchupParams, checkDigest, DigestParams, gatherCatchup, gatherDigest, Gathered, JobConfig, summarizeGathered } from "../jobs";
import { FetchError, splitTerms } from "../search";
import { modelList, settings } from "../settings";
import { Cancelled, StopSignal } from "../stop";
import { freeRequestsLeft, SummaryError } from "../summarize";

const logger = new Logger("DiscordDigest");

// History only lives in memory for now, so it's gone after a restart
const MAX_ENTRIES = 20;

const NEEDS_KEY = "Add your OpenRouter API key first. You can make a free one at openrouter.ai/keys.";

export interface Turn {
    // "" for the first, general summary
    question: string;
    status: "running" | "done" | "error" | "cancelled";
    // The answer, or an error message
    text: string;
    steps: string[];
    model?: string;
    freeLeft?: number | null;
}

export interface Entry {
    id: number;
    kind: "digest" | "catchup";
    title: string;
    where: string;
    // Guild id for jump links, or "@me" in DMs
    linkGuildId: string;
    deep: boolean;
    startedAt: number;
    status: "gathering" | "ready" | "error" | "cancelled";
    steps: string[];
    error?: string;
    gathered?: Gathered;
    turns: Turn[];
    // Runs the same thing again, for the Try again button
    rerun(): void;
}

export type View = "new" | "entry" | "history";

interface State {
    open: boolean;
    collapsed: boolean;
    view: View;
    activeId: number;
    // Newest first
    entries: Entry[];
    running: boolean;
    // Which entry the current run belongs to, and when it started (for the elapsed time)
    runningId: number;
    runStartedAt: number;
    // Shown at the top of the new search view: a missing API key, or why a search didn't start
    notice: string;
    needsKey: boolean;
}

export const state: State = {
    open: false,
    collapsed: false,
    view: "new",
    activeId: -1,
    entries: [],
    running: false,
    runningId: -1,
    runStartedAt: 0,
    notice: "",
    needsKey: false
};

const listeners = new Set<() => void>();
let stopSignal: StopSignal | null = null;
let nextId = 1;
let mountPanel = () => { };

export function emit() {
    for (const listener of listeners) listener();
}

export function useDigestState() {
    const forceUpdate = useForceUpdater();
    useEffect(() => {
        listeners.add(forceUpdate);
        return () => void listeners.delete(forceUpdate);
    }, []);
    return state;
}

// index.tsx hands this in, so the panel only gets put on the page the first time it opens
export function setPanelMounter(mount: () => void) {
    mountPanel = mount;
}

export function openPanel(view?: View) {
    mountPanel();
    state.open = true;
    state.collapsed = false;
    if (view) state.view = view;
    emit();
}

// For the chat bar button and the keyboard shortcut: open it if it's hidden, tuck it away if it's showing
export function togglePanel() {
    if (state.open && !state.collapsed) {
        state.collapsed = true;
        emit();
        return;
    }
    openPanel();
}

export function collapsePanel() {
    state.collapsed = true;
    emit();
}

export function closePanel() {
    state.open = false;
    emit();
}

export function showView(view: View) {
    state.view = view;
    if (view === "new") clearNotice();
    emit();
}

export function showEntry(id: number) {
    state.activeId = id;
    state.view = "entry";
    emit();
}

export function activeEntry() {
    return state.entries.find(entry => entry.id === state.activeId);
}

export function clearNotice() {
    state.notice = "";
    state.needsKey = false;
}

export function clearHistory() {
    if (state.running) return;
    state.entries = [];
    state.activeId = -1;
    state.view = "new";
    emit();
}

export function cancelRun() {
    if (stopSignal) stopSignal.stopped = true;
    emit();
}

function config(deep: boolean): JobConfig {
    const { store } = settings;
    return {
        apiKey: store.apiKey,
        models: modelList(deep),
        maxPages: store.maxPages,
        contextMessages: store.contextMessages,
        contextSpots: store.contextSpots,
        batchSize: store.batchSize,
        cite: store.citeSources
    };
}

// Why a run can't start right now, shown on the new search view. "" when it can.
function blocker() {
    if (!settings.store.apiKey) return NEEDS_KEY;
    if (state.running) return "Already working on one. Cancel it or wait for it to finish.";
    return "";
}

// Shows why something didn't start, on the new search view (or as a toast if a run is going)
export function showNotice(message: string) {
    clearNotice();
    state.notice = message;
    state.needsKey = message === NEEDS_KEY;
    if (state.running) {
        showToast({ text: message, variant: "critical" });
        openPanel();
        return;
    }
    openPanel("new");
}

function addEntry(entry: Omit<Entry, "id" | "startedAt" | "status" | "steps" | "turns">) {
    const full: Entry = { ...entry, id: nextId++, startedAt: Date.now(), status: "gathering", steps: [], turns: [] };

    state.entries.unshift(full);
    if (state.entries.length > MAX_ENTRIES) state.entries.length = MAX_ENTRIES;

    clearNotice();
    state.activeId = full.id;
    openPanel("entry");
    return full;
}

function guildName(guildId: string) {
    return GuildStore.getGuild(guildId)?.name ?? "this server";
}

// Runs one thing at a time, so a double click can't hammer Discord or burn through free requests
async function exclusive(entry: Entry, work: (signal: StopSignal) => Promise<void>) {
    const signal = { stopped: false };
    stopSignal = signal;
    state.running = true;
    state.runningId = entry.id;
    state.runStartedAt = Date.now();
    emit();

    try {
        await work(signal);
    } finally {
        state.running = false;
        state.runningId = -1;
        stopSignal = null;
        emit();
    }
}

export function runningEntry() {
    if (!state.running) return undefined;
    return state.entries.find(entry => entry.id === state.runningId);
}

// Turns whatever went wrong into something to show in the panel. Returns "" on success.
async function attempt(work: () => Promise<void>) {
    try {
        await work();
        return "";
    } catch (err) {
        if (err instanceof Cancelled) return "Cancelled";
        if (err instanceof FetchError || err instanceof SummaryError) return err.message;
        logger.error("Run failed", err);
        return `Something broke: ${String(err)}`;
    }
}

async function gather(entry: Entry, signal: StopSignal, work: (step: (text: string) => void) => Promise<Gathered>) {
    const step = (text: string) => {
        entry.steps.push(text);
        emit();
    };

    const error = await attempt(async () => {
        entry.gathered = await work(step);
    });

    if (error) {
        entry.status = "error";
        if (signal.stopped) entry.status = "cancelled";
        entry.error = error;
        return false;
    }

    entry.status = "ready";
    emit();
    return true;
}

async function answer(entry: Entry, question: string, signal: StopSignal) {
    const { gathered } = entry;
    if (!gathered) return;

    const turn: Turn = { question, status: "running", text: "", steps: [] };
    entry.turns.push(turn);
    emit();

    const cfg = config(entry.deep);
    const error = await attempt(async () => {
        const summary = await summarizeGathered(gathered, question, cfg, text => {
            turn.steps.push(text);
            emit();
        }, signal);

        turn.text = summary.text;
        turn.model = summary.model;
        turn.status = "done";
        emit();

        turn.freeLeft = await freeRequestsLeft(cfg.apiKey);
    });

    if (error) {
        turn.status = "error";
        if (signal.stopped) turn.status = "cancelled";
        turn.text = error;
    }
    emit();
}

export function startDigest(params: DigestParams, question: string, deep: boolean) {
    const problem = blocker() || checkDigest(params);
    if (problem) {
        showNotice(problem);
        return;
    }

    let where = guildName(params.guildId);
    if (params.channelId) where = `#${ChannelStore.getChannel(params.channelId)?.name ?? "channel"} · ${where}`;

    const entry = addEntry({
        kind: "digest",
        title: splitTerms(params.query).join(", "),
        where,
        linkGuildId: params.guildId,
        deep,
        rerun: () => startDigest(params, question, deep)
    });

    void exclusive(entry, async signal => {
        const ok = await gather(entry, signal, step => gatherDigest(params, config(deep), step, signal));
        if (ok) await answer(entry, question, signal);
    });
}

export function startCatchup(params: CatchupParams & { guildId: string | null; }, question: string, deep: boolean) {
    const problem = blocker();
    if (problem) {
        showNotice(problem);
        return;
    }

    let where = "DM";
    let linkGuildId = "@me";
    if (params.guildId) {
        where = `#${params.channelName} · ${guildName(params.guildId)}`;
        linkGuildId = params.guildId;
    }

    const entry = addEntry({
        kind: "catchup",
        title: "Catch-up",
        where,
        linkGuildId,
        deep,
        rerun: () => startCatchup(params, question, deep)
    });

    void exclusive(entry, async signal => {
        const ok = await gather(entry, signal, step => gatherCatchup(params, step, signal));
        if (ok) await answer(entry, question, signal);
    });
}

export function askFollowUp(entry: Entry, question: string) {
    if (!question.trim() || !entry.gathered) return;

    if (state.running) {
        showToast({ text: "Already working on one. Cancel it or wait for it to finish.", variant: "critical" });
        return;
    }

    void exclusive(entry, signal => answer(entry, question.trim(), signal));
}

// Runs a search that failed or got cancelled again, replacing it in the history instead of adding a copy
export function retryEntry(entry: Entry) {
    if (state.running) return;
    state.entries = state.entries.filter(e => e !== entry);
    entry.rerun();
}

// Swaps a failed answer for a fresh attempt at the same question
export function retryTurn(entry: Entry, turn: Turn) {
    if (state.running) return;
    entry.turns = entry.turns.filter(t => t !== turn);
    void exclusive(entry, signal => answer(entry, turn.question, signal));
}

// Clicking [#4] in a summary scrolls the chat to that message. The panel stays where it is.
export function jumpToCitation(entry: Entry, n: number) {
    const msg = entry.gathered?.messages[n - 1];
    if (!msg) return;
    NavigationRouter.transitionTo(`/channels/${entry.linkGuildId}/${msg.channelId}/${msg.id}`);
}
