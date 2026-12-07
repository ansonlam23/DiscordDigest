/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./setup";

import assert from "node:assert/strict";

import { addContext } from "../context";
import { fetchRecent } from "../history";
import { checkDigest, describeCount, gatherCatchup, gatherDigest, Gathered, gatherNewCatchup, gatherNewDigest, JobConfig, mergeGathered, summarizeGathered, summarizeUpdate } from "../jobs";
import { parseInline, parseMarkdown } from "../markdown";
import { FoundMessage, groupConversations, isChatMessage, readableContent, toFoundMessage } from "../messages";
import { clearSaved, deleteSaved, loadSaved, MAX_BYTES, MAX_SAVED, savedUsage,saveEntry } from "../saved";
import { FetchError, searchGuild, searchTerms, splitTerms } from "../search";
import { settings } from "../settings";
import { Cancelled } from "../stop";
import { digestTask, linkCitations, summarize, SummaryError } from "../summarize";
import { isFiller, trimMessages } from "../trim";
import { forgetVariant, knownVariants, parseVariants } from "../variants";
import { stored } from "./stubs/datastore";
import { sleeps } from "./stubs/misc";

const g = globalThis as any;
let passed = 0;
async function test(name: string, fn: () => Promise<void> | void) {
    try { await fn(); passed++; console.log("ok   " + name); }
    catch (e) { console.log("FAIL " + name); console.log(e); process.exitCode = 1; }
}

function msg(i: number, extra: any = {}) {
    const ts = new Date(Date.UTC(2026, 0, 1) + i * 3600_000).toISOString();
    return { id: String(1000 + i), channel_id: "555", timestamp: ts, content: `message ${i}`, author: { username: "u" + i }, ...extra };
}

await test("search pages by total_results, dedups, sorts oldest first", async () => {
    const calls: any[] = [];
    g.__restGet = async (req: any) => {
        calls.push(req);
        const off = req.query.offset;
        // 60 total; page 2 deliberately short (docs say pages can be short), page 3 has a dup of page 1
        let items: any[] = [];
        if (off === 0) items = Array.from({ length: 25 }, (_, k) => msg(60 - k));
        if (off === 25) items = Array.from({ length: 20 }, (_, k) => msg(35 - k));
        if (off === 50) items = [msg(60), msg(10), msg(9, { content: "   " })];
        return { status: 200, body: { total_results: 60, messages: items.map(m => [m]) } };
    };
    const res = await searchGuild("1", { content: "sig", channel_id: "", author_id: "42" }, 8);
    assert.equal(calls.length, 3, "should fetch 3 pages (stop at total_results, not on short page)");
    assert.deepEqual(calls[0].query, { content: "sig", author_id: "42", sort_by: "timestamp", sort_order: "desc", offset: 0 });
    assert.equal(calls[0].url, "/guilds/1/messages/search");
    assert.equal(res.totalResults, 60);
    assert.equal(res.complete, true);
    assert.ok(res.messages.every(m => m.match), "search results are flagged as matches");
    assert.equal(res.messages.length, 25 + 20 + 1, "dup and blank removed");
    const times = res.messages.map(m => Date.parse(m.timestamp));
    assert.deepEqual(times, [...times].sort((a, b) => a - b), "oldest first");
});

await test("search respects maxPages", async () => {
    let n = 0;
    g.__restGet = async () => { n++; return { status: 200, body: { total_results: 1000, messages: Array.from({ length: 25 }, (_, k) => [msg(n * 100 + k)]) } }; };
    const res = await searchGuild("1", { content: "x" }, 2);
    assert.equal(n, 2);
    assert.equal(res.messages.length, 50);
    assert.equal(res.complete, false, "ran out of pages before results");
});

await test("search stops on empty page", async () => {
    let n = 0;
    g.__restGet = async () => { n++; return { status: 200, body: { total_results: 500, messages: [] } }; };
    await searchGuild("1", { content: "x" }, 8);
    assert.equal(n, 1);
});

await test("search retries once on 202 then succeeds, using retry_after", async () => {
    sleeps.length = 0;
    let n = 0;
    g.__restGet = async () => {
        n++;
        if (n === 1) return { status: 202, body: { message: "Index not yet available", code: 110000, retry_after: 3 } };
        return { status: 200, body: { total_results: 1, messages: [[msg(1)]] } };
    };
    const res = await searchGuild("1", { content: "x" }, 8);
    assert.equal(n, 2);
    assert.equal(res.messages.length, 1);
    assert.equal(sleeps[0], 3250);
});

await test("search gives readable error on repeated 202", async () => {
    g.__restGet = async () => ({ status: 202, body: { retry_after: 0 } });
    await assert.rejects(searchGuild("1", { content: "x" }, 8), (e: any) => e instanceof FetchError && /still indexing/.test(e.message));
});

await test("search handles 429 rejection then success", async () => {
    let n = 0;
    g.__restGet = async () => {
        n++;
        if (n === 1) throw { status: 429, ok: false, body: { retry_after: 1.5 } };
        return { status: 200, body: { total_results: 1, messages: [[msg(1)]] } };
    };
    const res = await searchGuild("1", { content: "x" }, 8);
    assert.equal(res.messages.length, 1);
});

