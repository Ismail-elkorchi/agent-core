import {
  defineTool,
  isCommandExecution,
  isWorkspaceFiles,
  planCommandExecution,
  releaseCommandExecutionPlan,
  requireToolService,
  startCommandExecutionPlan,
  type CommandExecution,
  type CommandExecutionPlan,
  type CommandExecutionPlanRequest,
  type ToolExecutionContext,
  type WorkspaceFiles
} from '@agent-core/tools';
import { clampRequestedLimit, requireLocalToolConfiguration } from '../../core/configuration.js';
import { buildProcessContent } from '../../core/model-content.js';
import { processObservation, processOwner } from '../../core/process-control.js';
import { fileScope, processScope } from '../../core/resources.js';
import { requireRootedFileAuthority } from '../../core/rooted-files.js';
import { execCommandOutputSchema, execCommandSchema } from './schema.js';

export function createExecCommandTool(
  options: { readonly ptySupported?: boolean } = {}
) {
  const ptySupported = options.ptySupported === true;
  return defineTool({
    name: 'exec_command',
    implementationId: 'agent-core.exec-command.v1',
    description:
      'Run a shell command. Prefer focused output over entire files or logs. Use processId with write_stdin to wait or send input, or stop_process to stop.',
    schema: execCommandSchema(ptySupported),
    outputSchema: execCommandOutputSchema,
    buildModelContent: buildProcessContent,
    requirements: {
      services: ['localToolConfiguration', 'commandExecution']
    },
    effectEnvelope: {
      accesses: [{ mode: 'execute', scope: processScope() }],
      lockScopes: [fileScope()]
    },
    async canonicalizeInput(input, context) {
      const workspace = workspaceFiles(context);
      const workdir = workspace
        ? workspace.normalize(input.workdir)
        : requireRootedFileAuthority(context).canonicalPath(input.workdir);
      if (workspace) {
        const status = await workspace.stat(workdir);
        if (status.kind !== 'directory')
          throw new Error(`Command workdir is not a directory: ${workdir}`);
      } else {
        const directory = await requireRootedFileAuthority(context).openDirectory(workdir);
        await directory.close();
      }
      const limits = requireLocalToolConfiguration(context).process;
      const executor = requireToolService<CommandExecution>(
        context,
        'commandExecution',
        isCommandExecution,
        'CommandExecution'
      );
      const owner = processOwner(context);
      const request = Object.freeze({
        ...input,
        pty: 'pty' in input && input.pty === true,
        workdir,
        yieldMs: clampRequestedLimit(input.yieldMs, limits.maxYieldMs),
        timeoutMs: clampRequestedLimit(input.timeoutMs, limits.maxTimeoutMs),
        outputTokenBudget: clampRequestedLimit(input.outputTokenBudget, limits.maxOutputTokens),
        owner
      });
      return Object.freeze({ ...request, executor });
    },
    snapshotInput(input) {
      return commandSnapshot(input);
    },
    deriveEffects() {
      return {
        accesses: [{ mode: 'execute', scope: processScope() }],
        lockScopes: [fileScope()],
        recovery: { kind: 'unknown' }
      };
    },
    async bindExecution(input, context) {
      const { executor, ...request } = input;
      const reservation = await planCommandExecution(executor, {
        command: request.command,
        rootedDirectory: request.workdir,
        pty: request.pty,
        timeoutMs: request.timeoutMs,
        yieldMs: request.yieldMs,
        outputTokenBudget: request.outputTokenBudget,
        owner: request.owner
      });
      await context.lifetime.own({
        release: () => releaseCommandExecutionPlan(executor, reservation)
      });
      return {
        snapshot: { ...commandSnapshot(input), execution: reservation.authorization },
        invoke: (executionContext) => executeCommand({ ...input, reservation }, executionContext)
      };
    }
  });
}

async function executeCommand(
  input: CommandInput & { readonly reservation: CommandExecutionPlan },
  context: ToolExecutionContext
) {
  await context.emitProgress?.({
    type: 'status',
    stage: 'process_starting',
    message: 'Starting command.'
  });
  let result;
  try {
    const started = await startCommandExecutionPlan(input.executor, input.reservation, {
      ...(context.signal ? { signal: context.signal } : {}),
      ...(context.observationSignal ? { observationSignal: context.observationSignal } : {}),
      ...(context.resourceLease ? { lease: context.resourceLease } : {}),
      onProgress: (progress) => context.emitProgress?.(progress)
    });
    if (started.kind === 'not_started') return {
      kind: 'failure' as const,
      execution: { state: 'not_started' as const },
      summary: started.diagnostic,
      scope: { resources: [], coverage: 'complete' as const },
      output: { reason: 'runtime_error' as const, error: started.diagnostic }
    };
    result = started.result;
  } catch (error) {
    await context.emitProgress?.({
      type: 'status',
      stage: 'process_failed',
      message: error instanceof Error ? error.message : String(error)
    });
    throw error;
  }
  return processObservation(result, fileScope(input.workdir));
}
export const execCommandTool = createExecCommandTool();
interface CommandInput extends Omit<CommandExecutionPlanRequest, 'rootedDirectory'> {
  readonly workdir: string;
  readonly executor: CommandExecution;
}

function commandSnapshot(input: CommandInput) {
  return {
    command: input.command,
    workdir: input.workdir,
    pty: input.pty,
    timeoutMs: input.timeoutMs,
    yieldMs: input.yieldMs,
    outputTokenBudget: input.outputTokenBudget
  };
}

function workspaceFiles(context: ToolExecutionContext): WorkspaceFiles | undefined {
  const candidate = context.services?.workspaceFiles;
  if (candidate === undefined) return undefined;
  if (!isWorkspaceFiles(candidate))
    throw new TypeError('workspaceFiles must be an adopted file authority.');
  return candidate;
}
