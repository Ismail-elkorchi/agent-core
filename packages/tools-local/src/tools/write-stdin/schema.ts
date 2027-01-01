import * as z from 'zod';
import { processOutputSchema } from '../process-output.js';

export const writeStdinInputSchema = z.strictObject({
  processId: z.string().trim().min(1),
  text: z.string().optional(),
  closeStdin: z.boolean().default(false),
  afterCursor: z.int().nonnegative().default(0).describe('Pass cursorEnd for fresh output. Zero replays retained output.'),
  yieldMs: z.int().min(0).default(30_000).describe('Wait for fresh output or exit without extending the deadline. Zero returns immediately.'),
  outputTokenBudget: z.int().min(64).default(4_000)
});
export const writeStdinOutputSchema = processOutputSchema;
