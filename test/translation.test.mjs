import assert from 'node:assert/strict';
import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CACHE_TTL, LIMIT, openState, quotaPeriod, QuotaExceeded, translationService } from '../src/translation.mjs';

test('members can change their own saved language and it survives restart', () => {
  const temporary = mkdtempSync(join(tmpdir(), 'egcs-language-'));
  const filename = join(temporary, 'bot.sqlite');
  try {
    const state = openState(filename);
    assert.equal(state.language('guild', 'reader'), undefined);
    state.setLanguage('guild', 'reader', 'it');
    state.setLanguage('guild', 'reader', 'en');
    state.setLanguage('guild', 'other-reader', 'fr');
    state.excludeChannel('guild', 'parent');
    state.db.close();
    const restarted = openState(filename);
    try {
      assert.equal(restarted.language('guild', 'reader'), 'en');
      assert.equal(restarted.language('guild', 'other-reader'), 'fr');
      assert.equal(restarted.language('another-guild', 'reader'), undefined);
      assert.equal(restarted.isExcluded('guild', 'parent'), true);
    } finally {
      restarted.db.close();
    }
  } finally {
    unlinkSync(filename);
    rmdirSync(temporary);
  }
});

test('channels are enabled by default and threads inherit parent exclusions', () => {
  const state = openState(':memory:');
  assert.equal(state.isExcluded('guild', 'thread', 'parent'), false);
  state.excludeChannel('guild', 'parent');
  state.excludeChannel('guild', 'parent');
  assert.equal(state.isExcluded('guild', 'thread', 'parent'), true);
  assert.equal(state.isExcluded('guild', 'unrelated'), false);
  assert.equal(state.isExcluded('other-guild', 'thread', 'parent'), false);
  state.includeChannel('guild', 'thread');
  assert.equal(state.isExcluded('guild', 'thread', 'parent'), true);
  state.excludeChannel('guild', 'thread');
  state.includeChannel('guild', 'parent');
  assert.equal(state.isExcluded('guild', 'thread', 'parent'), true);
  state.includeChannel('guild', 'thread');
  assert.equal(state.isExcluded('guild', 'thread', 'parent'), false);
  state.db.close();
});

test('repeat and concurrent requests share one charge for seven days', async () => {
  const state = openState(':memory:');
  let now = Date.UTC(2026, 11, 1);
  let calls = 0;
  const translate = translationService(state, {
    async translate(text, target) { calls++; return `${target}: ${text}`; },
  }, 1, () => now);
  const message = { guildId: '1', id: '2', content: 'Ciao 😀' };
  const both = await Promise.all([translate(message, 'en'), translate(message, 'en')]);
  assert.deepEqual(both, ['en: Ciao 😀', 'en: Ciao 😀']);
  assert.equal(state.used('2026-12-01'), 7);
  now += CACHE_TTL - 1;
  assert.equal(await translate(message, 'en'), both[0]);
  assert.equal(calls, 1);
  now++;
  assert.equal(state.sweep(now).changes, 1);
  await translate(message, 'en');
  await translate(message, 'fr');
  await translate({ ...message, content: 'Ciao!' }, 'en');
  assert.equal(calls, 4);
});

test('cache hits survive the quota cap and a new period opens on its configured day', async () => {
  const state = openState(':memory:');
  let now = Date.UTC(2026, 11, 31, 23, 59);
  const translate = translationService(state, { async translate() { return 'Hello'; } }, 1, () => now);
  const message = { guildId: '1', id: '2', content: 'hi' };
  assert(state.reserve('2026-12-01', LIMIT - 2));
  await translate(message, 'en');
  assert.equal(await translate(message, 'en'), 'Hello');
  assert.throws(() => translate(message, 'it'), QuotaExceeded);
  now += 60_000;
  await translate(message, 'it');
  assert.equal(state.used('2027-01-01'), 2);
  assert.equal(quotaPeriod(now, 15).key, '2026-12-15');
  assert.equal(quotaPeriod(now, 15).reset.toISOString(), '2027-01-15T00:00:00.000Z');
});
