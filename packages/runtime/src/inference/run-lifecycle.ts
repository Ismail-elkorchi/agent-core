import type { HistorySourceCut } from '../history/contracts.js';
import {
  UNKNOWN_EFFECT_RECOVERY,
  closeExternalEffect,
  decodeEffectRecoveryCapability,
  issueEffectStartTicket,
  knownEffectExposure,
  settleExternalEffect,
  startExternalEffect,
  unknownEffectExposure,
  type EffectExposureQuantity,
  type EffectExposureReservation
} from '@agent-core/effects';
import type { ModelStreamEvent } from '@agent-core/model';
import {
  createModelRequest,
  ModelProviderError,
  parseModelResponse,
  type CompiledModelRequest,
  type ModelProfile,
  type ModelProvider,
  type ModelProviderErrorDiagnostic,
  type ModelProviderSession,
  type ModelRequest,
  type ModelResponse,
  type ModelUsage
} from '@agent-core/model';
import {
  hashJson,
  type ArtifactRepository,
  type EventAppendReceipt
} from '@agent-core/persistence';
import { randomUUID } from 'node:crypto';
import type { AgentAuditEvent, AgentEvent, AgentProgressEvent } from '../events.js';
import type { summarizeModelRequest } from '../orchestration/event-summaries.js';
import {
  providerFailureDiagnostic,
  type RequestTokenEstimate
} from '../orchestration/model-request.js';
import { ModelStreamInterruptedError } from '../orchestration/model-stream.js';
import { storeProviderStateArtifact } from '../orchestration/provider-state-artifacts.js';
import { AgentRunBudget } from '../run/budget.js';
import type {
  AgentTurnIdentity,
  AgentTurnSnapshotRecord,
  InferenceRequestFingerprintRecord,
  LogicalModelRequestRecord
} from '../run/contracts.js';
import type { AgentRunProcedure } from '../run/control/contracts.js';
import { providerWork } from '../run/control/contracts.js';
import type { AgentRunAdvance, AgentRunDriver } from '../run/control/driver.js';
import type { NativeSteeringCoordinator } from './native-steering.js';
import type { ParticipantExecutionBinding } from '../collaboration/contracts.js';
import {
  InferenceContextRejectedError,
  type InferenceLifecycle,
  InferenceOutcomeUnknownError,
  type InferenceService
} from './service.js';

export type RunInferenceResult =
  | {
      readonly kind: 'settled';
      readonly response: ModelResponse;
      readonly identity: AgentTurnIdentity;
    }
  | {
      readonly kind: 'failed';
      readonly identity: AgentTurnIdentity;
      readonly diagnostic: ModelProviderErrorDiagnostic;
    }
  | { readonly kind: 'outcome_unknown'; readonly effectId: string };
