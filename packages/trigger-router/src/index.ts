import type { AttentionState, Predicate, Trigger } from '@inframe/core-types';

export type InputSnapshot = {
  appName: string;
  keyChord?: string;
  pointerButton?: 'right' | 'middle' | 'side1' | 'side2';
};

export const DEFAULT_TRIGGERS: Trigger[] = [
  {
    id: 'default-open-frame-hotkey',
    when: { t: 'key', chord: 'Alt+Space' },
    action: 'open_frame',
  },
  {
    id: 'default-open-frame-gaze-chord',
    when: {
      t: 'and',
      of: [
        { t: 'key', chord: 'Alt+Space' },
        { t: 'gazeDwell', ms: 2000 },
      ],
    },
    action: 'open_frame',
  },
];

export class TriggerRouter {
  private triggers = new Map<string, Trigger>();
  private blacklistedApps = new Set<string>();
  private paused = false;

  constructor(initialTriggers: Trigger[] = DEFAULT_TRIGGERS) {
    for (const trig of initialTriggers) {
      this.triggers.set(trig.id, trig);
    }
  }

  register(trigger: Trigger): void {
    this.triggers.set(trigger.id, trigger);
  }

  unregister(id: string): void {
    this.triggers.delete(id);
  }

  setBlacklist(appNames: string[]): void {
    this.blacklistedApps = new Set(appNames.map((a) => a.toLowerCase()));
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
  }

  isPaused(): boolean {
    return this.paused;
  }

  evaluate(input: InputSnapshot, attention: AttentionState): Trigger[] {
    if (this.paused) return [];
    if (this.blacklistedApps.has(input.appName.toLowerCase())) return [];

    const matched: Trigger[] = [];
    for (const trigger of this.triggers.values()) {
      if (this.matchPredicate(trigger.when, input, attention)) {
        matched.push(trigger);
      }
    }
    return matched;
  }

  private matchPredicate(p: Predicate, input: InputSnapshot, attention: AttentionState): boolean {
    switch (p.t) {
      case 'key':
        return input.keyChord?.toLowerCase() === p.chord.toLowerCase();
      case 'pointer':
        return input.pointerButton === p.button;
      case 'hoverDwell': {
        const maxDwell = Math.max(0, ...Object.values(attention.dwell));
        return maxDwell >= p.ms;
      }
      case 'gazeDwell': {
        const maxGaze = Math.max(0, ...attention.gaze.map((g) => g.ms));
        return maxGaze >= p.ms;
      }
      case 'and':
        return p.of.every((child) => this.matchPredicate(child, input, attention));
      case 'or':
        return p.of.some((child) => this.matchPredicate(child, input, attention));
      case 'not':
        return !this.matchPredicate(p.of, input, attention);
    }
  }
}
