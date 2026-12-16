import type { CapabilityId, TimestampMs } from './primitives.js';

export type LifecycleState = 'STOPPED' | 'STARTING' | 'ACTIVE' | 'PAUSED' | 'STOPPING';

export type CapabilityLease = {
  sessionId: string;
  hostToken: string;
  granted: CapabilityId[];
  issuedAt: TimestampMs;
  expiresAt: TimestampMs;
};

export type PluginManifest = {
  id: string;
  version: string;
  displayName: string;
  description?: string;
  runtime: {
    lifecycle: 'bound_to_agent';
    entry: string;
    nativeDaemon?: string;
  };
  capabilities: {
    required: CapabilityId[];
    optional: CapabilityId[];
  };
  privacy: {
    attentionLocalOnly: boolean;
    indicatorAlwaysVisibleWhenActive: boolean;
    telemetry: 'none';
  };
};
