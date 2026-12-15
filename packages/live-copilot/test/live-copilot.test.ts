import test from 'node:test';
import assert from 'node:assert/strict';
import type { ActuationAction, ActuationPort, CursorSpeedProfile } from '@inframe/core-types';
import { LiveCopilotController } from '../src/index.js';

class FakeActuator implements ActuationPort {
  executed: ActuationAction[] = [];
  abortedCount = 0;
  speed: CursorSpeedProfile = 'normal';

  setCursorSpeed(profile: CursorSpeedProfile): void {
    this.speed = profile;
  }

  async execute(action: ActuationAction): Promise<void> {
    this.executed.push(action);
  }

  abortInFlight(): void {
    this.abortedCount += 1;
  }
}

test('LiveCopilotController pauses irreversible actions and enforces human-priority override & double-Esc stop', async () => {
  const actuator = new FakeActuator();
  const copilot = new LiveCopilotController(actuator);

  copilot.startSession('voice');
  copilot.setCursorSpeed('watchable');
  assert.equal(actuator.speed, 'watchable');

  copilot.onPartialTranscript('Send an email to');
  assert.equal(copilot.getState(), 'speculating');

  // Irreversible action must pause for review
  const reviewRes = await copilot.submitAction({
    kind: 'click',
    x: 420,
    y: 680,
    risk: 'irreversible',
    label: 'Send Email',
  });
  assert.equal(reviewRes.status, 'paused_for_review');
  assert.equal(actuator.executed.length, 0);

  // Explicit approval executes the action
  assert.equal(await copilot.approvePendingAction(), true);
  assert.equal(actuator.executed.length, 1);

  // Visual coaching annotation
  copilot.addAnnotation({
    id: 'guide_1',
    kind: 'circle',
    cx: 120,
    cy: 240,
    radius: 28,
    stroke: { r: 255, g: 90, b: 0, a: 1 },
    label: 'Click Layer Mask',
  });
  assert.equal(copilot.listAnnotations().length, 1);

  // Physical mouse movement instantly yields control to human
  copilot.onPhysicalUserInput();
  assert.equal(copilot.getState(), 'human_override');
  assert.equal(actuator.abortedCount, 1);

  const blocked = await copilot.submitAction({ kind: 'move', x: 10, y: 10, risk: 'routine' });
  assert.equal(blocked.status, 'blocked');

  // Double-Esc terminates session and clears overlays
  assert.equal(copilot.onEscapeKey(1_000), false);
  assert.equal(copilot.onEscapeKey(1_300), true);
  assert.equal(copilot.getState(), 'idle');
  assert.equal(copilot.listAnnotations().length, 0);
});
