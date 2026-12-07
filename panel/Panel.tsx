/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { plugins } from "@api/PluginManager";
import { openPluginModal } from "@components/settings/tabs/plugins/PluginModal";
import { copyWithToast } from "@utils/discord";
import { ChannelStore, GuildStore, SelectedChannelStore, SelectedGuildStore, useEffect, useRef, useState, useStateFromStores } from "@webpack/common";

import { dateRange, describeCount, MAX_SEARCHES, plural } from "../jobs";
import { messageDate } from "../messages";
import { MAX_BYTES, savedUsage } from "../saved";
import { splitTerms } from "../search";
import { PanelRect, settings } from "../settings";
import { linkCitations } from "../summarize";
import { forgetVariant, knownVariants } from "../variants";
import { BackIcon, ChevronIcon, CloseIcon, CopyIcon, DigestIcon, HistoryIcon, MinimizeIcon, PlusIcon, RefreshIcon, SendIcon, SettingsIcon, TrashIcon } from "./icons";
import { Markdown } from "./Markdown";
import { activeEntry, askFollowUp, cancelRun, clearHistory, clearNotice, closePanel, collapsePanel, deleteEntry, emit, Entry, jumpToCitation, openPanel, refreshEntry, retryEntry, retryTurn, runningEntry, showEntry, showView, startCatchup, startDigest, state, Turn, useDigestState } from "./state";

const MIN_WIDTH = 320;
const MIN_HEIGHT = 260;
const EDGE = 8;

// What you last typed and picked in the search form, kept while the panel is collapsed or showing something else
const draft = {
    query: "",
    question: "",
    scope: "server",
    days: 0,
    context: true,
    variants: true,
    deep: false,
    count: 100
};

function defaultRect(): PanelRect {
    const width = 400;
    const height = Math.min(620, window.innerHeight - 140);
    return { x: window.innerWidth - width - 24, y: 72, width, height };
}

// Keeps the panel fully on screen, e.g. after the window gets smaller
function clampRect(rect: PanelRect): PanelRect {
    const width = Math.min(Math.max(rect.width, MIN_WIDTH), window.innerWidth - EDGE * 2);
    const height = Math.min(Math.max(rect.height, MIN_HEIGHT), window.innerHeight - EDGE * 2);
    const x = Math.min(Math.max(rect.x, EDGE), window.innerWidth - width - EDGE);
    const y = Math.min(Math.max(rect.y, EDGE), window.innerHeight - height - EDGE);
    return { x, y, width, height };
}

type DragMode = "move" | "resize-left" | "resize-right";

// Where the panel ends up after dragging by (dx, dy) from where it started
function dragged(start: PanelRect, mode: DragMode, dx: number, dy: number): PanelRect {
    if (mode === "move") return clampRect({ ...start, x: start.x + dx, y: start.y + dy });

    const height = Math.min(Math.max(start.height + dy, MIN_HEIGHT), window.innerHeight - start.y - EDGE);
    if (mode === "resize-right") {
        const width = Math.min(Math.max(start.width + dx, MIN_WIDTH), window.innerWidth - start.x - EDGE);
        return { ...start, width, height };
    }

    // Dragging the left corner moves the left edge and keeps the right edge where it was
    const right = start.x + start.width;
    const width = Math.min(Math.max(start.width - dx, MIN_WIDTH), right - EDGE);
    return { ...start, x: right - width, width, height };
}

