import { describeError } from './errors.js';
import { parseJsonObject, parseJsonValue, type JsonObject, type JsonValue } from '@agent-core/json';
import { validatePublicArtifactRef } from '@agent-core/persistence';
import * as z from 'zod';
import { decodeOwnedToolCall } from './call.js';
import type {
  InvalidArgumentsToolFailureOutput,
  InvalidOutputToolFailureOutput,
  MissingServiceToolFailureOutput,
  PolicyToolFailureOutput,
  RuntimeErrorToolFailureOutput,
  ResourceBlockedToolFailureOutput,
  ToolCall,
  ToolContent,
  ToolDefinition,
  ToolFailureObservation,
  ToolFailureObservationInput,
  ToolFailureOutput,
  ToolObservation,
  ToolResultObservation,
  ToolResultObservationInput,
  ToolScope,
  ToolValidationIssue,
  ToolValidationIssues,
  UnknownToolFailureOutput
} from './definition.js';
import {
  encodeToolResultFacts,
  parseToolResultFacts,
  type ToolResultFacts
} from './observed-facts.js';
import { validateResourceScope } from './resources.js';

const OWNED_TOOL_OBSERVATIONS = new WeakSet();

type PolicyFailureDetails = Omit<PolicyToolFailureOutput, 'reason'>;
const JSON_LIMITS = {
  maxDepth: 32,
  maxCollectionEntries: 50_000,
  maxStringBytes: 4_000_000,
  maxTotalBytes: 8_000_000
};

/** Host admission result: the requested tool has not executed and must be reconsidered. */
export function contextRequiredObservation(
  summary: string,
  context: unknown
): ToolResultObservation<JsonObject> {
  validateSummary(summary);
  return ownResultObservation({
    kind: 'result',
    execution: { state: 'not_started' },
    summary,
    scope: Object.freeze({ resources: Object.freeze([]), coverage: 'complete' }),
    output: parseJsonObject(
      { status: 'context_required', effectStarted: false, context },
      JSON_LIMITS
    )
  });
}

export function unknownToolObservation(
  call: ToolCall
): ToolFailureObservation<UnknownToolFailureOutput> {
  return freezeFailure('Unknown tool: ' + call.name, {
    reason: 'unknown_tool',
    toolCall: call
  });
}
export function policyBlockedObservation(
  summary: string,
  details: PolicyFailureDetails = {}
): ToolFailureObservation<PolicyToolFailureOutput> {
  const rest = details;
  return freezeFailure(summary, {
    reason: 'policy',

    ...rest,
    ...(rest.details ? { details: ownDetails(rest.details) } : {})
  });
}
export function invalidArgumentsObservation(
  toolName: string,
  error: z.ZodError
): ToolFailureObservation<InvalidArgumentsToolFailureOutput> {
  return freezeFailure('Invalid arguments for ' + toolName + ': ' + z.prettifyError(error), {
    reason: 'invalid_arguments',

    issues: validationIssues(error)
  });
}
export function invalidOutputObservation(
  toolName: string,
  error: z.ZodError | Error
): ToolFailureObservation<InvalidOutputToolFailureOutput> {
  const issues =
    error instanceof z.ZodError
      ? validationIssues(error)
      : Object.freeze({
          issues: Object.freeze([
            Object.freeze({
              path: Object.freeze([]),
              code: 'invalid_observation',
              message: error.message
            })
          ])
        });
  return freezeFailure(
    'Tool ' + toolName + ' returned an observation that violates its contract.',
    {
      reason: 'invalid_output',

      issues
    }
  );
}
export function invalidToolInputObservation(
  toolName: string,
  message: string,
  details: unknown = {}
): ToolFailureObservation<InvalidArgumentsToolFailureOutput> {
  return freezeFailure('Invalid arguments for ' + toolName + ': ' + message, {
    reason: 'invalid_arguments',

    details: ownDetails(details)
  });
}
export function missingServiceObservation(
  toolName: string,
  serviceName: string,
  details: unknown = {}
): ToolFailureObservation<MissingServiceToolFailureOutput> {
  const ownedDetails = ownDetails(details);
  return freezeFailure('Tool ' + toolName + ' is missing required service: ' + serviceName, {
    reason: 'missing_service',
    service: serviceName,
    ...(Object.keys(ownedDetails).length > 0 ? { details: ownedDetails } : {})
  });
}
/** Resource admission ended without starting the requested effect. */
export function resourceBlockedObservation(
  toolName: string,
  blocker: 'steering' | 'timeout',
  waitMs: number,
  blockingResourceIds: readonly string[]
): ToolFailureObservation<ResourceBlockedToolFailureOutput> {
  if (!Number.isFinite(waitMs) || waitMs < 0) throw new Error('Invalid resource wait duration.');
  const summary = blocker === 'steering'
    ? `Tool ${toolName} did not start: resource wait yielded to steering.`
    : `Tool ${toolName} did not start: conflicting resources remained busy. ` +
      (blockingResourceIds.length ? `Wait for ${blockingResourceIds.join(', ')} before retrying.` : 'Retry separately after the current operation finishes.');
  return ownFailureObservation({
    kind: 'failure', execution: { state: 'not_started' }, summary,
    scope: failureScope(),
    output: Object.freeze({ reason: 'resource_blocked', blocker, waitMs, blockingResourceIds })
  });
}

