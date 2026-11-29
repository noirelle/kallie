import { ToolPermissionPolicy } from '../../../types/database';
import { UnifiedToolDefinition } from './providerTypes';

export interface ToolExecutionContext {
  signal?: AbortSignal;
  epoch?: number;
}

export interface LocalToolHandler {
  definition: UnifiedToolDefinition;
  defaultPolicy: ToolPermissionPolicy;
  category?: 'phone' | 'memory' | 'schedule' | 'utility';
  /** Read-only phone tools bypass the mutating FIFO write queue to avoid head-of-line blocking. */
  readOnly?: boolean;
  execute: (
    args: Record<string, unknown>,
    ctx?: ToolExecutionContext,
  ) => Promise<Record<string, unknown>>;
}
