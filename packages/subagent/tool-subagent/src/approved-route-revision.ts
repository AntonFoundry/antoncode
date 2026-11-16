/** Per-Session watermark for operation-local Settings authorization. */
import { z } from 'zod'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'

/** Latest model-selection policy event sequence, or -1 before the first event. */
export const approvedRouteRevisionProjection = {
  key: 'subagentApprovedRouteRevision',
  stateVersion: 1,
  stateSchema: z.number().int().min(-1),
  init: () => -1,
  apply: (revision, event) => event.type === 'subagent/model-selection-policy' ? event.seq : revision,
} satisfies ProjectionDefinition<'subagentApprovedRouteRevision', number>
