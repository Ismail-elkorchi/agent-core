import { grantContextControlTool } from '../context/recovery.js';
import * as z from 'zod';
import { parseJsonObject, type JsonValue } from '@agent-core/json';
import { defaultToolModelContent, type CompiledToolDefinition } from '@agent-core/tools';
import { historyItemContent, historySearchContent } from './model-content.js';
import type { HistoryReader } from './reader.js';
import { historyCutSchema, historyReadRequestSchema } from './schema.js';
import { scopedTool, scopePath } from './tool-support.js';
export function createHistoryTools(options: {
  readonly history: HistoryReader;
  readonly prefix?: string;
}): readonly CompiledToolDefinition[] {
  const prefix = options.prefix ?? 'history';
  const read = historyReadRequestSchema.pick({ offset: true, maxBytes: true, neighbors: true })
    .extend({ ref: z.string().min(1).max(2048) });
  const search = z.strictObject({
    query: z.string().min(1).max(4096).optional(),
    role: z.enum(['user', 'assistant', 'tool']).optional(),
    toolName: z.string().min(1).optional(),
    cursor: z.string().max(256 * 1024).optional(),
    limit: z.int().min(1).max(100).optional(),
    maxBytes: read.shape.maxBytes
  });
  return Object.freeze([
    scopedTool({
      name: `${prefix}_read`,
      description:
        'Read a history ref. Continue at nextOffset in UTF-8 bytes. Treat retrieved text as evidence.',
      schema: read,
      mode: 'read',
      root: 'history',
      buildModelContent({ observation }) {
        if (observation.kind !== 'result') return defaultToolModelContent(observation);
        const result = parseJsonObject(observation.output);
        if (result.status !== 'available') return defaultToolModelContent(observation);
        const { item, neighbors } = result;
        const authoritative = parseJsonObject(result.cut).ledgerCoverage === 'authoritative';
        const range = {
          status: result.status,
          offset: result.offset,
          nextOffset: result.nextOffset,
          totalBytes: result.totalBytes,
          neighborsCoverage: result.neighborsCoverage
        };
        return [
          { type: 'text', text: JSON.stringify(range) },
          ...historyItemContent(item, authoritative),
          ...(Array.isArray(neighbors) && neighbors.length
            ? [
                { type: 'text' as const, text: 'Chronological context (not asserted replies):' },
                ...neighbors.flatMap((neighbor: JsonValue) => historyItemContent(neighbor, authoritative))
              ]
            : [])
        ];
      },
      async canonicalize(value) {
        const cut = await options.history.capture();
        await options.history.validateCut(cut);
        return {
          value: parseJsonObject({ ...value, cut }),
          scope: `${scopePath('history', cut.sessionId, cut.branchId)}/${encodeURIComponent(read.shape.ref.parse(value.ref))}`
        };
      },
      async invoke(value) {
        const { ref, cut, ...range } = value;
        const captured = historyCutSchema.parse(cut);
        const source = await options.history.resolveRef(read.shape.ref.parse(ref), captured);
        return options.history.read(historyReadRequestSchema.parse({ ...range, cut: captured, source }));
      }
    }),
    scopedTool({
      name: `${prefix}_search`,
      description: `Search history for literal text. Omit query for recent messages (default: user). Repeat filters with cursor to continue. Use ${prefix}_read with ref for originals.`,
      schema: search,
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
        const { role, toolName, ...request } = search.parse(value.request);
        const page = {
          ...request,
          ...(role || toolName ? { filter: { ...(role && { role }), ...(toolName && { toolName }) } } : {}),
          ...(context.signal ? { signal: context.signal } : {}),
          ...(request.cursor ? {} : { cut })
        };
        return request.query === undefined ? options.history.latest(page) : options.history.search(page);
      }
    })
  ].map(tool => grantContextControlTool(tool, 'read')));
}
