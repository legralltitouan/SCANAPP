import type { ScannedDocument } from '../types';
import sampleInvoiceImg from '../assets/images/sample_invoice_desk_1798552263804.jpg';
import sampleContractImg from '../assets/images/sample_contract_paper_1798552264628.jpg';
import sampleNotesImg from '../assets/images/sample_notes_sketch_1798552265610.jpg';
import sampleReceiptImg from '../assets/images/sample_receipt_cafe_1798552264706.jpg';

const DOCS_KEY = 'folioscan_docs_v3';
const THEME_KEY = 'folioscan_theme_v1';

const LEGACY_SAMPLE_URL_MAP: Record<string, string> = {
  '/src/assets/images/sample_invoice_desk_1798552263804.jpg': sampleInvoiceImg,
  '/src/assets/images/sample_contract_paper_1798552264628.jpg': sampleContractImg,
  '/src/assets/images/sample_notes_sketch_1798552265610.jpg': sampleNotesImg,
  '/src/assets/images/sample_receipt_cafe_1798552264706.jpg': sampleReceiptImg,
};

export const SAMPLE_SCAN_SOURCES = [
  {
    id: 'sample-invoice',
    title: 'Facture Atelier Luna',
    subtitle: '9 948,00 € TTC',
    category: 'Factures' as const,
    imageUrl: sampleInvoiceImg,
    quad: [
      { x: 0.355, y: 0.185 },
      { x: 0.892, y: 0.262 },
      { x: 0.728, y: 0.878 },
      { x: 0.068, y: 0.735 },
    ] as [
      { x: number; y: number },
      { x: number; y: number },
      { x: number; y: number },
      { x: number; y: number },
    ],
  },
  {
    id: 'sample-contract',
    title: 'Contrat de Services',
    subtitle: '5 clauses · signé',
    category: 'Contrats' as const,
    imageUrl: sampleContractImg,
    quad: [
      { x: 0.07, y: 0.20 },
      { x: 0.73, y: 0.08 },
      { x: 0.95, y: 0.78 },
      { x: 0.29, y: 0.91 },
    ] as [
      { x: number; y: number },
      { x: number; y: number },
      { x: number; y: number },
      { x: number; y: number },
    ],
  },
  {
    id: 'sample-notes',
    title: 'Notes Réunion Phase 2',
    subtitle: 'Manuscrite & schéma',
    category: 'Notes' as const,
    imageUrl: sampleNotesImg,
    quad: [
      { x: 0.04, y: 0.23 },
      { x: 0.62, y: 0.12 },
      { x: 0.98, y: 0.75 },
      { x: 0.30, y: 0.92 },
    ] as [
      { x: number; y: number },
      { x: number; y: number },
      { x: number; y: number },
      { x: number; y: number },
    ],
  },
  {
    id: 'sample-receipt',
    title: 'Ticket Café Luna',
    subtitle: '10,50 € TTC',
    category: 'Reçus' as const,
    imageUrl: sampleReceiptImg,
    quad: [
      { x: 0.37, y: 0.18 },
      { x: 0.84, y: 0.24 },
      { x: 0.64, y: 0.80 },
      { x: 0.18, y: 0.74 },
    ] as [
      { x: number; y: number },
      { x: number; y: number },
      { x: number; y: number },
      { x: number; y: number },
    ],
  },
];

function hoursAgo(h: number): string {
  return new Date(Date.now() - h * 3600_000).toISOString();
}

