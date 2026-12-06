/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Everything the panel shows lives here: whether it's open, which view, and your digests.
// Components subscribe with useDigestState and re-render whenever something calls emit().

import { Logger } from "@utils/Logger";
import { useForceUpdater } from "@utils/react";
import { ChannelStore, GuildStore, NavigationRouter, showToast, useEffect } from "@webpack/common";

import { CatchupParams, checkDigest, DigestParams, gatherCatchup, gatherDigest, Gathered, gatherNewCatchup, gatherNewDigest, JobConfig, mergeGathered, summarizeGathered, summarizeUpdate } from "../jobs";
import { FoundMessage } from "../messages";
import { clearSaved, deleteSaved, loadSaved, saveEntry } from "../saved";
import { FetchError, splitTerms } from "../search";
import { modelList, settings } from "../settings";
import { Cancelled, StopSignal } from "../stop";
import { freeRequestsLeft, MAX_MESSAGE_CHARS, SummaryError } from "../summarize";
import { loadVariants } from "../variants";

const logger = new Logger("DiscordDigest");

const NEEDS_KEY = "Add your OpenRouter API key first. You can make a free one at openrouter.ai/keys.";
// Bumped if the saved shape ever changes, so old saves get skipped instead of breaking the panel
const SAVE_VERSION = 1;

export interface Turn {
    // A summary of the whole search, a follow-up question, or a refresh that folded in new messages
    kind: "summary" | "followup" | "update";
    // "" for a general summary
    question: string;
    status: "running" | "done" | "error" | "cancelled";
    // The answer, or an error message
    text: string;
    steps: string[];
    model?: string;
    freeLeft?: number | null;
    // When it finished
    at?: number;
    // On a refresh, how many new messages it found
    added?: number;
}

export type CatchupRequest = CatchupParams & { guildId: string | null; };

export interface Entry {
    id: number;
    kind: "digest" | "catchup";
    title: string;
    where: string;
    // Guild id for jump links, or "@me" in DMs
    linkGuildId: string;
    deep: boolean;
    // What you asked when you started it, which a refresh answers again
    question: string;
    // Whichever one started it, for Try again and Refresh
    digest?: DigestParams;
    catchup?: CatchupRequest;
    startedAt: number;
    // Last time it looked at Discord. A refresh picks up from here.
    checkedAt: number;
    updatedAt: number;
    status: "gathering" | "ready" | "error" | "cancelled";
    steps: string[];
    error?: string;
    gathered?: Gathered;
    turns: Turn[];
}

interface SavedEntry {
    v: number;
    id: number;
    kind: Entry["kind"];
    title: string;
    where: string;
    linkGuildId: string;
    deep: boolean;
    question: string;
    digest?: DigestParams;
    catchup?: CatchupRequest;
    startedAt: number;
    checkedAt: number;
    updatedAt: number;
    steps: string[];
    // messages is just conversations.flat(), so it gets rebuilt on load instead of stored twice
    gathered: Omit<Gathered, "messages">;
    turns: Omit<Turn, "steps" | "freeLeft">[];
}

export type View = "new" | "entry" | "history";

interface State {
    open: boolean;
    collapsed: boolean;
    view: View;
    activeId: number;
    entries: Entry[];
    historyLoaded: boolean;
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
    historyLoaded: false,
    running: false,
    runningId: -1,
    runStartedAt: 0,
    notice: "",
    needsKey: false
};

const listeners = new Set<() => void>();
let stopSignal: StopSignal | null = null;
let lastId = 0;
let loading: Promise<void> | null = null;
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

// Ids double as creation times, which keeps them unique across restarts
function newId() {
    lastId = Math.max(Date.now(), lastId + 1);
    return lastId;
}

function compact(msg: FoundMessage): FoundMessage {
    // The summarizer cuts messages here anyway. One character over keeps its "…" so the model knows.
    if (msg.content.length <= MAX_MESSAGE_CHARS + 1) return msg;
    return { ...msg, content: msg.content.slice(0, MAX_MESSAGE_CHARS + 1) };
}

