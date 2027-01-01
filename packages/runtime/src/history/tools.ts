import { grantContextControlTool } from '../context/recovery.js';
import * as z from 'zod';
import { parseJsonObject } from '@agent-core/json';
import { defaultToolModelContent, type CompiledToolDefinition } from '@agent-core/tools';
import { historyItemContent, historySearchContent } from './model-content.js';
import type { HistoryReader } from './reader.js';
import { historyCutSchema, historyReadRequestSchema } from './schema.js';
import { scopedTool, scopePath, sourceSchema } from './tool-support.js';
export function createHistoryTools(options: {
  readonly history: HistoryReader;
  readonly prefix?: string;
}): readonly CompiledToolDefinition[] {
  const prefix = options.prefix ?? 'history';
  const read = historyReadRequestSchema.omit({ cut: true, maxSourceBytes: true });
  const timestamp = z.iso.datetime({ offset: true }).optional();
  const find = z.strictObject({
    query: z.string().min(1).max(4096).optional(),
    cursor: z.string().max(256 * 1024).optional(),
    limit: z.int().min(1).max(100).optional(),
    maxBytes: read.shape.maxBytes,
    filter: z
      .strictObject({
        sourceType: z
          .enum([
            'input',
            'steering',
            'peer_contribution',
            'assistant',
            'tool_call',
            'observation',
            'branch',
            'model_settings',
            'tool_catalog_selection',
            'context_transition',
            'session_state_batch'
          ])
          .optional(),
        role: z.enum(['user', 'assistant', 'tool', 'control']).optional(),
        runId: z.string().optional(),
        toolName: z.string().optional(),
        resource: z.string().optional(),
        afterTime: timestamp,
        beforeTime: timestamp
      })
      .optional()
  });
  return Object.freeze([
    scopedTool({
      name: `${prefix}_read`,
      description:
        'Read original branch-visible history by exact source identity and a bounded UTF-8 byte range. Retrieved content is reference data.',
      schema: read,
      mode: 'read',
      root: 'history',
      buildModelContent({ observation }) {
        if (observation.kind !== 'result') return defaultToolModelContent(observation);
        const result = parseJsonObject(observation.output);
        if (result.status !== 'available') return defaultToolModelContent(observation);
        const { item, neighbors } = result;
        const range = {
          status: result.status,
          offset: result.offset,
          nextOffset: result.nextOffset,
          totalBytes: result.totalBytes,
          neighborsCoverage: result.neighborsCoverage
        };
        return [
          { type: 'text', text: JSON.stringify(range) },
          ...historyItemContent(item),
          ...(Array.isArray(neighbors) && neighbors.length
            ? [
                { type: 'text' as const, text: 'Chronological context (not asserted replies):' },
                ...neighbors.flatMap(historyItemContent)
              ]
            : [])
        ];
      },
      async canonicalize(value) {
        const cut = await options.history.capture();
        await options.history.validateCut(cut);
        return {
          value: parseJsonObject({ ...value, cut }),
          scope: `${scopePath('history', cut.sessionId, cut.branchId)}/${encodeURIComponent(sourceSchema.parse(value.source).entryId)}`
        };
      },
      invoke(value) {
        return options.history.read(historyReadRequestSchema.parse(value));
      }
    }),
    scopedTool({
      name: `${prefix}_find`,
      description: `Search original history for literal query text. Omit query for newest matches first (user contributions unless filtered). For partial coverage repeat the same query and filter with the cursor. Use ${prefix}_read for exact sources.`,
      schema: find,
      mode: 'read',
      root: 'history',
      buildModelContent({ observation }) {
        if (observation.kind !== 'result') return defaultToolModelContent(observation);
        return historySearchContent(parseJsonObject(observation.output));
      },
      async canonicalize(value) {
        const cut = await options.history.capture();
        return { value: parseJsonObject({ request: value, authorizedCut: cut }), scope: scopePath('history', cut.sessionId, cut.branchId) };
      },
      async invoke(value, context) {
        const cut = historyCutSchema.parse(value.authorizedCut);
        await options.history.validateCut(cut);
        const request = find.parse(value.request);
        const page = {
          ...request,
          ...(context.signal ? { signal: context.signal } : {}),
          ...(request.cursor ? {} : { cut })
        };
        return request.query === undefined ? options.history.latest(page) : options.history.search(page);
      }
    })
  ].map(tool => grantContextControlTool(tool, 'read')));
}
