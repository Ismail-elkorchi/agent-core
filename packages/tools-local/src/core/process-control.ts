import {
  CommandProcessOperationRejectedError,
  createCommandOutputView,
  isCommandExecution,
  requireToolService,
  type CommandExecution,
  type CommandExecutionOwner,
  type CommandExecutionResult,
  type ToolExecutionContext
} from '@agent-core/tools';
import { processScope } from './resources.js';
import { parseJsonObject } from '@agent-core/json';

export function commandExecutor(context: ToolExecutionContext): CommandExecution {
  return requireToolService(context, 'commandExecution', isCommandExecution, 'CommandExecution');
}

export function processOwner(context: ToolExecutionContext): CommandExecutionOwner {
  const invocation = context.invocation;
  if (!invocation) throw new Error('Process tools require a runtime invocation owner.');
  return Object.freeze({
    ownerId: context.resourceOwnerId ?? invocation.runId,
    runId: invocation.runId,
    turnId: invocation.turnId,
    toolBatchId: invocation.toolBatchId,
    callIndex: invocation.callIndex
  });
}

// Capture counters cover the entire process. Polls request only the suffix after the cursor.
export function requestedOutput({ combined, cursorStart, cursorEnd, cursorExpired }:
  Pick<CommandExecutionResult, 'combined' | 'cursorStart' | 'cursorEnd'> & { cursorExpired?: boolean | undefined }) {
  const observedBytes = cursorEnd - cursorStart;
  const view = cursorStart && !cursorExpired ? createCommandOutputView({
    ...combined, observedBytes,
    startsAtOutputStart: observedBytes <= combined.capturedBytes,
    endsAtOutputEnd: observedBytes === 0 || combined.endsAtOutputEnd
  }) : combined;
  const partial = cursorExpired === true || !view.startsAtOutputStart || !view.endsAtOutputEnd || view.omittedBytes > 0;
  return { view, partial };
}

export function processState(result: { status: string; finalizationPending?: boolean | undefined }) {
  return result.status === 'running' || result.finalizationPending === true ? 'active' as const : 'settled' as const;
}

export function processObservation(result: CommandExecutionResult, ...resources: string[]) {
  const { view, partial } = requestedOutput(result);
  const exit = result.exitCode == null ? '' : ` (exit code ${String(result.exitCode)})`;
  return {
    kind: 'result' as const,
    execution: { state: processState(result) },
    summary: `Process ${result.processId} is ${result.status}${exit}.${result.finalizationPending ? ' Terminal receipt finalization is pending.' : ''}`,
    scope: {
      resources: [processScope(result.processId), ...resources],
      coverage: partial ? 'partial' as const : 'complete' as const,
      ...(partial ? {
        truncated: true,
        causes: [result.cursorExpired ? 'cursor_expired' : 'output_budget'],
        omitted: { bytes: view.omittedBytes }
      } : {})
    },
    ...(result.artifact ? { content: [{ type: 'artifact' as const, artifact: result.artifact }] } : {}),
    output: result
  };
}

export async function processOperationRejectedObservation(
  error: CommandProcessOperationRejectedError,
  executor: CommandExecution,
  owner: CommandExecutionOwner,
  outputTokenBudget: number,
  execution: 'not_started' | 'active' | 'settled' = 'not_started',
  observationSignal?: AbortSignal
) {
  // Only not_running establishes a known, authorized process with a terminal outcome.
  const process = error.reason === 'not_running'
    ? await executor.query(error.processId, outputTokenBudget, 0, 0, owner, observationSignal)
    : undefined;
  return {
    kind: 'failure' as const,
    execution: { state: execution },
    summary: error.message,
    scope: { resources: [processScope(error.processId)], coverage: 'complete' as const },
    output: { reason: 'runtime_error' as const, error: error.message,
      details: { processId: error.processId, cause: error.reason,
        ...(process ? { process: parseJsonObject(process) } : {}) } }
  };
}

export function processQueryRecovery(
  processId: string,
  reconcilerId: string,
  context: ToolExecutionContext
) {
  return {
    kind: 'queryable' as const,
    service: commandExecutor(context).descriptor.recoveryIdentity,
    reconcilerId,
    externalExecutionId: processId,
    expiresAt: null
  };
}

export async function recoverProcessObservation(
  input: { readonly processId: string; readonly outputTokenBudget: number; readonly afterCursor?: number | undefined },
  context: ToolExecutionContext,
  requireTerminal: boolean
) {
  try {
    const result = await commandExecutor(context).query(
      input.processId, input.outputTokenBudget, 0, input.afterCursor, processOwner(context), context.observationSignal
    );
    return requireTerminal && processState(result) === 'active'
      ? { status: 'running' as const }
      : { status: 'settled' as const, observation: processObservation(result) };
  } catch (error) {
    if (error instanceof CommandProcessOperationRejectedError)
      return { status: 'not_found' as const, reason: error.message };
    throw error;
  }
}
