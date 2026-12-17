export { encodeAttachmentBody } from './attachment-body.ts';
export {
  createSmtpClient,
  DATA_END_TIMEOUT_MS,
  dotStuff,
  type SmtpCapabilities,
  type SmtpClient,
  type SmtpEnvelope,
} from './client.ts';
export { encodeHeaderText, formatDate, formatMailbox } from './headers.ts';
export {
  buildMessage,
  buildMessageParts,
  type MessageAttachment,
  type MessageAttachmentHead,
  type MessageInput,
  type MessageParts,
  spliceMessage,
} from './message.ts';
export type { SmtpFailure, SmtpReply, SmtpResult } from './reply.ts';
export type { ByteDuplex } from './transport.ts';
