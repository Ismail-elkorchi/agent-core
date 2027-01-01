import { normalizePatchPath, operationAccesses, uniqueAccesses } from './effects.js';
import { defineTool, isWorkspaceFiles, isRiskAllowed, ToolInputError } from '@agent-core/tools';
import { PATCH_JOURNAL_SCOPE, FILES_SCOPE } from '../../core/resources.js';
import { requireLocalToolConfiguration } from '../../core/configuration.js';
import { canonicalFilePath, requireFileAuthority } from '../../core/rooted-files.js';
import { buildMutationContent } from '../../core/model-content.js';
import { APPLY_PATCH_LARK_GRAMMAR } from './grammar.js';
import { parseApplyPatch, type ParsedApplyPatch } from './patch-parser.js';
import { APPLY_PATCH_PROMPT_GUIDE, RAW_PATCH_PROMPT_GUIDE } from './prompt-guide.js';
import { applyPatch, patchFailureFromError, type CanonicalApplyPatchInput } from './run.js';
import { applyPatchInputSchema, applyPatchOutputSchema } from './schema.js';

export const applyPatchTool = defineTool({
  name: 'apply_patch',
  implementationId: 'agent-core.apply-patch.v1',
  description:
    'Apply one Codex-style text patch transactionally, including add, update, delete, and move operations.',
  promptGuide: APPLY_PATCH_PROMPT_GUIDE,
  schema: applyPatchInputSchema,
  outputSchema: applyPatchOutputSchema,
  buildModelContent: buildMutationContent,
  requirements: { services: ['localToolConfiguration'] },
  textInput: {
    description:
      'Pass the patch document directly, starting with *** Begin Patch and ending with *** End Patch.',
    promptGuide: RAW_PATCH_PROMPT_GUIDE,
    format: { type: 'grammar', syntax: 'lark', definition: APPLY_PATCH_LARK_GRAMMAR },
    decode: (text) => ({ patch: text })
  },
  effectEnvelope: {
    accesses: [
      { mode: 'read', scope: 'files' },
      { mode: 'write', scope: 'files' },
      { mode: 'delete', scope: 'files' }
    ],
    lockScopes: [FILES_SCOPE, PATCH_JOURNAL_SCOPE]
  },
  async canonicalizeInput(input, context): Promise<CanonicalApplyPatchInput> {
    const root = requireFileAuthority(context);
    const limits = requireLocalToolConfiguration(context).applyPatch;
    let tree: ParsedApplyPatch;
    await context.emitProgress?.({
      type: 'status',
      stage: 'patch_parsing',
      message: 'Parsing patch.'
    });
    try {
      tree = parseApplyPatch(input.patch, { maxPatchBytes: limits.maxPatchBytes });
    } catch (error) {
      const failure = patchFailureFromError('', error);
      throw new ToolInputError(`Patch validation failed. No files were written. ${failure.message}`, { failures: [failure] });
    }
    if (tree.operations.length > limits.maxOperations) {
      throw new ToolInputError(
        `Patch contains ${String(tree.operations.length)} operations; the host limit is ${String(limits.maxOperations)}.`
      );
    }
    await context.emitProgress?.({
      type: 'status',
      stage: 'patch_parsed',
      message: 'Patch parsed.',
      completed: tree.operations.length,
      total: tree.operations.length
    });
    const canonical = (item: string) => {
      const name = canonicalFilePath(root, item);
      if ((isWorkspaceFiles(root) || !root.allowsHostPaths) && name !== normalizePatchPath(item))
        throw new ToolInputError(`Use the canonical workspace path "${name}" instead of "${item}".`, { path: item, canonical: name });
      return name;
    };
    for (const operation of tree.operations) {
      operation.path = canonical(operation.path);
      if (operation.kind === 'update' && operation.moveTo) operation.moveTo = canonical(operation.moveTo);
    }
    const hashes = new Map<string, string>();
    for (const [pathname, hash] of Object.entries(input.expectedOldSha256 ?? {})) {
      const name = canonical(pathname);
      if (hashes.has(name) || !tree.operations.some(operation => operation.kind !== 'add' && operation.path === name))
        throw new ToolInputError(`Patch precondition requires a unique source operation: ${pathname}`);
      hashes.set(name, hash);
    }
    return { ...input, ...(hashes.size ? { expectedOldSha256: Object.fromEntries(hashes) } : {}), dryRun: input.dryRun || context.policy.dryRunWrites === true, tree, limits };
  },
  deriveEffects(input, context) {
    const accesses = uniqueAccesses(
      input.tree.operations.flatMap((operation) => operationAccesses(operation, input.dryRun))
    );
    const workspace = isWorkspaceFiles(requireFileAuthority(context));
    const lockScopes = input.dryRun
      ? []
      : workspace ? [FILES_SCOPE] : [
          ...new Set([
            ...accesses.filter((access) => access.mode !== 'read').map((access) => access.scope),
            PATCH_JOURNAL_SCOPE
          ])
        ].sort();
    return { accesses, lockScopes, recovery: { kind: 'unknown' } };
  },
  isAvailable: (policy) => isRiskAllowed(policy, 'read') || isRiskAllowed(policy, 'write'),
  invoke: applyPatch
});
