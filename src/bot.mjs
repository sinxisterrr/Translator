import { mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import {
  ApplicationCommandOptionType, ApplicationCommandType, ButtonStyle, ChannelType, Client, ComponentType, Events,
  GatewayIntentBits, MessageFlags, PermissionFlagsBits, TextInputStyle,
} from 'discord.js';
import {
  azureProvider, LIMIT, openState, quotaPeriod, QuotaExceeded, THRESHOLDS, translationService,
} from './translation.mjs';

const guildId = process.env.DISCORD_GUILD_ID;
const token = process.env.DISCORD_TOKEN;
const key = process.env.AZURE_TRANSLATOR_KEY;
const resetDay = Number(process.env.QUOTA_RESET_DAY ?? 1);
if (!token || !guildId || !key || !Number.isInteger(resetDay) || resetDay < 1 || resetDay > 28) {
  throw new Error('Set DISCORD_TOKEN, DISCORD_GUILD_ID, AZURE_TRANSLATOR_KEY and a QUOTA_RESET_DAY from 1 to 28.');
}

mkdirSync('data', { recursive: true });
const state = openState('data/bot.sqlite');
const provider = azureProvider(key, process.env.AZURE_TRANSLATOR_REGION);
const translate = translationService(state, provider, resetDay);
const client = new Client({ intents: [
  GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildMessages,
  GatewayIntentBits.MessageContent,
] });
const sessions = new Map();
const pickerTTL = 15 * 60_000;
const ephemeral = MessageFlags.Ephemeral;
const noMentions = { parse: [] };
const translateButton = 'translate-source';
const channelTypes = [
  ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildVoice, ChannelType.GuildStageVoice,
  ChannelType.GuildForum, ChannelType.GuildMedia, ChannelType.PublicThread, ChannelType.PrivateThread,
  ChannelType.AnnouncementThread,
];
const flags = { it: '🇮🇹', en: '🇬🇧', es: '🇪🇸', fr: '🇫🇷' };
const number = new Intl.NumberFormat('en-US');
let languages;
let languagesUntil = 0;
let languageRequest;
let checkingAlerts = false;

async function getLanguages() {
  if (languages && Date.now() < languagesUntil) return languages;
  languageRequest ??= provider.languages().then(list => {
    if (!list.length) throw new Error('Azure returned no text languages');
    languages = list.sort((a, b) => a.name.localeCompare(b.name, 'en'));
    languagesUntil = Date.now() + 24 * 60 * 60_000;
    return languages;
  }).catch(error => {
    if (languages) return languages;
    throw error;
  }).finally(() => { languageRequest = undefined; });
  return languageRequest;
}

function matchingLanguages({ list, query }) {
  return query ? list.filter(lang =>
    [lang.name, lang.nativeName, lang.code].some(value => value?.toLowerCase().includes(query))) : list;
}

function resolveLanguage(list, value) {
  const query = value.trim().toLowerCase();
  return list.find(lang => [lang.code, lang.name, lang.nativeName]
    .some(name => name?.toLowerCase() === query));
}

async function handleLanguageCommand(interaction) {
  const isSearch = interaction.isAutocomplete();
  if (!isSearch) await interaction.deferReply({ flags: ephemeral });
  let list;
  try {
    list = await getLanguages();
  } catch (error) {
    if (isSearch) return interaction.respond([]);
    throw error;
  }
  if (isSearch) {
    const query = interaction.options.getFocused().trim().toLowerCase();
    return interaction.respond(matchingLanguages({ list, query }).slice(0, 25).map(lang => ({
      name: (lang.name === lang.nativeName ? lang.name : `${lang.name} · ${lang.nativeName || lang.code}`).slice(0, 100),
      value: lang.code,
    })));
  }
  const language = resolveLanguage(list, interaction.options.getString('language', true));
  if (!language) return interaction.editReply('Choose a supported language from the suggestions.');
  state.setLanguage(guildId, interaction.user.id, language.code);
  return interaction.editReply(`Your Translate buttons will now use **${language.name}**.`);
}

async function handleTranslateButton(interaction) {
  const sourceId = interaction.message.reference?.messageId;
  if (!sourceId || interaction.message.author.id !== client.user.id) return;
  if (!interaction.memberPermissions?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory])) {
    return interaction.reply({ content: 'You no longer have access to the original message.', flags: ephemeral });
  }
  const code = state.language(guildId, interaction.user.id);
  if (!code) return interaction.reply({ content: 'Run `/set-language` once, then tap Translate again.', flags: ephemeral });

  await interaction.deferReply({ flags: ephemeral });
  const message = await fetchSource(interaction.channel, sourceId);
  if (translationExcluded(interaction.channel, interaction.channelId)) return interaction.editReply(exclusionMessage);
  if (!message?.content?.trim()) return interaction.editReply('The original message has no available text.');
  const result = await translate(message, code);
  return interaction.editReply({
    embeds: [{ description: result.slice(0, 4096) }],
    allowedMentions: noMentions,
  });
}

