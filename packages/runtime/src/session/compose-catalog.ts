import {
  ToolCatalog, createToolCatalogSource, type CompiledToolDefinition,
  type ToolCatalogSelectionStore, type ToolCatalogSource
} from '@agent-core/tools';
import { createCollaborationToolSource, isCollaborationTool } from '../collaboration/tools.js';

/** Partition an already authorized inventory. The application chooses which ordinary tools to defer. */
export function composeSessionToolCatalog(options: {
  readonly tools: readonly CompiledToolDefinition[];
  readonly optional: ReadonlySet<CompiledToolDefinition>;
  readonly sourceId: string;
  readonly selectionStore: ToolCatalogSelectionStore;
  readonly sources?: readonly ToolCatalogSource[] | undefined;
}) {
  const eager: CompiledToolDefinition[] = [];
  const deferred: CompiledToolDefinition[] = [];
  const collaboration: CompiledToolDefinition[] = [];
  for (const tool of options.tools) {
    if (isCollaborationTool(tool) && tool.name !== 'collaboration_inspect') collaboration.push(tool);
    else if (options.optional.has(tool)) deferred.push(tool);
    else eager.push(tool);
  }
  const sources: ToolCatalogSource[] = [];
  if (deferred.length) sources.push(createToolCatalogSource({
    sourceId: options.sourceId, bindingRevision: `${options.sourceId}@1`, tools: deferred
  }));
  if (collaboration.length) sources.push(createCollaborationToolSource(collaboration));
  return {
    catalog: new ToolCatalog({ tools: eager, selectionStore: options.selectionStore,
      sources: [...sources, ...(options.sources ?? [])] }),
    directory: deferred.length
      ? `tool_catalog_select load: ${deferred.map(tool => tool.name).join(', ')}`
      : ''
  };
}
