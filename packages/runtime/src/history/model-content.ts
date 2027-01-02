import { parseJsonObject, type JsonObject, type JsonValue } from '@agent-core/json';

import { sourceSchema } from './schema.js';

export function historyItemContent(value: JsonValue | undefined, authoritative: boolean) {
  const { text, source, role, type, generated, truncated, completeness } = parseJsonObject(value);
  const { entryId, event } = sourceSchema.parse(source);
  const ref = event && authoritative ? `e:${String(event.sequence)}:${event.runId}` : entryId;
  return [
    { type: 'text' as const, text: JSON.stringify({ ref, role, type, generated,
      truncated, ...(completeness && completeness !== 'complete' ? { completeness } : {}) }) },
    { type: 'text' as const, text: typeof text === 'string' ? text : JSON.stringify(text) }
  ];
}

/** The reader budgets exactly this presentation, including coverage and its cursor. */
export function historySearchContent(result: JsonObject) {
  const { coverage, cursor, items } = result;
  const authoritative = parseJsonObject(result.cut).ledgerCoverage === 'authoritative';
  return [
    {
      type: 'text' as const,
      text: JSON.stringify({ coverage, cursor })
    },
    ...(Array.isArray(items) && items.length
      ? items.flatMap((item: JsonValue) => historyItemContent(item, authoritative))
      : [
          {
            type: 'text' as const,
            text:
              coverage === 'partial'
                ? 'No match in the scanned portion. Results are incomplete.'
                : 'No matching history.'
          }
        ])
  ];
}