await test("search gives readable error on repeated 429 and on 403", async () => {
    g.__restGet = async () => { throw { status: 429, body: { retry_after: 1 } }; };
    await assert.rejects(searchGuild("1", { content: "x" }, 8), /rate limiting/);
    g.__restGet = async () => { throw { status: 403, body: {} }; };
    await assert.rejects(searchGuild("1", { content: "x" }, 8), /403/);
    g.__restGet = async () => { throw new TypeError("network down"); };
    await assert.rejects(searchGuild("1", { content: "x" }, 8), (e: any) => e instanceof FetchError && /network down/.test(e.message));
});

await test("readableContent swaps mentions, channels, emoji", () => {
    const out = readableContent({ ...msg(1), content: "hey <@123456789012345678> and <@!123456789012345678> see <#222222222222222222> <#333333333333333333> <:pog:999> <a:dance:888>", mentions: [{ id: "123456789012345678", username: "alice" }] });
    assert.equal(out, "hey @alice and @alice see #recruiting <#333333333333333333> :pog: :dance:");
});

await test("fetchRecent pages with before, filters blanks, returns oldest first", async () => {
    const calls: any[] = [];
    g.__restGet = async (req: any) => {
        calls.push(req);
        // newest first, like the real endpoint
        if (!req.query.before) return { status: 200, body: Array.from({ length: 100 }, (_, k) => msg(250 - k)) };
        if (req.query.before === String(1000 + 151)) return { status: 200, body: Array.from({ length: 30 }, (_, k) => msg(150 - k, k === 0 ? { content: "" } : {})) };
        throw new Error("unexpected " + JSON.stringify(req.query));
    };
    const res = await fetchRecent("555", 250);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, "/channels/555/messages");
    assert.deepEqual(calls[0].query, { limit: 100 });
    assert.deepEqual(calls[1].query, { limit: 100, before: "1151" });
    assert.equal(res.length, 129);
    assert.equal(res[0].content, "message 121");
    assert.equal(res[res.length - 1].content, "message 250");
});

await test("fetchRecent asks only for what it needs", async () => {
    const calls: any[] = [];
    g.__restGet = async (req: any) => { calls.push(req.query); return { status: 200, body: Array.from({ length: req.query.limit }, (_, k) => msg(500 - k - calls.length * 100)) }; };
    const res = await fetchRecent("555", 150);
    assert.deepEqual(calls.map(c => c.limit), [100, 50]);
    assert.equal(res.length, 150);
});

function found(n: number): FoundMessage[] {
    return Array.from({ length: n }, (_, i) => ({ id: String(9000 + i), channelId: "777", timestamp: new Date(Date.UTC(2026, 5, 1, 12) + i * 60000).toISOString(), author: "user" + i, content: "line one\nline two " + i }));
}