const exclusionMessage = 'Translation is turned off in this channel.';

function translationExcluded(channel, channelId) {
  return state.isExcluded(guildId, channelId, channel?.isThread?.() ? channel.parentId : undefined);
}

function handleChannelCommand(interaction) {
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    return interaction.reply({ content: 'Only server administrators can change translation settings.', flags: ephemeral });
  }
  const channel = interaction.options.getChannel('channel', true, channelTypes);
  if (interaction.commandName === 'exclude') {
    state.excludeChannel(guildId, channel.id);
    return interaction.reply({ content: `Translation turned off for <#${channel.id}> and its threads.`,
      flags: ephemeral, allowedMentions: noMentions });
  }
  state.includeChannel(guildId, channel.id);
  const parentId = channel.parentId ?? channel.parent_id;
  const inherited = parentId && state.isExcluded(guildId, parentId);
  const content = inherited
    ? `Removed the exception for <#${channel.id}>. Its parent <#${parentId}> still has translation turned off.`
    : `Translation is on for <#${channel.id}>.`;
  return interaction.reply({ content, flags: ephemeral, allowedMentions: noMentions });
}

async function fetchSource(channel, sourceId) {
  return channel?.messages.fetch({ message: sourceId, force: true }).catch(error => {
    if ([10008, 50001, 50013].includes(error.code)) return undefined;
    throw error;
  });
}

function picker(id, session) {
  const { list, page, query } = session;
  const choices = matchingLanguages(session);
  const pageCount = Math.ceil(choices.length / 25);
  const button = (action, label, disabled = false, emoji) => ({
    type: ComponentType.Button, style: ButtonStyle.Secondary,
    custom_id: `t:${id}:${action}`, label, disabled, ...(emoji && { emoji: { name: emoji } }),
  });
  const row = (...components) => ({ type: ComponentType.ActionRow, components });
  const quick = Object.keys(flags).filter(code => list.some(lang => lang.code === code));
  const menu = row({
    type: ComponentType.StringSelect, custom_id: `t:${id}:choose`,
    placeholder: `${query ? 'Search results' : 'All languages'} · ${page + 1}/${pageCount}`,
    options: choices.slice(page * 25, (page + 1) * 25).map(lang => ({
      label: lang.name.slice(0, 100), value: lang.code,
      ...(lang.nativeName && lang.nativeName !== lang.name && { description: lang.nativeName.slice(0, 100) }),
    })),
  });
  return [
    ...(quick.length ? [row(...quick.map(code =>
      button(`lang-${code}`, list.find(lang => lang.code === code).name, false, flags[code])))] : []),
    ...(choices.length ? [menu] : []),
    row(button('search', choices.length ? 'Search languages' : 'No matches · Search again'),
      ...(query ? [button('clear', 'Clear search')] : []),
      ...(pageCount > 1 ? [button('prev', 'Previous', page === 0),
        button('next', 'Next', page === pageCount - 1)] : [])),
  ];
}

