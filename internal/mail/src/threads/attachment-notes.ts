import {
  drawnName,
  extensionOf,
  isGenericMimeType,
  mapFromWordGroups,
  PREVIEW_KIND_BY_EXTENSION,
  withoutExtension,
  wordSet,
} from './attachment-claims.ts';
import {
  type DetectedType,
  detectedTypeOf,
  type PageType,
  type ProgramType,
} from './attachment-type.ts';
import { mimeTypeOf } from './attachments.ts';

/** What makes a claim about a file: its name's extension, or the type the sender declared. */
type Claim =
  | { readonly by: 'name'; readonly extension: string | null }
  | { readonly by: 'type'; readonly mimeType: string };
export type AttachmentNote =
  /** The bytes are a program; the name or the declared type says it is something else. */
  | { readonly code: 'program-misnamed'; readonly program: ProgramType; readonly claim: Claim }
  /** The bytes are HTML or SVG; the name or the declared type is a document, image or archive's. */
  | { readonly code: 'page-misnamed'; readonly page: PageType; readonly claim: Claim }
  /** A document's extension, then the real one: `invoice.pdf.exe`. */
  | { readonly code: 'double-extension'; readonly shown: string; readonly extension: string }
  /** The extension is one the system runs as a program when the file is opened. */
  | { readonly code: 'runs-when-opened'; readonly extension: string };
export type AttachmentNoteCode = AttachmentNote['code'];
export type AttachmentFacts = Readonly<{
  /** Null when the bytes match no known type, or were not read. */
  detectedType: DetectedType | null;
  notes: readonly AttachmentNote[];
}>;
export const DETECTED_TYPE_DESCRIPTION =
  'detectedType is the file type identified from its bytes, when recognised.';
export const ATTACHMENT_NOTES_DESCRIPTION =
  "notes describe what YOZZ found in the file's bytes and name; they are not a malware scan or a verdict on whether the file is harmful.";

type Program = {
  readonly label: string;
  readonly extensions: ReadonlySet<string>;
  /** Whether the format is normally saved with no extension at all. */
  readonly allowsBareName: boolean;
};
const PROGRAMS: Readonly<Record<ProgramType, Program>> = {
  'application/vnd.microsoft.portable-executable': {
    label: 'a Windows executable',
    extensions: wordSet('exe dll scr com cpl sys ocx drv efi pif'),
    allowsBareName: false,
  },
  'application/x-executable': {
    label: 'a Linux executable',
    extensions: wordSet('so o elf bin run out ko appimage'),
    allowsBareName: true,
  },
  'application/x-mach-binary': {
    label: 'a macOS executable',
    extensions: wordSet('dylib bundle so o out'),
    allowsBareName: true,
  },
  'application/x-ms-shortcut': {
    label: 'a Windows shortcut',
    extensions: wordSet('lnk'),
    allowsBareName: false,
  },
};
const isProgramType = (type: DetectedType): type is ProgramType => Object.hasOwn(PROGRAMS, type);
const PROGRAM_MIME_TYPES = wordSet(
  'application/vnd.microsoft.portable-executable application/x-msdownload application/x-msdos-program application/x-dosexec application/x-executable application/x-elf application/x-sharedlib application/x-object application/x-mach-binary application/x-ms-shortcut',
);
const PAGES: Record<PageType, string> = {
  'text/html': 'an HTML page',
  'image/svg+xml': 'an SVG image',
};
const isPageType = (type: DetectedType): type is PageType => Object.hasOwn(PAGES, type);
/** Text and source files are left out: a README that opens with `<div>` is not in disguise. */
const DOCUMENT_EXTENSIONS = wordSet(
  'pdf doc docx xls xlsx ppt pptx odt ods odp rtf pages numbers key epub png jpg jpeg gif webp avif heic bmp tif tiff ico zip rar 7z gz tar mp3 m4a wav ogg mp4 mov avi mkv webm',
);
/** Every markup name and type: HTML under an SVG's name, or the reverse, is not a disguise. */
const PAGE_EXTENSIONS = wordSet('html htm xhtml xht shtml svg');
const PAGE_MIME_TYPES = wordSet('text/html application/xhtml+xml image/svg+xml');
/** Alone these are code people mail; behind a document's extension, `invoice.pdf.js` is a trap. */
const SCRIPT_EXTENSIONS = wordSet(
  'js mjs cjs ts py pyw sh bash zsh ps1 psm1 pl rb php lua applescript scpt',
);
/** Source code (`.py`, `.sh`, `.js`) is not here: it opens in an editor. */
const RUNNABLE_LABEL_BY_EXTENSION = mapFromWordGroups<string>([
  ['exe com pif scr cpl', 'a Windows executable'],
  ['bat cmd', 'a Windows batch script'],
  ['vbs vbe jse wsf wsh', 'a Windows script'],
  ['hta', 'an HTML application'],
  ['msi msp msix appx', 'a Windows installer'],
  ['lnk', 'a Windows shortcut'],
  ['reg', 'a Windows registry file'],
  ['jar', 'a Java archive'],
  ['command', 'a macOS command script'],
  ['pkg mpkg', 'a macOS installer'],
  ['appimage', 'a Linux executable'],
]);
const DECOY_EXTENSIONS = new Set([...DOCUMENT_EXTENSIONS, ...PREVIEW_KIND_BY_EXTENSION.keys()]);
const DOCUMENT_MIME_TYPE =
  /^(?:image|audio|video)\/|^application\/(?:pdf|zip|msword|rtf)$|^application\/vnd\.(?:openxmlformats-officedocument|ms-|oasis\.opendocument)/u;