export function createInitialDocuments(): ScannedDocument[] {
  return [
    {
      id: 'doc-invoice-luna',
      title: 'Facture FA20231014 — Atelier Luna',
      category: 'Factures',
      createdAt: hoursAgo(2),
      updatedAt: hoursAgo(2),
      sourceType: 'scan',
      mimeType: 'image/jpeg',
      sizeBytes: 1_245_000,
      starred: true,
      language: 'Français',
      pages: [
        {
          id: 'p-inv-1',
          rawDataUrl: SAMPLE_SCAN_SOURCES[0].imageUrl,
          processedDataUrl: SAMPLE_SCAN_SOURCES[0].imageUrl,
          quad: SAMPLE_SCAN_SOURCES[0].quad,
          look: 'auto',
          rotation: 0,
          width: 900,
          height: 1200,
          ocrSource: 'starter',
          ocrBlocks: [],
        },
      ],
      summary:
        "Facture de design graphique émise par Atelier de Création Luna pour Maison du Sud, d'un montant total de 9 948,00 € TTC (TVA 20 % incluse) couvrant identité visuelle, site web, déclinaisons print et hébergement annuel.",
      ocrText: `ATELIER DE CRÉATION LUNA | DESIGN GRAPHIQUE
12 Rue du Faubourg Saint-Antoine, 75012 Paris
FACTURE N° FA20231014
Date : 14 Octobre 2023
Client : MAISON DU SUD, 5 Avenue Foch, 13006 Marseille

1. Création d'Identité Visuelle (Logo, Charte) — 2 800,00 € HT
2. Conception Site Web (UI/UX, Développement) — 4 500,00 € HT
3. Déclinaisons Supports (Papeterie, Brochures) — 750,00 € HT
4. Hébergement Web & Maintenance Annuelle — 240,00 € HT

Total HT : 8 290,00 €
TVA (20%) : 1 658,00 €
MONTANT TOTAL TTC : 9 948,00 €`,
      keyFields: [
        { label: 'Émetteur', value: 'Atelier de Création Luna' },
        { label: 'Numéro', value: 'FA20231014' },
        { label: 'Total TTC', value: '9 948,00 €' },
        { label: 'TVA (20%)', value: '1 658,00 €' },
      ],
      actionItems: [
        'Vérifier le RIB avant virement à Maison du Sud',
        'Classer dans le dossier Comptabilité Q4',
      ],
      tags: ['Facture', 'Design', 'TVA'],
    },
    {
      id: 'doc-notes-phase2',
      title: 'Réunion de Projet — Phase 2',
      category: 'Notes',
      createdAt: hoursAgo(18),
      updatedAt: hoursAgo(14),
      sourceType: 'scan',
      mimeType: 'image/jpeg',
      sizeBytes: 892_000,
      language: 'Français',
      pages: [
        {
          id: 'p-note-1',
          rawDataUrl: SAMPLE_SCAN_SOURCES[2].imageUrl,
          processedDataUrl: SAMPLE_SCAN_SOURCES[2].imageUrl,
          quad: SAMPLE_SCAN_SOURCES[2].quad,
          look: 'auto',
          rotation: 0,
          width: 900,
          height: 1200,
          ocrSource: 'starter',
          ocrBlocks: [],
        },
      ],
      summary:
        "Compte-rendu manuscrit de la réunion Phase 2 du lundi 23 octobre à 9h30. Inclut la liste des tâches (CR, analyse technique, démo client jeudi, suivi budget) et le parcours utilisateur d'inscription.",
      ocrText: `Réunion de Projet - Lundi 23 Octobre - 9h30
- Point sur l'avancement de la Phase 2
- Validation des maquettes UI/UX (voir diagramme)
- Calendrier des livrables
- Prochaines étapes & Responsables

À FAIRE
[x] Rédiger le CR de réunion
[x] Finaliser l'analyse technique
[ ] Programmer la démo client (Jeudi)
[ ] Suivi budget Phase 2
[ ] Valider les specs techniques

Diagramme : Utilisateur -> Inscription -> Validation Email -> Accès Dashboard -> Données`,
      keyFields: [
        { label: 'Date', value: 'Lundi 23 Octobre, 9h30' },
        { label: 'Jalon clé', value: 'Démo client (Jeudi)' },
        { label: 'Tâches restantes', value: '3 actions ouvertes' },
      ],
      actionItems: [
        'Programmer la démo client pour jeudi',
        'Mettre à jour le suivi budgétaire Phase 2',
        'Valider les spécifications techniques',
      ],
      tags: ['Produit', 'Manuscrite', 'Réunion'],
    },
    {
      id: 'doc-contract-service',
      title: 'Contrat de Prestation de Services',
      category: 'Contrats',
      createdAt: hoursAgo(42),
      updatedAt: hoursAgo(36),
      sourceType: 'scan',
      mimeType: 'image/jpeg',
      sizeBytes: 1_510_000,
      language: 'Anglais',
      pages: [
        {
          id: 'p-con-1',
          rawDataUrl: SAMPLE_SCAN_SOURCES[1].imageUrl,
          processedDataUrl: SAMPLE_SCAN_SOURCES[1].imageUrl,
          quad: SAMPLE_SCAN_SOURCES[1].quad,
          look: 'auto',
          rotation: 0,
          width: 900,
          height: 1200,
          ocrSource: 'starter',
          ocrBlocks: [],
        },
      ],
      summary:
        "Contrat cadre de prestation de services structuré en 5 articles : périmètre, rémunération mensuelle, durée et résiliation, confidentialité et droit applicable. Document signé daté du 26 octobre 2023.",
      ocrText: `BUSINESS SERVICE CONTRACT
1. SERVICES PROVIDED — Scope of Work & Compensation
2. COMPENSATION & PAYMENT TERMS — Monthly Fee
3. TERM & TERMINATION — Effective Date & Termination
4. CONFIDENTIALITY — Mutual obligations
5. GOVERNING LAW — Signed October 26, 2023`,
      keyFields: [
        { label: 'Type', value: 'Service Agreement' },
        { label: 'Signature', value: 'Apposée (Prestataire)' },
        { label: 'Date', value: '26 Octobre 2023' },
      ],
      actionItems: [
        'Traduire les clauses 2 et 4 en français avant archivage',
        'Envoyer une copie signée via Gmail',
      ],
      tags: ['Juridique', 'Signature', 'EN'],
    },
    {
      id: 'doc-receipt-cafe',
      title: 'Note de frais — Café Luna',
      category: 'Reçus',
      createdAt: hoursAgo(72),
      updatedAt: hoursAgo(72),
      sourceType: 'scan',
      mimeType: 'image/jpeg',
      sizeBytes: 420_000,
      language: 'Français',
      pages: [
        {
          id: 'p-rec-1',
          rawDataUrl: SAMPLE_SCAN_SOURCES[3].imageUrl,
          processedDataUrl: SAMPLE_SCAN_SOURCES[3].imageUrl,
          quad: SAMPLE_SCAN_SOURCES[3].quad,
          look: 'auto',
          rotation: 0,
          width: 900,
          height: 1200,
          ocrSource: 'starter',
          ocrBlocks: [],
        },
      ],
      summary:
        'Ticket de caisse Café Luna (Paris 4e) du 24/05/2024 à 10h42 pour un montant total de 10,50 € TTC réglé par carte (TVA 10 % : 0,95 €).',
      ocrText: `CAFÉ LUNA
14 RUE DES ROSIERS, 75004 PARIS
DATE: 24/05/2024  HEURE: 10:42
1 CAFÉ AU LAIT — 4,50 €
1 CROISSANT AU BEURRE — 3,20 €
1 DATTE ET NOIX — 2,80 €
TOTAL (EUR) : 10,50 €
TVA (10% INC) : 0,95 €
MODE: CARTE`,
      keyFields: [
        { label: 'Commerce', value: 'Café Luna, Paris 4e' },
        { label: 'Total', value: '10,50 € TTC' },
        { label: 'TVA (10%)', value: '0,95 €' },
        { label: 'Paiement', value: 'Carte bancaire' },
      ],
      actionItems: ['Joindre au relevé de notes de frais mensuel'],
      tags: ['Frais', 'TVA 10%', 'Paris'],
    },
  ];
}

