import * as z from 'zod';
import { processOutputSchema } from '../process-output.js';

export const writeStdinInputSchema = z.strictObject({
  processId: z.string().trim().min(1),
  text: z.string().optional(),
  closeStdin: z.boolean().default(false),
  afterCursor: z.int().nonnegative().optional().describe('Defaults to the prior result cursorEnd for fresh output. Zero replays retained output.'),
  yieldMs: z.int().min(0).default(30_000).describe('Keep the default for quiet processes. Zero polls immediately. Waiting never extends the deadline.'),
  outputTokenBudget: z.int().min(64).default(4_000)
});
export const writeStdinOutputSchema = processOutputSchema;
