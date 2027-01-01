import { parseJsonValue } from '@agent-core/json';
import { grantContextControlTool } from '../context/recovery.js';
import { defineTool, ToolInputError, ToolRegistry, TOOL_CATALOG_LIMITS, type ToolCatalog, type ToolReference, type ToolExecutionContext, type CompiledToolDefinition, type ToolDefinition, type ToolAuthorizationRequest, type ToolAuthorizationDecision } from '@agent-core/tools';
import * as z from 'zod';

const catalogControls = new WeakMap<ToolCatalog, readonly CompiledToolDefinition[]>();
const controls = new WeakMap<ToolDefinition, { readonly catalog: ToolCatalog; readonly mode: 'read' | 'write' }>();

const id = z.string().min(1).max(1024);
const reference = z.strictObject({ sourceId: id, toolId: id, revision: id, bindingRevision: id });
const references = z.array(reference).max(TOOL_CATALOG_LIMITS.selectionReferences);
const selectionInput = z.strictObject({
  load: z.array(id).min(1).max(TOOL_CATALOG_LIMITS.selectionReferences).optional(),
  references: references.optional(),
  expectedSelectionRevision: id.optional()
});
const selectedPlan = z.strictObject({ references, expectedSelectionRevision: id, ownerId: z.string(), operationId: z.string() });
const discovery = z.strictObject({
  target: z.enum(['inventory', 'selection']).optional(), query: z.string().max(4096).optional(),
  cursor: z.strictObject({ offset: z.int().nonnegative(), revision: id }).optional(),
  limit: z.int().min(1).max(TOOL_CATALOG_LIMITS.discoveryItems).optional(),
  maxBytes: z.int().min(1024).max(TOOL_CATALOG_LIMITS.discoveryBytes).optional()
});

/** Catalog controls alter selection only. Tool invocation always uses the admitted request catalog. */
export function createToolCatalogTools(options: { readonly catalog: ToolCatalog }) {
  const catalog = options.catalog;
  const existing = catalogControls.get(catalog);
  if (existing) return existing;
  catalog.reserveNames(['tool_catalog_discover', 'tool_catalog_select']);
  const scope = (ownerId: string) => `tool_catalog/${encodeURIComponent(ownerId)}`;
  const tools = [
    defineTool({ name: 'tool_catalog_discover', implementationId: 'agent-core.tool-catalog-discover/2',
      description: 'Find deferred tools by query or list loaded references with target=selection (includes unavailable selections). Repeat the same query and target with cursor for more.',
      schema: discovery, outputSchema: z.json(),
      effectEnvelope: { accesses: [{ mode: 'read', scope: 'tool_catalog' }], lockScopes: [] },
      canonicalizeInput: value => ({ request: value, ownerId: catalog.selection().ownerId }),
      deriveEffects: value => ({ accesses: [{ mode: 'read' as const, scope: scope(value.ownerId) }],
        lockScopes: [], recovery: { kind: 'unknown' as const } }),
      async invoke(value, context) {
        if (catalog.selection().ownerId !== value.ownerId) throw new ToolInputError('Tool catalog branch changed after authorization.');
        const { cursor, ...request } = value.request;
        const { nextOffset, revision, offset, ...page } = await catalog.discover({ ...request,
          ...(cursor && { offset: cursor.offset, expectedRevision: cursor.revision }) }, context.signal);
        // Repack the two paging fields as one cursor within the original page byte bound.
        const output = nextOffset === undefined ? page : { ...page, cursor: { offset: nextOffset, revision } };
        if (catalog.selection().ownerId !== value.ownerId) throw new ToolInputError('Tool catalog branch changed during discovery.');
        return { kind: 'result' as const, output: parseJsonValue(output), summary: `${String(output.items.length)} tool descriptors returned from offset ${String(offset)}.`,
          execution: { state: 'settled' as const }, scope: { resources: [scope(value.ownerId)], coverage: output.coverage } };
      }
    }),
    defineTool({ name: 'tool_catalog_select', implementationId: 'agent-core.tool-catalog-select/2',
      description: 'Add known local tools with load:[names]. Alternatively replace the selection using discovered references and expectedSelectionRevision ([] clears). Tools require next request admission.',
      schema: selectionInput,
      outputSchema: z.json(),
      effectEnvelope: { accesses: [{ mode: 'write', scope: 'tool_catalog' }], lockScopes: ['tool_catalog'] },
      canonicalizeInput(value, context) {
        const { ownerId, selection } = catalog.selection();
        const operationId = operationIdentity(context);
        if (!value.load) {
          if (!value.references || !value.expectedSelectionRevision)
            throw new ToolInputError('Replacement requires references and expectedSelectionRevision.');
          return { references: value.references, expectedSelectionRevision: value.expectedSelectionRevision, ownerId, operationId };
        }
        if (value.references || value.expectedSelectionRevision)
          throw new ToolInputError('Supply load alone to add local tools.');
        const local = catalog.resolveLocalNames(value.load);
        // A retry after publication must use the original base revision and exact plan.
        if (context.recordedCanonicalInput !== undefined) {
          const recorded = selectedPlan.parse(context.recordedCanonicalInput);
          if (recorded.ownerId !== ownerId || recorded.operationId !== operationId ||
              !local.every(ref => recorded.references.some(item => item.sourceId === ref.sourceId &&
                item.toolId === ref.toolId && item.bindingRevision === ref.bindingRevision && item.revision === ref.revision)))
            throw new ToolInputError('Local tool binding changed since planning.');
          return recorded;
        }
        const keep = selection.references.filter(item => !local.some(ref =>
          ref.sourceId === item.sourceId && ref.toolId === item.toolId));
        if (keep.length + local.length > TOOL_CATALOG_LIMITS.selectionReferences)
          throw new ToolInputError('Selection is full. Replace it with fewer exact references.');
        return { references: [...keep, ...local], expectedSelectionRevision: selection.revision, ownerId, operationId };
      },
      deriveEffects(value) {
        const resource = scope(value.ownerId);
        return { accesses: [{ mode: 'write' as const, scope: resource }], lockScopes: [resource],
          recovery: { kind: 'buffered_mutation' as const, transactionId: value.operationId,
            reconcilerId: 'agent-core.tool-catalog-select/2', authority: resource } };
      },
      async invoke(value, context) { return observeSelection(catalog, value, context); },
      async recover(value, _effect, context) { return { status: 'settled' as const, observation: await observeSelection(catalog, value, context) }; }
    })
  ];
  tools.forEach((tool, index) => {
    controls.set(tool, { catalog, mode: index === 0 ? 'read' : 'write' });
    grantContextControlTool(tool, index === 0 ? 'read' : 'catalog');
  });
  const owned = Object.freeze(tools);
  catalogControls.set(catalog, owned);
  return owned;
}