async function checkAlerts() {
  if (checkingAlerts) return;
  checkingAlerts = true;
  try {
    const { key: period, reset } = quotaPeriod(Date.now(), resetDay);
    const used = state.used(period);
    const pending = THRESHOLDS.filter(level => used >= level && !state.batch(period, level));
    if (!pending.length) return;
    const threshold = pending.at(-1);
    const guild = await client.guilds.fetch(guildId);
    const members = await guild.members.fetch();
    for (const member of members.values()) {
      if (member.user.bot || !member.permissions.has(PermissionFlagsBits.Administrator)) continue;
      if (state.notified(period, threshold, member.id)) continue;
      try {
        await member.send({
          content: `**${guild.name} · translation quota**\n${number.format(used)} of ${number.format(LIMIT)} free characters used by this bot. Resets <t:${Math.floor(reset.getTime() / 1000)}:F>.`,
          allowedMentions: noMentions,
        });
        state.notify(period, threshold, member.id);
      } catch (error) {
        if (error.code !== 50007) throw error;
        console.warn(`Admin ${member.id} cannot receive Discord DMs`);
        state.notify(period, threshold, member.id);
      }
    }
    for (const level of pending) state.finishBatch(period, level);
  } catch (error) {
    console.warn('Quota alert delivery:', error.code ?? error.name);
  } finally {
    checkingAlerts = false;
  }
}

async function handle(interaction) {
  if (interaction.guildId !== guildId) return;
  if ((interaction.isChatInputCommand() || interaction.isAutocomplete()) && interaction.commandName === 'set-language') {
    return handleLanguageCommand(interaction);
  }
  if (interaction.isChatInputCommand() && ['exclude', 'include'].includes(interaction.commandName)) {
    return handleChannelCommand(interaction);
  }
  const isTranslate = (interaction.isMessageContextMenuCommand() && interaction.commandName === 'Translate') ||
    (interaction.isMessageComponent() && (interaction.customId === translateButton || interaction.customId.startsWith('t:'))) ||
    (interaction.isModalSubmit() && interaction.customId.startsWith('t:'));
  if (isTranslate && translationExcluded(interaction.channel, interaction.channelId)) {
    return interaction.reply({ content: exclusionMessage, flags: ephemeral });
  }
  if (interaction.isButton() && interaction.customId === translateButton) return handleTranslateButton(interaction);
  if (interaction.isMessageContextMenuCommand() && interaction.commandName === 'Translate') {
    if (!interaction.targetMessage.content?.trim()) {
      return interaction.reply({ content: 'This message has no text to translate.', flags: ephemeral });
    }
    await interaction.deferReply({ flags: ephemeral });
    const list = await getLanguages();
    const id = randomUUID();
    const session = {
      owner: interaction.user.id, channel: interaction.channelId, message: interaction.targetId,
      page: 0, list, selection: 0, expires: Date.now() + pickerTTL,
    };
    sessions.set(id, session);
    return interaction.editReply({ content: 'Choose a language · Scegli una lingua', components: picker(id, session) });
  }
  if (!(interaction.isMessageComponent() || interaction.isModalSubmit()) ||
      !interaction.customId.startsWith('t:')) return;
  const [, id, action] = interaction.customId.split(':');
  const session = sessions.get(id);
  if (!session || session.expires <= Date.now() || session.owner !== interaction.user.id ||
      session.channel !== interaction.channelId) {
    return interaction.reply({ content: 'Open Translate on the original message to get a fresh picker.', flags: ephemeral });
  }
  if (action === 'search' && interaction.isButton()) {
    return interaction.showModal({
      customId: `t:${id}:filter`, title: 'Search languages',
      components: [{ type: ComponentType.ActionRow, components: [{
        type: ComponentType.TextInput, custom_id: 'language', style: TextInputStyle.Short,
        label: 'Language name or code', max_length: 50, required: true,
      }] }],
    });
  }
  if (action === 'filter' && interaction.isModalSubmit() && interaction.isFromMessage()) {
    session.query = interaction.fields.getTextInputValue('language').trim().toLowerCase();
    session.page = 0;
    return interaction.update({ components: picker(id, session) });
  }
  if (action === 'clear') {
    session.query = '';
    session.page = 0;
    return interaction.update({ components: picker(id, session) });
  }
  if (action === 'prev' || action === 'next') {
    const lastPage = Math.ceil(matchingLanguages(session).length / 25) - 1;
    session.page = Math.max(0, Math.min(lastPage, session.page + (action === 'next' ? 1 : -1)));
    return interaction.update({ components: picker(id, session) });
  }
  const code = interaction.isStringSelectMenu() ? interaction.values[0] : action.slice(5);
  const language = session.list.find(lang => lang.code === code);
  if (!language) return interaction.reply({ content: 'Choose a supported language.', flags: ephemeral });

  const selection = ++session.selection;
  await interaction.deferUpdate();
  let result;
  if (!interaction.memberPermissions?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory])) {
    result = 'You no longer have access to the original message.';
  } else {
    const message = await fetchSource(interaction.channel, session.message);
    if (translationExcluded(interaction.channel, interaction.channelId)) {
      result = exclusionMessage;
    } else if (!message?.content?.trim()) {
      result = 'The original message has no available text.';
    } else {
      result = await translate(message, code);
    }
  }
  if (selection !== session.selection) return;
  const heading = `**${language.name}** · [Original message](https://discord.com/channels/${guildId}/${session.channel}/${session.message})`;
  return interaction.editReply({
    content: heading, embeds: [{ description: result.slice(0, 4096) }],
    components: picker(id, session), allowedMentions: noMentions,
  });
}

