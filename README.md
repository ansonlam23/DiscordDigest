# DiscordDigest

A [Vencord](https://github.com/Vendicated/Vencord) userplugin that searches a server for a topic and has an AI model summarize what people said about it. Think of it as Discord's search bar plus someone who reads all the results for you.

It runs on free models through [OpenRouter](https://openrouter.ai), so all you need is a free API key.

```
/digest query:summer internship
/digest query:onsite question:what did people get asked in the final round?
/digest query:deadline channel:#announcements days:30
/catchup count:200
```

Replies are only visible to you (they're local messages, like Vencord's other commands), and nothing runs in the background. It only touches Discord's API when you run a command.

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

`inject` asks which Discord install to patch. Fully quit Discord first (Cmd+Q on a Mac, not just closing the window), then open it again afterwards. On macOS your terminal may need App Management permission (System Settings > Privacy & Security) to modify Discord.app.

Then in Discord: Settings > Vencord > Plugins, search for DiscordDigest, and turn it on.

To update later, `git pull` in both folders and run the build again. Discord picks up the new build after a restart (Cmd+R reloads the renderer, but changes to `native.ts` need a full restart).

## Set up OpenRouter

1. Make an account at [openrouter.ai](https://openrouter.ai) and create a key at [openrouter.ai/keys](https://openrouter.ai/keys).
2. Paste it into the plugin's settings (the cog next to DiscordDigest).
3. If replies fail with something about a "data policy", go to [openrouter.ai/settings/privacy](https://openrouter.ai/settings/privacy) and allow free endpoints. Most free models need it.

## Commands

### /digest

Searches the server you're in and summarizes the matches.

| Option | What it does |
| --- | --- |
| `query` | What to search for. Same rules as Discord's search bar, so it matches whole words. Required. |
| `question` | Ask something specific instead of getting a general summary. |
| `channel` | Only search one channel. |
| `from` | Only messages from one person. |
| `days` | Only messages from the last N days. |
| `deep` | Use the "Deep models" setting instead of the normal one. |

The general summary pulls out dates and timelines, process steps, what people reported (interview questions, results, offers, invites) and anything that contradicts something else. It leans on recent messages since older info goes stale.

If you run `/digest` again with the same query within 10 minutes (say, to ask a follow-up question), it reuses the search instead of hitting Discord again.

### /catchup

Summarizes the latest messages in the current channel. Works in DMs too.

| Option | What it does |
| --- | --- |
| `count` | How many recent messages to read, 10 to 500. Defaults to 100. |
| `question` | Ask something specific about them. |
| `deep` | Use the "Deep models" setting. |

## Settings

| Setting | Default | Notes |
| --- | --- | --- |
| OpenRouter API key | empty | Stored in your local Vencord settings file. If you use Vencord's cloud settings sync, it goes along with the rest of your settings. |
| Models | `google/gemma-4-31b-it:free, openrouter/free` | Tried in order. If one is rate limited or down, the next one gets the request. |
| Deep models | `nvidia/nemotron-3-ultra-550b-a55b:free, openrouter/free` | A bigger free model by default. If you have OpenRouter credits, something like `anthropic/claude-sonnet-5.5` works here (a 200 message digest costs a few cents). |
| Max search pages | 8 | 25 messages per page, so 200 messages by default. Up to 40. |
| Link sources | on | The model cites message numbers and they turn into links that jump to the original message. |

Keep the normal model list to `:free` models (or `openrouter/free`). If you put a paid model in it, a fallback to that model gets billed.

Free models come and go on OpenRouter. If the defaults stop working, pick new ones from [openrouter.ai/models?pricing=free](https://openrouter.ai/models?pricing=free).

## Free tier limits

OpenRouter allows 20 requests a minute and 50 a day on free models, or 1000 a day once you've bought $10 of credits at some point. A normal digest is one request. Past 200 messages it summarizes in batches of 150 and then merges them, so a 1000 message search is 8 requests. The small line under each summary shows how many free requests you have left today.

## How it works

1. `/digest` calls `/guilds/{id}/messages/search` through Discord's own API client, newest first, 25 per page, waiting 1.5 seconds between pages. A 202 (server not indexed yet) or 429 gets one retry after the `retry_after` Discord sends back.
2. Messages get formatted oldest first as `[#n] [YYYY-MM-DD] username: text`, with mentions and custom emoji turned back into readable names.
3. `native.ts` sends the prompt to OpenRouter from Discord's main process, which gets around Discord's content security policy. It falls back through your model list until one answers.
4. Replies longer than 1900 characters get split across several messages.

## Development

The tests stub out Discord and OpenRouter, so they run in plain Node with no account or key:

```sh
node src/userplugins/discordDigest/tests/run.mjs
```

A GitHub Action builds the plugin against the latest Vencord on every push and once a week, which catches it when a Vencord API change breaks something.

## License

GPL-3.0-or-later, same as Vencord.
