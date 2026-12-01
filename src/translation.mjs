import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export const LIMIT = 2_000_000;
export const THRESHOLDS = [1_600_000, 1_900_000, LIMIT];
export const CACHE_TTL = 7 * 24 * 60 * 60 * 1000;

export function quotaPeriod(now, day) {
  const date = new Date(now);
  const month = date.getUTCMonth() - (date.getUTCDate() < day ? 1 : 0);
  const start = new Date(Date.UTC(date.getUTCFullYear(), month, day));
  const reset = new Date(Date.UTC(date.getUTCFullYear(), month + 1, day));
  return { key: start.toISOString().slice(0, 10), reset };
}

export function openState(filename) {
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS cache (key TEXT PRIMARY KEY, text TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS cache_expiry ON cache(expires);
    CREATE TABLE IF NOT EXISTS usage (period TEXT PRIMARY KEY, used INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS notified (period TEXT, threshold INTEGER, recipient TEXT,
      PRIMARY KEY(period, threshold, recipient));
    CREATE TABLE IF NOT EXISTS alert_batches (period TEXT, threshold INTEGER, PRIMARY KEY(period, threshold));
    CREATE TABLE IF NOT EXISTS preferences (guild TEXT, member TEXT, language TEXT NOT NULL,
      PRIMARY KEY(guild, member));
    CREATE TABLE IF NOT EXISTS excluded_channels (guild TEXT, channel TEXT,
      PRIMARY KEY(guild, channel));
  `);
  const usage = db.prepare('SELECT used FROM usage WHERE period = ?');
  const reserve = db.prepare(`INSERT INTO usage VALUES (?, ?)
    ON CONFLICT(period) DO UPDATE SET used = used + excluded.used
    WHERE used + excluded.used <= ? RETURNING used`);
  const get = db.prepare('SELECT text FROM cache WHERE key = ? AND expires > ?');
  const put = db.prepare('INSERT OR REPLACE INTO cache VALUES (?, ?, ?)');
  const sweep = db.prepare('DELETE FROM cache WHERE expires <= ?');
  const notified = db.prepare('SELECT 1 FROM notified WHERE period = ? AND threshold = ? AND recipient = ?');
  const notify = db.prepare('INSERT OR IGNORE INTO notified VALUES (?, ?, ?)');
  const batch = db.prepare('SELECT 1 FROM alert_batches WHERE period = ? AND threshold = ?');
  const finishBatch = db.prepare('INSERT OR IGNORE INTO alert_batches VALUES (?, ?)');
  const preference = db.prepare('SELECT language FROM preferences WHERE guild = ? AND member = ?');
  const setPreference = db.prepare('INSERT OR REPLACE INTO preferences VALUES (?, ?, ?)');
  const excluded = db.prepare('SELECT 1 FROM excluded_channels WHERE guild = ? AND channel = ?');
  const exclude = db.prepare('INSERT OR IGNORE INTO excluded_channels VALUES (?, ?)');
  const include = db.prepare('DELETE FROM excluded_channels WHERE guild = ? AND channel = ?');
  return {
    db,
    used: period => usage.get(period)?.used ?? 0,
    reserve: (period, count) => count <= LIMIT && Boolean(reserve.get(period, count, LIMIT)),
    get: (key, now) => get.get(key, now)?.text,
    put: (key, text, now) => put.run(key, text, now + CACHE_TTL),
    sweep: now => sweep.run(now),
    notified: (...args) => Boolean(notified.get(...args)),
    notify: (...args) => notify.run(...args),
    batch: (...args) => Boolean(batch.get(...args)),
    finishBatch: (...args) => finishBatch.run(...args),
    language: (guild, member) => preference.get(guild, member)?.language,
    setLanguage: (...args) => setPreference.run(...args),
    isExcluded: (guild, channel, parentChannel) =>
      Boolean(excluded.get(guild, channel) || (parentChannel && excluded.get(guild, parentChannel))),
    excludeChannel: (guild, channel) => exclude.run(guild, channel),
    includeChannel: (guild, channel) => include.run(guild, channel),
  };
}

export function azureProvider(key, region) {
  const endpoint = 'https://api.cognitive.microsofttranslator.com';
  return {
    async languages() {
      const response = await fetch(endpoint + '/languages?api-version=3.0&scope=translation', {
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error(`Azure language list HTTP ${response.status}`);
      const { translation } = await response.json();
      return Object.entries(translation).map(([code, details]) => ({ code, ...details }));
    },
    async translate(text, target) {
      const headers = { 'Ocp-Apim-Subscription-Key': key, 'Content-Type': 'application/json' };
      if (region) headers['Ocp-Apim-Subscription-Region'] = region;
      const query = new URLSearchParams({ 'api-version': '3.0', to: target });
      const response = await fetch(`${endpoint}/translate?${query}`, {
        headers, method: 'POST', body: JSON.stringify([{ Text: text }]),
        signal: AbortSignal.timeout(18000),
      });
      if (!response.ok) throw new Error(`Azure translation HTTP ${response.status}`);
      const result = (await response.json())[0]?.translations?.[0]?.text;
      if (typeof result !== 'string' || !result) throw new Error('Azure returned an empty translation');
      return result;
    },
  };
}

export class QuotaExceeded extends Error {}

export function translationService(state, provider, resetDay, clock = Date.now) {
  const inFlight = new Map();
  return function translate(message, target) {
    const key = createHash('sha256').update(JSON.stringify([
      message.guildId, message.id, message.content, target,
    ])).digest('hex');
    const cached = state.get(key, clock());
    if (cached !== undefined) return Promise.resolve(cached);
    if (inFlight.has(key)) return inFlight.get(key);
    // UTF-16 counts supplementary characters as two, matching Azure's quota rules.
    if (!state.reserve(quotaPeriod(clock(), resetDay).key, message.content.length)) {
      throw new QuotaExceeded('The monthly translation allowance is exhausted.');
    }
    const task = Promise.resolve().then(async () => {
      const result = await provider.translate(message.content, target);
      state.put(key, result, clock());
      return result;
    }).finally(() => inFlight.delete(key));
    inFlight.set(key, task);
    return task;
  };
}
