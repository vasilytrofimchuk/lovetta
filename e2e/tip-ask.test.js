const { test, expect } = require('@playwright/test');
const { FAILURE_LINES } = require('../server/src/media-chat');
const consumption = require('../server/src/consumption');

test('over the limit she asks for a gift in every style', () => {
  for (const lines of Object.values(FAILURE_LINES.media_ask)) {
    for (const line of lines) expect(line).toMatch(/present|gift|spoil/i);
  }
});

test('a requested photo is always asked for (no cooldown without redis, forced with it)', async () => {
  expect(await consumption.askForTip('00000000-0000-0000-0000-000000000000', { requestedPhoto: true })).toBe(true);
});
