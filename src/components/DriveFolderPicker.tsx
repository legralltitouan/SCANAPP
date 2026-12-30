import React, { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, Folder, HardDrive, Loader2, Upload } from 'lucide-react';
import { GoogleDriveIcon } from './BrandIcons';

export interface DriveFolder {
  id: string;
  name: string;
}

interface DriveFolderPickerProps {
  accessToken: string;
  onUnauthorized: () => void;
  onCancel: () => void;
  onConfirmSave: (folderId: string | null, folderName: string) => void;
  saving?: boolean;
}

export const DriveFolderPicker: React.FC<DriveFolderPickerProps> = ({
  accessToken,
  onUnauthorized,
  onCancel,
  onConfirmSave,
  saving = false,
}) => {
  const [stack, setStack] = useState<Array<{ id: string | null; name: string }>>([
    { id: null, name: 'Mon Drive' },
  ]);
  const [folders, setFolders] = useState<DriveFolder[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const current = stack[stack.length - 1];

  const loadFolders = async (parentId: string | null) => {
    setLoading(true);
    setError(null);
    try {
      const qs = parentId ? `?parentId=${encodeURIComponent(parentId)}` : '';
      const res = await fetch(`/api/workspace/drive/folders${qs}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error?.message || data?.error || 'Impossible de parcourir Google Drive.');
      }
      setFolders(Array.isArray(data.files) ? data.files : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erreur Google Drive.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadFolders(current.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current.id, accessToken]);

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => {
            if (stack.length > 1) {
              setStack((prev) => prev.slice(0, -1));
            } else {
              onCancel();
            }
          }}
          className="h-9 px-2.5 rounded-xl text-xs font-medium text-[#57534E] dark:text-[#A1A1AA] hover:bg-[#EFEDE8] dark:hover:bg-[#25252B] inline-flex items-center gap-1 cursor-pointer"
        >
          <ChevronLeft className="w-4 h-4" />
          <span>{stack.length > 1 ? stack[stack.length - 2].name : 'Retour'}</span>
        </button>

        <div className="flex items-center gap-1.5 text-xs font-semibold text-[#141413] dark:text-[#F5F4F0] truncate">
          <GoogleDriveIcon className="w-4 h-4 shrink-0" />
          <span className="truncate">{current.name}</span>
        </div>
      </div>

      {/* Breadcrumb trail */}
      <div className="flex items-center gap-1 overflow-x-auto text-[11px] text-[#78716C] dark:text-[#A1A1AA] pb-0.5">
        {stack.map((node, idx) => (
          <React.Fragment key={node.id || 'root'}>
            {idx > 0 && <ChevronRight className="w-3 h-3 shrink-0 opacity-50" />}
            <button
              type="button"
              onClick={() => setStack((prev) => prev.slice(0, idx + 1))}
              className={`whitespace-nowrap cursor-pointer hover:text-[#D94126] ${
                idx === stack.length - 1 ? 'font-semibold text-[#141413] dark:text-white' : ''
              }`}
            >
              {node.id === null ? (
                <span className="inline-flex items-center gap-1">
                  <HardDrive className="w-3 h-3" />
                  {node.name}
                </span>
              ) : (
                node.name
              )}
            </button>
          </React.Fragment>
        ))}
      </div>

      <div className="max-h-48 overflow-y-auto rounded-2xl border border-[#E5E2DB] dark:border-[#2C2C32] divide-y divide-[#E5E2DB] dark:divide-[#2C2C32]">
        {loading ? (
          <div className="py-8 flex items-center justify-center gap-2 text-xs text-[#78716C]">
            <Loader2 className="w-4 h-4 animate-spin" />
            <span>Chargement des dossiers…</span>
          </div>
        ) : error ? (
          <div className="p-4 text-xs text-[#B91C1C] text-center space-y-2">
            <p>{error}</p>
            <button
              type="button"
              onClick={() => loadFolders(current.id)}
              className="underline font-medium cursor-pointer"
            >
              Réessayer
            </button>
          </div>
        ) : folders.length === 0 ? (
          <div className="py-6 px-4 text-center text-xs text-[#78716C] dark:text-[#A1A1AA]">
            Aucun sous-dossier ici. Vous pouvez enregistrer directement dans « {current.name} ».
          </div>
        ) : (
          folders.map((folder) => (
            <button
              key={folder.id}
              type="button"
              onClick={() => setStack((prev) => [...prev, { id: folder.id, name: folder.name }])}
              className="w-full px-3.5 py-2.5 flex items-center justify-between gap-3 text-left hover:bg-[#F5F4F0] dark:hover:bg-[#232329] transition cursor-pointer"
            >
              <span className="flex items-center gap-2.5 min-w-0 text-sm text-[#141413] dark:text-[#F5F4F0]">
                <Folder className="w-4 h-4 text-[#5F6368] dark:text-[#A1A1AA] shrink-0 fill-current opacity-80" />
                <span className="truncate">{folder.name}</span>
              </span>
              <ChevronRight className="w-4 h-4 text-[#A1A1AA] shrink-0" />
            </button>
          ))
        )}
      </div>

      <button
        type="button"
        disabled={saving}
        onClick={() => onConfirmSave(current.id, current.name)}
        className="w-full h-12 rounded-2xl bg-[#D94126] hover:bg-[#BE351D] text-white text-sm font-semibold flex items-center justify-center gap-2 transition cursor-pointer disabled:opacity-50"
      >
        {saving ? (
          <Loader2 className="w-4 h-4 animate-spin" />
        ) : (
          <Upload className="w-4 h-4" />
        )}
        <span>Enregistrer ici ({current.name})</span>
      </button>
    </div>
  );
};