function toSaved(entry: Entry, gathered: Gathered): SavedEntry {
    return {
        v: SAVE_VERSION,
        id: entry.id,
        kind: entry.kind,
        title: entry.title,
        where: entry.where,
        linkGuildId: entry.linkGuildId,
        deep: entry.deep,
        question: entry.question,
        digest: entry.digest,
        catchup: entry.catchup,
        startedAt: entry.startedAt,
        checkedAt: entry.checkedAt,
        updatedAt: entry.updatedAt,
        steps: entry.steps,
        gathered: {
            kind: gathered.kind,
            conversations: gathered.conversations.map(conversation => conversation.map(compact)),
            source: gathered.source,
            terms: gathered.terms,
            notes: gathered.notes
        },
        turns: entry.turns
            .filter(turn => turn.status !== "running")
            .map(({ kind, question, status, text, model, at, added }) => ({ kind, question, status, text, model, at, added }))
    };
}

function fromSaved(saved: SavedEntry): Entry {
    return {
        id: saved.id,
        kind: saved.kind,
        title: saved.title,
        where: saved.where,
        linkGuildId: saved.linkGuildId,
        deep: saved.deep,
        question: saved.question,
        digest: saved.digest,
        catchup: saved.catchup,
        startedAt: saved.startedAt,
        checkedAt: saved.checkedAt,
        updatedAt: saved.updatedAt,
        status: "ready",
        steps: saved.steps,
        gathered: { ...saved.gathered, messages: saved.gathered.conversations.flat() },
        turns: saved.turns.map(turn => ({ ...turn, steps: [] }))
    };
}

export function loadHistory() {
    loading ??= loadSaved<SavedEntry>()
        .then(saved => {
            for (const entry of saved) {
                if (entry.v !== SAVE_VERSION || state.entries.some(e => e.id === entry.id)) continue;
                state.entries.push(fromSaved(entry));
            }
        })
        .catch(err => logger.error("Couldn't load history", err))
        .finally(() => {
            state.historyLoaded = true;
            emit();
        });
    return loading;
}

// Saves after anything finishes. Searches that never found anything aren't worth keeping.
function persist(entry: Entry) {
    if (entry.status !== "ready" || !entry.gathered) return;
    entry.updatedAt = Date.now();

    saveEntry(toSaved(entry, entry.gathered))
        .then(dropped => {
            // Over the size limit, so the least recently used ones went. The one you're looking at stays until you leave it.
            state.entries = state.entries.filter(e => !dropped.includes(e.id) || e.id === state.activeId);
            emit();
        })
        .catch(err => logger.error("Couldn't save to history", err));
}

export function openPanel(view?: View) {
    mountPanel();
    void loadHistory();
    loadVariants().then(emit, err => logger.error("Couldn't load search variants", err));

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
    clearSaved().then(emit, err => logger.error("Couldn't clear history", err));
}

export function deleteEntry(entry: Entry) {
    if (state.runningId === entry.id) return;
    state.entries = state.entries.filter(e => e !== entry);
    if (state.activeId === entry.id) {
        state.activeId = -1;
        state.view = "history";
    }
    emit();
    deleteSaved([entry.id]).then(emit, err => logger.error("Couldn't delete from history", err));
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
        cite: store.citeSources,
        skipFiller: store.skipFiller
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

type NewEntry = Pick<Entry, "kind" | "title" | "where" | "linkGuildId" | "deep" | "question" | "digest" | "catchup">;

function addEntry(entry: NewEntry) {
    const now = Date.now();
    const full: Entry = { ...entry, id: newId(), startedAt: now, checkedAt: now, updatedAt: now, status: "gathering", steps: [], turns: [] };
    state.entries.unshift(full);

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
        persist(entry);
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

function failTurn(turn: Turn, error: string, signal: StopSignal) {
    turn.status = "error";
    if (signal.stopped) turn.status = "cancelled";
    turn.text = error;
}

async function answer(entry: Entry, question: string, signal: StopSignal, kind: Turn["kind"]) {
    const { gathered } = entry;
    if (!gathered) return;

    const turn: Turn = { kind, question, status: "running", text: "", steps: [] };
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
        turn.at = Date.now();
        emit();

        turn.freeLeft = await freeRequestsLeft(cfg.apiKey);
    });

    if (error) failTurn(turn, error, signal);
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
        question,
        digest: params
    });

    void exclusive(entry, async signal => {
        const ok = await gather(entry, signal, step => gatherDigest(params, config(deep), step, signal));
        if (ok) await answer(entry, question, signal, "summary");
    });
}

