import type { Region } from './primitives.js';

export type Predicate =
  | { t: 'key'; chord: string }
  | { t: 'pointer'; button: 'right' | 'middle' | 'side1' | 'side2' }
  | { t: 'hoverDwell'; ms: number; region?: Region }
  | { t: 'gazeDwell'; ms: number; region?: Region }
  | { t: 'and'; of: Predicate[] }
  | { t: 'or'; of: Predicate[] }
  | { t: 'not'; of: Predicate };

export type TriggerAction = 'open_frame' | 'open_policy_prompt' | 'recall_recent';

export type Trigger = {
  id: string;
  when: Predicate;
  action: TriggerAction;
};
