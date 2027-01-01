import * as z from 'zod';
import { processOutputSchema } from '../process-output.js';

export function execCommandSchema(ptySupported: boolean) {
  return z.strictObject({
    command: z.string().trim().min(1),
    workdir: z
      .string()
      .trim()
      .min(1)
      .default('.')
      .describe('Working directory. Defaults to the workspace.'),
    ...(ptySupported ? { pty: z.boolean().default(false) } : {}),
    yieldMs: z.int().min(0).default(30_000).describe('Wait for output or exit. Zero returns immediately.'),
    timeoutMs: z.int().min(1).default(60_000).describe('Process lifetime, independent of yieldMs.'),
    outputTokenBudget: z.int().min(64).default(4_000).describe('Approximate output limit. Large results use excerpts or pages.')
  });
}
export const execCommandOutputSchema = processOutputSchema;