function timeAgo(at: number) {
    const seconds = Math.round((Date.now() - at) / 1000);
    if (seconds < 60) return "just now";
    if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;

    const date = new Date(at);
    const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    if (date.toDateString() === new Date().toDateString()) return time;
    return `${date.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}

function formatBytes(bytes: number) {
    if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// Re-renders every second while something is running, for the elapsed time
function useTicker(active: boolean) {
    const [, setTick] = useState(0);
    useEffect(() => {
        if (!active) return;
        const timer = setInterval(() => setTick(t => t + 1), 1000);
        return () => clearInterval(timer);
    }, [active]);
}

// Discord's keybinds (Escape marks a channel read, typing jumps to the chat box) shouldn't fire while you type in here
function keepKeys(e: React.KeyboardEvent) {
    e.stopPropagation();
}

function classes(...names: Array<string | false | undefined>) {
    return names.filter(Boolean).join(" ");
}

function Spinner() {
    return <span className="vc-digest-spinner" aria-hidden="true" />;
}

function openSettings() {
    if (plugins.DiscordDigest) openPluginModal(plugins.DiscordDigest);
}

function IconButton({ label, onClick, children, disabled }: { label: string; onClick(): void; children: React.ReactNode; disabled?: boolean; }) {
    return (
        <button type="button" className="vc-digest-icon-button" title={label} aria-label={label} onClick={onClick} disabled={disabled}>
            {children}
        </button>
    );
}

export function Panel() {
    const s = useDigestState();
    const [rect, setRect] = useState(() => clampRect(settings.store.panelRect ?? defaultRect()));
    const rectRef = useRef(rect);
    rectRef.current = rect;

    useEffect(() => {
        const onResize = () => setRect(r => clampRect(r));
        window.addEventListener("resize", onResize);
        return () => window.removeEventListener("resize", onResize);
    }, []);

    function startDrag(e: React.MouseEvent, mode: DragMode) {
        if (e.button !== 0) return;
        if (mode === "move" && (e.target as HTMLElement).closest("button, input, select, textarea, a")) return;
        e.preventDefault();

        const start = rectRef.current;
        const origin = { x: e.clientX, y: e.clientY };
        let latest = start;

        const onMove = (ev: MouseEvent) => {
            latest = dragged(start, mode, ev.clientX - origin.x, ev.clientY - origin.y);
            setRect(latest);
        };
        const onUp = () => {
            window.removeEventListener("mousemove", onMove);
            window.removeEventListener("mouseup", onUp);
            document.body.classList.remove("vc-digest-dragging");
            // Saved once at the end rather than on every mouse move, since each save writes the settings file
            settings.store.panelRect = latest;
        };

        document.body.classList.add("vc-digest-dragging");
        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
    }

    if (!s.open) return null;

    if (s.collapsed) {
        return <CollapsedTab rect={rect} />;
    }

    let body = <NewSearch />;
    const entry = activeEntry();
    if (s.view === "history") body = <HistoryList />;
    if (s.view === "entry" && entry) body = <EntryView entry={entry} />;

    let historyLabel = "History";
    if (s.entries.length) historyLabel = `History (${s.entries.length})`;

    return (
        <div className="vc-digest-panel" style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }} onKeyDown={keepKeys}>
            <div className="vc-digest-header" onMouseDown={e => startDrag(e, "move")}>
                <DigestIcon width={18} height={18} className="vc-digest-header-icon" />
                <span className="vc-digest-header-title">DiscordDigest</span>
                <div className="vc-digest-header-actions">
                    <IconButton label="New search" onClick={() => showView("new")}><PlusIcon /></IconButton>
                    <IconButton label={historyLabel} onClick={() => showView("history")}><HistoryIcon /></IconButton>
                    <IconButton label="Settings" onClick={openSettings}><SettingsIcon /></IconButton>
                    <IconButton label="Collapse" onClick={collapsePanel}><MinimizeIcon /></IconButton>
                    <IconButton label="Close" onClick={closePanel}><CloseIcon /></IconButton>
                </div>
            </div>
            {/* Keyed so each view starts scrolled to the top instead of wherever the last one was */}
            <div className="vc-digest-body" key={`${s.view}-${s.activeId}`}>{body}</div>
            <div className="vc-digest-resize vc-digest-resize-left" onMouseDown={e => startDrag(e, "resize-left")} />
            <div className="vc-digest-resize vc-digest-resize-right" onMouseDown={e => startDrag(e, "resize-right")} />
        </div>
    );
}

function CollapsedTab({ rect }: { rect: PanelRect; }) {
    // Sits where the panel's top right corner was, so it's easy to find again
    const style = { top: rect.y, right: window.innerWidth - rect.x - rect.width };
    const entry = runningEntry();

    let status = "";
    if (entry) status = currentStep(entry);

    return (
        <button type="button" className="vc-digest-tab" style={style} onClick={() => openPanel()} title="Open DiscordDigest">
            <DigestIcon width={16} height={16} />
            <span>Digest</span>
            {state.running && <Spinner />}
            {status && <span className="vc-digest-tab-status">{status}</span>}
        </button>
    );
}

function currentStep(entry: Entry) {
    const turn = entry.turns[entry.turns.length - 1];
    if (turn?.status === "running" && turn.steps.length) return turn.steps[turn.steps.length - 1];
    return entry.steps[entry.steps.length - 1] ?? "";
}

function NewSearch() {
    const [form, setForm] = useState({ ...draft });
    const guildId = useStateFromStores([SelectedGuildStore], () => SelectedGuildStore.getGuildId());
    const channelId = useStateFromStores([SelectedChannelStore], () => SelectedChannelStore.getChannelId());
    const channel = ChannelStore.getChannel(channelId);
    const guild = GuildStore.getGuild(guildId ?? "");

    function update(patch: Partial<typeof draft>) {
        Object.assign(draft, patch);
        setForm({ ...draft });
        if (state.notice) {
            clearNotice();
            emit();
        }
    }

    function search() {
        if (!guildId) return;

        let onlyChannel: string | undefined;
        if (form.scope === "channel" && channelId) onlyChannel = channelId;

        startDigest({ guildId, query: form.query, channelId: onlyChannel, days: form.days, context: form.context, variants: form.variants }, form.question.trim(), form.deep);
    }

    function catchUp() {
        if (!channelId) return;
        startCatchup({ channelId, channelName: channel?.name ?? "", count: form.count, guildId }, form.question.trim(), form.deep);
    }

    let channelLabel = "this DM";
    if (channel?.name) channelLabel = `#${channel.name}`;

    return (
        <div className="vc-digest-form">
            {state.notice && (
                <div className="vc-digest-notice">
                    <span>{state.notice}</span>
                    {state.needsKey && plugins.DiscordDigest && (
                        <button type="button" className="vc-digest-button vc-digest-button-small" onClick={openSettings}>
                            Open settings
                        </button>
                    )}
                </div>
            )}

            {guildId && (
                <>
                    <label className="vc-digest-label" htmlFor="vc-digest-query">Search {guild?.name ?? "this server"} for</label>
                    <input
                        id="vc-digest-query"
                        className="vc-digest-input"
                        placeholder="career fair, job fair, cfair"
                        value={form.query}
                        autoFocus
                        onChange={e => update({ query: e.currentTarget.value })}
                        onKeyDown={e => { if (e.key === "Enter") search(); }}
                    />
                    <div className="vc-digest-hint">Discord search matches every word. Separate alternatives with commas.</div>
                    {form.variants && <Variants query={form.query} />}
                </>
            )}
            {!guildId && <div className="vc-digest-hint">Searching works inside a server. Open one to search it, or catch up on this DM below.</div>}

            <label className="vc-digest-label" htmlFor="vc-digest-question">Question <span className="vc-digest-optional">(optional)</span></label>
            <input
                id="vc-digest-question"
                className="vc-digest-input"
                placeholder="Leave empty for a general summary"
                value={form.question}
                onChange={e => update({ question: e.currentTarget.value })}
                onKeyDown={e => { if (e.key === "Enter" && guildId) search(); }}
            />

            {guildId && (
                <>
                    <div className="vc-digest-row">
                        <select className="vc-digest-select" value={form.scope} onChange={e => update({ scope: e.currentTarget.value })} aria-label="Where to search">
                            <option value="server">All channels</option>
                            {channel?.name && <option value="channel">Only #{channel.name}</option>}
                        </select>
                        <select className="vc-digest-select" value={form.days} onChange={e => update({ days: Number(e.currentTarget.value) })} aria-label="How far back">
                            <option value={0}>Any time</option>
                            <option value={7}>Last 7 days</option>
                            <option value={30}>Last 30 days</option>
                            <option value={90}>Last 90 days</option>
                            <option value={365}>Last year</option>
                        </select>
                    </div>
                    <label className="vc-digest-check">
                        <input type="checkbox" checked={form.context} onChange={e => update({ context: e.currentTarget.checked })} />
                        Read the messages around each match
                    </label>
                    <label className="vc-digest-check">
                        <input type="checkbox" checked={form.variants} onChange={e => update({ variants: e.currentTarget.checked })} />
                        Also search other spellings and nicknames
                    </label>
                </>
            )}
            <label className="vc-digest-check">
                <input type="checkbox" checked={form.deep} onChange={e => update({ deep: e.currentTarget.checked })} />
                Use the deep model (slower, for harder questions)
            </label>

            {guildId && (
                <button type="button" className="vc-digest-button" onClick={search} disabled={!form.query.trim() || state.running}>
                    Search and summarize
                </button>
            )}

            {channelId && (
                <div className="vc-digest-catchup">
                    <span>Catch up on {channelLabel}</span>
                    <select className="vc-digest-select" value={form.count} onChange={e => update({ count: Number(e.currentTarget.value) })} aria-label="How many messages">
                        <option value={50}>last 50</option>
                        <option value={100}>last 100</option>
                        <option value={200}>last 200</option>
                        <option value={500}>last 500</option>
                    </select>
                    <button type="button" className="vc-digest-button vc-digest-button-secondary" onClick={catchUp} disabled={state.running}>
                        Catch up
                    </button>
                </div>
            )}
        </div>
    );
}

// The abbreviations and nicknames that get searched along with what you typed. Remembered per search, and you can
// drop any that pull in the wrong thing.
function Variants({ query }: { query: string; }) {
    const terms = splitTerms(query);
    if (!terms.length) return null;

    const known = knownVariants(terms);
    if (!known) return <div className="vc-digest-hint">The first time you search this, the AI suggests other ways people write it (one free request, then it's remembered).</div>;

    const searched = known.slice(0, Math.max(0, MAX_SEARCHES - terms.length));
    if (!searched.length) return <div className="vc-digest-hint">No other spellings for this one.</div>;

    return (
        <div className="vc-digest-variants">
            <span className="vc-digest-hint">Also searches</span>
            {searched.map(variant => (
                <span key={variant} className="vc-digest-chip">
                    {variant}
                    <button type="button" title={`Stop searching "${variant}"`} aria-label={`Stop searching ${variant}`} onClick={() => forgetVariant(terms, variant).then(emit)}>
                        <CloseIcon size={12} />
                    </button>
                </span>
            ))}
        </div>
    );
}

function EntryView({ entry }: { entry: Entry; }) {
    const [showSteps, setShowSteps] = useState(false);
    const [followUp, setFollowUp] = useState("");
    const lastTurnRef = useRef<HTMLDivElement>(null);
    const seenTurns = useRef(entry.turns.length);
    const running = state.runningId === entry.id;
    useTicker(running);

    // When you ask a follow-up, scroll so your question sits at the top. The first summary is already in view.
    useEffect(() => {
        const grew = entry.turns.length > seenTurns.current;
        seenTurns.current = entry.turns.length;
        if (!grew || entry.turns.length < 2) return;

        const turn = lastTurnRef.current;
        const box = turn?.closest(".vc-digest-body");
        if (turn && box) box.scrollTop = turn.offsetTop - 12;
    }, [entry.turns.length]);

    const gathering = entry.status === "gathering";
    const messages = entry.gathered?.messages ?? [];

    const cites = {
        describe(n: number) {
            const msg = messages[n - 1];
            if (!msg) return "";
            return `${msg.author} · ${messageDate(msg)}\n${msg.content.slice(0, 280)}`;
        },
        jump: (n: number) => jumpToCitation(entry, n)
    };

    function send() {
        if (!followUp.trim()) return;
        askFollowUp(entry, followUp);
        setFollowUp("");
    }

    let elapsed = "";
    if (running) elapsed = `${Math.round((Date.now() - state.runStartedAt) / 1000)}s`;

    let stepsSummary = "";
    if (entry.gathered) stepsSummary = `${describeCount(messages)} · ${dateRange(messages)}`;

    return (
        <div className="vc-digest-entry">
            <div className="vc-digest-entry-head">
                <IconButton label="Back to history" onClick={() => showView("history")}><BackIcon size={16} /></IconButton>
                <div className="vc-digest-entry-titles">
                    <div className="vc-digest-entry-title">{entry.title}</div>
                    <div className="vc-digest-entry-where">
                        {entry.where}
                        {entry.deep && <span className="vc-digest-badge">deep</span>}
                    </div>
                </div>
                {running && (
                    <button type="button" className="vc-digest-button vc-digest-button-small vc-digest-button-secondary" onClick={cancelRun}>
                        Cancel {elapsed}
                    </button>
                )}
                {!running && entry.status === "ready" && (
                    <button
                        type="button"
                        className="vc-digest-button vc-digest-button-small vc-digest-button-secondary vc-digest-refresh"
                        title={`Look for messages posted since ${timeAgo(entry.checkedAt)} and update the summary`}
                        onClick={() => refreshEntry(entry)}
                        disabled={state.running}
                    >
                        <RefreshIcon size={14} />
                        Refresh
                    </button>
                )}
                {!running && <IconButton label="Delete from history" onClick={() => deleteEntry(entry)}><TrashIcon size={16} /></IconButton>}
            </div>

            {(gathering || showSteps) && (
                <ul className="vc-digest-steps">
                    {entry.steps.map((step, i) => {
                        const current = gathering && i === entry.steps.length - 1;
                        return (
                            <li key={i} className={classes(current && "vc-digest-step-current")}>
                                {current && <Spinner />}
                                {!current && <span className="vc-digest-step-done">✓</span>}
                                {step}
                            </li>
                        );
                    })}
                </ul>
            )}

            {entry.gathered && (
                <button type="button" className="vc-digest-steps-toggle" onClick={() => setShowSteps(!showSteps)}>
                    {stepsSummary}
                    <ChevronIcon size={14} className={classes(showSteps && "vc-digest-flipped")} />
                </button>
            )}

            {entry.gathered?.notes.map((note, i) => <div key={i} className="vc-digest-note">{note}</div>)}

            {(entry.status === "error" || entry.status === "cancelled") && (
                <div className="vc-digest-error">
                    <span>{entry.error}</span>
                    <button type="button" className="vc-digest-button vc-digest-button-small" onClick={() => retryEntry(entry)} disabled={state.running}>Try again</button>
                </div>
            )}

            {entry.turns.map((turn, i) => {
                let anchor;
                if (i === entry.turns.length - 1) anchor = lastTurnRef;
                return <TurnView key={i} entry={entry} turn={turn} cites={cites} anchor={anchor} />;
            })}

            {entry.status === "ready" && (
                <div className="vc-digest-followup">
                    <textarea
                        className="vc-digest-input vc-digest-followup-input"
                        placeholder="Ask a follow-up about these messages"
                        rows={1}
                        value={followUp}
                        disabled={state.running}
                        onChange={e => setFollowUp(e.currentTarget.value)}
                        onKeyDown={e => {
                            if (e.key === "Enter" && !e.shiftKey) {
                                e.preventDefault();
                                send();
                            }
                        }}
                    />
                    <IconButton label="Ask" onClick={send} disabled={state.running || !followUp.trim()}><SendIcon size={16} /></IconButton>
                </div>
            )}
        </div>
    );
}

interface TurnProps {
    entry: Entry;
    turn: Turn;
    cites: { describe(n: number): string; jump(n: number): void; };
    anchor?: React.RefObject<HTMLDivElement | null>;
}

function TurnView({ entry, turn, cites, anchor }: TurnProps) {
    let heading = "Summary";
    if (entry.kind === "catchup") heading = "Catch-up";
    if (turn.question) heading = turn.question;
    if (turn.kind === "update") heading = "Update";

    let meta = "";
    if (turn.kind === "update" && turn.added !== undefined) meta = plural(turn.added, "new message");
    if (turn.kind === "update" && turn.at) meta += ` · ${timeAgo(turn.at)}`;

    function copy() {
        let { text } = turn;
        if (entry.gathered) text = linkCitations(text, entry.gathered.messages, entry.linkGuildId);
        copyWithToast(`**${heading}**\n${text}`, "Copied, with links to the messages");
    }

    let footer = "";
    if (turn.model) footer = turn.model;
    if (typeof turn.freeLeft === "number") footer += ` · ${plural(turn.freeLeft, "free request")} left today`;

    return (
        <div className="vc-digest-turn" ref={anchor}>
            <div className="vc-digest-turn-heading">
                {heading}
                {meta && <span className="vc-digest-turn-meta">{meta}</span>}
            </div>

            {turn.status === "running" && (
                <div className="vc-digest-working">
                    <Spinner />
                    {turn.steps[turn.steps.length - 1] ?? "Starting"}
                </div>
            )}

            {turn.status === "done" && (
                <>
                    <Markdown text={turn.text} cites={cites} />
                    <div className="vc-digest-turn-footer">
                        <span>{footer}</span>
                        <IconButton label="Copy with links" onClick={copy}><CopyIcon size={15} /></IconButton>
                    </div>
                </>
            )}

            {(turn.status === "error" || turn.status === "cancelled") && (
                <div className="vc-digest-error">
                    <span>{turn.text}</span>
                    <button type="button" className="vc-digest-button vc-digest-button-small" onClick={() => retryTurn(entry, turn)} disabled={state.running}>Retry</button>
                </div>
            )}
        </div>
    );
}

function HistoryList() {
    const [confirming, setConfirming] = useState(false);

    if (!state.historyLoaded) return <div className="vc-digest-empty">Loading…</div>;
    if (!state.entries.length) {
        return (
            <div className="vc-digest-empty">
                Nothing yet. Your digests get saved here, on this computer only.
            </div>
        );
    }

    // Anything you refreshed or asked a follow-up on moves to the top
    const entries = [...state.entries].sort((a, b) => b.updatedAt - a.updatedAt);
    const usage = savedUsage();

    function clear() {
        if (!confirming) {
            setConfirming(true);
            return;
        }
        setConfirming(false);
        clearHistory();
    }

    let clearLabel = "Clear history";
    if (confirming) clearLabel = "Click again to delete all of it";

    return (
        <div className="vc-digest-history">
            {entries.map(entry => {
                let status = "";
                if (entry.status === "error") status = "failed";
                if (entry.status === "cancelled") status = "cancelled";
                const running = state.runningId === entry.id;

                return (
                    <button key={entry.id} type="button" className="vc-digest-history-row" onClick={() => showEntry(entry.id)}>
                        <span className="vc-digest-history-title">{entry.title}</span>
                        <span className="vc-digest-history-meta">
                            {entry.where} · {timeAgo(entry.updatedAt)}
                            {entry.turns.length > 1 && ` · ${plural(entry.turns.length, "answer")}`}
                            {status && <span className="vc-digest-history-status"> · {status}</span>}
                        </span>
                        {running && <Spinner />}
                    </button>
                );
            })}
            <div className="vc-digest-history-footer">
                <span>{plural(usage.count, "saved search", "saved searches")} · {formatBytes(usage.bytes)} of {formatBytes(MAX_BYTES)} max, on this computer</span>
                <button type="button" className="vc-digest-link-button" onClick={clear} disabled={state.running}>{clearLabel}</button>
            </div>
        </div>
    );
}
