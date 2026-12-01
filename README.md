# EGCS Alliance Translator

A Discord bot for multilingual game communities. Run `/set-language` once, then click **🌐 Translate** under a message. The bot sends the translation as an **Only you can see this** reply in Discord.

The bot adds one button-only reply to each new member text message in channels where it can read and reply. Translation happens when someone clicks. The button stays linked to the original message, so readers can scroll back and translate it later. The language picker uses Azure's current text translation catalog.

## Quick start

You'll need Node.js **22.13 or newer** (or Docker), permission to install an app in your Discord server, and an Azure subscription.

### 1. Set up Discord

1. Open the [Discord Developer Portal](https://discord.com/developers/applications), create a **New Application**, then open its **Bot** page. Copy the bot token using **Reset Token** if needed.
2. On the same page, enable **Server Members Intent** (for quota alerts) and **Message Content Intent** (to read messages for translation).
3. Under **Installation**, configure **Guild Install** with the `bot` and `applications.commands` scopes. Give the bot **View Channel**, **Read Message History**, and **Send Messages**. Add **Send Messages in Threads** if you want translation buttons in threads or forum posts. Channel overrides still apply. The bot does not need Administrator.
4. Use the installation link to add the bot to your server. In Discord, turn on **User Settings → Advanced → Developer Mode**, then right-click the server icon and choose **Copy Server ID**.

### 2. Set up Azure Translator

1. In the [Azure portal](https://portal.azure.com/), create a dedicated **Translator** resource and choose the **Free F0** pricing tier. F0 includes [2 million characters per month](https://azure.microsoft.com/en-us/pricing/details/translator/).
2. Open the resource's **Keys and Endpoint** page. Copy one key and the region if you chose a regional resource. For a global single-service Translator resource, leave the region blank. See the [Azure Translator quickstart](https://learn.microsoft.com/en-us/azure/ai-services/translator/quickstart-translator).

### 3. Configure and run

From the project root, copy `.env.example` to `.env`. In PowerShell, use `Copy-Item .env.example .env`. On macOS or Linux, use `cp .env.example .env`.

| Setting | Value |
| --- | --- |
| `DISCORD_TOKEN` | Bot token from the Developer Portal. |
| `DISCORD_GUILD_ID` | ID of the Discord server you installed the bot in. |
| `AZURE_TRANSLATOR_KEY` | Key from your Azure Translator resource. |
| `AZURE_TRANSLATOR_REGION` | Azure region code for a regional resource. Leave blank for a global single-service resource. |
| `QUOTA_RESET_DAY` | UTC day of the month for the bot's quota reset, from 1 to 28. Defaults to 1. Verify the day for your Azure resource. |

```sh
npm ci
node --env-file=.env src/bot.mjs
```

Wait for `Alliance translator ready`. Run `/set-language English` by selecting or typing **English** in the language field, then have someone post `Ciao, come stai?` in a channel the bot can access. Click **Translate** on its reply and check that the result is private. To test edits, have the author change the original message and click the same button again.

## Commands

| Command | What it does |
| --- | --- |
| `/set-language language:English` | Saves your preferred language for Translate buttons. Select any supported language or enter its name or code. |
| `/exclude channel:#channel` | Admin only. Turns off translation in the selected channel and its threads. Existing buttons stay visible but stop translating. |
| `/include channel:#channel` | Admin only. Clears the selected channel's exclusion. A thread still follows an excluded parent. |
| **Apps → Translate** | Right-click or long-press an older message to translate it without a button, or choose a different language for that message. |

Translation is on by default wherever the bot can read and reply. Channel exclusions and language preferences survive restarts.

## Docker deployment

```sh
docker build -t egcs-translator .
docker run -d --name egcs-translator --restart unless-stopped --env-file .env -v egcs-data:/app/data egcs-translator
docker logs -f egcs-translator
```

Run one instance per bot with persistent storage. The named volume holds the SQLite database for language preferences, channel exclusions, cached translations, and quota tracking. No inbound port is required.

## Usage, caching, and privacy

- The first request for a given message version and language sends the selected text to Azure. Opening the same translation again within seven days uses the cache. Editing the original creates a new cache entry on the next click.
- The bot stores translated text for up to seven days of cache use, then removes expired entries during its periodic cleanup or next startup. It does not store original message text in SQLite.
- The bot tracks its own character usage. Use a dedicated F0 resource so that other apps do not consume the same Azure allowance. The bot conservatively counts attempted requests and reports its configured reset date.
- Server administrators get Discord DMs when usage reaches 80%, 95%, and 100%, provided they can receive DMs from the bot. At the cap, cached translations still work.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Commands are missing | Confirm the app is installed in the server with `applications.commands`, the server ID matches, and the bot logged that it is ready. |
| Messages get no button | Check channel permissions, **Message Content Intent**, and whether the channel or its parent is excluded. The bot adds buttons to new member text messages. |
| Translation is unavailable | Check the Azure key, region, F0 resource, and bot logs. |
| Quota alerts do not arrive | Check **Server Members Intent**, the recipient's Administrator permission, and Discord DM settings. |

Run local checks with `npm test`.

## Publishing a fork or copy

Commit `.env.example` with empty credential fields. Keep `.env`, the `data/` directory, and `node_modules/` local. They are already in `.gitignore`. Check the files staged for your first commit, especially any additional env files, logs, or SQLite backups you created.
