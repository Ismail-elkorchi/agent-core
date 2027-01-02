import type { JsonValue } from '@agent-core/json';
import type { ToolCall, ToolContent, ToolObservation } from './definition.js';

/** A derived representation of the original observation, selected once for delivery. */
export interface ToolModelContentRequest<TInput = unknown, TOutput = unknown> {
  readonly call: ToolCall;
  readonly input: TInput | JsonValue | undefined;
  readonly observation: ToolObservation<TOutput>;
}

/** Select payload content. The delivery boundary adds authoritative observation facts. */
export function defaultToolModelContent(observation: ToolObservation): readonly ToolContent[] {
  return Object.freeze([
    Object.freeze({
      type: 'text' as const,
      text:
        observation.kind === 'failure'
          ? failureText(observation)
          : typeof observation.output === 'string'
            ? observation.output
            : JSON.stringify(observation.output, null, 2)
    }),
    ...(observation.content ?? [])
  ]);
}

function failureText({ summary, output }: Extract<ToolObservation, { kind: 'failure' }>): string {
  // Validation summaries already include field paths. Never echo the rejected call.
  const details = 'details' in output ? output.details : undefined;
  if (details && Object.keys(details).length) return summary + '\n' + JSON.stringify(details);
  if (output.reason === 'runtime_error' && !summary.includes(output.error)) return summary + '\n' + output.error;
  return summary;
}

/** Coverage of delivery relative to the selected presentation, not the tool's scope. */
export type ToolModelPresentationCoverage =
  | { readonly coverage: 'complete' }
  | { readonly coverage: 'partial'; readonly causes: readonly string[] };

/**
 * These facts belong to the shared delivery boundary, outside replaceable formatters.
 * Append them after selected payload content and reserve them when bounding delivery.
 * Complete settled results preserve the selected payload contract without a notice.
 * Incomplete scope, delivery, and unsettled execution cannot be hidden by a formatter.
 */
export function toolModelContentFacts(
  observation: Pick<ToolObservation, 'kind' | 'scope' | 'execution'>,
  presentation: ToolModelPresentationCoverage
): readonly ToolContent[] {
  const notices: string[] = [];
  const { scope, execution } = observation;
  if (observation.kind === 'failure') notices.push('Tool failed.');
  if (scope.coverage === 'partial') {
    const causes = scope.causes?.filter(cause => cause !== 'tool_failure');
    if (causes?.length) notices.push(`Incomplete result (${causes.join(', ')}).`);
    else if (observation.kind === 'result') notices.push('Incomplete result.');
  }
  if (presentation.coverage === 'partial') notices.push(`Output omitted (${presentation.causes.join(', ')}).`);
  if (execution?.state === 'active') notices.push('Still running.');
  if (execution?.state === 'not_started') notices.push('Did not start.');
  if (execution?.state === 'unknown') notices.push('Execution uncertain. Check before retrying.');
  return notices.length ? Object.freeze([Object.freeze({ type: 'text' as const, text: notices.join(' ') })]) : Object.freeze([]);
}

export function serializeToolModelContent(content: readonly ToolContent[]): string {
  return content
    .flatMap((part) =>
      part.type === 'text'
        ? [part.text]
        : part.type === 'artifact'
          ? [JSON.stringify({ artifact: part.artifact })]
          : []
    )
    .join('\n\n');
}