const IDB_DB_NAME = 'folioscan_db_v1';
const IDB_STORE_NAME = 'library';
const IDB_DOCS_KEY = 'docs';

export function normalizeStoredDocuments(parsed: unknown): ScannedDocument[] {
  if (!Array.isArray(parsed)) return [];
  return (parsed as ScannedDocument[]).map((doc) => ({
    ...doc,
    category:
      typeof doc.category === 'string' && doc.category.trim() ? doc.category.trim() : 'Autre',
    pages: Array.isArray(doc.pages)
      ? doc.pages.map((p) => ({
          ...p,
          rawDataUrl: LEGACY_SAMPLE_URL_MAP[p.rawDataUrl] || p.rawDataUrl,
          processedDataUrl: LEGACY_SAMPLE_URL_MAP[p.processedDataUrl] || p.processedDataUrl,
          look: p.look === 'bw' ? 'bw' : 'auto',
        }))
      : [],
  }));
}

function openLibraryDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE_NAME)) {
          db.createObjectStore(IDB_STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function loadDocumentsFromIdb(): Promise<ScannedDocument[] | null> {
  const db = await openLibraryDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE_NAME, 'readonly');
      const store = tx.objectStore(IDB_STORE_NAME);
      const req = store.get(IDB_DOCS_KEY);
      req.onsuccess = () => {
        db.close();
        if (req.result === undefined || req.result === null) {
          resolve(null);
          return;
        }
        resolve(normalizeStoredDocuments(req.result));
      };
      req.onerror = () => {
        db.close();
        resolve(null);
      };
    } catch {
      try {
        db.close();
      } catch {
        // ignore
      }
      resolve(null);
    }
  });
}

