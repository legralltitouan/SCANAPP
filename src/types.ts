export type ScanLook = 'auto' | 'bw';

export interface Point2D {
  x: number; // Normalized 0..1 relative to source image width
  y: number; // Normalized 0..1 relative to source image height
}

export type Quad = [Point2D, Point2D, Point2D, Point2D]; // [TL, TR, BR, BL]

export type DocCategory = string;

export interface ExtractedField {
  label: string;
  value: string;
}

/**
 * OCR text block positioned in normalized 0..1000 coordinates matching Gemini vision coordinates.
 */
export interface OcrBlock {
  text: string;
  box: [number, number, number, number]; // [ymin, xmin, ymax, xmax] in 0..1000
  bold?: boolean;
  align?: 'left' | 'center' | 'right';
  angleDeg?: number; // Clockwise baseline rotation in degrees (-45..45)
  textColor?: string;
}

export interface ScanPage {
  id: string;
  rawDataUrl: string;
  processedDataUrl: string;
  translatedDataUrl?: string;
  translatedLang?: string;
  translatedBlocks?: OcrBlock[];
  ocrBlocks: OcrBlock[];
  ocrSource?: 'starter' | 'ai';
  quad: Quad;
  look: ScanLook;
  hd?: boolean;
  rotation: number; // 0, 90, 180, 270
  width: number;
  height: number;
}

export interface ScannedDocument {
  id: string;
  title: string;
  category: DocCategory;
  createdAt: string;
  updatedAt: string;
  sourceType: 'scan' | 'upload' | 'drive';
  mimeType: string;
  originalFileName?: string;
  originalBase64?: string;
  sizeBytes: number;
  pages: ScanPage[];
  ocrText: string;
  summary: string;
  language: string;
  keyFields: ExtractedField[];
  actionItems: string[];
  tags: string[];
  starred?: boolean;
  driveFileId?: string;
}

export interface CitationSource {
  url: string;
  title?: string;
}

export interface InlineChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  sources?: CitationSource[];
  error?: string;
}

export interface WorkspaceDriveFile {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime?: string;
  size?: string;
  webViewLink?: string;
}
