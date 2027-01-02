import { defaultToolModelContent, type ToolModelContentRequest } from '../core/model-content.js';
import type { ToolContent } from '../core/definition.js';
import type { ReadArtifactOutput } from './schema.js';

const text = (value: string): ToolContent => ({ type: 'text', text: value });

export function buildReadArtifactContent({
  observation
}: ToolModelContentRequest<unknown, ReadArtifactOutput>): readonly ToolContent[] {
  if (observation.kind === 'failure') return defaultToolModelContent(observation);
  const { returnedRange, fullSize, nextOffset, contentType } = observation.output;
  const content = observation.content ?? [];
  if (contentType === 'text' && observation.output.coverage === 'complete' && fullSize) return content;
  const more = nextOffset === undefined ? '' : ` Continue at offset ${String(nextOffset)}.`;
  return [text(`Bytes [${String(returnedRange.start)}, ${String(returnedRange.end)}) of ${String(fullSize)}.${more}`), ...content];
}
