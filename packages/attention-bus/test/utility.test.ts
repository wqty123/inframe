import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateProactiveUtility } from '../src/utility.js';

test('Horvitz utility model suppresses intrusive prompts during deep_focus but allows ambient help on hesitation', () => {
  const deepFocus = evaluateProactiveUtility({
    expectedValueOfAlert: 0.6,
    style: 'inline_prompt',
    focusDist: { deep_focus: 0.9, reading_dwell: 0.1, hesitating_regress: 0, idle_browsing: 0 },
  });
  assert.equal(deepFocus.shouldTrigger, false);

  const hesitating = evaluateProactiveUtility({
    expectedValueOfAlert: 0.6,
    style: 'ambient_blank_space',
    focusDist: { deep_focus: 0.05, reading_dwell: 0.15, hesitating_regress: 0.8, idle_browsing: 0 },
  });
  assert.equal(hesitating.shouldTrigger, true);
  assert.ok(hesitating.neva > 0.4);
});
