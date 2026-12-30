import React from 'react';
import { X } from 'lucide-react';

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel?: string;
  danger?: boolean;
  loading?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export const ConfirmDialog: React.FC<ConfirmDialogProps> = ({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel = 'Annuler',
  danger = false,
  loading = false,
  onConfirm,
  onCancel,
}) => {
  React.useEffect(() => {
    if (!open || loading) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, loading, onCancel]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[70] flex items-end sm:items-center justify-center bg-black/50 backdrop-blur-xs p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="confirm-dialog-title"
      onClick={loading ? undefined : onCancel}
    >
      <div
        className="w-full max-w-md rounded-t-3xl sm:rounded-2xl bg-white dark:bg-[#191918] p-6 border border-[#E5E2DB] dark:border-[#2E2D2A] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-4">
          <h3 id="confirm-dialog-title" className="text-lg font-semibold text-[#141413] dark:text-[#F5F4F0]">
            {title}
          </h3>
          <button
            type="button"
            disabled={loading}
            onClick={onCancel}
            aria-label="Fermer la confirmation"
            className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg text-[#57534E] hover:bg-[#EFEDE8] dark:hover:bg-[#222220] cursor-pointer disabled:opacity-50"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <p className="mt-2.5 text-sm leading-relaxed text-[#57534E] dark:text-[#A8A29E]">{description}</p>
        <div className="mt-6 flex items-center justify-end gap-2.5">
          <button
            type="button"
            disabled={loading}
            onClick={onCancel}
            className="h-11 px-5 rounded-xl border border-[#E5E2DB] dark:border-[#2E2D2A] text-sm font-medium text-[#141413] dark:text-[#F5F4F0] hover:bg-[#EFEDE8] dark:hover:bg-[#222220] transition cursor-pointer disabled:opacity-50"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            disabled={loading}
            onClick={onConfirm}
            className={`h-11 px-5 rounded-xl text-sm font-medium text-white transition cursor-pointer disabled:opacity-60 ${
              danger
                ? 'bg-[#B91C1C] hover:bg-[#991B1B]'
                : 'bg-[#D94126] hover:bg-[#BE351D]'
            }`}
          >
            {loading ? 'Traitement…' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
};