export function runtimeErrorObservation(
  toolName: string,
  error: unknown,
  details?: unknown
): ToolFailureObservation<RuntimeErrorToolFailureOutput> {
  const message = describeError(error);
  return freezeFailure('Tool ' + toolName + ' failed: ' + message, {
    reason: 'runtime_error',
    error: message,
    ...(details ? { details: ownDetails(details) } : {})
  });
}

/** The sole boundary from untrusted tool output into Agent Core. */
export function parseToolObservation(
  tool: Pick<ToolDefinition, 'outputSchema'> | undefined,
  value: unknown
): ToolObservation {
  if (isOwnedToolObservation(value)) return value;
  return parseOwnedToolObservation(tool, parseJsonObject(value, JSON_LIMITS));
}

function isOwnedToolObservation(value: unknown): value is ToolObservation {
  return typeof value === 'object' && value !== null && OWNED_TOOL_OBSERVATIONS.has(value);
}

function parseOwnedToolObservation(
  tool: Pick<ToolDefinition, 'outputSchema'> | undefined,
  record: JsonObject
): ToolObservation {
  const unknown = Object.keys(record).filter(
    (key) =>
      ![
        'kind',
        'execution',
        'summary',
        'scope',
        'content',
        'metadata',
        'observedFacts',
        'output'
      ].includes(key)
  );
  if (unknown.length > 0)
    throw new Error('Tool observation contains unsupported fields: ' + unknown.join(', ') + '.');
  const summary = validateSummary(record.summary);
  const execution = parseExecution(record.execution);
  const scope = parseToolScope(record.scope);
  const content = parseContent(record.content);
  const metadata =
    record.metadata === undefined
      ? undefined
      : requireJsonObject(record.metadata, 'Tool observation metadata');
  const observedFacts =
    record.observedFacts === undefined ? undefined : parseObservedFacts(record.observedFacts);
  if (record.kind === 'result') {
    if (!tool) throw new Error('A result observation requires its tool definition.');
    const parsed = tool.outputSchema.safeParse(record.output);
    if (!parsed.success) throw parsed.error;
    const output = parseJsonValue(parsed.data, JSON_LIMITS);
    return ownResultObservation({
      kind: 'result',
      ...(execution ? { execution } : {}),

      summary,
      scope,
      output,
      ...(content ? { content } : {}),
      ...(metadata ? { metadata } : {}),
      ...(observedFacts ? { observedFacts } : {})
    });
  }
  if (record.kind !== 'failure') throw new Error('Tool observation kind is invalid.');
  if (record.output === undefined) throw new Error('Tool failure output must be an object.');
  const output = parseFailureOutput(requireJsonObject(record.output, 'Tool failure output'));
  return ownFailureObservation({
    kind: 'failure',
    ...(execution ? { execution } : {}),
    summary,
    scope,
    output,
    ...(content ? { content } : {}),
    ...(metadata ? { metadata } : {}),
    ...(observedFacts ? { observedFacts } : {})
  });
}

function validateSummary(value: JsonValue | undefined): string {
  if (typeof value !== 'string' || value.trim().length === 0)
    throw new Error('Tool observation requires a non-empty summary.');
  if (Buffer.byteLength(value, 'utf8') > 64_000)
    throw new Error('Tool observation summary exceeds the host limit.');
  return value;
}

