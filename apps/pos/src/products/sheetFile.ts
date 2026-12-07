/** Reads a CSV or XLSX file into a grid of strings; parsing runs in a worker when possible. */
import { runWorker } from '../lib/runWorker.ts';

const WORKER_TIMEOUT_MS = 90_000;
let nextId = 1;

/** The file itself is unreadable; retrying the same bytes is useless. */
class SheetParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SheetParseError';
  }
}

async function readInWorker(file: File): Promise<string[][]> {
  const id = nextId;
  nextId += 1;
  const response = await runWorker<
    { id: number; file: File },
    { id: number; grid?: string[][]; error?: string }
  >({
    createWorker: () =>
      new Worker(new URL('./sheetFileWorker.ts', import.meta.url), {
        type: 'module',
      }),
    request: { id, file },
    timeoutMs: WORKER_TIMEOUT_MS,
    timeoutMessage: 'spreadsheet worker timed out',
    failureMessage: 'spreadsheet worker failed',
  });
  if (response.grid !== undefined) return response.grid;
  throw new SheetParseError(response.error ?? 'spreadsheet parse failed');
}
export async function readSheetFile(file: File): Promise<string[][]> {
  // Parsing happens only in the module worker: a main-thread fallback duplicated both
  // parser libraries in the offline precache (~23 KB gz) and blocked the counter on a
  // 5,000-row file. Every browser that can run this PWA supports module workers.
  if (typeof Worker === 'undefined')
    throw new SheetParseError(
      'This browser cannot read spreadsheets. Update it and try again.',
    );
  return readInWorker(file);
}
