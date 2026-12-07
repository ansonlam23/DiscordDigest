# DiscordDigest

A [Vencord](https://github.com/Vendicated/Vencord) userplugin that searches a server for a topic and has an AI model summarize what people said about it. Think of it as Discord's search bar plus someone who reads all the results for you.

It runs on free models through [OpenRouter](https://openrouter.ai), so all you need is a free API key.

```
/digest query:summer internship
/digest query:career fair, job fair, cfair question:which companies are coming?
/digest query:onsite question:what did people get asked in the final round?
/digest query:deadline channel:#announcements days:30
/catchup count:200
```

Results show up in a small floating panel that only you can see. Nothing gets posted to the channel, and nothing runs in the background: it only touches Discord's API when you start a search.

## Before you install

- The messages you search get sent to OpenRouter and whichever model provider serves the request. Free endpoints on OpenRouter can log prompts and may train on them. Those are other people's messages, so think twice before using it on private or sensitive servers.
- Client mods are against Discord's Terms of Service. This plugin makes the same search requests Discord's own search bar makes, a few pages at a time with a pause in between, but use it at your own risk.
- Desktop only (it needs Vencord's native helpers for the HTTP request, which the browser extension doesn't have).

## Install

You need [Node.js](https://nodejs.org) 22+ and git. Vencord pins its pnpm version, so the commands below use `npx pnpm@<version>` to avoid fighting with whatever pnpm you have installed. Check `packageManager` in Vencord's `package.json` if the version below is out of date.

```sh
git clone https://github.com/Vendicated/Vencord
cd Vencord
git clone https://github.com/ansonlam23/DiscordDigest src/userplugins/discordDigest

npx pnpm@12.15.0 install
npx pnpm@12.15.0 build
npx pnpm@12.15.0 inject
```

On a Mac, use Vesktop instead of `inject` (see below). Discord's Mac app moved its files in late 2026, and patching the new layout breaks Discord's code signature, so macOS refuses to open it ("Discord is damaged and can't be opened"). It's tracked in [Vencord#4866](https://github.com/Vendicated/Vencord/issues/4866).

`inject` asks which Discord install to patch. Fully quit Discord first (Cmd+Q on a Mac, not just closing the window), then open it again afterwards. On macOS your terminal may need App Management permission (System Settings > Privacy & Security) to modify Discord.app.

Then in Discord: Settings > Vencord > Plugins, search for DiscordDigest, and turn it on.

### With Vesktop

[Vesktop](https://vesktop.dev) is Vencord's own Discord app, with Vencord built in. It doesn't patch anything, so Discord updates and code signing don't affect it.

1. Install Vesktop and log in.
2. Settings > Vesktop Settings > Open Developer Settings > Vencord Location, and pick the `dist` folder inside your Vencord clone. Run `npx pnpm@12.15.0 build` first so it exists.
3. Restart Vesktop, then turn on DiscordDigest in Settings > Vencord > Plugins.

After that, rebuilding and restarting Vesktop is all an update takes.

To update later, `git pull` in both folders and run the build again. Discord picks up the new build after a restart (Cmd+R reloads the renderer, but changes to `native.ts` need a full restart).

## Set up OpenRouter

1. Make an account at [openrouter.ai](https://openrouter.ai) and create a key at [openrouter.ai/keys](https://openrouter.ai/keys).
2. Paste it into the plugin's settings (the cog next to DiscordDigest).
3. If replies fail with something about a "data policy", go to [openrouter.ai/settings/privacy](https://openrouter.ai/settings/privacy) and allow free endpoints. Most free models need it.

## The panel

Open it with the magnifying glass button next to the GIF and emoji buttons, or with **Cmd+Shift+S** (**Ctrl+Shift+S** on Windows and Linux). `/digest` and `/catchup` open it too.

- **Search** the server you're in for a topic, with an optional question. You can also catch up on the channel you're looking at.
- **Progress** shows as it goes (searching, matches per alternative, reading around them, summarizing), with a Cancel button.
- **Citations** like [3] are clickable. Clicking one jumps the chat to that message and leaves the panel open, and hovering shows a preview.
- **Follow-up questions** go in the box under the summary. They reuse the messages already found, so they cost one model request and no Discord requests.
- **Comparisons** come back as a table when you ask for one ("compare X vs Y", "put it in a chart"), with the sources in the last column.
- **History** saves your digests on this computer, so they're still there after a restart, follow-ups and clickable citations included. See [Saved history](#saved-history).
- **Refresh** looks for messages posted since you last checked and updates the summary with just those. When nothing's new, it says so and doesn't use a model request.
- **Copy** puts the summary on your clipboard with the citations turned into message links, ready to paste somewhere.

Drag the header to move it and either bottom corner to resize it. It remembers where you left it. The minus button tucks it into a small tab, which keeps showing progress while a digest runs. The panel stays put while you switch servers and channels, so you can click through citations without losing it.

## Commands

### /digest

Searches the server you're in and summarizes what people said about it. It doesn't read the latest N messages (that's `/catchup`). It runs Discord's search, so a topic buried under weeks of unrelated chat still gets found.

It works in four steps:

1. **Search, including other spellings.** Discord's search only returns messages that contain every word, so `career fair` misses someone who wrote "cfair". The first time you search something, the plugin asks the model how else people write it (abbreviations, nicknames, the full name, spacing and punctuation variants) and searches those too. That's one free request, and the answer is remembered, so searching the same thing again doesn't ask again. The variants show up as chips under the search box once they're known, and you can remove any that pull in the wrong thing. You can also list your own alternatives in `query`, separated by commas. The panel shows how many matches each search found, so you can tell which ones are pulling their weight.
2. **Read around each match.** The answer is often a reply that doesn't repeat the search words, like "yeah it's in the union ballroom this year". So for each match it also reads the 10 messages before and after it. It starts with the newest matches, and matches close together share one read, so a long thread about the topic costs one request. It reads around up to 15 spots by default.
3. **Skip the filler.** Emoji-only messages, "lol"s, one-letter replies, the same long message posted twice, and bots chiming in around the matches get left out before anything goes to the model. Search matches are always kept, and so are short answers like "yes" or "5". You can turn this off with the Skip filler setting.
4. **Summarize.** Messages get grouped into conversations by channel, with the actual matches flagged, so the model can tell the hits from the chatter around them. Replies keep track of which message they answer.

| Option | What it does |
| --- | --- |
| `query` | What to search for. Matches whole words, like Discord's search bar. Separate alternatives with commas. Required. |
| `question` | Ask something specific instead of getting a general summary. |
| `channel` | Only search one channel. |
| `from` | Only messages from one person. |
| `days` | Only messages from the last N days. |
| `context` | Set to False to skip reading around the matches. Faster, but misses replies. |
| `variants` | Set to False to search only exactly what you typed. |
| `deep` | Use the "Deep models" setting instead of the normal one. |

The general summary pulls out dates and timelines, process steps, what people reported (interview questions, results, offers, invites) and anything that contradicts something else. It leans on recent messages since older info goes stale.

To ask more about the same messages, use the follow-up box in the panel. Running the same search again within 10 minutes also reuses the results instead of hitting Discord again.

### /catchup

Summarizes the latest messages in the current channel. Works in DMs too.

| Option | What it does |
| --- | --- |
| `count` | How many recent messages to read, 10 to 500. Defaults to 100. |
| `question` | Ask something specific about them. |
| `deep` | Use the "Deep models" setting. |

## Settings

The gear in the panel's header opens these. You can also get there through Settings > Vencord > Plugins > DiscordDigest.

| Setting | Default | Notes |
| --- | --- | --- |
| OpenRouter API key | empty | Stored in your local Vencord settings file. If you use Vencord's cloud settings sync, it goes along with the rest of your settings. |
| Models | `nvidia/nemotron-3.5-super-vl:free, baidu/ernie-5.5-flash-preview:free, nvidia/nemotron-3.5-lightning:free` | Tried in order. If one is overloaded, stuck for 2 minutes, or down, the next one gets the request. |
| Deep models | `nvidia/nemotron-3-ultra-550b-a55b:free, nvidia/nemotron-3.5-super-vl:free` | A bigger free model by default. If you have OpenRouter credits, something like `anthropic/claude-sonnet-5.5` works here (a 200 message digest costs a few cents). |
| Max search pages | 8 | 25 results per page, so the newest 200 matches by default. Up to 40. Counted separately for each alternative in `query`. |
| Surrounding messages | 10 | How many messages to read before and after each match. 0 turns it off. |
| Spots to read around | 15 | The most matches it reads around, newest first. Each is one request to Discord, a second apart. |
| Messages per AI call | 1000 | Past this, it summarizes in batches and merges them, which uses more free requests. Lower it if summaries come back cut off. |
| Skip filler | on | Leaves out messages that add nothing before they go to the model. Search matches are always kept. |
| Link sources | on | The model cites message numbers and they turn into links that jump to the original message. |

Keep the normal model list to `:free` models. If you put a paid model in it, a fallback to that model gets billed. I'd also leave out `openrouter/free`: it picks a free model at random, and sometimes that's a 1.7B model that's far too small to summarize a few hundred messages.

Free models come and go on OpenRouter, and popular ones get overloaded. If the defaults stop working, pick new ones from [openrouter.ai/models?pricing=free](https://openrouter.ai/models?pricing=free). When every model fails, the error says what went wrong with each one.

Thinking (reasoning) is turned off for every request. Most free models think before answering by default, which made a digest take minutes and sometimes used up the whole reply on thinking. With it off, the default models answer a 430 message digest in 2 to 20 seconds.

## Saved history

Digests get saved in Discord's local storage on your computer (IndexedDB, through Vencord's DataStore), the same place other Vencord plugins keep their data. Nothing gets uploaded anywhere, and it works the same on Windows, macOS and Linux.

It's kept small: at most 50 digests and 4 MB, and past either limit the one you used least recently goes first. A typical digest takes 30 to 120 KB, and the panel shows the total under the history list. Very long messages get stored only as far as the model ever reads them (1500 characters). Remembered spelling variants take a few KB more. The trash icon on a digest deletes it, and Clear history deletes all of them. Saved digests hold copies of the messages they summarized, so clear them if other people use your computer.

Refresh only searches for messages newer than the last check, then sends the model the previous summary plus the new messages. That's usually a request or two to Discord instead of twenty, and a much smaller prompt. New messages get numbered after the old ones, so citations in earlier answers keep pointing at the right message.

## Free tier limits

OpenRouter allows 20 requests a minute and 50 a day on free models, or 1000 a day once you've bought $10 of credits at some point. A normal digest is one request, plus one the first time you search something new, to look up other spellings. A refresh with new messages is one request, and one with nothing new is none. Past 1000 messages (matches plus the messages around them) it summarizes in batches and then merges them, so a 2000 message digest is 3 requests. A model that fails and gets skipped still counts as a request. The small line under each summary shows how many free requests you have left today.

## How it works

1. `/digest` calls `/guilds/{id}/messages/search` through Discord's own API client once per alternative, newest first, 25 per page, waiting 1.5 seconds between requests. A 202 (server not indexed yet) or 429 gets one retry after the `retry_after` Discord sends back.
2. For the newest matches it calls `/channels/{id}/messages?around={match}`, one second apart, skipping matches that fall inside a stretch it already read. If Discord starts rate limiting, it stops there and summarizes what it has.
3. Messages get grouped into conversations (same channel, no gap over 3 hours) and formatted as `[#n] [YYYY-MM-DD] username: text`. Search matches start with `*`, replies say which message they answer, and mentions and custom emoji get turned back into readable names.
4. `native.ts` sends the prompt to OpenRouter from Discord's main process, which gets around Discord's content security policy. It falls back through your model list until one answers.
5. The panel is a small React tree mounted on its own element on top of Discord, not a patch into Discord's layout, so a Discord redesign is less likely to break it. Citations jump with Discord's own router.
6. History and spelling variants are stored with Vencord's DataStore: one record per digest plus a small index of sizes, so saving a follow-up rewrites one digest, not all of them.

## Development

The tests stub out Discord and OpenRouter, so they run in plain Node with no account or key:

```sh
node src/userplugins/discordDigest/tests/run.mjs
```

A GitHub Action builds the plugin against the latest Vencord on every push and once a week, which catches it when a Vencord API change breaks something.

## License

GPL-3.0-or-later, same as Vencord.