function ownResultObservation<TOutput>(
  observation: ToolResultObservationInput<JsonValue & TOutput>
): ToolResultObservation<TOutput> {
  const owned = Object.freeze(observation) as ToolResultObservation<TOutput>;
  OWNED_TOOL_OBSERVATIONS.add(owned);
  return owned;
}

function ownFailureObservation<TOutput extends ToolFailureOutput>(
  observation: ToolFailureObservationInput<TOutput>
): ToolFailureObservation<TOutput> {
  const owned = Object.freeze(observation) as ToolFailureObservation<TOutput>;
  OWNED_TOOL_OBSERVATIONS.add(owned);
  return owned;
}

export function decodeOwnedToolObservationForPersistence(record: JsonObject): ToolObservation {
  return parseOwnedToolObservation(
    record.kind === 'result' ? persistenceTool() : undefined,
    record
  );
}

function parseToolScope(value: JsonValue | undefined): ToolScope {
  if (value === undefined) throw new Error('Tool scope must be an object.');
  const record = requireJsonObject(value, 'Tool scope');
  const unknown = Object.keys(record).filter(
    (key) =>
      !['resources', 'filters', 'limits', 'omitted', 'coverage', 'truncated', 'causes'].includes(
        key
      )
  );
  if (unknown.length > 0)
    throw new Error('Tool scope contains unsupported fields: ' + unknown.join(', ') + '.');
  if (
    !Array.isArray(record.resources) ||
    !record.resources.every((item) => typeof item === 'string')
  )
    throw new Error('Tool scope resources must be strings.');
  if (record.coverage !== 'complete' && record.coverage !== 'partial')
    throw new Error('Tool scope coverage is invalid.');
  if (record.truncated !== undefined && typeof record.truncated !== 'boolean')
    throw new Error('Tool scope truncated must be boolean.');
  const rawCauses = record.causes;
  if (
    rawCauses !== undefined &&
    (!Array.isArray(rawCauses) ||
      !rawCauses.every((item) => typeof item === 'string' && item.length > 0))
  )
    throw new Error('Tool scope causes must be non-empty strings.');
  const resources = Object.freeze(record.resources.map(validateResourceScope));
  if (new Set(resources).size !== resources.length)
    throw new Error('Tool scope resources must be unique.');
  const filters =
    record.filters === undefined
      ? undefined
      : requireJsonObject(record.filters, 'Tool scope filters');
  const limits =
    record.limits === undefined ? undefined : requireJsonObject(record.limits, 'Tool scope limits');
  const omitted =
    record.omitted === undefined
      ? undefined
      : requireJsonObject(record.omitted, 'Tool scope omitted');
  const causes =
    rawCauses === undefined ? undefined : Object.freeze([...new Set(rawCauses as string[])]);
  if (record.coverage === 'complete' && (record.truncated === true || (causes?.length ?? 0) > 0))
    throw new Error('A complete tool scope cannot be truncated or have omission causes.');
  return Object.freeze({
    resources,
    coverage: record.coverage,
    ...(filters ? { filters } : {}),
    ...(limits ? { limits } : {}),
    ...(omitted ? { omitted } : {}),
    ...(record.truncated === undefined ? {} : { truncated: record.truncated }),
    ...(causes ? { causes } : {})
  });
}