await test("summarize small set: one call, numbered lines, cite instructions", async () => {
    const calls: any[] = [];
    g.__complete = async (...args: any[]) => { calls.push(args); return { ok: true, text: "- thing [#1]", model: "m:free" }; };
    const res = await summarize([found(3)], { source: 'Discord messages matching the search "sig"', task: digestTask(""), apiKey: "k", models: ["a:free", "b:free"], cite: true, batchSize: 400, onProgress: () => { } });
    assert.equal(calls.length, 1);
    const [key, models, , prompt] = calls[0];
    assert.equal(key, "k");
    assert.deepEqual(models, ["a:free", "b:free"]);
    assert.match(prompt, /\[#1\] \[2026-06-01\] user0: line one \/ line two 0/);
    assert.match(prompt, /\[#3\]/);
    assert.match(prompt, /cite the messages/);
    assert.equal(res.model, "m:free");
});

await test("summarize without cite has no numbers", async () => {
    let prompt = "";
    g.__complete = async (...args: any[]) => { prompt = args[3]; return { ok: true, text: "x" }; };
    await summarize([found(2)], { source: "s", task: digestTask("when are invites?"), apiKey: "k", models: ["a"], cite: false, batchSize: 400, onProgress: () => { } });
    assert.doesNotMatch(prompt, /\[#1\]/);
    assert.match(prompt, /Answer this question: "when are invites\?"/);
});

await test("summarize splits a conversation bigger than a batch, numbering stays global, then merges", async () => {
    const prompts: string[] = [];
    const progress: string[] = [];
    g.__complete = async (...args: any[]) => { prompts.push(args[3]); return { ok: true, text: "note " + prompts.length, model: "final" }; };
    const res = await summarize([found(320)], { source: "src", task: "TASK", apiKey: "k", models: ["a"], cite: true, batchSize: 150, onProgress: t => progress.push(t) });
    assert.equal(prompts.length, 4, "3 batches + merge");
    assert.match(prompts[0], /batch 1 of 3/);
    assert.match(prompts[1], /\[#151\]/);
    assert.doesNotMatch(prompts[1], /\[#150\] /);
    assert.match(prompts[2], /\[#320\]/);
    assert.match(prompts[3], /### Batch 3\nnote 3/);
    assert.equal(progress.length, 4);
    assert.match(progress[0], /3 batches/);
    assert.deepEqual(progress.slice(1), ["Batch 1 of 3 done", "Batch 2 of 3 done", "Batch 3 of 3 done"]);
    assert.equal(res.text, "note 4");
});

await test("summarize at exactly batchSize does not chunk", async () => {
    let n = 0;
    g.__complete = async () => { n++; return { ok: true, text: "x" }; };
    await summarize([found(200)], { source: "s", task: "t", apiKey: "k", models: ["a"], cite: false, batchSize: 200, onProgress: () => { } });
    assert.equal(n, 1);
});

await test("summarize surfaces native errors as SummaryError", async () => {
    g.__complete = async () => ({ ok: false, text: "OpenRouter rejected the API key." });
    await assert.rejects(summarize([found(2)], { source: "s", task: "t", apiKey: "k", models: ["a"], cite: false, batchSize: 400, onProgress: () => { } }), (e: any) => e instanceof SummaryError && e.message === "OpenRouter rejected the API key.");
});

await test("long messages get truncated in prompt", async () => {
    let prompt = "";
    g.__complete = async (...args: any[]) => { prompt = args[3]; return { ok: true, text: "x" }; };
    const m = found(1); m[0].content = "a".repeat(5000);
    await summarize([m], { source: "s", task: "t", apiKey: "k", models: ["a"], cite: false, batchSize: 400, onProgress: () => { } });
    assert.ok(prompt.includes("a".repeat(1500) + "…"));
    assert.ok(!prompt.includes("a".repeat(1501)));
});

await test("splitTerms splits on commas, drops blanks and case-insensitive dups", () => {
    assert.deepEqual(splitTerms(" career fair, Job Fair ,, job FAIR, cfair "), ["career fair", "Job Fair", "cfair"]);
    assert.deepEqual(splitTerms(" , "), []);
});

await test("searchTerms runs one search per term, merges, reports per-term counts", async () => {
    sleeps.length = 0;
    const contents: string[] = [];
    g.__restGet = async (req: any) => {
        contents.push(req.query.content);
        assert.equal(req.query.channel_id, "222222222222222222", "shared filters passed to every search");
        if (req.query.content === "job fair") return { status: 200, body: { total_results: 2, messages: [[msg(6)], [msg(3)]] } };
        // 30 results but maxPages 1 only reads 25 (msgs 30 down to 6), and msg(6) overlaps with the other term
        return { status: 200, body: { total_results: 30, messages: Array.from({ length: 25 }, (_, k) => [msg(30 - k)]) } };
    };
    const res = await searchTerms("1", ["career fair", "job fair"], { channel_id: "222222222222222222" }, 1);
    assert.deepEqual(contents, ["career fair", "job fair"]);
    assert.deepEqual(res.terms, [
        { term: "career fair", found: 25, totalResults: 30, complete: false },
        { term: "job fair", found: 2, totalResults: 2, complete: true }
    ]);
    assert.equal(res.messages.length, 26, "msg 6 deduped across terms");
    assert.deepEqual(sleeps, [1500], "pauses between terms");
});

function found2(i: number, channelId: string, extra: Partial<FoundMessage> = {}): FoundMessage {
    return { id: String(1000 + i), channelId, timestamp: new Date(Date.UTC(2026, 0, 1, 12) + i * 60000).toISOString(), author: "u" + i, content: "m" + i, match: true, ...extra };
}

await test("addContext reads around the newest matches, skips covered ones, keeps going past 403", async () => {
    sleeps.length = 0;
    const calls: any[] = [];
    g.__restGet = async (req: any) => {
        calls.push(req);
        if (req.query.around === "1050") {
            // newest first like the real endpoint; includes match 1048 and a blank message
            return { status: 200, body: [msg(52), msg(51), msg(50), msg(49, { content: "" }), msg(48)] };
        }
        if (req.query.around === "1020") throw { status: 403, body: {} };
        if (req.query.around === "1010") return { status: 200, body: [msg(11, { channel_id: "666" }), msg(10, { channel_id: "666" })] };
        throw new Error("unexpected " + JSON.stringify(req));
    };
    const matches = [found2(48, "555"), found2(50, "555"), found2(20, "777"), found2(10, "666")];
    const res = await addContext(matches, { perSide: 2, maxSpots: 10 });

    assert.deepEqual(calls.map(c => c.query.around), ["1050", "1020", "1010"], "1048 was inside the first window");
    assert.equal(calls[0].url, "/channels/555/messages");
    assert.deepEqual(calls[0].query, { around: "1050", limit: 5 });
    assert.deepEqual(sleeps, [1000, 1000]);
    assert.equal(res.cutShort, false);

    const byId = new Map(res.messages.map(m => [m.id, m]));
    assert.deepEqual([...byId.keys()].sort(), ["1010", "1011", "1020", "1048", "1050", "1051", "1052"]);
    assert.equal(byId.get("1048")!.match, true);
    assert.equal(byId.get("1051")!.match, undefined, "context messages are not matches");
});

await test("addContext stops at maxSpots and cuts short on repeated 429", async () => {
    let n = 0;
    g.__restGet = async (req: any) => { n++; return { status: 200, body: [msg(Number(req.query.around) - 1000 + 1)] }; };
    const many = Array.from({ length: 10 }, (_, i) => found2(i * 100, "555"));
    await addContext(many, { perSide: 1, maxSpots: 3 });
    assert.equal(n, 3);

    g.__restGet = async () => { throw { status: 429, body: { retry_after: 1 } }; };
    const res = await addContext(many, { perSide: 1, maxSpots: 3 });
    assert.equal(res.cutShort, true);
    assert.equal(res.messages.length, 10, "still returns the matches");
});

await test("toFoundMessage keeps replies, ignores forwards", () => {
    const reply = toFoundMessage({ ...msg(2), type: 19, message_reference: { message_id: "1001" }, referenced_message: { ...msg(1), content: "is it in person?" } });
    assert.deepEqual(reply.replyTo, { id: "1001", author: "u1", content: "is it in person?" });
    const bare = toFoundMessage({ ...msg(3), type: 19, message_reference: { message_id: "999" } });
    assert.deepEqual(bare.replyTo, { id: "999" });
    const forward = toFoundMessage({ ...msg(4), type: 0, message_reference: { message_id: "1001" } });
    assert.equal(forward.replyTo, undefined);
});

await test("groupConversations splits by channel and long gaps, oldest conversation first", () => {
    const a1 = found2(0, "B");
    const a2 = found2(30, "B");
    const late = found2(600, "B");
    const other = found2(10, "A");
    const groups = groupConversations([late, a2, other, a1]);
    assert.deepEqual(groups.map(gr => gr.map(m => m.id)), [["1000", "1030"], ["1010"], ["1600"]]);
});

await test("summarize marks matches, labels channels, and links replies", async () => {
    let prompt = "";
    g.__complete = async (...args: any[]) => { prompt = args[3]; return { ok: true, text: "x" }; };
    const conv = [
        found2(1, "222222222222222222", { match: undefined, content: "anyone going to career fair?" }),
        found2(2, "222222222222222222", { content: "career fair is nov 5", replyTo: { id: "1001" } }),
        found2(3, "222222222222222222", { match: undefined, content: "in person?", replyTo: { id: "42", author: "old", content: "where is\nit" } })
    ];
    await summarize([conv], { source: "s", task: "t", apiKey: "k", models: ["a"], cite: true, batchSize: 400, onProgress: () => { } });
    assert.match(prompt, /--- #recruiting\n\[#1\] \[2026-01-01\] u1: anyone going/);
    assert.match(prompt, /\n\* \[#2\] \[2026-01-01\] u2 \(replying to #1\): career fair is nov 5/);
    assert.match(prompt, /\n\[#3\] \[2026-01-01\] u3 \(replying to old: "where is \/ it"\): in person\?/);
    assert.match(prompt, /Lines starting with \* matched the search/);
});

await test("summarize without context does not mark lines", async () => {
    let prompt = "";
    g.__complete = async (...args: any[]) => { prompt = args[3]; return { ok: true, text: "x" }; };
    await summarize([[found2(1, "555"), found2(2, "555")]], { source: "s", task: "t", apiKey: "k", models: ["a"], cite: false, batchSize: 400, onProgress: () => { } });
    assert.doesNotMatch(prompt, /\* \[/);
    assert.doesNotMatch(prompt, /matched the search/);
});

await test("summarize batches whole conversations when they fit", async () => {
    const prompts: string[] = [];
    g.__complete = async (...args: any[]) => { prompts.push(args[3]); return { ok: true, text: "n" }; };
    const conv = (ch: string, start: number) => Array.from({ length: 100 }, (_, i) => found2(start + i, ch));
    // Real snowflakes are unique across channels, so the fake ids have to be too
    await summarize([conv("A", 0), conv("B", 100), conv("C", 200)], { source: "s", task: "t", apiKey: "k", models: ["a"], cite: true, batchSize: 250, onProgress: () => { } });
    assert.equal(prompts.length, 3, "2 batches + merge");
    assert.match(prompts[0], /\[#200\]/);
    assert.doesNotMatch(prompts[0], /\[#201\]/, "third conversation not split across batches");
    assert.match(prompts[1], /\[#201\][\s\S]*\[#300\]/);
});

await test("parseInline: bold, citations, links, code, italics", () => {
    assert.deepEqual(parseInline("**Nov 5** in the union [#3][#7, #9] see https://x.com/a. or [site](https://y.org) `code` *em* snake_case_name"), [
        { type: "bold", children: [{ type: "text", text: "Nov 5" }] },
        { type: "text", text: " in the union " },
        { type: "cite", numbers: [3] },
        { type: "cite", numbers: [7, 9] },
        { type: "text", text: " see " },
        { type: "link", text: "https://x.com/a", url: "https://x.com/a" },
        { type: "text", text: ". or " },
        { type: "link", text: "site", url: "https://y.org" },
        { type: "text", text: " " },
        { type: "code", text: "code" },
        { type: "text", text: " " },
        { type: "italic", children: [{ type: "text", text: "em" }] },
        { type: "text", text: " snake_case_name" }
    ]);
    assert.deepEqual(parseInline("**When:** soon [#2]"), [
        { type: "bold", children: [{ type: "text", text: "When:" }] },
        { type: "text", text: " soon " },
        { type: "cite", numbers: [2] }
    ]);
});

await test("parseMarkdown: tables with citations, ragged rows and escaped pipes", () => {
    const text = "### Compared\n"
        + "| Option | People prefer | Sources |\n"
        + "|---|:---:|---|\n"
        + "| Fall fair | **Fall**, slightly | [#2][#7] |\n"
        + "| Spring fair | Spring \\| fewer people |\n"
        + "| Virtual fair | In person | [#1] | extra |\n"
        + "\n- after the table";
    const blocks = parseMarkdown(text);
    assert.deepEqual(blocks.map(b => b.type), ["heading", "table", "list"]);
    const table = blocks[1];
    if (table.type !== "table") throw new Error("expected a table");
    assert.deepEqual(table.header.map(c => c.map(n => n.type === "text" && n.text)), [["Option"], ["People prefer"], ["Sources"]]);
    assert.equal(table.rows.length, 3);
    assert.deepEqual(table.rows[0][1], [{ type: "bold", children: [{ type: "text", text: "Fall" }] }, { type: "text", text: ", slightly" }]);
    assert.deepEqual(table.rows[0][2], [{ type: "cite", numbers: [2] }, { type: "cite", numbers: [7] }]);
    // Escaped pipe stays in the cell, missing cells come back empty, extra ones get dropped
    assert.deepEqual(table.rows[1][1], [{ type: "text", text: "Spring | fewer people" }]);
    assert.deepEqual(table.rows[1][2], []);
    assert.equal(table.rows[2].length, 3);
});

await test("parseMarkdown: a line with pipes but no divider stays text", () => {
    assert.deepEqual(parseMarkdown("| not a table |\nnext line").map(b => b.type), ["paragraph", "paragraph"]);
});

await test("a question asking for a comparison is allowed a table", () => {
    assert.match(digestTask("compare the fall and spring career fairs"), /table if the question asks for a comparison, chart or table/);
    assert.doesNotMatch(digestTask(""), /table/);
});

await test("parseMarkdown: headings, nested and numbered lists, subtext, quotes", () => {
    const blocks = parseMarkdown("### Dates\n- Fair is Nov 5 [#1]\n  - doors at 10\n1. Bring resumes\n\nPlain line\n-# small print\n> quoted");
    assert.deepEqual(blocks.map(b => b.type), ["heading", "list", "paragraph", "subtext", "quote"]);
    const list = blocks[1] as any;
    assert.deepEqual(list.items.map((i: any) => [i.depth, i.marker]), [[0, ""], [1, ""], [0, "1."]]);
    assert.deepEqual(list.items[0].children.at(-1), { type: "cite", numbers: [1] });
});

const jobConfig: JobConfig = { apiKey: "k", models: ["m:free"], maxPages: 1, contextMessages: 0, contextSpots: 5, batchSize: 400, cite: true, skipFiller: false };

await test("checkDigest catches empty and too many terms", () => {
    assert.equal(checkDigest({ guildId: "1", query: " , ", context: true, variants: true }), "Type something to search for.");
    assert.match(checkDigest({ guildId: "1", query: "a,b,c,d,e,f", context: true, variants: true }), /Keep it to 5/);
    assert.equal(checkDigest({ guildId: "1", query: "career fair, cfair", context: true, variants: true }), "");
});

await test("gatherDigest: progress steps, notes, conversations, then cache", async () => {
    sleeps.length = 0;
    let calls = 0;
    g.__restGet = async (req: any) => {
        calls++;
        assert.equal(req.query.author_id, "42");
        if (req.query.content === "cfair") return { status: 200, body: { total_results: 1, messages: [[msg(2)]] } };
        return { status: 200, body: { total_results: 40, messages: Array.from({ length: 25 }, (_, k) => [msg(30 - k)]) } };
    };
    const steps: string[] = [];
    const params = { guildId: "9", query: "career fair, cfair", authorId: "42", context: false, variants: false };
    const gathered = await gatherDigest(params, jobConfig, s => steps.push(s));
    assert.deepEqual(steps, [
        'Searching for "career fair" or "cfair" from priya',
        "Found 26 matches (career fair: 25, cfair: 1)"
    ]);
    assert.equal(gathered.kind, "digest");
    assert.equal(gathered.messages.length, 26);
    assert.deepEqual(gathered.messages, gathered.conversations.flat());
    assert.match(gathered.source, /matching the search "career fair" or "cfair" sent by priya/);
    assert.deepEqual(gathered.notes, ['Only read the newest 25 of 40 results for "career fair". Raise Max search pages in settings for more.']);

    const again: string[] = [];
    const cached = await gatherDigest(params, jobConfig, s => again.push(s));
    assert.equal(cached, gathered);
    assert.equal(calls, 2, "second run came from the cache");
    assert.match(again[0], /Reusing the search from 1 min ago/);
});

await test("gatherDigest: nothing found is a readable error", async () => {
    g.__restGet = async () => ({ status: 200, body: { total_results: 0, messages: [] } });
    await assert.rejects(gatherDigest({ guildId: "9", query: "zzqx", context: true, variants: false }, jobConfig, () => { }), (e: any) => e instanceof FetchError && /Found nothing for "zzqx"/.test(e.message));
});

await test("gatherDigest: reads around matches when context is on", async () => {
    g.__restGet = async (req: any) => {
        if (req.url.includes("/search")) return { status: 200, body: { total_results: 1, messages: [[msg(50)]] } };
        return { status: 200, body: [msg(51), msg(50), msg(49)] };
    };
    const steps: string[] = [];
    const gathered = await gatherDigest({ guildId: "9", query: "unique words here", context: true, variants: false }, { ...jobConfig, contextMessages: 1 }, s => steps.push(s));
    assert.deepEqual(steps.slice(2), ["Reading the conversations around them", "Added 2 messages from around them"]);
    assert.equal(describeCount(gathered.messages), "1 match + 2 around them");
    assert.match(gathered.source, /plus the messages around each match$/);
});

await test("a stop signal cancels between requests", async () => {
    g.__restGet = async () => ({ status: 200, body: { total_results: 100, messages: Array.from({ length: 25 }, (_, k) => [msg(k)]) } });
    const signal = { stopped: false };
    const run = gatherDigest({ guildId: "9", query: "stop me", context: true, variants: false }, { ...jobConfig, maxPages: 4 }, () => { signal.stopped = true; }, signal);
    await assert.rejects(run, (e: any) => e instanceof Cancelled);
});

await test("gatherCatchup and summarizeGathered use the catch-up task", async () => {
    g.__restGet = async () => ({ status: 200, body: [msg(3), msg(2), msg(1)] });
    const steps: string[] = [];
    const gathered = await gatherCatchup({ channelId: "222222222222222222", channelName: "recruiting", count: 3 }, jobConfig, s => steps.push(s));
    assert.deepEqual(steps, ["Reading the last 3 messages in #recruiting", "Got 3 messages"]);

    let prompt = "";
    g.__complete = async (...args: any[]) => { prompt = args[3]; return { ok: true, text: "- caught up", model: "m:free" }; };
    const summary = await summarizeGathered(gathered, "", jobConfig, s => steps.push(s));
    assert.equal(summary.text, "- caught up");
    assert.match(prompt, /Catch me \(me\) up/);
    assert.match(prompt, /latest messages in the Discord channel #recruiting/);
    assert.equal(steps.at(-1), "Summarizing 3 messages");
});

await test("system messages are skipped, bots flagged, long reply quotes cut", () => {
    assert.equal(isChatMessage(msg(1)), true);
    assert.equal(isChatMessage(msg(1, { type: 7 })), false, "member join");
    assert.equal(isChatMessage(msg(1, { type: 18, content: "some thread name" })), false, "thread created");
    assert.equal(isChatMessage(msg(1, { type: 19 })), true, "reply");
    assert.equal(isChatMessage(msg(1, { content: "  " })), false);
    assert.equal(toFoundMessage(msg(1, { author: { username: "levelbot", bot: true } })).bot, true);
    assert.equal(toFoundMessage(msg(1)).bot, undefined);
    const reply = toFoundMessage(msg(2, { type: 19, message_reference: { message_id: "1001" }, referenced_message: msg(1, { content: "x".repeat(1000) }) }));
    assert.equal(reply.replyTo?.content?.length, 300);
});

function fm(id: number, content: string, extra: Partial<FoundMessage> = {}): FoundMessage {
    return { id: String(id), channelId: "c", timestamp: new Date(Date.UTC(2026, 0, 1, 12) + id * 60_000).toISOString(), author: "u" + (id % 3), content, ...extra };
}

await test("isFiller: emoji, laughing and one letter, but not short answers", () => {
    for (const text of ["lol", "LMAOOO", "hahaha", "😂😂", ":skull: :skull:", "xD", "!!!", "W", "lol lol", "💀", "hehe"])
        assert.equal(isFiller(fm(1, text)), true, text);
    for (const text of ["yes", "5", "no its nov 5", "same", "ok", "lol yeah it's at 5", "W company"])
        assert.equal(isFiller(fm(1, text)), false, text);
});

await test("trimMessages keeps matches, drops bots only around matches, and drops long repeats", () => {
    const messages = [
        fm(1, "career fair is nov 5 in the union", { match: true }),
        fm(2, "lol"),
        fm(3, "lol", { match: true }),
        fm(4, "GG @someone, you just advanced to level 5!", { bot: true }),
        fm(5, "Reminder: resume review tonight at 7pm in the lounge", { bot: true, match: true }),
        fm(6, "copy pasted announcement about the fair", { author: "amy" }),
        fm(7, "Copy pasted   announcement about the fair", { author: "amy" }),
        fm(8, "yes", { author: "bo" }),
        fm(9, "yes", { author: "bo" })
    ];
    const digest = trimMessages(messages, { dropBots: true });
    assert.deepEqual(digest.messages.map(m => m.id), ["1", "3", "5", "6", "8", "9"]);
    assert.equal(digest.skipped, 3);

    const catchup = trimMessages(messages, { dropBots: false });
    assert.deepEqual(catchup.messages.map(m => m.id), ["1", "3", "4", "5", "6", "8", "9"]);
});

await test("parseVariants takes lists in whatever shape the model sends", () => {
    assert.deepEqual(parseVariants("cfair, career expo, Job Fair", ["career fair"]), ["cfair", "career expo", "job fair"]);
    assert.deepEqual(
        parseVariants('Here are some:\n- cfair\n- "career expo"\n1. career fair\n2) the career fair at the student union building', ["Career Fair"]),
        ["cfair", "career expo"]
    );
    assert.deepEqual(parseVariants("none", ["x"]), []);
    assert.deepEqual(parseVariants("st. louis, stl, saint louis.", ["st louis"]), ["st. louis", "stl", "saint louis"]);
    assert.deepEqual(parseVariants("ab, AB, ab , cd", ["q"]), ["ab", "cd"]);
    assert.equal(parseVariants("a1, b2, c3, d4, e5, f6, g7, h8", ["z"]).length, 6);
});

await test("gatherDigest asks for variants once, remembers them, and searches them too", async () => {
    const searched: string[] = [];
    g.__restGet = async (req: any) => {
        searched.push(req.query.content);
        if (req.query.content === "cfair") return { status: 200, body: { total_results: 1, messages: [[msg(70)]] } };
        return { status: 200, body: { total_results: 1, messages: [[msg(71)]] } };
    };
    const prompts: string[] = [];
    g.__complete = async (...args: any[]) => { prompts.push(args[3]); return { ok: true, text: "cfair, career expo, Career Fair", model: "m" }; };

    const steps: string[] = [];
    const params = { guildId: "9", query: "career fair", context: false, variants: true };
    const gathered = await gatherDigest(params, jobConfig, s => steps.push(s));
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /"career fair"/);
    assert.deepEqual(steps.slice(0, 3), [
        "Looking up other ways people write it",
        'Also searching "cfair", "career expo"',
        'Searching for "career fair" or "cfair" or "career expo"'
    ]);
    assert.deepEqual(searched, ["career fair", "cfair", "career expo"]);
    assert.deepEqual(gathered.terms.map(t => t.term), ["career fair", "cfair", "career expo"]);
    assert.deepEqual(knownVariants(["Career Fair"]), ["cfair", "career expo"]);
    assert.ok(stored.has("DiscordDigest_variants"));

    // Remembered, so no second model call. A different filter skips the search cache.
    await gatherDigest({ ...params, days: 3 }, jobConfig, () => { });
    assert.equal(prompts.length, 1);

    await forgetVariant(["career fair"], "career expo");
    assert.deepEqual(knownVariants(["career fair"]), ["cfair"]);
});

await test("variants stop at 8 searches total", async () => {
    const searched: string[] = [];
    g.__restGet = async (req: any) => {
        searched.push(req.query.content);
        return { status: 200, body: { total_results: 1, messages: [[msg(73)]] } };
    };
    g.__complete = async () => ({ ok: true, text: "v one, v two, v three, v four, v five, v six" });
    await gatherDigest({ guildId: "9", query: "t1, t2, t3, t4, t5", context: false, variants: true }, jobConfig, () => { });
    assert.deepEqual(searched, ["t1", "t2", "t3", "t4", "t5", "v one", "v two", "v three"]);
});

await test("if the variant lookup fails, it searches what you typed and asks again next time", async () => {
    g.__restGet = async () => ({ status: 200, body: { total_results: 1, messages: [[msg(72)]] } });
    let asked = 0;
    g.__complete = async () => { asked++; return { ok: false, text: "busy" }; };

    const steps: string[] = [];
    const gathered = await gatherDigest({ guildId: "9", query: "hackathon", context: false, variants: true }, jobConfig, s => steps.push(s));
    assert.deepEqual(gathered.terms.map(t => t.term), ["hackathon"]);
    assert.equal(steps[1], "Couldn't look up other spellings, so searching just what you typed");
    assert.equal(knownVariants(["hackathon"]), undefined);

    await gatherDigest({ guildId: "9", query: "hackathon", context: false, variants: true, days: 1 }, jobConfig, () => { });
    assert.equal(asked, 2);
});

await test("saved history: round trip, least recently used goes first, size cap", async () => {
    await loadSaved();
    await clearSaved();

    for (let i = 1; i <= 3; i++) await saveEntry({ id: i, updatedAt: i, body: "small" });
    const loaded = await loadSaved<any>();
    assert.deepEqual(loaded.map(e => e.id).sort(), [1, 2, 3]);
    assert.equal(loaded.find(e => e.id === 2).body, "small");

    // Touching 1 makes 2 the least recently used, so it's first to go past the count limit
    await saveEntry({ id: 1, updatedAt: 10, body: "small" });
    let dropped: number[] = [];
    for (let i = 4; i <= MAX_SAVED + 1; i++) dropped = await saveEntry({ id: i, updatedAt: 10 + i, body: "small" });
    assert.deepEqual(dropped, [2]);
    assert.equal(savedUsage().count, MAX_SAVED);
    assert.equal(stored.has("DiscordDigest_entry_2"), false);
    assert.equal(stored.has("DiscordDigest_entry_1"), true);

    // Past the byte limit, the oldest go until it fits
    dropped = await saveEntry({ id: 100, updatedAt: 1000, body: "x".repeat(MAX_BYTES - 1000) });
    assert.ok(dropped.length > 0 && dropped[0] === 3, String(dropped));
    assert.ok(savedUsage().bytes <= MAX_BYTES);
    assert.ok(stored.has("DiscordDigest_entry_100"));

    // One entry bigger than the whole limit still gets kept, on its own
    await saveEntry({ id: 101, updatedAt: 2000, body: "x".repeat(MAX_BYTES + 10) });
    assert.equal(savedUsage().count, 1);

    // A record that went missing gets cleaned out of the index on load
    stored.delete("DiscordDigest_entry_101");
    assert.deepEqual(await loadSaved(), []);
    assert.equal(savedUsage().count, 0);

    await saveEntry({ id: 200, updatedAt: 1, body: "a" });
    await saveEntry({ id: 201, updatedAt: 2, body: "b" });
    await deleteSaved([200]);
    assert.deepEqual((await loadSaved<any>()).map(e => e.id), [201]);
    await clearSaved();
    assert.equal(savedUsage().count, 0);
});

function oldDigest(): Gathered {
    const messages = [msg(1), msg(2)].map(m => ({ ...toFoundMessage(m), match: true }));
    return {
        kind: "digest",
        conversations: [messages],
        messages,
        source: 'Discord messages matching the search "career fair" or "cfair"',
        terms: [{ term: "career fair", found: 2, totalResults: 2, complete: true }, { term: "cfair", found: 0, totalResults: 0, complete: true }],
        notes: []
    };
}

await test("refresh: searches from just before the last check, keeps only new messages, then updates the summary", async () => {
    const since = Date.UTC(2026, 1, 1);
    const searches: any[] = [];
    g.__restGet = async (req: any) => {
        if (req.url.includes("/search")) {
            searches.push(req.query);
            return { status: 200, body: { total_results: 2, messages: [[msg(2)], [msg(5)]] } };
        }
        return { status: 200, body: [msg(6), msg(5), msg(4, { content: "lol" }), msg(2)] };
    };

    const old = oldDigest();
    const steps: string[] = [];
    const params = { guildId: "9", query: "career fair", channelId: "77", context: true, variants: true };
    const fresh = await gatherNewDigest(params, old, since, { ...jobConfig, contextMessages: 2, skipFiller: true }, s => steps.push(s));

    assert.ok(fresh);
    assert.deepEqual(searches.map(q => [q.content, q.min_id, q.channel_id]), [
        ["career fair", String(since - 10 * 60_000), "77"],
        ["cfair", String(since - 10 * 60_000), "77"]
    ]);
    assert.deepEqual(fresh.messages.map(m => m.id), ["1005", "1006"], "already-seen 1002 and the filler 1004 are gone");
    assert.ok(steps.includes("Found 1 new match"));
    assert.ok(steps.includes('Left out 1 filler message (emoji, "lol", bots, repeats)'));

    const merged = mergeGathered(old, fresh);
    assert.deepEqual(merged.messages.map(m => m.id), ["1001", "1002", "1005", "1006"]);
    assert.deepEqual(merged.messages, merged.conversations.flat());
    assert.equal(old.messages.length, 2, "the old one isn't changed");

    let prompt = "";
    g.__complete = async (...args: any[]) => { prompt = args[3]; return { ok: true, text: "### What's new\n- new point [#3]", model: "m" }; };
    const summary = await summarizeUpdate(old, fresh, "- earlier point [#2]", "", jobConfig, s => steps.push(s));
    assert.equal(summary.text, "### What's new\n- new point [#3]");
    assert.match(prompt, /<earlier>\n- earlier point \[#2\]\n<\/earlier>/);
    assert.match(prompt, /^\* \[#3\] \[\d{4}-\d\d-\d\d\] u5: message 5$/m, "new messages carry on from the old numbers");
    assert.match(prompt, /^\[#4\] \[\d{4}-\d\d-\d\d\] u6: message 6$/m);
    assert.doesNotMatch(prompt, /\[#1\] \[/);
    assert.match(prompt, /only the ones that are new since the last summary/);
    assert.equal(steps.at(-1), "Updating the summary with 1 match + 1 around them");
    assert.equal(linkCitations("[#3]", merged.messages, "9"), "[#3](https://discord.com/channels/9/555/1005)");

    g.__restGet = async () => ({ status: 200, body: { total_results: 1, messages: [[msg(2)]] } });
    assert.equal(await gatherNewDigest(params, old, since, jobConfig, () => { }), null, "nothing new");
});

await test("refresh for a catch-up only keeps messages newer than the newest it had", async () => {
    const old: Gathered = { ...oldDigest(), kind: "catchup", terms: [], source: "the latest messages in the Discord channel #recruiting" };
    const params = { channelId: "555", channelName: "recruiting", count: 3 };

    g.__restGet = async () => ({ status: 200, body: [msg(4), msg(3), msg(2)] });
    const fresh = await gatherNewCatchup(params, old, jobConfig, () => { });
    assert.deepEqual(fresh?.messages.map(m => m.id), ["1003", "1004"]);
    assert.deepEqual(fresh?.notes, []);

    g.__restGet = async () => ({ status: 200, body: [msg(9), msg(8), msg(7)] });
    const lots = await gatherNewCatchup(params, old, jobConfig, () => { });
    assert.deepEqual(lots?.notes, ["There were more than 3 new messages, so only the latest 3 got read."]);

    g.__restGet = async () => ({ status: 200, body: [msg(2), msg(1)] });
    assert.equal(await gatherNewCatchup(params, old, jobConfig, () => { }), null);
});

await test("linkCitations", () => {
    const ms = found(5);
    const out = linkCitations("- a [#1]\n- b [#2][#5]\n- c [#3, #4]\n- d [#9]\n- e [#2](already)", ms, "G");
    assert.equal(out,
        "- a [#1](https://discord.com/channels/G/777/9000)\n" +
        "- b [#2](https://discord.com/channels/G/777/9001)[#5](https://discord.com/channels/G/777/9004)\n" +
        "- c [#3](https://discord.com/channels/G/777/9002) [#4](https://discord.com/channels/G/777/9003)\n" +
        "- d \n" +
        "- e [#2](already)");
});

// The settings page hands isValid the text from the box, so "20" has to count as 20
await test("number settings accept typed text", () => {
    const pages = settings.def.maxPages.isValid;
    assert.equal(pages("20"), true);
    assert.equal(pages(20), true);
    assert.equal(pages("40"), true);
    assert.equal(pages("41"), "Pick a whole number from 1 to 40");
    assert.equal(pages("0"), "Pick a whole number from 1 to 40");
    assert.equal(pages("2.5"), "Pick a whole number from 1 to 40");
    assert.equal(pages(""), "Pick a whole number from 1 to 40");
    assert.equal(settings.def.contextMessages.isValid("0"), true);
    assert.equal(settings.def.contextSpots.isValid("30"), true);
    assert.equal(settings.def.batchSize.isValid("1500"), true);
});

console.log(`\n${passed} passed`);