export function startCatchup(params: CatchupRequest, question: string, deep: boolean) {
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
        question,
        catchup: params
    });

    void exclusive(entry, async signal => {
        const ok = await gather(entry, signal, step => gatherCatchup(params, config(deep), step, signal));
        if (ok) await answer(entry, question, signal, "summary");
    });
}

export function askFollowUp(entry: Entry, question: string) {
    if (!question.trim() || !entry.gathered) return;

    if (state.running) {
        showToast({ text: "Already working on one. Cancel it or wait for it to finish.", variant: "critical" });
        return;
    }

    void exclusive(entry, signal => answer(entry, question.trim(), signal, "followup"));
}

// The newest summary of the whole thing (the first one or a refresh), which the next refresh builds on
function latestSummary(entry: Entry) {
    for (let i = entry.turns.length - 1; i >= 0; i--) {
        const turn = entry.turns[i];
        if (turn.status === "done" && turn.kind !== "followup") return turn;
    }
    return undefined;
}

// Looks for messages posted since the last check and folds them into the summary. Only the new messages and the
// last summary go to the model, and when nothing's new it doesn't use a request at all.
export function refreshEntry(entry: Entry) {
    const problem = blocker();
    if (problem) {
        showToast({ text: problem, variant: "critical" });
        return;
    }

    const old = entry.gathered;
    if (!old) return;

    const turn: Turn = { kind: "update", question: entry.question, status: "running", text: "", steps: [] };
    entry.turns.push(turn);

    void exclusive(entry, async signal => {
        const since = entry.checkedAt;
        const checkStartedAt = Date.now();
        const cfg = config(entry.deep);
        const step = (text: string) => {
            turn.steps.push(text);
            emit();
        };

        const error = await attempt(async () => {
            let fresh: Gathered | null = null;
            if (entry.digest) fresh = await gatherNewDigest(entry.digest, old, since, cfg, step, signal);
            if (entry.catchup) fresh = await gatherNewCatchup(entry.catchup, old, cfg, step, signal);
            entry.checkedAt = checkStartedAt;

            if (!fresh) {
                entry.turns = entry.turns.filter(t => t !== turn);
                showToast({ text: `Nothing new since ${new Date(since).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}` });
                return;
            }

            const previous = latestSummary(entry);
            entry.gathered = mergeGathered(old, fresh);
            turn.added = fresh.messages.length;
            emit();

            // If the first summary never worked there's nothing to update, so summarize everything
            let summary;
            if (previous) summary = await summarizeUpdate(old, fresh, previous.text, entry.question, cfg, step, signal);
            else summary = await summarizeGathered(entry.gathered, entry.question, cfg, step, signal);

            turn.text = summary.text;
            turn.model = summary.model;
            turn.status = "done";
            turn.at = Date.now();
            emit();

            turn.freeLeft = await freeRequestsLeft(cfg.apiKey);
        });

        if (error) failTurn(turn, error, signal);
        emit();
    });
}

// Runs a search that failed or got cancelled again, replacing it in the history instead of adding a copy
export function retryEntry(entry: Entry) {
    if (state.running) return;
    state.entries = state.entries.filter(e => e !== entry);
    if (entry.digest) startDigest(entry.digest, entry.question, entry.deep);
    if (entry.catchup) startCatchup(entry.catchup, entry.question, entry.deep);
}

// Swaps a failed answer for a fresh attempt at the same question. A failed refresh has already folded the new
// messages in, so retrying it is just a summary of everything.
export function retryTurn(entry: Entry, turn: Turn) {
    if (state.running) return;
    entry.turns = entry.turns.filter(t => t !== turn);

    // Stopped before it found anything, so look again
    if (turn.kind === "update" && turn.added === undefined) {
        refreshEntry(entry);
        return;
    }

    let { kind } = turn;
    if (kind === "update") kind = "summary";
    void exclusive(entry, signal => answer(entry, turn.question, signal, kind));
}

// Clicking [#4] in a summary scrolls the chat to that message. The panel stays where it is.
export function jumpToCitation(entry: Entry, n: number) {
    const msg = entry.gathered?.messages[n - 1];
    if (!msg) return;
    NavigationRouter.transitionTo(`/channels/${entry.linkGuildId}/${msg.channelId}/${msg.id}`);
}