function parseFailureOutput(value: JsonObject): ToolFailureOutput {
  switch (value.reason) {
    case 'unknown_tool': {
      exactFailure(value, ['reason', 'toolCall']);
      const toolCall = decodeToolCall(value.toolCall);
      if (!toolCall) break;
      return Object.freeze({ reason: value.reason, toolCall });
    }
    case 'policy':
      exactFailure(value, ['reason', 'tool', 'policyReason', 'details']);
      if (
        (value.tool !== undefined && typeof value.tool !== 'string') ||
        (value.policyReason !== undefined && typeof value.policyReason !== 'string') ||
        (value.details !== undefined && !jsonObject(value.details))
      )
        break;
      return Object.freeze({
        reason: value.reason,

        ...(typeof value.tool === 'string' ? { tool: value.tool } : {}),
        ...(typeof value.policyReason === 'string' ? { policyReason: value.policyReason } : {}),
        ...(jsonObject(value.details) ? { details: value.details } : {})
      });
    case 'invalid_arguments': {
      exactFailure(value, ['reason', 'issues', 'details']);
      const issues = value.issues === undefined ? undefined : decodeValidationIssues(value.issues);
      if (
        (value.issues !== undefined && !issues) ||
        (value.details !== undefined && !jsonObject(value.details))
      )
        break;
      return Object.freeze({
        reason: value.reason,

        ...(issues ? { issues } : {}),
        ...(jsonObject(value.details) ? { details: value.details } : {})
      });
    }
    case 'invalid_output': {
      exactFailure(value, ['reason', 'issues']);
      const issues = decodeValidationIssues(value.issues);
      if (!issues) break;
      return Object.freeze({ reason: value.reason, issues });
    }
    case 'missing_service':
      exactFailure(value, ['reason', 'service', 'details']);
      if (
        typeof value.service !== 'string' ||
        (value.details !== undefined && !jsonObject(value.details))
      )
        break;
      return Object.freeze({
        reason: value.reason,

        service: value.service,
        ...(jsonObject(value.details) ? { details: value.details } : {})
      });
    case 'resource_blocked':
      exactFailure(value, ['reason', 'blocker', 'waitMs', 'blockingResourceIds']);
      if ((value.blocker !== 'steering' && value.blocker !== 'timeout') ||
          typeof value.waitMs !== 'number' || !Number.isFinite(value.waitMs) || value.waitMs < 0 ||
          !Array.isArray(value.blockingResourceIds) || value.blockingResourceIds.length > 8 ||
          !value.blockingResourceIds.every((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 256)) break;
      return Object.freeze({ reason: 'resource_blocked', blocker: value.blocker, waitMs: value.waitMs,
        blockingResourceIds: Object.freeze([...value.blockingResourceIds]) });
    case 'runtime_error':
      exactFailure(value, ['reason', 'error', 'details']);
      if (
        typeof value.error !== 'string' ||
        (value.details !== undefined && !jsonObject(value.details))
      )
        break;
      return Object.freeze({
        reason: value.reason,

        error: value.error,
        ...(jsonObject(value.details) ? { details: value.details } : {})
      });
    default:
      break;
  }
  throw new Error('Tool failure output does not match a declared failure contract.');
}
function parseContent(value: JsonValue | undefined): readonly ToolContent[] | undefined {
  if (value === undefined) return undefined;
  if (!jsonArray(value)) throw new Error('Tool observation content must be an array.');
  return Object.freeze(
    value.map((item): ToolContent => {
      const record = requireJsonObject(item, 'Tool content');
      const keys =
        record.type === 'text'
          ? ['type', 'text', 'mediaType']
          : record.type === 'image'
            ? ['type', 'artifact', 'detail']
            : ['type', 'artifact'];
      if (Object.keys(record).some((key) => !keys.includes(key)))
        throw new Error('Tool content contains unsupported fields.');
      if (
        record.type === 'text' &&
        typeof record.text === 'string' &&
        (record.mediaType === undefined || typeof record.mediaType === 'string')
      )
        return Object.freeze({
          type: 'text',
          text: record.text,
          ...(record.mediaType ? { mediaType: record.mediaType } : {})
        });
      if (
        (record.type === 'image' || record.type === 'artifact') &&
        record.artifact !== undefined
      ) {
        const artifact = requireJsonObject(record.artifact, 'Tool content artifact');
        validatePublicArtifactRef(artifact);
        if (record.type === 'image' && (record.detail === 'high' || record.detail === 'original'))
          return Object.freeze({ type: 'image', artifact, detail: record.detail });
        if (record.type === 'artifact') return Object.freeze({ type: 'artifact', artifact });
      }
      throw new Error('Tool observation content item is invalid or uses an unsupported modality.');
    })
  );
}
function parseObservedFacts(value: JsonValue): ToolResultFacts {
  return parseToolResultFacts(requireJsonObject(value, 'Tool result facts'));
}
function persistenceTool(): Pick<ToolDefinition, 'outputSchema'> {
  return { outputSchema: z.unknown() };
}
function freezeFailure<T extends ToolFailureOutput>(
  summary: string,
  output: T
): ToolFailureObservation<T> {
  if (summary.trim().length === 0 || Buffer.byteLength(summary, 'utf8') > 64_000)
    throw new Error('Tool failure summary is invalid.');
  Object.freeze(output);
  return ownFailureObservation({ kind: 'failure', summary, scope: failureScope(), output });
}
function failureScope(): ToolScope {
  return Object.freeze({
    resources: Object.freeze([]),
    coverage: 'partial',
    causes: Object.freeze(['tool_failure'])
  });
}
function jsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function jsonArray(value: JsonValue | undefined): value is readonly JsonValue[] {
  return Array.isArray(value);
}
function requireJsonObject(value: JsonValue, label: string): JsonObject {
  if (!jsonObject(value)) throw new Error(label + ' must be an object.');
  return value;
}
function decodeToolCall(value: JsonValue | undefined): ToolCall | undefined {
  if (!jsonObject(value)) return undefined;
  try {
    return decodeOwnedToolCall(value);
  } catch {
    return undefined;
  }
}
function decodeValidationIssues(value: JsonValue | undefined): ToolValidationIssues | undefined {
  if (!jsonObject(value) || !jsonArray(value.issues)) return undefined;
  const issues: ToolValidationIssue[] = [];
  for (const issue of value.issues) {
    if (
      !jsonObject(issue) ||
      !jsonArray(issue.path) ||
      !issue.path.every((part) => typeof part === 'string' || typeof part === 'number') ||
      typeof issue.code !== 'string' ||
      typeof issue.message !== 'string'
    )
      return undefined;
    issues.push(
      Object.freeze({
        path: Object.freeze([...issue.path]),
        code: issue.code,
        message: issue.message
      })
    );
  }
  return Object.freeze({ issues: Object.freeze(issues) });
}
function validationIssues(error: z.ZodError): ToolValidationIssues {
  return Object.freeze({
    issues: Object.freeze(
      error.issues.map((issue) =>
        Object.freeze({
          path: Object.freeze(
            issue.path.map((item) => (typeof item === 'number' ? item : String(item)))
          ),
          code: issue.code,
          message: issue.message
        })
      )
    )
  });
}

function ownDetails(value: unknown): JsonObject {
  return parseJsonObject(value, JSON_LIMITS);
}
function exactFailure(value: JsonObject, fields: readonly string[]): void {
  if (Object.keys(value).some((key) => !fields.includes(key)))
    throw new Error('Tool failure output contains unsupported fields.');
}

export function encodeToolObservation(observation: ToolObservation): JsonObject {
  if (!isOwnedToolObservation(observation))
    throw new Error('Tool observations must be decoded or constructed before encoding.');
  return Object.freeze({
    kind: observation.kind,
    ...(observation.execution ? { execution: { ...observation.execution } } : {}),

    summary: observation.summary,
    scope: encodeToolScope(observation.scope),
    output:
      observation.kind === 'result'
        ? observation.output
        : encodeToolFailureOutput(observation.output),
    ...(observation.content
      ? { content: Object.freeze(observation.content.map(encodeToolContent)) }
      : {}),
    ...(observation.metadata ? { metadata: observation.metadata } : {}),
    ...(observation.observedFacts
      ? { observedFacts: encodeToolResultFacts(observation.observedFacts) }
      : {})
  });
}

export function updateToolObservation(
  observation: ToolObservation,
  changes: {
    readonly execution?: import('./definition.js').ToolExecutionObservation;
    readonly summary?: string;
    readonly content?: readonly ToolContent[];
    readonly metadata?: JsonObject;
    readonly output?: JsonValue;
  }
): ToolObservation {
  if (!isOwnedToolObservation(observation))
    throw new Error('Tool observations must be owned before updating.');
  const execution = changes.execution
    ? parseExecution(parseJsonValue(changes.execution))
    : observation.execution;
  const summary = changes.summary ?? observation.summary;
  if (summary.trim().length === 0 || Buffer.byteLength(summary, 'utf8') > 64_000)
    throw new Error('Tool observation summary is invalid.');
  const content =
    changes.content === undefined
      ? observation.content
      : parseContent(parseJsonValue(changes.content, JSON_LIMITS));
  const metadata =
    changes.metadata === undefined
      ? observation.metadata
      : parseJsonObject(changes.metadata, JSON_LIMITS);
  if (observation.kind === 'failure') {
    const output =
      changes.output === undefined
        ? observation.output
        : parseFailureOutput(
            requireJsonObject(parseJsonValue(changes.output, JSON_LIMITS), 'Tool failure output')
          );
    return ownFailureObservation({
      ...observation,
      ...(execution ? { execution } : {}),
      summary,
      output,
      ...(content ? { content } : {}),
      ...(metadata ? { metadata } : {})
    });
  }
  const output =
    changes.output === undefined ? observation.output : parseJsonValue(changes.output, JSON_LIMITS);
  return ownResultObservation({
    ...observation,
    ...(execution ? { execution } : {}),
    summary,
    output,
    ...(content ? { content } : {}),
    ...(metadata ? { metadata } : {})
  });
}

function encodeToolScope(scope: ToolScope): JsonObject {
  return Object.freeze({
    resources: Object.freeze([...scope.resources]),
    coverage: scope.coverage,
    ...(scope.filters ? { filters: scope.filters } : {}),
    ...(scope.limits ? { limits: scope.limits } : {}),
    ...(scope.omitted ? { omitted: scope.omitted } : {}),
    ...(scope.truncated === undefined ? {} : { truncated: scope.truncated }),
    ...(scope.causes ? { causes: Object.freeze([...scope.causes]) } : {})
  });
}
function encodeToolContent(content: ToolContent): JsonObject {
  return content.type === 'text'
    ? Object.freeze({
        type: content.type,
        text: content.text,
        ...(content.mediaType ? { mediaType: content.mediaType } : {})
      })
    : Object.freeze({
        type: content.type,
        artifact: Object.freeze({ ...content.artifact }),
        ...(content.type === 'image' ? { detail: content.detail } : {})
      });
}
export function encodeToolFailureOutput(output: ToolFailureOutput): JsonObject {
  const common = { reason: output.reason } as const;
  if (output.reason === 'unknown_tool')
    return Object.freeze({
      ...common,
      toolCall: Object.freeze({
        ...(output.toolCall.id ? { id: output.toolCall.id } : {}),
        name: output.toolCall.name,
        input:
          output.toolCall.input.kind === 'json'
            ? Object.freeze({ kind: 'json', value: output.toolCall.input.value })
            : Object.freeze({ kind: 'text', value: output.toolCall.input.value })
      })
    });
  if (output.reason === 'policy')
    return Object.freeze({
      ...common,
      ...(output.tool ? { tool: output.tool } : {}),
      ...(output.policyReason ? { policyReason: output.policyReason } : {}),
      ...(output.details ? { details: output.details } : {})
    });
  if (output.reason === 'invalid_arguments')
    return Object.freeze({
      ...common,
      ...(output.issues ? { issues: encodeValidationIssues(output.issues) } : {}),
      ...(output.details ? { details: output.details } : {})
    });
  if (output.reason === 'invalid_output')
    return Object.freeze({ ...common, issues: encodeValidationIssues(output.issues) });
  if (output.reason === 'resource_blocked')
    return Object.freeze({ ...common, blocker: output.blocker, waitMs: output.waitMs,
      blockingResourceIds: [...output.blockingResourceIds] });
  if (output.reason === 'missing_service')
    return Object.freeze({
      ...common,
      service: output.service,
      ...(output.details ? { details: output.details } : {})
    });
  return Object.freeze({
    ...common,
    error: output.error,
    ...(output.details ? { details: output.details } : {})
  });
}
function encodeValidationIssues(value: ToolValidationIssues): JsonObject {
  return Object.freeze({
    issues: Object.freeze(
      value.issues.map((issue) =>
        Object.freeze({
          path: Object.freeze([...issue.path]),
          code: issue.code,
          message: issue.message
        })
      )
    )
  });
}

export function decodeToolContent(value: unknown): readonly ToolContent[] {
  const content = parseContent(
    parseJsonValue(value, {
      maxDepth: 40,
      maxCollectionEntries: 100000,
      maxStringBytes: 16000000,
      maxTotalBytes: 16000000
    })
  );
  if (!content) throw new Error('Tool content is required.');
  return content;
}

function parseExecution(
  value: JsonValue | undefined
): import('./definition.js').ToolExecutionObservation | undefined {
  if (value === undefined) return undefined;
  const record = requireJsonObject(value, 'Tool execution observation');
  if (
    Object.keys(record).length !== 1 ||
    !['not_started', 'settled', 'active', 'unknown'].includes(
      typeof record.state === 'string' ? record.state : ''
    )
  )
    throw new Error('Tool execution observation is invalid.');
  return Object.freeze({
    state: record.state as import('./definition.js').ToolExecutionObservation['state']
  });
}
