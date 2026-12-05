/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./setup";

import assert from "node:assert/strict";

import { addContext } from "../context";
import { fetchRecent } from "../history";
import { FoundMessage, groupConversations, readableContent, toFoundMessage } from "../messages";
import { FetchError, searchGuild, searchTerms, splitTerms } from "../search";
import { digestTask, linkCitations, splitMessage, summarize, SummaryError } from "../summarize";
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
    assert.equal(progress.length, 1);
    assert.match(progress[0], /3 batches/);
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

await test("splitMessage", () => {
    assert.deepEqual(splitMessage("short"), ["short"]);
    const lines = Array.from({ length: 100 }, (_, i) => `- bullet number ${i} ` + "x".repeat(40));
    const parts = splitMessage(lines.join("\n"));
    assert.ok(parts.length > 1);
    for (const p of parts) assert.ok(p.length <= 1900, "part too long " + p.length);
    assert.equal(parts.join("\n"), lines.join("\n"), "nothing lost, split on newlines");
    const huge = splitMessage("intro\n" + "y".repeat(4000) + "\noutro");
    for (const p of huge) assert.ok(p.length <= 1900);
    assert.ok(huge.join("").replace(/\n/g, "") === "intro" + "y".repeat(4000) + "outro", "huge line content preserved");
});

console.log(`\n${passed} passed`);