const describeClaim = (claim: Claim) => {
  if (claim.by === 'type') return `its declared type is ${claim.mimeType}`;
  return claim.extension === null ? 'it has no extension' : `its extension is .${claim.extension}`;
};

export const noteText = (note: AttachmentNote): string => {
  if (note.code === 'program-misnamed') {
    return `This file is ${PROGRAMS[note.program].label}, but ${describeClaim(note.claim)}.`;
  }
  if (note.code === 'page-misnamed') {
    return `This file is ${PAGES[note.page]}, but ${describeClaim(note.claim)}.`;
  }
  if (note.code === 'double-extension') {
    return `This name contains .${note.shown}, but its extension is .${note.extension}.`;
  }
  return `The .${note.extension} extension identifies ${RUNNABLE_LABEL_BY_EXTENSION.get(note.extension) ?? 'a file that can run when opened'}, which may run when opened.`;
};

/** A program whose name or declared type is not a program's, and which of the two says so. */
const programClaimOf = (
  program: ProgramType,
  extension: string | null,
  declaredType: string,
): Claim | null => {
  const { extensions, allowsBareName } = PROGRAMS[program];
  const isNamedAsProgram = extension === null ? allowsBareName : extensions.has(extension);
  if (!isNamedAsProgram) return { by: 'name', extension };
  return isGenericMimeType(declaredType) || PROGRAM_MIME_TYPES.has(declaredType)
    ? null
    : { by: 'type', mimeType: declaredType };
};

/** Markup under a document's, an image's or an archive's name or declared type. */
const pageClaimOf = (extension: string | null, declaredType: string): Claim | null => {
  if (extension && DOCUMENT_EXTENSIONS.has(extension)) return { by: 'name', extension };
  return !PAGE_MIME_TYPES.has(declaredType) && DOCUMENT_MIME_TYPE.test(declaredType)
    ? { by: 'type', mimeType: declaredType }
    : null;
};

const misnamedNoteOf = (
  detectedType: DetectedType | null,
  extension: string | null,
  declaredType: string,
): AttachmentNote | null => {
  if (detectedType && isProgramType(detectedType)) {
    const claim = programClaimOf(detectedType, extension, declaredType);
    return claim && { code: 'program-misnamed', program: detectedType, claim };
  }
  if (detectedType && isPageType(detectedType)) {
    const claim = pageClaimOf(extension, declaredType);
    return claim && { code: 'page-misnamed', page: detectedType, claim };
  }
  return null;
};

const isHiddenExtension = (extension: string) =>
  RUNNABLE_LABEL_BY_EXTENSION.has(extension) ||
  PAGE_EXTENSIONS.has(extension) ||
  SCRIPT_EXTENSIONS.has(extension);

/**
 * What every client states about an attachment, worded once by `noteText`. Without bytes (a file not
 * read yet) only its name and declared type speak.
 */
export const attachmentFactsOf = ({
  name,
  mimeType,
  content,
}: {
  readonly name: string;
  readonly mimeType?: string | undefined;
  readonly content?: Uint8Array | null | undefined;
}): AttachmentFacts => {
  const visibleName = drawnName(name);
  const extension = extensionOf(visibleName);
  const detectedType = content ? detectedTypeOf(content) : null;
  const misnamedNote = misnamedNoteOf(detectedType, extension, mimeTypeOf(mimeType));
  const notes: AttachmentNote[] = misnamedNote ? [misnamedNote] : [];
  if (extension && isHiddenExtension(extension)) {
    const shownExtension = extensionOf(withoutExtension(visibleName));
    if (shownExtension && DECOY_EXTENSIONS.has(shownExtension)) {
      notes.push({ code: 'double-extension', shown: shownExtension, extension });
    }
  }
  if (extension && RUNNABLE_LABEL_BY_EXTENSION.has(extension)) {
    notes.push({ code: 'runs-when-opened', extension });
  }
  return { detectedType, notes };
};

/** The facts as a surface that prints JSON prints them: each is omitted when empty. */
export const attachmentFactFields = ({ detectedType, notes }: AttachmentFacts) => ({
  ...(detectedType !== null && { detectedType }),
  ...(notes.length > 0 && {
    notes: notes.map(note => ({ code: note.code, text: noteText(note) })),
  }),
});