export interface RunInferenceInput {
  readonly assertSources?: () => Promise<void>;
  readonly withDispatchAuthority?: <T>(operation: () => Promise<T>) => Promise<T>;
  readonly capturedHistoryCut?: HistorySourceCut | undefined;
  readonly service: InferenceService;
  readonly steering?: NativeSteeringCoordinator;
  readonly options: {
    readonly provider: ModelProvider;
    readonly inferenceOwnerId?: string;
    readonly inferenceScope?: Readonly<{ participantId: string; budgetScopeId: string }>;
    readonly participant?: ParticipantExecutionBinding;
    readonly supervisor?: Readonly<{ groupId: string; withCurrent: <T>(operation: () => Promise<T>) => Promise<T> }>;
    readonly repositories: { readonly artifacts?: ArtifactRepository };
    readonly recordLogicalRequest?: (record: LogicalModelRequestRecord) => void | Promise<void>;
  };
  readonly request: ModelRequest;
  readonly compiled: CompiledModelRequest;
  readonly requestEstimate: RequestTokenEstimate;
  readonly requestFingerprint: InferenceRequestFingerprintRecord;
  readonly requestSummary: ReturnType<typeof summarizeModelRequest>;
  readonly turnRequest: {
    readonly runId: string;
    readonly turnIndex: number;
    readonly toolBatchId: string;
    readonly modelSession: ModelProviderSession;
    readonly snapshot: {
      readonly record: AgentTurnSnapshotRecord;
      readonly profile: ModelProfile;
    };
    readonly controller: AgentRunBudget;
    readonly run: AgentRunDriver;
  };
  readonly append: (event: AgentAuditEvent) => Promise<EventAppendReceipt>;
  readonly emit: (event: AgentProgressEvent) => Promise<void>;
  readonly advanceRun: (
    run: AgentRunDriver,
    procedure: AgentRunProcedure,
    advance: AgentRunAdvance
  ) => Promise<void>;
}
export function createRunInferenceLifecycle(
  input: RunInferenceInput & { readonly operation: 'generation' | 'native_generation' }
): {
  readonly lifecycle: InferenceLifecycle<RunInferenceResult>;
  readonly onStreamEvent: (
    event: Exclude<ModelStreamEvent, { readonly type: 'done' }>
  ) => Promise<void>;
} {
  const {
    request,
    requestEstimate,
    requestFingerprint,
    requestSummary,
    turnRequest,
    append,
    emit
  } = input;
  const identity = {
    turnIndex: turnRequest.snapshot.record.turnIndex,
    turnId: turnRequest.snapshot.record.turnId,
    requestAttempt: turnRequest.snapshot.record.requestAttempt
  };
  let effectId = '';
  let responseId = '';
  let sawUpdate = false;
  const onStreamEvent = async (
    event: Exclude<ModelStreamEvent, { readonly type: 'done' }>
  ): Promise<void> => {
    await input.steering?.observe(event);
    if (event.type === 'content') {
      sawUpdate = true;
      await emit({
        type: 'assistant.delta',
        ...identity,
        delta: event.content,
        accumulated: event.accumulated
      });
    } else if (event.type === 'reasoning') {
      sawUpdate = true;
      if (turnRequest.snapshot.profile.capabilities.reasoning?.separateOutput)
        await emit({
          type: 'assistant.reasoning',
          ...identity,
          delta: event.reasoning,
          accumulated: event.accumulatedReasoning,
          ...(event.channel ? { channel: event.channel } : {})
        });
    } else if (event.type === 'tool_call') {
      sawUpdate = true;
    } else if (event.type === 'status')
      await emit({
        type: 'assistant.status',
        ...identity,
        message: event.message
      });
  };
  const lifecycle: InferenceLifecycle<RunInferenceResult> = {
    start: async () => {
      await append({
        type: 'turn.snapshot.created',
        snapshot: {
          ...turnRequest.snapshot.record,
          requestAttempt: identity.requestAttempt
        }
      });
      if (input.options.recordLogicalRequest) {
        const ownedRequest = recordableModelRequest(request);
        await input.options.recordLogicalRequest(
          Object.freeze({
            ...identity,
            requestId: requestFingerprint.requestId,
            request: ownedRequest
          })
        );
      }
      await append({
        type: 'inference.request.fingerprinted',
        fingerprint: {
          ...requestFingerprint,
          requestAttempt: identity.requestAttempt
        }
      });
      const requestReceipt = await append({
        type: 'model.requested',
        ...identity,
        request: requestSummary
      });
      await emit({
        type: 'model.requested',
        ...identity,
        request: requestSummary,
        estimate: requestEstimate,
        ...(turnRequest.snapshot.profile.limits.contextTokens === undefined
          ? {}
          : { contextWindowTokens: turnRequest.snapshot.profile.limits.contextTokens })
      });
      const start = async () => {
      await input.assertSources?.();
      const exactRequest = recordableModelRequest(request);
      const parametersDigest = input.compiled.inputIdentity.replace(/^sha256:/u, '');
      const recovery = input.options.provider.requestRecovery
        ? decodeEffectRecoveryCapability(input.options.provider.requestRecovery(exactRequest))
        : UNKNOWN_EFFECT_RECOVERY;
      const exposure = providerExposureReservation(requestEstimate);
      effectId = `${requestFingerprint.requestId}:${String(identity.requestAttempt)}`;
      responseId = randomUUID();
      const issued = issueEffectStartTicket({
        intent: Object.freeze({
          effectId,
          ownerId: turnRequest.runId,
          implementationId: input.options.provider.implementationId,
          parametersDigest,
          recovery,
          exposure
        }),
        ticketId: randomUUID(),
        settlementPermitId: randomUUID(),
        driverGeneration: turnRequest.run.state().driverGeneration,
        currentDriverGeneration: turnRequest.run.state().driverGeneration
      });
      if (issued.status !== 'issued')
        throw new Error(`Provider effect ${effectId} was rejected before intent commit.`);
      await turnRequest.run.transitionProvider('authorize_provider_request', identity, () => ({
        kind: 'provider',
        stage: 'effect_ready',
        invocationId: requestFingerprint.requestId,
        identity,
        toolBatchId: turnRequest.toolBatchId,
        requestEventId: requestReceipt.eventId,
        responseId,
        effect: issued.state
      }));
      const current = providerWork(turnRequest.run.state(), identity);
      if (current.stage !== 'effect_ready')
        throw new Error(`Provider effect ${effectId} lost its issued ticket.`);
      const started = startExternalEffect(
        current.effect,
        current.effect.ticket,
        turnRequest.run.state().driverGeneration
      );
      if (started.status !== 'started')
        throw new Error(
          `Provider effect ${effectId} could not consume its start authority: ${started.reason}.`
        );
      await turnRequest.run.transitionProvider('start_provider_request', identity, () => ({
        ...current,
        stage: 'effect_pending',
        effect: started.state
      }));
      };
      const authority = input.options.participant ?? input.options.supervisor;
      return authority ? authority.withCurrent(start) : start();
    },
    settle: async (responseWithPrivateState) => {
      await input.steering?.finishResponse();
      if (!sawUpdate && responseWithPrivateState.content)
        await emit({
          type: 'assistant.delta',
          ...identity,
          delta: responseWithPrivateState.content,
          accumulated: responseWithPrivateState.content
        });
      const providerState =
        responseWithPrivateState.providerState && input.options.repositories.artifacts
          ? await storeProviderStateArtifact({
              artifacts: input.options.repositories.artifacts,
              turnIndex: turnRequest.turnIndex,
              state: responseWithPrivateState.providerState
            })
          : undefined;
      const response = durableProviderResponse(
        responseWithPrivateState,
        turnRequest.snapshot.profile.capabilities.reasoning?.separateOutput === true
      );
      const settlementEvent: Extract<AgentEvent, { type: 'provider.attempt.settled' }> = {
        type: 'provider.attempt.settled',
        ...identity,
        effectId,
        responseId,
        response,
        ...(requestFingerprint.programReceiptsThrough === undefined ? {} : { programReceiptsThrough: requestFingerprint.programReceiptsThrough }),
        ...(providerState ? { providerState } : {})
      };
      const settlementReceipt = await turnRequest.run.append(
        settlementEvent,
        providerSettlementKey(effectId, responseId)
      );
      const pending = providerWork(turnRequest.run.state(), identity);
      if (pending.stage !== 'effect_pending' || pending.effect.intent.effectId !== effectId)
        throw new Error(`Provider effect ${effectId} completed outside its durable start state.`);
      const effectSettlement = settleExternalEffect(
        pending.effect,
        pending.effect.settlementPermit,
        {
          outcome: 'succeeded',
          resultDigest: hashJson(settlementEvent),
          exposure: response.usage
            ? knownEffectExposure(providerUsageQuantities(response.usage))
            : unknownEffectExposure(pending.effect.intent.exposure)
        }
      );
      if (effectSettlement.status !== 'settled' && effectSettlement.status !== 'already_settled') {
        throw new Error(
          `Provider effect ${effectId} could not settle: ${effectSettlement.status === 'rejected' ? effectSettlement.reason : 'effect was already closed'}.`
        );
      }
      await turnRequest.run.transitionProvider('reconcile_provider_request', identity, () => ({
        ...pending,
        stage: 'settled',
        effect: effectSettlement.state,
        settlementReference: {
          runId: turnRequest.runId,
          eventId: settlementReceipt.eventId,
          sequence: settlementReceipt.sequence,
          hash: settlementReceipt.hash
        }
      }));
      return Object.freeze({
        kind: 'settled',
        response,
        identity: Object.freeze(identity)
      });
    },
    notSent: async (error) => {
      const pending = providerWork(turnRequest.run.state(), identity);
      if (pending.stage !== 'effect_pending' || pending.effect.intent.effectId !== effectId) throw error;
      const diagnostic = { provider: input.options.provider.id, code: 'invalid_request' as const, retryable: false,
        causeSummary: { message: error.message } };
      const failed = { type: 'provider.attempt.failed' as const, ...identity, effectId, responseId,
        inputIdentity: input.compiled.inputIdentity, diagnostic };
      const receipt = await turnRequest.run.append(failed, providerSettlementKey(effectId, responseId));
      const settled = settleExternalEffect(pending.effect, pending.effect.settlementPermit, {
        outcome: 'failed', resultDigest: hashJson(failed), exposure: knownEffectExposure([])
      });
      if (settled.status !== 'settled' && settled.status !== 'already_settled')
        throw new Error('Known not-sent provider attempt could not settle its original effect.');
      await turnRequest.run.transitionProvider('reconcile_provider_request', identity, () => ({ ...pending,
        stage: 'failed', effect: settled.state,
        settlementReference: { runId: turnRequest.runId, eventId: receipt.eventId, sequence: receipt.sequence, hash: receipt.hash }
      }));
      // Preserve the exact admission cause for lawful ordinary preparation retry.
      throw error;
    },
    uncertain: async (error) => {
      const pending = providerWork(turnRequest.run.state(), identity);
      if (pending.stage !== 'effect_pending' || pending.effect.intent.effectId !== effectId)
        throw error;
      const failure =
        error instanceof InferenceOutcomeUnknownError ? (error.cause ?? error) : error;
      const cause = failure instanceof ModelStreamInterruptedError ? failure.cause : failure;
      const rejected =
        error instanceof InferenceContextRejectedError &&
        !sawUpdate &&
        error.inputIdentity === input.compiled.inputIdentity;
      // Ordinary generation produces candidate output, not execution effects. Losing
      // an empty response leaves its charge uncertain, but no client tool to reconcile.
      // Native execution and genuinely interrupted streams retain their recovery boundary.
      const failedGeneration =
        input.operation === 'generation' &&
        cause instanceof ModelProviderError &&
        // A fully received generation can contain invalid call JSON even after
        // text deltas. No tool has been dispatched at this boundary.
        (!sawUpdate || (cause.code === 'malformed_response' && cause.diagnostic.eventType === 'invalid_tool_arguments')) &&
        !(failure instanceof ModelStreamInterruptedError && failure.finalResponseReceived) &&
        cause.provider === input.options.provider.id &&
        !request.signal?.aborted;
      const generationError = rejected
        ? new ModelProviderError({
            provider: input.options.provider.id,
            code: 'context_overflow',
            message: error.message,
            cause: error
          })
        : failedGeneration
          ? cause
          : undefined;
      if (generationError) {
        const diagnostic = Object.freeze({
          ...generationError.diagnostic,
          causeSummary: Object.freeze({
            ...generationError.diagnostic.causeSummary,
            message: generationError.message
          })
        });
        const failed = {
          type: 'provider.attempt.failed' as const,
          ...identity,
          effectId,
          responseId,
          inputIdentity: input.compiled.inputIdentity,
          diagnostic
        };
        const receipt = await turnRequest.run.append(
          failed,
          providerSettlementKey(effectId, responseId)
        );
        const settled = settleExternalEffect(pending.effect, pending.effect.settlementPermit, {
          outcome: 'failed',
          resultDigest: hashJson(failed),
          exposure: unknownEffectExposure(pending.effect.intent.exposure)
        });
        if (settled.status !== 'settled' && settled.status !== 'already_settled')
          throw new Error('Failed provider attempt could not settle its original effect.');
        await turnRequest.run.transitionProvider('reconcile_provider_request', identity, () => ({
          ...pending,
          stage: 'failed',
          effect: settled.state,
          settlementReference: {
            runId: turnRequest.runId,
            eventId: receipt.eventId,
            sequence: receipt.sequence,
            hash: receipt.hash
          }
        }));
        await emit({ type: 'model.failed', ...identity, diagnostic });
        return Object.freeze({
          kind: 'failed',
          identity: Object.freeze(identity),
          diagnostic
        });
      }
      const closed = closeExternalEffect(pending.effect, 'unknown_outcome');
      await turnRequest.run.transitionProvider('reconcile_provider_request', identity, () => ({
        ...pending,
        stage: 'outcome_unknown',
        effect: closed
      }));
      const providerDiagnostic = providerFailureDiagnostic(cause);
      const diagnostic = {
        provider: input.options.provider.id,
        code: 'unknown' as const,
        retryable: false,
        ...providerDiagnostic,
        causeSummary: {
          ...providerDiagnostic?.causeSummary,
          message: cause instanceof Error ? cause.message : String(cause)
        }
      };
      if (failure instanceof ModelStreamInterruptedError) {
        const visible = failure.content.trim();
        const event = {
          type: 'assistant.interrupted' as const,
          ...(turnRequest.snapshot.record.contextRecovery ? { contextRecovery: true as const } : {}),
          ...identity,
          content: failure.content,
          modelOutput: visible
            ? {
                status: 'partial' as const,
                message: visible,
                source: 'stream_recovery' as const,
                turnIndex: identity.turnIndex
              }
            : { status: 'absent' as const },
          ...(turnRequest.snapshot.profile.capabilities.reasoning?.separateOutput !== true ||
          failure.reasoning === undefined
            ? {}
            : { reasoning: failure.reasoning }),
          ...(failure.reasoningSummary === undefined
            ? {}
            : { reasoningSummary: failure.reasoningSummary }),
          finalResponseReceived: failure.finalResponseReceived,
          diagnostic
        };
        await append(event);
        await emit(event);
      } else {
        const event = { type: 'model.failed' as const, ...identity, diagnostic };
        await append(event);
        await emit(event);
      }
      return Object.freeze({ kind: 'outcome_unknown', effectId });
    }
  };
  return { lifecycle, onStreamEvent };
}
export async function invokeRunInference(input: RunInferenceInput): Promise<RunInferenceResult> {
  const governed = createRunInferenceLifecycle({ ...input, operation: 'generation' });
  return input.service.invokeWithLifecycle(
    {
      ...(input.withDispatchAuthority ? { withDispatchAuthority: input.withDispatchAuthority } : {}),
      stateSelectionId: input.requestFingerprint.stateSelectionId,
      capturedHistoryCut: input.capturedHistoryCut,
      request: input.request,
      compiled: input.compiled,
      profile: input.turnRequest.snapshot.profile,
      session: input.turnRequest.modelSession,
      turnIndex: input.turnRequest.turnIndex,
      onStreamEvent: governed.onStreamEvent
    },
    governed.lifecycle,
    {
      invocationId: input.requestFingerprint.requestId,
      ownerId: input.options.inferenceOwnerId ?? input.turnRequest.runId,
      ...input.options.inferenceScope,
      purpose: input.turnRequest.snapshot.record.contextRecovery ? 'context_recovery' : 'agent_step',
      runId: input.turnRequest.runId
    }
  );
}

