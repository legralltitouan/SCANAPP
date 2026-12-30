export type ExportImageFormat = 'jpg' | 'png' | 'webp' | 'avif';

export const IMAGE_EXTENSIONS = [
  'jpg',
  'jpeg',
  'jpe',
  'jfif',
  'png',
  'apng',
  'webp',
  'avif',
  'heic',
  'heif',
  'gif',
  'bmp',
  'dib',
  'tif',
  'tiff',
  'svg',
  'ico',
  'jxl',
] as const;

export const DOCUMENT_EXTENSIONS = [
  'pdf',
  'doc',
  'docx',
  'odt',
  'rtf',
  'xls',
  'xlsx',
  'ods',
  'csv',
  'tsv',
  'ppt',
  'pptx',
  'odp',
  'txt',
  'md',
  'json',
  'xml',
  'html',
  'htm',
] as const;

const EXT_TO_MIME: Record<string, string> = {
  // Images
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jpe: 'image/jpeg',
  jfif: 'image/jpeg',
  png: 'image/png',
  apng: 'image/png',
  webp: 'image/webp',
  avif: 'image/avif',
  heic: 'image/heic',
  heif: 'image/heif',
  gif: 'image/gif',
  bmp: 'image/bmp',
  dib: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  jxl: 'image/jxl',
  // Documents
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  odt: 'application/vnd.oasis.opendocument.text',
  rtf: 'application/rtf',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odp: 'application/vnd.oasis.opendocument.presentation',
  txt: 'text/plain',
  md: 'text/markdown',
  json: 'application/json',
  xml: 'application/xml',
  html: 'text/html',
  htm: 'text/html',
};

export const IMAGE_ACCEPT_ATTR = [
  'image/*',
  ...IMAGE_EXTENSIONS.map((ext) => `.${ext}`),
].join(',');

export const ALL_IMPORT_ACCEPT_ATTR = [
  'image/*',
  ...IMAGE_EXTENSIONS.map((ext) => `.${ext}`),
  ...DOCUMENT_EXTENSIONS.map((ext) => `.${ext}`),
].join(',');

export function getFileExtension(fileName: string): string {
  const clean = fileName.split('?')[0].split('#')[0].trim();
  const idx = clean.lastIndexOf('.');
  if (idx === -1 || idx === clean.length - 1) return '';
  return clean.slice(idx + 1).toLowerCase();
}

export function inferMimeType(fileName: string, rawMime = ''): string {
  const trimmed = rawMime.trim().toLowerCase();
  if (trimmed && trimmed !== 'application/octet-stream') {
    if (trimmed === 'image/jpg') return 'image/jpeg';
    if (trimmed === 'image/x-png') return 'image/png';
    if (trimmed === 'image/x-ms-bmp') return 'image/bmp';
    if (trimmed === 'image/heic-sequence') return 'image/heic';
    if (trimmed === 'image/heif-sequence') return 'image/heif';
    if (trimmed === 'text/rtf') return 'application/rtf';
    return trimmed;
  }
  const ext = getFileExtension(fileName);
  return EXT_TO_MIME[ext] || 'application/octet-stream';
}

export function isImageFile(fileName: string, rawMime = ''): boolean {
  const mime = inferMimeType(fileName, rawMime);
  if (mime.startsWith('image/')) return true;
  const ext = getFileExtension(fileName);
  return (IMAGE_EXTENSIONS as readonly string[]).includes(ext);
}

export function isHeicFile(fileName: string, rawMime = ''): boolean {
  const mime = inferMimeType(fileName, rawMime);
  const ext = getFileExtension(fileName);
  return mime === 'image/heic' || mime === 'image/heif' || ext === 'heic' || ext === 'heif';
}

export function isTiffFile(fileName: string, rawMime = ''): boolean {
  const mime = inferMimeType(fileName, rawMime);
  const ext = getFileExtension(fileName);
  return mime === 'image/tiff' || ext === 'tif' || ext === 'tiff';
}

export function formatToMime(format: ExportImageFormat): string {
  switch (format) {
    case 'png':
      return 'image/png';
    case 'webp':
      return 'image/webp';
    case 'avif':
      return 'image/avif';
    case 'jpg':
    default:
      return 'image/jpeg';
  }
}

export const EXPORT_IMAGE_FORMATS: Array<{ id: ExportImageFormat; label: string; mime: string }> = [
  { id: 'jpg', label: 'JPG', mime: 'image/jpeg' },
  { id: 'png', label: 'PNG', mime: 'image/png' },
  { id: 'webp', label: 'WebP', mime: 'image/webp' },
  { id: 'avif', label: 'AVIF', mime: 'image/avif' },
];