/** Shared configured/current view for runtime admission and application inspection. */
export async function resolveRuntimeToolCatalog(catalog: ToolCatalog, signal?: AbortSignal): Promise<readonly CompiledToolDefinition[]> {
  const tools = await catalog.refresh(signal);
  return Object.freeze(new ToolRegistry([...tools, ...(catalog.hasSelectionControls() ? createToolCatalogTools({ catalog }) : [])]).list());
}

/** Host controls remain eagerly exposed even when domain tool schemas use native discovery. */
export function isToolCatalogControl(tool: ToolDefinition | undefined): boolean {
  return tool !== undefined && controls.has(tool);
}

/** Only definitions actually constructed above can grant branch bookkeeping authority. */
export function authorizeToolCatalogEffects(request: ToolAuthorizationRequest, tool: CompiledToolDefinition | undefined): ToolAuthorizationDecision | undefined {
  if (!tool) return undefined;
  const control = controls.get(tool);
  if (!control || tool.implementationId !== request.toolImplementationId || tool.name !== request.call.name) return undefined;
  const scope = `tool_catalog/${encodeURIComponent(control.catalog.selection().ownerId)}`;
  const expectedLocks = control.mode === 'write' ? [scope] : [];
  if (request.effects.accesses.length !== 1 || request.effects.accesses[0]?.mode !== control.mode ||
      request.effects.accesses[0].scope !== scope || request.effects.lockScopes.length !== expectedLocks.length ||
      request.effects.lockScopes.some((lock, index) => lock !== expectedLocks[index]))
    return { decision: 'deny', reason: 'Tool catalog control exceeds its current branch authority.' };
  return { decision: 'allow', reason: 'Host-created catalog control is bound to its exact branch.' };
}

async function observeSelection(catalog: ToolCatalog, value: { readonly references: readonly ToolReference[];
  readonly expectedSelectionRevision: string; readonly ownerId: string; readonly operationId: string }, context: ToolExecutionContext) {
  if (catalog.selection().ownerId !== value.ownerId) throw new ToolInputError('Tool catalog branch changed after authorization.');
  const state = await catalog.select(value.references, { expectedOwnerId: value.ownerId, expectedSelectionRevision: value.expectedSelectionRevision,
    operationId: value.operationId, ...(context.signal ? { signal: context.signal } : {}) });
  if (state.ownerId !== value.ownerId) throw new ToolInputError('Tool catalog branch changed during loading.');
  return { kind: 'result' as const, output: parseJsonValue({ status: 'selected', ...state,
    invocation: 'requires_successor_admission' }), summary: 'Exact tool selection saved for a later admitted request.',
    execution: { state: 'settled' as const }, scope: { resources: [`tool_catalog/${encodeURIComponent(value.ownerId)}`], coverage: 'complete' as const } };
}
function operationIdentity(context: ToolExecutionContext): string {
  const invocation = context.invocation;
  if (!invocation) throw new ToolInputError('Tool selection requires a governed invocation.');
  return `${invocation.runId}:${invocation.turnId}:${invocation.toolBatchId}:${String(invocation.callIndex)}`;
}
