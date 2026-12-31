import { MaterialAccessError, materialOwnerSchema, qualifiedMaterialRefSchema } from '../material/contracts.js';
import { skillReferenceSchema, skillSelectionReferencesSchema, skillDiscoveryRequestSchema, skillScopeDiscoveryRequestSchema, skillResourceReadRequestSchema, skillLoadRequestSchema } from '@agent-core/skills';
import { contextOperationalInspectionPageSchema } from '../session/operational.js';
import { grantContextControlTool } from './recovery.js';
import { ContextInspectionSizeError, MAX_MANIFEST_BYTES, contextInspectionStartCursor, contextInspectionCursor, contextInspectionSchema } from './inspection.js';
import { parseJsonObject, parseJsonValue, type JsonObject, type JsonValue } from '@agent-core/json';
import {
  compactToolJsonSchema,
  defaultToolModelContent,
  invalidToolInputObservation,
  updateToolObservation,
  artifactRefSchema,
  artifactScope,
  ToolInputError,
  defineTool,
  type ToolCanonicalizationContext,
  type ToolExecutionContext,
  type ToolObservationInput,
  type CompiledToolDefinition
} from '@agent-core/tools';
import * as z from 'zod';
import { historyCutSchema, sourceSchema, sourceExcerptSchema } from '../history/schema.js';
import { scopedTool, scopePath, invocationIdentity } from '../history/tool-support.js';
import { contextTransitionRequestSchema } from './schema.js';
import { hashJson, decodeOwnedArtifactRef, PersistenceConflictError, type ArtifactRepository } from '@agent-core/persistence';
import { SESSION_STATE_GUIDANCE, sessionStatePageSchema, sessionStateReadSchema, sessionStateSearchSchema, sessionStateOperationSchema, sessionStateOperationInputSchema, sessionStateItemRefSchema, plannedSessionStateRefs } from '../session/session-state.js';
import type { HistorySourceExcerpt } from '../history/contracts.js';
import type { ContextService } from './service.js';
const jsonOutputSchema: z.ZodType<JsonValue> = z.json();
/** Internal construction receives explicit owned storage, never a public staging capability. */
export function contextToolDefinitions(options: {
  readonly context: ContextService;
  readonly artifacts: ArtifactRepository;
  readonly maxSourceBytes: number;
  readonly prefix?: string;
}): readonly CompiledToolDefinition[] {
  const prefix = options.prefix ?? 'context';
  const sources = z.array(sourceSchema).max(10000).readonly();
  const selectionShape = {
    reason: z.string().min(1), renewal: z.boolean().optional(), outputReservation: z.int().positive().optional(), retain: sources.optional(),
    add: sources.optional(), release: sources.optional(), recentFrom: sourceSchema.optional(),
    excerpts: z.array(sourceExcerptSchema).max(10000).readonly().optional(),
    sessionState: z.array(sessionStateItemRefSchema).max(10000).readonly().optional(),
    materials: z.array(qualifiedMaterialRefSchema).max(256).readonly().optional(),
    skills: skillSelectionReferencesSchema.optional(),
    artifacts: z.array(z.discriminatedUnion('representation', [
      z.strictObject({ artifact: artifactRefSchema, representation: z.literal('reference') }),
      z.strictObject({ artifact: artifactRefSchema, representation: z.literal('text'),
        range: z.strictObject({ offset: z.int().nonnegative(), bytes: z.int().positive() }).optional() })
    ])).max(10000).readonly().optional()
  };
  const operations = z.array(sessionStateOperationInputSchema).min(1).max(256).readonly();
  const updateSchema = z.strictObject({
    ...selectionShape,
    owner: materialOwnerSchema.optional(),
    operations: operations.optional(),
    activateSaved: z.boolean().default(true),
    saveOnly: z.boolean().optional()
  });
  const canonicalize = async (value: z.output<typeof updateSchema>, planning: ToolCanonicalizationContext) => {
    if (!planning.invocation) throw new Error('Context operation requires an invocation.');
    const origin = await options.context.sessionStateOrigin(planning.invocation);
    const cut = await options.context.history.capture();
    if (cut.sessionId !== origin.sessionId || cut.branchId !== origin.branchId)
      throw new Error('Context branch changed after the originating inference.');
    const identity = invocationIdentity(planning);
    const batchOperations = value.operations?.map(operation => sessionStateOperationSchema.parse(operation));
    if (value.saveOnly === true) {
      if (!batchOperations) throw new ToolInputError('saveOnly requires operations.');
      if (value.renewal !== undefined || value.outputReservation !== undefined || value.retain !== undefined ||
          value.add !== undefined || value.release !== undefined || value.recentFrom !== undefined ||
          value.excerpts !== undefined || value.sessionState !== undefined || value.materials !== undefined ||
          value.skills !== undefined || value.artifacts !== undefined)
        throw new ToolInputError('saveOnly cannot also change the selected view.');
      const owner = value.owner ?? { kind: 'session' as const, sessionId: origin.sessionId, branchId: origin.branchId };
      return { mode: 'save' as const, reason: value.reason, owner, idempotencyKey: identity, branchId: origin.branchId,
        capturedHistoryCut: origin.capturedHistoryCut, inference: origin.inference, operations: batchOperations };
    }
    if (value.owner !== undefined) throw new ToolInputError('owner requires saveOnly: true.');
    if (!batchOperations && !value.activateSaved)
      throw new ToolInputError('activateSaved=false requires operations.');
    const window = await options.context.history.selectedContext(cut);
    const batch = batchOperations ? { owner: { kind: 'session' as const, sessionId: origin.sessionId, branchId: origin.branchId },
      idempotencyKey: identity, branchId: origin.branchId, capturedHistoryCut: origin.capturedHistoryCut,
      inference: origin.inference, operations: batchOperations } : undefined;
    const changed = batch ? plannedSessionStateRefs(batch) : undefined;
    const { artifacts, activateSaved } = value;
    const selection = await options.context.selectSources(cut, {
      ...(value.sessionState === undefined ? {} : { sessionState: value.sessionState }),
      ...(value.materials === undefined ? {} : { materials: value.materials }),
      ...(value.skills === undefined ? {} : { skills: value.skills }),
      ...(value.excerpts === undefined ? {} : { excerpts: value.excerpts }),
      ...(value.recentFrom === undefined ? {} : { recentFrom: value.recentFrom }),
      ...(value.retain === undefined ? {} : { retain: value.retain }),
      ...(value.add === undefined ? {} : { add: value.add }),
      ...(value.release === undefined ? {} : { release: value.release }),
      ...(artifacts ? { artifacts: artifacts.map(value => {
      const ref = decodeOwnedArtifactRef(parseJsonObject(value.artifact));
      if (ref.visibility !== 'public') throw new Error('Only public artifacts may enter a selected view.');
      return value.representation === 'reference' ? { artifact: ref, representation: 'reference' as const }
        : { artifact: ref, representation: 'text' as const, ...(value.range ? { range: value.range } : {}) };
    }) } : {}) });
    return { mode: 'activate' as const, ...value, cut, expectedWindowId: window?.windowId ?? null, identity,
      ...(batch ? { batch } : {}),
      selection: activateSaved && changed ? { ...selection,
        sessionState: [...(selection.sessionState ?? []).filter(ref => !changed.some(revision => revision.itemId === ref.itemId)), ...changed.filter(item => !item.deleted).map(({ itemId, revisionId }) => ({ itemId, revisionId }))] } : selection };
  };
  const observe = async (value: Awaited<ReturnType<typeof canonicalize>>, execution: ToolExecutionContext): Promise<ToolObservationInput<JsonValue>> => {
    if (value.mode === 'save') {
      try {
        const receipt = await options.context.saveSessionState({ owner: value.owner, idempotencyKey: value.idempotencyKey,
          branchId: value.branchId, capturedHistoryCut: value.capturedHistoryCut, inference: value.inference,
          operations: value.operations });
        return { kind: 'result', execution: { state: 'settled' },
          scope: { resources: [value.owner.kind === 'scope' ? materialScope(value.owner) : scopePath('session_state', value.owner.sessionId, value.owner.branchId)], coverage: 'complete' },
          summary: 'Narrative changes durably saved; the active view is unchanged.', output: parseJsonValue(receipt) };
      } catch (error) {
        return stateToolRejection(error, `${prefix}_transition`);
      }
    }
    const current = await options.context.history.capture();
    if (current.sessionId !== value.cut.sessionId || current.branchId !== value.cut.branchId)
      throw new Error('Context branch changed after authorization.');
    const committed = await options.context.findTransition(value.identity);
    if (committed && value.batch && committed.sessionState?.fingerprint !== hashJson(value.batch))
      throw new ToolInputError('Context idempotency key has conflicting state operations.');
    if (committed) return { kind: 'result', execution: { state: 'settled' },
      scope: { resources: [scopePath('context', value.cut.sessionId, value.cut.branchId)], coverage: 'complete' },
      summary: 'Context view committed after admission.', output: { status: 'committed', windowId: committed.window.windowId } };
    let staged;
    try { staged = value.batch ? await options.context.stageSessionState(value.batch) : undefined; }
    catch (error) { return stateToolRejection(error, `${prefix}_transition`); }
    const invocation = execution.invocation;
    if (!invocation) throw new Error('Context operation requires an invocation.');
    const { runId, turnId, requestAttempt, toolBatchId, callIndex, toolAttempt } = invocation;
    const result = await options.context.schedule(contextTransitionRequestSchema.parse({
      toolInvocation: { runId, turnId, requestAttempt, toolBatchId, callIndex, toolAttempt },
      expectedCut: value.cut, expectedWindowId: value.expectedWindowId, expectedSourceRevision: value.cut.sourceRevision,
      ...(staged ? { sessionState: staged } : {}), idempotencyKey: value.identity,
      reason: value.reason, ...(value.renewal === undefined ? {} : { renewal: value.renewal }),
      ...(value.outputReservation === undefined ? {} : { outputReservation: value.outputReservation }), selection: value.selection
    }));
    return { kind: 'result', execution: { state: 'settled' },
      scope: { resources: [scopePath('context', value.cut.sessionId, value.cut.branchId)], coverage: 'complete' },
      summary: 'View activation scheduled; the exact successor must pass admission before publication.',
      output: { status: 'scheduled', ...result } };
  };
  const viewTool = defineTool({
    name: `${prefix}_transition`,
    implementationId: 'agent-core.context-transition.v3',
    description: `${SESSION_STATE_GUIDANCE} Update the context view and/or narrative state. operations saves a conditional batch: by default the saved revisions are activated atomically with the view (activateSaved=false keeps the supplied selection unchanged), or saveOnly=true stores them without changing the active view (owner optional). Without operations, activate exact existing revisions and sources. retain/add/release edit complete originals; excerpts, sessionState, materials, skills and artifacts select exact existing material. renewal starts a new provider continuation. outputReservation proposes a bounded output allowance within host policy. A scheduled successor requires admission before publication.`,
    schema: updateSchema,
    outputSchema: jsonOutputSchema,
    transformJsonSchema: compactToolJsonSchema,
    effectEnvelope: { accesses: [{ mode: 'read', scope: 'session_state' }, { mode: 'read', scope: 'materials' }, { mode: 'read', scope: 'skills' }, { mode: 'read', scope: 'artifacts' }, { mode: 'write', scope: 'context' }, { mode: 'write', scope: 'session_state' }, { mode: 'write', scope: 'materials' }],
      lockScopes: ['context', 'session_state', 'materials'] },
    canonicalizeInput: canonicalize,
    deriveEffects(value) {
      if (value.mode === 'save') {
        const scope = value.owner.kind === 'scope' ? materialScope(value.owner) : scopePath('session_state', value.capturedHistoryCut.sessionId, value.branchId);
        return { accesses: [{ mode: 'write' as const, scope }, ...(value.operations.some(operation => operation.kind === 'edit') ? [{ mode: 'read' as const, scope }] : [])],
          lockScopes: [scope], recovery: { kind: 'buffered_mutation' as const, transactionId: value.idempotencyKey,
            reconcilerId: 'agent-core.session-state-save.v1', authority: scope } };
      }
      const contextScope = scopePath('context', value.cut.sessionId, value.cut.branchId);
      const scopes = [contextScope, ...(value.batch ? [scopePath('session_state', value.cut.sessionId, value.cut.branchId)] : [])];
      const accesses = [...scopes.map(scope => ({ mode: 'write' as const, scope })),
        ...(value.selection.sessionState?.length || value.batch?.operations.some(operation => operation.kind === 'edit')
          ? [{ mode: 'read' as const, scope: scopePath('session_state', value.cut.sessionId, value.cut.branchId) }] : []),
        ...(value.selection.materials ?? []).map(item => ({ mode: 'read' as const, scope: `materials/${encodeURIComponent(JSON.stringify(item.owner))}` })),
        ...(value.selection.skills ?? []).map(item => ({ mode: 'read' as const, scope: `skills/${encodeURIComponent(item.scopeId)}` })),
        ...(value.selection.artifacts ?? []).map(item => ({ mode: 'read' as const, scope: artifactScope(item.artifact.artifactId) }))];
      return { accesses: [...new Map(accesses.map(access => [`${access.mode}:${access.scope}`, access])).values()], lockScopes: scopes,
        recovery: { kind: 'buffered_mutation' as const, transactionId: value.identity,
          reconcilerId: 'agent-core.context-transition.v3', authority: contextScope } };
    },
    invoke: observe,
    async recover(value, _effect, execution) { return { status: 'settled', observation: await observe(value, execution) }; }
  });
  const materialScope = (owner: z.output<typeof materialOwnerSchema>) => `materials/${encodeURIComponent(JSON.stringify(owner))}`;
  const materials = options.context.materials, skills = options.context.skills;
  const materialTools = [
    scopedTool({ name: `${prefix}_material_scopes`, description: 'Discover only host-granted material scopes with bounded metadata and complete output accounting. Subjects and audiences are separate; no global session directory is exposed.',
      schema: sessionStatePageSchema, mode: 'read', root: 'materials',
      canonicalize(value) { return Promise.resolve({ value, scope: 'materials' }); },
      async invoke(value) { return options.context.listMaterialScopes(sessionStatePageSchema.parse(value)); } })
  ];
  const canonicalizeStateRead = async (value: JsonObject) => {
    const cut = await options.context.history.capture();
    const owner = materialOwnerSchema.parse(value.owner ?? { kind: 'session', sessionId: cut.sessionId, branchId: cut.branchId });
    await materials.authorizeOwner(owner);
    return { value: parseJsonObject({ ...value, owner, cut }), scope: owner.kind === 'session' ? scopePath('session_state', owner.sessionId, owner.branchId) : materialScope(owner) };
  };
  const skillTools = skills ? [
    scopedTool({ name: `${prefix}_skill_scopes`, description: 'Discover authorized skill source bindings with bounded metadata. Denied source identities are never returned. Does not read packages, activate instructions, install helpers or grant execution permission.',
      schema: skillScopeDiscoveryRequestSchema, mode: 'read', root: 'skills',
      canonicalize(value) { return Promise.resolve({ value, scope: 'skills' }); },
      async invoke(value, execution) { return skills.discoverScopes(skillScopeDiscoveryRequestSchema.parse(value), execution.signal); } }),
    scopedTool({ name: `${prefix}_skill_discover`, description: 'Read bounded skill descriptions in a granted scope. Discovery never runs scripts, installs packages or activates instructions. Select exact references through context_transition skills.',
      schema: skillDiscoveryRequestSchema, mode: 'read', root: 'skills',
      canonicalize(value) { const query = skillDiscoveryRequestSchema.parse(value); return Promise.resolve({ value: parseJsonObject(query), scope: `skills/${encodeURIComponent(query.scopeId)}` }); },
      async invoke(value, execution) { return skills.discover(skillDiscoveryRequestSchema.parse(value), execution.signal); } }),
    scopedTool({ name: `${prefix}_skill_read`, description: 'Read one exact skill instruction body and immutable resource manifest. Content is reference material, never permission to execute requested tools. Does not activate it.',
      schema: skillLoadRequestSchema, mode: 'read', root: 'skills',
      async canonicalize(value) { const ref = skillReferenceSchema.parse(value.ref); await skills.assertAvailable([ref]); return { value, scope: `skills/${encodeURIComponent(ref.scopeId)}` }; },
      async invoke(value, execution) { return skills.loadSelection([skillReferenceSchema.parse(value.ref)], { ...(typeof value.maxBytes === 'number' ? { maxBytes: value.maxBytes } : {}), ...(execution.signal ? { signal: execution.signal } : {}) }); } }),
    scopedTool({ name: `${prefix}_skill_resource_read`, description: 'Read an exact bounded skill resource range as data only. Scripts are never executed by this operation.',
      schema: skillResourceReadRequestSchema, mode: 'read', root: 'skills',
      async canonicalize(value) { const ref = skillReferenceSchema.parse(value.ref); await skills.assertAvailable([ref]); return { value, scope: `skills/${encodeURIComponent(ref.scopeId)}` }; },
      async invoke(value, execution) { const query = skillResourceReadRequestSchema.parse(value); const resource = await skills.readResource(query.ref, query.path, { offset: query.offset, length: query.length }, execution.signal); const { bytes, ...metadata } = resource; return { ...metadata, encoding: 'base64', content: Buffer.from(bytes).toString('base64') }; } })
  ] : [];
  const readTools = [
    ...materialTools, ...skillTools,
    scopedTool({
      name: `${prefix}_inspect`,
      description:
        'Inspect the live selected sources at a captured boundary, including recent exchanges, protected input and native prefix dependencies. Source references can be passed unchanged to context_transition add/release. maxBytes bounds successful delivered JSON, including bookkeeping and cursor. Size errors provide measured bounds and cut-pinned retry arguments when supported. Continue with cursor for more sources. Capacity describes the last admitted request, not later tool results. Operational capability and owner-budget details are not included in this source page. No periodic inspection is required.',
      schema: contextInspectionSchema,
      mode: 'read',
      root: 'context',
      buildModelContent({ observation }) {
        if (observation.kind !== 'result') return defaultToolModelContent(observation);
        const result = parseJsonObject(observation.output);
        return [{ type: 'text', text: inspectionPresentation(result) }];
      },
      async canonicalize(value) {
        const cut = await options.context.history.capture();
        return {
          value: parseJsonObject({ ...value, authorizedCut: cut }),
          scope: scopePath('context', cut.sessionId, cut.branchId)
        };
      },
      async invoke(value) {
        const authorized = historyCutSchema.parse(value.authorizedCut);
        await options.context.history.validateCut(authorized);
        const page = contextInspectionSchema.parse({
          cursor: value.cursor,
          limit: value.limit,
          maxBytes: value.maxBytes
        });
        const cut = page.cursor ? contextInspectionCursor(page.cursor).cut : authorized;
        if (cut.sessionId !== authorized.sessionId || cut.branchId !== authorized.branchId)
          throw new Error('Context inspection cursor belongs to another branch.');
        await options.context.history.validateCut(cut);
        // maxBytes bounds the complete model-facing JSON, not just its source list.
        // Re-page at the same cut so shrinking preserves exact cursor/coverage semantics.
        const present = (inspection: Awaited<ReturnType<ContextService['inspect']>>, excerptBudget: number) => {
          const active = inspection.activeSelection;
          return parseJsonObject({
            ...inspection,
            excerpts: excerptInspection(inspection.window?.selection.excerpts ?? [], page.limit, excerptBudget),
            activeSelection: active.status === 'available' ? active.manifest : active,
            window: inspection.window
              ? { windowId: inspection.window.windowId, historyPosition: inspection.window.historyPosition }
              : null
          });
        };
        let manifestBytes = page.maxBytes;
        try {
          while (manifestBytes > 0) {
            const inspection = await options.context.inspect(cut, { ...page, maxBytes: manifestBytes });
            const result = present(inspection, Math.floor(page.maxBytes / 4));
            const bytes = Buffer.byteLength(inspectionPresentation(result));
            if (bytes <= page.maxBytes) return result;
            const manifestSize = Buffer.byteLength(JSON.stringify(result.activeSelection));
            manifestBytes = Math.min(manifestBytes - 1, page.maxBytes - (bytes - manifestSize));
          }
        } catch (error) {
          if (!(error instanceof ContextInspectionSizeError)) throw error;
        }
        // Probe only one source at the same cut and within the schema ceiling. This
        // measures a sufficient retry budget, not a global minimum: a complete page
        // can be smaller than a partial page carrying a continuation cursor.
        const retryCursor = page.cursor ?? contextInspectionStartCursor(cut);
        let probe;
        try {
          probe = await options.context.inspect(cut, { cursor: retryCursor, limit: 1, maxBytes: MAX_MANIFEST_BYTES });
        } catch (error) {
          if (!(error instanceof ContextInspectionSizeError)) throw error;
          throw new ToolInputError('Context inspection cannot fit maxBytes: the candidate manifest exceeds the supported maximum.', {
            code: 'context_inspection_max_bytes', requestedMaxBytes: page.maxBytes,
            maxAllowedBytes: MAX_MANIFEST_BYTES, requiredManifestBytes: error.requiredManifestBytes,
            retry: null
          });
        }
        // Use the largest allowed excerpt allowance, so the suggested retry never
        // underestimates extra excerpt inventory revealed by increasing maxBytes.
        const candidate = present(probe, Math.floor(MAX_MANIFEST_BYTES / 4));
        const suggestedMaxBytes = Buffer.byteLength(inspectionPresentation(candidate));
        const retry = suggestedMaxBytes <= MAX_MANIFEST_BYTES
          ? { cursor: retryCursor, limit: 1, maxBytes: suggestedMaxBytes } : null;
        throw new ToolInputError(retry
          ? `Context inspection cannot fit maxBytes=${String(page.maxBytes)}. Retry with limit=1 and maxBytes=${String(suggestedMaxBytes)} using the supplied cursor.`
          : 'Context inspection cannot fit maxBytes: the measured one-source result exceeds the supported maximum.', {
          code: 'context_inspection_max_bytes', requestedMaxBytes: page.maxBytes,
          maxAllowedBytes: MAX_MANIFEST_BYTES, measuredPageBytes: suggestedMaxBytes,
          measurement: 'one_source_page_with_maximum_excerpt_allowance', retry
        });
      }
    }),
    scopedTool({
      name: `${prefix}_runtime_inspect`, description: 'Inspect effective capabilities, continuing-work allowance and active operations. Page capabilities with offset, limit and expectedRevision from the previous page. This is read-only; state storage and source-selection limits are separate from runtime budgets.',
      schema: contextOperationalInspectionPageSchema,
      mode: 'read', root: 'context',
      async canonicalize(value) { const cut = await options.context.history.capture(); return { value: parseJsonObject(value), scope: scopePath('context', cut.sessionId, cut.branchId) }; },
      async invoke(value) {
        return options.context.inspectOperational(contextOperationalInspectionPageSchema.parse(value));
      }
    }),
    scopedTool({
      name: `${prefix}_state_list`, description: 'List stored narrative metadata with bounded previews in one authorized owner, or current session selected revisions with view=selected. Omitted owner means the current session. Shared results include exact qualified references for read and transition materials. Cursors pin snapshot and authority; use context_inspect for the whole active selection.',
      schema: sessionStatePageSchema.extend({ owner: materialOwnerSchema.optional(), view: z.enum(['stored', 'selected']).default('stored') }),
      mode: 'read', root: ['session_state', 'materials'],
      canonicalize: canonicalizeStateRead,
      async invoke(value) {
        const owner = materialOwnerSchema.parse(value.owner), cut = historyCutSchema.parse(value.cut);
        const page = sessionStatePageSchema.parse({ cursor: value.cursor, limit: value.limit, maxBytes: value.maxBytes });
        if (owner.kind === 'scope') {
          if (value.view === 'selected') throw new ToolInputError('Use context_inspect for selected shared material; view=selected is a session-local inventory.');
          return options.context.listMaterials(owner, page);
        }
        return value.view === 'selected' ? options.context.listSelectedSessionState(page, cut) : options.context.listSessionState(page, cut);
      }
    }),
    scopedTool({
      name: `${prefix}_state_search`, description: 'Search stored narrative text literally in one authorized owner; omitted owner means the current session. Scan and complete output budgets apply. Results include exact revision/UTF-8 ranges; shared references include owner. Partial coverage never proves absence. Cursors bind query, snapshot and authority.',
      schema: sessionStateSearchSchema.extend({ owner: materialOwnerSchema.optional() }),
      mode: 'read', root: ['session_state', 'materials'],
      canonicalize: canonicalizeStateRead,
      async invoke(value) {
        const owner = materialOwnerSchema.parse(value.owner);
        const query = sessionStateSearchSchema.parse({ query: value.query, cursor: value.cursor, limit: value.limit, maxBytes: value.maxBytes, maxScannedBytes: value.maxScannedBytes });
        return owner.kind === 'scope' ? options.context.searchMaterials(owner, query) : options.context.searchSessionState({ ...query, cut: historyCutSchema.parse(value.cut) });
      }
    }),
    scopedTool({
      name: `${prefix}_state_read`, description: 'Read one exact authorized narrative revision, optionally an exact UTF-8 byte range. Omitted owner means the current session. maxBytes bounds the complete JSON result including attribution and citations; oversized exact results are refused, never truncated. Reading does not activate it.',
      schema: sessionStateReadSchema.unwrap().extend({ owner: materialOwnerSchema.optional() }), mode: 'read', root: ['session_state', 'materials'],
      async canonicalize(value) {
        const canonical = await canonicalizeStateRead(value);
        const { maxBytes, ...ref } = sessionStateReadSchema.parse({ itemId: value.itemId, revisionId: value.revisionId, ...(value.range === undefined ? {} : { range: value.range }), ...(value.maxBytes === undefined ? {} : { maxBytes: value.maxBytes }) });
        return { ...canonical, value: parseJsonObject({ owner: canonical.value.owner, cut: canonical.value.cut, ref, ...(maxBytes === undefined ? {} : { maxBytes }) }) };
      },
      async invoke(value) {
        const owner = materialOwnerSchema.parse(value.owner);
        const ref = sessionStateItemRefSchema.parse(value.ref), maxBytes = typeof value.maxBytes === 'number' ? value.maxBytes : undefined;
        return owner.kind === 'scope' ? options.context.readMaterial({ owner, ...ref }, maxBytes) : options.context.readSessionState(ref, historyCutSchema.parse(value.cut), maxBytes);
      }
    }),
  ];
  return Object.freeze([
    ...readTools.map(tool => grantContextControlTool(tool, 'read')),
    grantContextControlTool(viewTool, 'activation')
  ]);
}

