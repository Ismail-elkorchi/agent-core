import { hashJson, PersistenceConflictError } from '@agent-core/persistence';
import type { ContextTransitionCommit, ContextWindowRecord } from '../context/contracts.js';
import { contextEntrySchema } from '../context/schema.js';
import type {
  SessionBranchEntry,
  SessionContextTransitionEntry,
  SessionDescriptor,
  SessionReplayState,
  SessionRunFinalization
} from './contracts.js';

export function sessionReplayState(
  session: SessionDescriptor,
  branch: readonly SessionBranchEntry[],
  finalizations: readonly SessionRunFinalization[],
  sourceRevision: number
): SessionReplayState {
  const branchIds = new Set(branch.map((entry) => entry.id));
  const runFinalizations = Object.freeze(
    finalizations.filter((record) => branchIds.has(record.throughEntryId))
  );
  const ended = new Set(runFinalizations.map((record) => record.runId));
  const unfinished = branch.flatMap((entry) =>
    entry.type === 'input' && !ended.has(entry.runId) ? [entry.runId] : []
  );
  const latest = runFinalizations.at(-1)?.runId;
  const contextWindow = latestContextWindow(branch);
  return Object.freeze({
    session,
    branch: Object.freeze([...branch]),
    runFinalizations,
    sourceRevision,
    ledgerRunIds: Object.freeze([...new Set([...unfinished, ...(latest ? [latest] : [])])]),
    ...(contextWindow ? { contextWindow } : {})
  });
}
export function latestContextWindow(
  branch: readonly SessionBranchEntry[]
): ContextWindowRecord | undefined {
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index];
    if (entry?.type === 'context_transition') return entry.window;
  }
  return undefined;
}
export function validateContextCommit(
  sessionId: string,
  branch: readonly SessionBranchEntry[],
  sourceRevision: number,
  input: ContextTransitionCommit,
  finalizations: readonly SessionRunFinalization[] = []
): void {
  validateContextCommitState(sessionId, {
    leafId: branch.at(-1)?.id ?? null,
    context: [...branch].reverse().find((entry): entry is SessionContextTransitionEntry => entry.type === 'context_transition') ?? null,
    refs: new Map(branch.map(entry => [entry.id, hashJson(entry)])),
    finalizations
  }, sourceRevision, input);
}

export function validateContextCommitState(
  sessionId: string,
  source: {
    readonly leafId: string | null;
    readonly context: SessionContextTransitionEntry | null;
    readonly refs: ReadonlyMap<string, string>;
    readonly finalizations: readonly Pick<SessionRunFinalization, 'runId' | 'throughEntryId'>[];
  },
  sourceRevision: number,
  input: ContextTransitionCommit
): void {
  const leaf = source.leafId;
  const currentWindowId = source.context?.window.windowId ?? null;
  if (
    input.expectedLeafId !== leaf ||
    input.expectedSourceRevision !== sourceRevision ||
    input.expectedWindowId !== currentWindowId
  ) {
    throw new PersistenceConflictError(
      'Context transition is stale: accepted input, branch, or context changed. Capture a new source cut and revalidate.'
    );
  }
  const cut = input.window.historyPosition;
  if (
    cut.sessionId !== sessionId ||
    cut.throughEntryId !== leaf ||
    cut.sourceRevision !== sourceRevision ||
    input.window.parentWindowId !== currentWindowId ||
    input.transition.previousWindowId !== currentWindowId ||
    input.transition.windowId !== input.window.windowId
  )
    throw new Error('Context transition identities do not match its captured boundary.');
  const refs = source.refs;
  for (const ref of [...input.window.selection.retained, ...(input.window.selection.excerpts ?? []).map(excerpt => excerpt.source)]) {
    const ledger = ref.event
      ? cut.ledgerHeads?.find((head) => head.runId === ref.event?.runId)
      : undefined;
    const finalized =
      ref.event &&
      source.finalizations.some(
        (record) =>
          record.runId === ref.event?.runId &&
          refs.has(record.throughEntryId)
      );
    const eventCovered =
      ref.sha256 === ref.event?.hash &&
      (finalized === true || (ledger !== undefined && ref.event.sequence <= ledger.sequence));
    if (ref.sessionId !== sessionId || (!eventCovered && refs.get(ref.entryId) !== ref.sha256))
      throw new Error('Context retained source is unavailable or outside the branch.');
  }
}
export function contextCommitRetry(
  entries: readonly SessionBranchEntry[],
  input: ContextTransitionCommit
): SessionContextTransitionEntry | undefined {
  const existing = entries.find(
    (entry): entry is SessionContextTransitionEntry =>
      entry.type === 'context_transition' &&
      entry.transition.idempotencyKey === input.transition.idempotencyKey
  );
  if (
    existing &&
    (existing.transition.requestFingerprint !== input.transition.requestFingerprint ||
      hashJson(existing.window.selection) !== hashJson(input.window.selection) ||
      existing.window.outputReservation !== input.window.outputReservation ||
      existing.window.reason !== input.window.reason ||
      hashJson(existing.sessionState ?? null) !==
        hashJson(input.sessionState ?? null))
  )
    throw new PersistenceConflictError(
      'Context transition idempotency key has conflicting content.'
    );
  return existing;
}

/** Decode the current format only. Committed transitions are immutable source records. */
export function decodeContextTransitionEntry(value: unknown): SessionContextTransitionEntry {
  const entry = contextEntrySchema.parse(value);
  if (
    entry.transition.windowId !== entry.window.windowId ||
    entry.transition.previousWindowId !== entry.window.parentWindowId
  ) {
    throw new Error('Context transition record identities disagree.');
  }
  if (entry.transition.admission.outputReservation !== entry.window.outputReservation ||
      (entry.transition.requestedOutputReservation !== undefined && entry.transition.requestedOutputReservation !== entry.window.outputReservation))
    throw new Error('Context output reservation differs from its admitted window.');
  const fingerprint = hashJson({
    ...(entry.transition.requestedRenewal === undefined ? {} : { renewal: entry.transition.requestedRenewal }),
    ...(entry.transition.requestedOutputReservation === undefined ? {} : { outputReservation: entry.transition.requestedOutputReservation }),
    ...(entry.sessionState ? { sessionState: entry.sessionState } : {}),
    expectedWindowId: entry.transition.previousWindowId,
    idempotencyKey: entry.transition.idempotencyKey,
    selection: {
      retained: entry.window.selection.retained,
      ...(entry.window.selection.handoff ? { handoff: entry.window.selection.handoff } : {}),
      ...(entry.window.selection.materials ? { materials: entry.window.selection.materials } : {}),
      ...(entry.window.selection.skills ? { skills: entry.window.selection.skills } : {}),
      ...(entry.window.selection.sessionState ? { sessionState: entry.window.selection.sessionState } : {}),
      ...(entry.window.selection.artifacts ? { artifacts: entry.window.selection.artifacts } : {}),
      ...(entry.window.selection.excerpts ? { excerpts: entry.window.selection.excerpts } : {}),
      ...(entry.window.selection.protected ? { protected: entry.window.selection.protected } : {}),
    },
    reason: entry.window.reason,
    ...(entry.transition.requestedSourceRevision === undefined
      ? {}
      : { expectedSourceRevision: entry.transition.requestedSourceRevision })
  });
  if (hashJson(entry.window.selection) !== entry.transition.selectionFingerprint)
    throw new Error(
      'Context selected provider state fingerprint does not match its committed window.'
    );
  if (fingerprint !== entry.transition.requestFingerprint)
    throw new Error(
      'Context transition request fingerprint does not match its committed selection.'
    );
  return entry;
}