export async function saveDocumentsToIdb(docs: ScannedDocument[]): Promise<boolean> {
  const db = await openLibraryDb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE_NAME, 'readwrite');
      const store = tx.objectStore(IDB_STORE_NAME);
      store.put(docs, IDB_DOCS_KEY);
      tx.oncomplete = () => {
        db.close();
        resolve(true);
      };
      tx.onerror = () => {
        db.close();
        resolve(false);
      };
      tx.onabort = () => {
        db.close();
        resolve(false);
      };
    } catch {
      try {
        db.close();
      } catch {
        // ignore
      }
      resolve(false);
    }
  });
}

export async function clearDocumentsFromIdb(): Promise<void> {
  await saveDocumentsToIdb([]);
}

export function loadDocuments(): ScannedDocument[] {
  try {
    const raw = localStorage.getItem(DOCS_KEY);
    if (!raw) return createInitialDocuments();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return createInitialDocuments();
    return normalizeStoredDocuments(parsed);
  } catch {
    return createInitialDocuments();
  }
}

export function saveDocuments(docs: ScannedDocument[]): boolean {
  try {
    localStorage.setItem(DOCS_KEY, JSON.stringify(docs));
    return true;
  } catch {
    // Mobile Safari / Chrome enforce a ~5 MB localStorage cap; strip heavy raw backups
    // from localStorage while IndexedDB retains full raw+processed HD buffers.
    try {
      const compact = docs.map((d) => ({
        ...d,
        originalBase64: undefined,
        pages: d.pages.map((p) => ({
          ...p,
          rawDataUrl:
            p.rawDataUrl && p.rawDataUrl.length > 180_000
              ? p.processedDataUrl || p.rawDataUrl
              : p.rawDataUrl,
        })),
      }));
      localStorage.setItem(DOCS_KEY, JSON.stringify(compact));
      return true;
    } catch {
      try {
        // Last-resort metadata-preserving localStorage cache so new mobile doc IDs aren't lost
        // while IndexedDB holds all full-resolution page buffers.
        const minimal = docs.slice(0, 40).map((d) => ({
          ...d,
          originalBase64: undefined,
          pages: d.pages.map((p, idx) => ({
            ...p,
            rawDataUrl: '',
            processedDataUrl: idx === 0 && (p.processedDataUrl?.length || 0) < 120_000 ? p.processedDataUrl : '',
            translatedDataUrl: undefined,
          })),
        }));
        localStorage.setItem(DOCS_KEY, JSON.stringify(minimal));
        return true;
      } catch {
        return false;
      }
    }
  }
}

export function loadTheme(): 'light' | 'dark' {
  try {
    const stored = localStorage.getItem(THEME_KEY);
    if (stored === 'dark' || stored === 'light') return stored;
    return 'light';
  } catch {
    return 'light';
  }
}

export function saveTheme(theme: 'light' | 'dark'): void {
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    // ignore
  }
}