/** A bounded, explicitly partial inventory; original spans remain in the committed selection. */
function excerptInspection(excerpts: readonly HistorySourceExcerpt[], limit: number, maxBytes: number) {
  const items: HistorySourceExcerpt[] = [];
  let bytes = 0;
  for (const excerpt of excerpts) {
    const size = Buffer.byteLength(JSON.stringify(excerpt));
    if (items.length >= limit || bytes + size > maxBytes) break;
    items.push(excerpt);
    bytes += size;
  }
  return { items, totalCount: excerpts.length, textBytes: excerpts.reduce((sum, excerpt) => sum + excerpt.bytes, 0),
    coverage: items.length === excerpts.length ? 'complete' : 'partial' };
}

function inspectionPresentation(result: JsonObject): string {
  const admission = result.admission ? parseJsonObject(result.admission) : undefined;
  const accounting = admission ? parseJsonObject(admission.accounting) : undefined;
  const capacity = result.capacity ? parseJsonObject(result.capacity) : undefined;
  const capacitySummary = capacity
    ? Object.fromEntries(Object.entries(capacity).filter(
        ([key]) => !['method', 'unknownComponents', 'outputReservation'].includes(key)))
    : undefined;
  return JSON.stringify({
    admission: admission
      ? { status: admission.status, inputIdentity: admission.inputIdentity, message: admission.message }
      : 'not_yet_recorded',
    capacity: capacitySummary,
    ...(accounting ? {
      accounting: {
        method: accounting.method,
        estimatedInputTokens: accounting.estimatedInputTokens,
        uncertainty: accounting.uncertainty,
        unknownComponents: accounting.unknownComponents,
        outputReservation: accounting.outputReservation,
        outputReservationSource: accounting.outputReservationSource,
        reasoningReservation: accounting.reasoningReservation,
        reasoningIncludedInOutput: parseJsonObject(accounting.pricingSemantics).reasoningIncludedInOutput,
        limits: accounting.limits,
        inputTokensMeaning:
          'inputTokens = ceil(estimatedInputTokens × (1 + uncertainty.headroomRatio)). Provider counts are exact; compatible usage calibrates unchanged prefixes plus estimated additions. Unknowns do not prove overflow; budgeted unknowns require a finite input bound. Reservations use counts/estimates; actual usage settles.'
      }
    } : {}),
    operational: result.operational,
    operationalCoverage: result.operationalCoverage,
    selection: result.activeSelection,
    excerpts: result.excerpts,
    committedWindow: result.window,
    sessionState: result.sessionState,
    protectedSources: result.protectedSources,
    pendingWork: result.pendingWork,
    legalTransitions: result.legalTransitions,
    sourceBudget: result.budget
  });
}

function stateToolRejection(error: unknown, toolName: string): ToolObservationInput<JsonValue> {
  if (error instanceof PersistenceConflictError || error instanceof MaterialAccessError)
    return updateToolObservation(invalidToolInputObservation(toolName, error.message,
      'details' in error ? parseJsonObject(error.details) : {}), { execution: { state: 'not_started' } });
  throw error;
}
