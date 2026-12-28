/**
 * Off-main-thread archive validation for the operator Restore wizard. Parsing every
 * table's JSON and checking descriptors/dependencies can take seconds on a large shop;
 * the worker returns only progress/errors because the page still reads table slices
 * lazily during import.
 */
import { parseExportFile, validateRestoreReferences } from './restore.ts';

type RestoreValidationRequest = { id: number; file: Blob };
type RestoreValidationResponse = {
  id: number;
  progress?: { done: number; total: number };
  done?: boolean;
  error?: string;
  validation?: boolean;
};

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<RestoreValidationRequest>) => void) | null;
  postMessage: (message: RestoreValidationResponse) => void;
};

scope.onmessage = (event) => {
  const { id, file } = event.data;
  void (async () => {
    try {
      const parsed = await parseExportFile(file, { trustManifestCounts: true });
      await validateRestoreReferences(parsed, {
        onProgress: (done, total) =>
          scope.postMessage({ id, progress: { done, total } }),
      });
      scope.postMessage({ id, done: true });
    } catch (error) {
      scope.postMessage({
        id,
        error: error instanceof Error ? error.message : String(error),
        validation: true,
      });
    }
  })();
};