function recordableModelRequest(request: ModelRequest): Omit<ModelRequest, 'signal'> {
  return createModelRequest({
    model: request.model,
    messages: request.messages,
    ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
    ...(request.topP === undefined ? {} : { topP: request.topP }),
    ...(request.maxOutputTokens === undefined ? {} : { maxOutputTokens: request.maxOutputTokens }),
    ...(request.responseFormat === undefined ? {} : { responseFormat: request.responseFormat }),
    ...(request.tools === undefined ? {} : { tools: request.tools }),
    ...(request.keepAlive === undefined ? {} : { keepAlive: request.keepAlive }),
    ...(request.reasoning === undefined ? {} : { reasoning: request.reasoning }),
    ...(request.logprobs === undefined ? {} : { logprobs: request.logprobs }),
    ...(request.topLogprobs === undefined ? {} : { topLogprobs: request.topLogprobs }),
    ...(request.providerOptions === undefined ? {} : { providerOptions: request.providerOptions }),
    ...(request.metadata === undefined ? {} : { metadata: request.metadata })
  });
}

function providerExposureReservation(estimate: RequestTokenEstimate): EffectExposureReservation {
  return Object.freeze({
    quantities: Object.freeze([
      Object.freeze({
        unit: 'prompt_tokens',
        amount: Math.ceil(estimate.totalPromptTokens)
      }),
      Object.freeze({
        unit: 'completion_tokens',
        amount: Math.ceil(estimate.outputReserveTokens)
      })
    ])
  });
}

