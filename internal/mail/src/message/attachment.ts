export const ATTACHMENT_KINDS = ['pdf', 'image', 'archive', 'sheet', 'other'] as const;
export type AttachmentKind = (typeof ATTACHMENT_KINDS)[number];

export type Attachment = {
  name: string;
  size: number;
  kind: AttachmentKind;
  /** Absent on fixture data, in which case it is sent as octet-stream. */
  mimeType?: string;
  /** Read from the picker for a draft, from the fetched message for a received one. */
  content?: Uint8Array<ArrayBuffer>;
  /** Kept in R2 under this id (`FileStore`), so it is read when it is opened. */
  fileId?: string;
};
