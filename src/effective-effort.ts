// src/effective-effort.ts
// The effort level Pi will actually run for a model (ADR-0038 Decision 3).

import { clampThinkingLevel } from '@earendil-works/pi-ai';
import type { Api, Model } from '@earendil-works/pi-ai';
import type { EffortLevel } from './effort-level.ts';

/** pi-ai's clamp: an unsupported level clamps up first, then down; a model without reasoning runs at `off`. */
export function effectiveEffortLevel<TApi extends Api>(
  model: Model<TApi>,
  requested: EffortLevel
): EffortLevel {
  return clampThinkingLevel(model, requested);
}