export function providerUsageQuantities(usage: ModelUsage): readonly EffectExposureQuantity[] {
  return Object.freeze([
    Object.freeze({
      unit: 'prompt_tokens',
      amount: Math.ceil(usage.promptTokens)
    }),
    Object.freeze({
      unit: 'completion_tokens',
      amount: Math.ceil(usage.completionTokens)
    })
  ]);
}

function durableProviderResponse(
  response: ModelResponse,
  reasoningVisible: boolean
): ModelResponse {
  return parseModelResponse({
    content: response.content,
    ...(response.output === undefined ? {} : { output: response.output }),
    model: response.model,
    provider: response.provider,
    ...(response.requestId === undefined ? {} : { requestId: response.requestId }),
    ...(response.transport === undefined ? {} : { transport: response.transport }),
    ...(response.usage === undefined ? {} : { usage: response.usage }),
    ...(!reasoningVisible || response.reasoning === undefined
      ? {}
      : { reasoning: response.reasoning }),
    ...(response.reasoningSummary === undefined
      ? {}
      : { reasoningSummary: response.reasoningSummary }),
    ...(response.toolCalls === undefined ? {} : { toolCalls: response.toolCalls }),
    terminationReason: response.terminationReason,
    ...(response.providerTerminationReason === undefined
      ? {}
      : { providerTerminationReason: response.providerTerminationReason })
  });
}

export function providerSettlementKey(effectId: string, responseId: string): string {
  return `provider-settlement:${effectId}:${responseId}`;
}
