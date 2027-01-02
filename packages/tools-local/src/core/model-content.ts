import type { JsonValue } from '@agent-core/json';
import {
  defaultToolModelContent,
  renderCommandOutput,
  type ToolContent,
  type ToolModelContentRequest
} from '@agent-core/tools';
import type { ReadFilesOutput } from '../tools/read-files/schema.js';
import { processOutputSchema, type ProcessOutput } from '../tools/process-output.js';
import type { SearchTextOutput } from '../tools/search-text/schema.js';
import type * as z from 'zod';
import type { ApplyPatchOutput } from '../tools/apply-patch/schema.js';
import type { EditTextOutput } from '../tools/edit-text/schema.js';
import { processState, requestedOutput } from './process-control.js';
import { searchPassages } from './search-passages.js';
import type { findFilesOutputSchema } from '../tools/find-files/schema.js';
import type { listDirectoryOutputSchema } from '../tools/list-directory/schema.js';

type PathSelectionOutput = z.output<typeof findFilesOutputSchema> | z.output<typeof listDirectoryOutputSchema>;

const text = (value: string): ToolContent => ({ type: 'text', text: value });
const json = (value: unknown): string => JSON.stringify(value);
const fileError = (path: string, message: string): string =>
  !path || message.includes(json(path)) || message.endsWith(': ' + path) ? message : `${json(path)}: ${message}`;

export function ignoredPathHint(count: number, omissions: readonly { cause: string }[]): string | undefined {
  return count === 0 && omissions.some(item => item.cause === 'gitignored')
    ? 'Git ignore rules excluded paths. Retry with respectGitIgnore=false to include them.' : undefined;
}

export function buildPathSelectionContent({
  observation
}: ToolModelContentRequest<unknown, PathSelectionOutput>): readonly ToolContent[] {
  if (observation.kind === 'failure') return defaultToolModelContent(observation);
  const output: PathSelectionOutput = observation.output;
  const { entries, omissions, omissionSamples } = output;
  const clamped = 'depth' in output && output.depth.effective < output.depth.requested;
  const unreadable = omissionSamples.filter(item => item.reason === 'unreadable');
  const hint = ignoredPathHint(entries.length, omissions);
  return [
    ...(clamped ? [text(`Depth limited to ${String(output.depth.effective)}.`)] : []),
    ...unreadable.map(item => text(`Unreadable: ${json(item.path)}`)),
    ...(hint ? [text(hint)] : []),
    text(entries.length ? entries.map(({ path, type, ...metadata }) =>
      `${json(path)} (${type})${Object.keys(metadata).length ? ` ${json(metadata)}` : ''}`
    ).join('\n') : 'No entries returned.')
  ];
}

export function buildReadFilesContent({
  call, observation
}: ToolModelContentRequest<unknown, ReadFilesOutput>): readonly ToolContent[] {
  if (observation.kind === 'failure') return defaultToolModelContent(observation);
  const output: ReadFilesOutput = observation.output;
  const includeSha256 = call.input.kind === 'json' && call.input.value.includeSha256 === true;
  return [
    ...output.failures.map(file => text(fileError(file.path, file.message))),
    ...output.files.flatMap(({ content, path, startLine, lineCount, nextStartLine, fullFileSha256 }) => {
      const range = lineCount ? `lines ${String(startLine)}–${String(startLine + lineCount - 1)}` : 'no lines';
      const more = nextStartLine ? ` (continue at ${String(nextStartLine)})` : '';
      const hash = includeSha256 ? ` SHA-256: ${fullFileSha256}` : '';
      return [text(`${json(path)} ${range}${more}${hash}`), text(content)];
    })
  ];
}

export function buildProcessContent({
  observation
}: ToolModelContentRequest<unknown, ProcessOutput>): readonly ToolContent[] {
  if (observation.kind === 'failure') {
    const process = observation.output.reason === 'runtime_error'
      ? observation.output.details?.process : undefined;
    if (process === undefined) return defaultToolModelContent(observation);
    // Failure details cross the generic observation boundary; establish process facts here.
    const result = processOutputSchema.parse(process);
    return [text(observation.summary), ...processResultContent(result)];
  }
  const output: ProcessOutput = observation.output;
  return processResultContent(output);
}

