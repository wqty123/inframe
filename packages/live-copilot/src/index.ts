export type CopilotState = 'idle' | 'listening' | 'acting' | 'paused_for_confirmation' | 'human_override';

export interface LiveCopilotConfig {
  readonly cursorSpeedMultiplier?: number;
  readonly doubleEscWindowMs?: number;
  readonly pauseBeforeIrreversible?: boolean;
}

export class LiveCopilotController {
  private state: CopilotState = 'idle';
  private lastEscMs: number | null = null;
  private readonly doubleEscWindowMs: number;

  constructor(config: LiveCopilotConfig = {}) {
    this.doubleEscWindowMs = config.doubleEscWindowMs ?? 300;
  }

  getState(): CopilotState {
    return this.state;
  }

  startActing(): void {
    this.state = 'acting';
  }

  onPhysicalPointerMove(isInjected: boolean): boolean {
    if (isInjected) return false;
    if (this.state === 'acting') {
      this.state = 'human_override';
      return true;
    }
    return false;
  }

  onEscKey(nowMs: number, isInjected: boolean): boolean {
    if (isInjected) return false;
    if (this.lastEscMs !== null && nowMs - this.lastEscMs <= this.doubleEscWindowMs) {
      this.lastEscMs = null;
      this.state = 'idle';
      return true;
    }
    this.lastEscMs = nowMs;
    return false;
  }
}
