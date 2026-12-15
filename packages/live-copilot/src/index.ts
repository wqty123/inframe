import type {
  ActuationAction,
  ActuationPort,
  CursorSpeedProfile,
  InputModality,
  LiveCopilotState,
  TimestampMs,
  VisualAnnotation,
} from '@inframe/core-types';

export type ActionDispatchResult =
  | { status: 'executed' }
  | { status: 'paused_for_review'; pendingAction: ActuationAction }
  | { status: 'blocked'; reason: 'not_active' | 'human_override' };

export class LiveCopilotController {
  private state: LiveCopilotState = 'idle';
  private modality: InputModality = 'voice';
  private cursorSpeed: CursorSpeedProfile = 'normal';
  private pendingAction: ActuationAction | null = null;
  private annotations = new Map<string, VisualAnnotation>();
  private lastEscTs: TimestampMs | null = null;
  private readonly doubleEscWindowMs: number;

  constructor(
    private readonly actuator: ActuationPort,
    opts: { doubleEscWindowMs?: number } = {},
  ) {
    this.doubleEscWindowMs = opts.doubleEscWindowMs ?? 500;
  }

  getState(): LiveCopilotState {
    return this.state;
  }

  getModality(): InputModality {
    return this.modality;
  }

  getCursorSpeed(): CursorSpeedProfile {
    return this.cursorSpeed;
  }

  startSession(modality: InputModality = 'voice'): void {
    this.modality = modality;
    this.pendingAction = null;
    this.state = 'listening';
  }

  switchModality(modality: InputModality): void {
    this.modality = modality;
  }

  setCursorSpeed(profile: CursorSpeedProfile): void {
    this.cursorSpeed = profile;
    this.actuator.setCursorSpeed(profile);
  }

  /**
   * Called as partial voice transcript arrives so the agent can begin
   * speculative preparation before the user finishes speaking.
   */
  onPartialTranscript(_text: string): void {
    if (this.state === 'listening') {
      this.state = 'speculating';
    }
  }

  async submitAction(action: ActuationAction): Promise<ActionDispatchResult> {
    if (this.state === 'idle') {
      return { status: 'blocked', reason: 'not_active' };
    }
    if (this.state === 'human_override') {
      return { status: 'blocked', reason: 'human_override' };
    }

    if (action.risk === 'irreversible') {
      this.pendingAction = action;
      this.state = 'paused_for_review';
      return { status: 'paused_for_review', pendingAction: action };
    }

    this.state = 'acting';
    await this.actuator.execute(action);
    if (this.state === 'acting') {
      this.state = 'listening';
    }
    return { status: 'executed' };
  }

  async approvePendingAction(): Promise<boolean> {
    if (this.state !== 'paused_for_review' || !this.pendingAction) {
      return false;
    }
    const action = this.pendingAction;
    this.pendingAction = null;
    this.state = 'acting';
    await this.actuator.execute(action);
    if (this.state === 'acting') {
      this.state = 'listening';
    }
    return true;
  }

  rejectPendingAction(): void {
    this.pendingAction = null;
    if (this.state === 'paused_for_review') {
      this.state = 'listening';
    }
  }

  /**
   * Instant human-priority takeover: physical mouse movement or keypress
   * immediately aborts in-flight actuation and yields control to the user.
   */
  onPhysicalUserInput(): void {
    if (this.state === 'idle') return;
    this.actuator.abortInFlight();
    this.pendingAction = null;
    this.state = 'human_override';
  }

  resumeAfterOverride(): void {
    if (this.state === 'human_override') {
      this.state = 'listening';
    }
  }

  /**
   * Double-Esc panic stop: pressing Escape twice within doubleEscWindowMs
   * immediately exits the session and clears all visual annotations.
   */
  onEscapeKey(ts: TimestampMs): boolean {
    if (this.lastEscTs !== null && ts - this.lastEscTs <= this.doubleEscWindowMs) {
      this.lastEscTs = null;
      this.stopSession();
      return true;
    }
    this.lastEscTs = ts;
    return false;
  }

  addAnnotation(annotation: VisualAnnotation): void {
    this.annotations.set(annotation.id, annotation);
  }

  listAnnotations(): VisualAnnotation[] {
    return [...this.annotations.values()];
  }

  clearAnnotations(): void {
    this.annotations.clear();
  }

  stopSession(): void {
    this.actuator.abortInFlight();
    this.pendingAction = null;
    this.annotations.clear();
    this.state = 'idle';
  }
}