function processResultContent(output: ProcessOutput): readonly ToolContent[] {
  const { artifact, originalOutput } = output;
  const { view: combined, partial } = requestedOutput(output);
  return [
    text(json({
      status: output.status,
      ...(output.finalizationPending ? { finalizationPending: true } : {}),
      ...(output.exitCode === undefined ? {} : { exitCode: output.exitCode }),
      ...(output.signal ? { signal: output.signal } : {}),
      ...(output.diagnostic ? { diagnostic: output.diagnostic } : {}),
      ...(partial ? { outputCoverage: 'partial', cursorEnd: output.cursorEnd } : {}),
      ...(processState(output) === 'active' || partial ? {
        processId: output.processId
      } : {}),
      ...(output.cursorExpired ? { cursorExpired: true } : {}),
      ...(originalOutput?.kind === 'unavailable' || (originalOutput?.kind === 'captured' && originalOutput.omittedBytes > 0) ? { originalOutput } : {}),
      ...(partial && artifact ? { artifactId: artifact.artifactId } : {})
    })),
    ...(combined.segments.length || combined.observedBytes ? [text(renderCommandOutput(combined))] : []),
    ...(output.status === 'running' && output.cursorStart === output.cursorEnd
      ? [text('No fresh output. Wait with write_stdin using the default yieldMs.')]
      : [])
  ];
}

export function buildSearchTextContent({
  observation
}: ToolModelContentRequest<unknown, SearchTextOutput>): readonly ToolContent[] {
  if (observation.kind === 'failure') return defaultToolModelContent(observation);
  const output: SearchTextOutput = observation.output;
  const { status, diagnostic, omittedResultCount, omittedResultCountIsLowerBound } = output;
  const parts: ToolContent[] = [];
  const searched = status === 'completed' || status === 'partial';
  if (diagnostic || !searched) parts.push(text(diagnostic ?? `Search: ${status}`));
  if (omittedResultCount) parts.push(text(`${omittedResultCountIsLowerBound ? 'At least ' : ''}${String(omittedResultCount)} results omitted.`));
  if (output.mode === 'count') {
    if (searched) parts.push(text(observation.summary));
    for (const item of output.results) parts.push(text(`${json(item.path)}: ${String(item.occurrenceCount)} occurrences on ${String(item.matchingLineCount)} lines`));
  } else if (output.mode === 'files') {
    if (output.results.length) parts.push(text(output.results.map(json).join('\n')));
  } else {
    for (const passage of searchPassages(output.results)) parts.push(text(passage.header), text(passage.text));
  }
  return parts.length ? parts : [text(status === 'completed' ? 'No matches.' : 'No matches returned.')];
}

export function buildMutationContent<Output extends ApplyPatchOutput | EditTextOutput>({ observation }: ToolModelContentRequest<unknown, Output>): readonly ToolContent[] {
  if (observation.kind === 'failure') {
    const failures = observation.output.reason === 'invalid_arguments' ? observation.output.details?.failures : undefined;
    if (!Array.isArray(failures) || !failures.length) return defaultToolModelContent(observation);
    const lines = ['No files written.'];
    for (const failure of failures as readonly JsonValue[]) {
      if (!failure || typeof failure !== 'object' || !('message' in failure) || typeof failure.message !== 'string')
        return defaultToolModelContent(observation);
      const { message, path, nextAction, reason, ...context } = failure;
      lines.push(fileError(typeof path === 'string' ? path : '', message));
      if (Object.keys(context).length) lines.push(json(context));
      if (typeof nextAction === 'string') lines.push(nextAction);
      else if (reason === 'sha256_mismatch') lines.push('Read the file again with includeSha256=true before retrying.');
    }
    return [text(lines.join('\n'))];
  }
  const output = observation.output;
  const actions = { add: 'Added', update: 'Updated', delete: 'Deleted', move: 'Moved' };
  const lines = output.files.map(file => {
    const patch = 'operation' in file ? file : undefined;
    const path = json(file.path) + (patch?.destinationPath ? ` -> ${json(patch.destinationPath)}` : '');
    const warning = patch?.exact === false ? ' (non-exact match)' : '';
    if (output.dryRun) {
      const changed = 'plannedChange' in file ? file.plannedChange : file.changed;
      return changed ? `Would ${patch?.operation ?? 'update'} ${path}${warning}` : `Unchanged ${path}`;
    }
    if (file.finalState === 'uncertain') return `Uncertain ${path}`;
    if (file.finalState === 'unchanged') return `Unchanged ${path}`;
    return `${patch ? actions[patch.operation] : 'Updated'} ${path}${warning}`;
  });
  if (output.dryRun) lines.unshift('Dry run. No files written.');
  else if (output.rootState === 'uncertain') lines.unshift('Workspace state uncertain. Check affected files before retrying.');
  else if (output.applicationStatus === 'not_applied') lines.unshift('Changes not applied.');
  return [
    text(lines.join('\n') || observation.summary),
    ...(output.transaction && output.transaction.outcome !== 'committed' ? [text(json({ transaction: output.transaction }))] : []),
    ...(output.potentiallyAffectedPaths.length ? [text(json({ potentiallyAffectedPaths: output.potentiallyAffectedPaths }))] : [])
  ];
}
