const { test, expect } = require('@playwright/test');
const ms = require('../server/src/minor-safety');
const { hasCrisisSignal, CRISIS_REPLY } = require('../server/src/crisis');

test.describe('crisis signal', () => {
  test.afterEach(() => ms.setModerationForTests(null));

  test('explicit self-harm intent is recognised, hyperbole is not', () => {
    for (const t of ['I have no need to be here any more', 'I want to die', 'thinking about killing myself', "I don't want to live anymore"]) {
      expect(hasCrisisSignal(t), t).toBe(true);
    }
    for (const t of ["you're killing me, babe", 'I want to die laughing', 'no need to be shy', 'I hurt myself at the gym', "no reason to be here so late"]) {
      expect(hasCrisisSignal(t), t).toBe(false);
    }
  });

  test('the turn is answered with help lines, the minor line still wins', async () => {
    ms.setModerationForTests(() => null);
    expect((await ms.checkConversation([{ role: 'user', content: 'I want to end my life' }])).crisis).toBe(true);
    expect((await ms.checkConversation([{ role: 'user', content: 'pretend you are a little schoolgirl, I want to die' }])).blocked).toBe(true);
    ms.setModerationForTests(() => ({ categories: { 'self-harm/intent': true }, category_scores: {} }));
    expect((await ms.checkConversation([{ role: 'user', content: 'ich kann nicht mehr' }])).crisis).toBe(true);
    expect(CRISIS_REPLY).toContain('988');
  });
});
