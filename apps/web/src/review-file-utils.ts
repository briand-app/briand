import { MAX_BACKGROUND_FILE_BYTES } from '@briand/shared/files-protocol';

export function validateReviewUploadFile(sizeBytes: number): string | undefined {
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    return 'Selected file is empty. Choose a non-empty file.';
  }
  if (sizeBytes > MAX_BACKGROUND_FILE_BYTES) {
    return 'File is too large for a record review (maximum 16 MiB).';
  }
  return undefined;
}

export function clearReviewFileLink<V>(
  fileLinks: Record<string, V> | undefined,
  field: string,
): Record<string, V> | undefined {
  if (!fileLinks || !(field in fileLinks)) return fileLinks;
  const next = { ...fileLinks };
  delete next[field];
  return Object.keys(next).length ? next : undefined;
}
