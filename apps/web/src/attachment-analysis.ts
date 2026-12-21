import type { AttachmentRef } from '@briand/shared/attachments';

/** A file picked in the composer; `ref` is set once it is stored in the DWN. */
export interface PendingAttachment {
  uploadId: string;
  file: File;
  ref?: AttachmentRef;
}
