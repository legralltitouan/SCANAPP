import React from 'react';
import { motion } from 'framer-motion';
import { ExternalLink, FileText } from 'lucide-react';
import type { ScannedDocument } from '../types';
import { formatShortDate } from '../utils/scannerMath';

interface ChatDocumentCardProps {
  doc: ScannedDocument;
  onOpen: (docId: string) => void;
  subtitle?: string;
}

export const ChatDocumentCard: React.FC<ChatDocumentCardProps> = ({
  doc,
  onOpen,
  subtitle,
}) => {
  const detailText =
    subtitle ??
    [
      doc.category || 'Autre',
      doc.pages.length > 1 ? `${doc.pages.length} p.` : null,
      formatShortDate(doc.updatedAt),
    ]
      .filter(Boolean)
      .join(' · ');

  return (
    <motion.button
      type="button"
      initial={{ opacity: 0, y: 6, scale: 0.96 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{ type: 'spring', stiffness: 420, damping: 28 }}
      onClick={() => onOpen(doc.id)}
      data-testid={`chat-doc-link-${doc.id}`}
      className="group w-full flex items-center justify-between gap-2.5 rounded-xl px-3 py-2 border border-[#10B981]/35 bg-white dark:bg-[#19191E] text-[#141413] dark:text-[#F5F4F0] text-xs hover:border-[#10B981]/75 transition cursor-pointer text-left"
    >
      <div className="flex items-center gap-2 min-w-0">
        <FileText className="w-3.5 h-3.5 shrink-0 text-[#10B981]" />
        <div className="min-w-0">
          <p className="font-semibold truncate">{doc.title}</p>
          {detailText && (
            <p className="text-[11px] text-[#78716C] dark:text-[#A1A1AA] truncate">
              {detailText}
            </p>
          )}
        </div>
      </div>
      <span className="inline-flex items-center gap-1 h-7 px-2 rounded-lg text-[11px] font-medium text-[#78716C] group-hover:text-[#141413] dark:group-hover:text-white group-hover:bg-[#EFEDE8] dark:group-hover:bg-[#2A2A32] shrink-0 transition">
        <span>Ouvrir</span>
        <ExternalLink className="w-3 h-3" />
      </span>
    </motion.button>
  );
};