client.on(Events.InteractionCreate, interaction => {
  void handle(interaction).catch(async error => {
    console.warn('Translation interaction:', error.code ?? error.message);
    const content = error instanceof QuotaExceeded
      ? 'The monthly translation allowance is exhausted. Previously cached translations still work.'
      : 'Translation is temporarily unavailable. Try again shortly.';
    const reply = { content, flags: ephemeral, allowedMentions: noMentions };
    if (interaction.isMessageComponent() && interaction.deferred && interaction.customId !== translateButton) await interaction.followUp(reply);
    else if (interaction.deferred) await interaction.editReply({ content, allowedMentions: noMentions });
    else if (interaction.isRepliable() && !interaction.replied) await interaction.reply(reply);
  }).catch(error => console.warn('Discord response:', error.code ?? error.name));
});

client.on(Events.MessageCreate, message => {
  if (message.guildId !== guildId || translationExcluded(message.channel, message.channelId) ||
      message.author.bot || message.webhookId || message.system || !message.content.trim()) return;
  const sendPermission = message.channel.isThread() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages;
  if (!message.channel.permissionsFor(client.user)?.has([
    PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory, sendPermission,
  ])) return;
  void message.reply({
    components: [{
      type: ComponentType.ActionRow,
      components: [{ type: ComponentType.Button, style: ButtonStyle.Secondary,
        custom_id: translateButton, emoji: { name: '🌐' }, label: 'Translate' }],
    }],
    allowedMentions: { ...noMentions, repliedUser: false },
    failIfNotExists: true,
  }).catch(error => {
    if (error.code !== 10008) console.warn('Could not attach Translate button:', error.code ?? error.name);
  });
});

client.once(Events.ClientReady, async ready => {
  try {
    const guild = await ready.guilds.fetch(guildId);
    await guild.commands.create({
      name: 'Translate', nameLocalizations: { it: 'Traduci' },
      type: ApplicationCommandType.Message,
    });
    for (const [name, description] of [
      ['exclude', 'Turn off translation for a channel'],
      ['include', 'Turn translation back on for a channel'],
    ]) {
      await guild.commands.create({
        name, description, type: ApplicationCommandType.ChatInput,
        defaultMemberPermissions: PermissionFlagsBits.Administrator,
        options: [{ type: ApplicationCommandOptionType.Channel, name: 'channel',
          description: 'The channel to change', required: true, channelTypes }],
      });
    }
    await guild.commands.create({
      name: 'set-language', description: 'Choose the language for your Translate buttons',
      type: ApplicationCommandType.ChatInput,
      options: [{ type: ApplicationCommandOptionType.String, name: 'language',
        description: 'Your preferred translation language', required: true, autocomplete: true }],
    });
    void getLanguages().catch(error => console.warn('Could not load the language catalog:', error.name));
    console.log('Alliance translator ready');
    const maintain = () => {
      const now = Date.now();
      state.sweep(now);
      for (const [id, session] of sessions) if (session.expires <= now) sessions.delete(id);
      void checkAlerts();
    };
    maintain();
    setInterval(maintain, 60_000).unref();
  } catch (error) {
    console.error('Discord setup failed:', error.code ?? error.name);
    ready.destroy();
    process.exitCode = 1;
  }
});

await client.login(token);
