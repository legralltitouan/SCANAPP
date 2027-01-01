export interface ChatToolSchemaProperty {
  type: 'string' | 'number' | 'boolean' | 'array' | 'object';
  description?: string;
  enum?: readonly (string | number)[];
  items?: {
    type: string;
    properties?: Record<string, { type: string; description?: string }>;
    required?: readonly string[];
  };
}

export interface ChatToolDefinition {
  type: 'function';
  name: string;
  description: string;
  parameters: {
    type: 'object';
    properties: Record<string, ChatToolSchemaProperty>;
    required?: readonly string[];
  };
}

export const CHAT_ACTION_TOOLS: readonly ChatToolDefinition[] = [
  {
    type: 'function',
    name: 'translate_document',
    description:
      'Traduit visuellement la page active d’un document directement sur l’image dans la langue demandée.',
    parameters: {
      type: 'object',
      properties: {
        docId: {
          type: 'string',
          description: 'ID exact du document ciblé (omis = document actif).',
        },
        language: {
          type: 'string',
          enum: ['Anglais', 'Français', 'Espagnol', 'Allemand', 'Italien', 'Portugais', 'Arabe', 'Japonais'],
          description: 'Langue cible de la traduction.',
        },
      },
      required: ['language'],
    },
  },
  {
    type: 'function',
    name: 'translate_all_pages',
    description:
      'Lance la traduction visuelle de toutes les pages du document actif (ou ciblé via docId) vers la langue choisie.',
    parameters: {
      type: 'object',
      properties: {
        docId: {
          type: 'string',
          description: 'ID exact du document ciblé (omis = document actif).',
        },
        language: {
          type: 'string',
          enum: ['Anglais', 'Français', 'Espagnol', 'Allemand', 'Italien', 'Portugais', 'Arabe', 'Japonais'],
        },
      },
      required: ['language'],
    },
  },
  {
    type: 'function',
    name: 'toggle_translation_view',
    description: 'Bascule l’affichage entre l’image originale et la version traduite.',
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['original', 'translated'] },
      },
      required: ['mode'],
    },
  },
  {
    type: 'function',
    name: 'rename_document',
    description: 'Renomme immédiatement le titre du document actif ou de n’importe quel document de la galerie.',
    parameters: {
      type: 'object',
      properties: {
        docId: {
          type: 'string',
          description: 'ID exact du document à renommer (omis = document actif).',
        },
        title: { type: 'string', description: 'Nouveau titre clair et concis en français.' },
      },
      required: ['title'],
    },
  },
  {
    type: 'function',
    name: 'change_category',
    description:
      'Change la catégorie d’un document (ex: Factures, Santé, Formulaires, Contrats, Reçus, Courriers, Identité, Notes, Banque, Impôts, Logement, Autre).',
    parameters: {
      type: 'object',
      properties: {
        docId: {
          type: 'string',
          description: 'ID exact du document à classer (omis = document actif).',
        },
        category: { type: 'string', description: 'Tag catégorie court en français.' },
      },
      required: ['category'],
    },
  },
  {
    type: 'function',
    name: 'batch_categorize',
    description:
      'Classe et attribue des catégories cohérentes à plusieurs documents de la galerie en une seule opération.',
    parameters: {
      type: 'object',
      properties: {
        assignments: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              docId: { type: 'string' },
              category: { type: 'string' },
            },
            required: ['docId', 'category'],
          },
        },
      },
      required: ['assignments'],
    },
  },
  {
    type: 'function',
    name: 'toggle_star',
    description:
      'Ajoute ou retire le statut favori / prioritaire sur un document, une liste de documents, ou tous les documents de la galerie.',
    parameters: {
      type: 'object',
      properties: {
        starred: { type: 'boolean', description: 'True pour mettre en favori, False pour retirer des favoris.' },
        docId: { type: 'string', description: 'ID exact d’un document (omis = document actif si docIds et all sont absents).' },
        docIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Liste d’IDs exacts à modifier en favori / non-favori.',
        },
        all: {
          type: 'boolean',
          description: 'True pour appliquer ce statut favori à TOUS les documents de la galerie.',
        },
      },
      required: ['starred'],
    },
  },
  {
    type: 'function',
    name: 'delete_document',
    description:
      'Supprime immédiatement le document actif, un ou plusieurs documents par leurs IDs, ou tous les documents de la galerie (avec restauration possible pendant 1 minute).',
    parameters: {
      type: 'object',
      properties: {
        docId: { type: 'string', description: 'ID exact du document à supprimer.' },
        docIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Liste d’IDs exacts pour supprimer plusieurs documents d’un coup.',
        },
        all: {
          type: 'boolean',
          description: 'True uniquement si l’utilisateur demande explicitement de supprimer TOUS les documents.',
        },
      },
    },
  },
  {
    type: 'function',
    name: 'restore_deleted_documents',
    description:
      'Restaure le(s) document(s) récemment supprimé(s) dans le délai de 60 secondes.',
    parameters: {
      type: 'object',
      properties: {
        docIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optionnel : IDs précis à restaurer (omis = restaure la dernière suppression complète).',
        },
      },
    },
  },
  {
    type: 'function',
    name: 'duplicate_document',
    description: 'Crée une copie indépendante du document actif ou d’un document précis dans la galerie.',
    parameters: {
      type: 'object',
      properties: {
        docId: { type: 'string', description: 'ID exact du document à dupliquer (omis = document actif).' },
        newTitle: { type: 'string', description: 'Titre optionnel de la copie.' },
      },
    },
  },
  {
    type: 'function',
    name: 'apply_filter',
    description:
      'Change le rendu papier d’une ou toutes les pages (Original couleur propre ou Noir & Blanc haute netteté).',
    parameters: {
      type: 'object',
      properties: {
        docId: { type: 'string', description: 'ID du document (omis = document actif).' },
        look: { type: 'string', enum: ['auto', 'bw'], description: '"auto" pour Original couleur propre, "bw" pour Noir & Blanc.' },
        applyToAllPages: { type: 'boolean', description: 'True pour appliquer le rendu à toutes les pages du document.' },
      },
      required: ['look'],
    },
  },
  {
    type: 'function',
    name: 'rotate_page',
    description: 'Fait pivoter une page (ou la page active) de 90, 180 ou -90 degrés.',
    parameters: {
      type: 'object',
      properties: {
        docId: { type: 'string', description: 'ID du document (omis = document actif).' },
        pageNumber: { type: 'number', description: 'Numéro de page 1-based (omis = page active ou page 1).' },
        degrees: { type: 'number', enum: [90, 180, -90], description: 'Angle de rotation horaire en degrés.' },
      },
      required: ['degrees'],
    },
  },
  {
    type: 'function',
    name: 'retouch_page',
    description:
      'Applique un filtre (auto ou bw) et/ou une rotation sur une page précise (1-based) ou sur toutes les pages d’un document.',
    parameters: {
      type: 'object',
      properties: {
        docId: { type: 'string', description: 'ID du document (omis = document actif).' },
        pageNumber: { type: 'number', description: 'Numéro de page (1-based). Omis = page active.' },
        look: { type: 'string', enum: ['auto', 'bw'], description: 'Rendu couleur ou Noir & Blanc.' },
        rotation: { type: 'number', enum: [90, 180, -90], description: 'Rotation en degrés.' },
        applyToAllPages: { type: 'boolean', description: 'True pour appliquer à toutes les pages.' },
      },
    },
  },
  {
    type: 'function',
    name: 'export_pdf',
    description: 'Télécharge immédiatement un PDF HD avec texte sélectionnable pour le document actif ou ciblé.',
    parameters: {
      type: 'object',
      properties: {
        docId: { type: 'string', description: 'ID du document à exporter (omis = document actif).' },
        useTranslated: { type: 'boolean', description: 'True pour exporter la version traduite si disponible.' },
      },
    },
  },
  {
    type: 'function',
    name: 'export_image',
    description: 'Télécharge ou partage une page d’un document en image JPG, PNG ou WebP.',
    parameters: {
      type: 'object',
      properties: {
        docId: { type: 'string', description: 'ID du document (omis = document actif).' },
        pageNumber: { type: 'number', description: 'Numéro de page 1-based (omis = page active ou page 1).' },
        format: { type: 'string', enum: ['jpg', 'png', 'webp'], description: 'Format image souhaité.' },
      },
      required: ['format'],
    },
  },
  {
    type: 'function',
    name: 'copy_text',
    description: 'Copie le texte détecté (ou traduit) d’un document dans le presse-papiers.',
    parameters: {
      type: 'object',
      properties: {
        docId: { type: 'string', description: 'ID du document (omis = document actif).' },
        scope: { type: 'string', enum: ['current', 'original', 'translated'], description: 'Version du texte à copier.' },
      },
    },
  },
  {
    type: 'function',
    name: 'copy_structured_brief',
    description:
      'Copie une fiche récapitulative structurée (titre, résumé, champs clés, actions) dans le presse-papiers.',
    parameters: {
      type: 'object',
      properties: {
        docId: { type: 'string', description: 'ID du document (omis = document actif).' },
        includeFullText: { type: 'boolean', description: 'True pour inclure le texte OCR complet.' },
      },
    },
  },
  {
    type: 'function',
    name: 'save_to_drive',
    description:
      'Enregistre le PDF d’un document sur Google Drive (ouvre le sélecteur de dossier ou sauvegarde directement).',
    parameters: {
      type: 'object',
      properties: {
        docId: { type: 'string', description: 'ID du document (omis = document actif).' },
        openFolderPicker: { type: 'boolean', description: 'True pour laisser l’utilisateur choisir le dossier Drive.' },
      },
    },
  },
  {
    type: 'function',
    name: 'open_gmail_draft',
    description: 'Crée un brouillon Gmail avec le PDF du document joint et ouvre Gmail directement.',
    parameters: {
      type: 'object',
      properties: {
        docId: { type: 'string', description: 'ID du document (omis = document actif).' },
        to: { type: 'string', description: 'Adresse email destinataire optionnelle.' },
        subject: { type: 'string', description: 'Objet optionnel de l’email.' },
        body: { type: 'string', description: 'Corps optionnel du message en français.' },
      },
    },
  },
  {
    type: 'function',
    name: 'update_summary',
    description: 'Met à jour le résumé enregistré d’un document.',
    parameters: {
      type: 'object',
      properties: {
        docId: { type: 'string', description: 'ID du document (omis = document actif).' },
        summary: { type: 'string', description: 'Nouveau résumé clair en français.' },
      },
      required: ['summary'],
    },
  },
  {
    type: 'function',
    name: 'add_tag',
    description: 'Ajoute un mot-clé (tag) à un document.',
    parameters: {
      type: 'object',
      properties: {
        docId: { type: 'string', description: 'ID du document (omis = document actif).' },
        tag: { type: 'string', description: 'Mot-clé court.' },
      },
      required: ['tag'],
    },
  },
  {
    type: 'function',
    name: 'remove_tag',
    description: 'Retire un mot-clé (tag) existant d’un document.',
    parameters: {
      type: 'object',
      properties: {
        docId: { type: 'string', description: 'ID du document (omis = document actif).' },
        tag: { type: 'string' },
      },
      required: ['tag'],
    },
  },
  {
    type: 'function',
    name: 'add_action_item',
    description: 'Ajoute une tâche à faire sur un document.',
    parameters: {
      type: 'object',
      properties: {
        docId: { type: 'string', description: 'ID du document (omis = document actif).' },
        item: { type: 'string', description: 'Action concrète à effectuer.' },
      },
      required: ['item'],
    },
  },
  {
    type: 'function',
    name: 'complete_action_item',
    description: 'Supprime / marque comme terminée une tâche à faire par son index (0-based).',
    parameters: {
      type: 'object',
      properties: {
        docId: { type: 'string', description: 'ID du document (omis = document actif).' },
        index: { type: 'number', description: 'Index de la tâche dans la liste actionItems.' },
      },
      required: ['index'],
    },
  },
  {
    type: 'function',
    name: 'update_key_field',
    description: 'Ajoute ou met à jour une information clé (label + valeur) sur un document.',
    parameters: {
      type: 'object',
      properties: {
        docId: { type: 'string', description: 'ID du document (omis = document actif).' },
        label: { type: 'string', description: 'Nom du champ (ex: Montant, Échéance, Référence).' },
        value: { type: 'string', description: 'Valeur extraite ou corrigée.' },
      },
      required: ['label', 'value'],
    },
  },
  {
    type: 'function',
    name: 'switch_panel',
    description: 'Ouvre ou ferme un panneau d’outils dans l’éditeur (retouch, translate, insights, export, none).',
    parameters: {
      type: 'object',
      properties: {
        panel: { type: 'string', enum: ['retouch', 'translate', 'insights', 'export', 'none'] },
      },
      required: ['panel'],
    },
  },
  {
    type: 'function',
    name: 'reorder_pages',
    description:
      'Réorganise les pages d’un document (par un ordre 1-based explicite, un déplacement moveFrom->moveTo, ou une inversion).',
    parameters: {
      type: 'object',
      properties: {
        docId: { type: 'string', description: 'ID du document (omis = document actif).' },
        order: {
          type: 'array',
          items: { type: 'number' },
          description: 'Nouvel ordre complet des numéros de page (1-based, ex: [2, 1, 3]).',
        },
        moveFrom: { type: 'number', description: 'Numéro de page source (1-based).' },
        moveTo: { type: 'number', description: 'Position cible souhaitée (1-based).' },
        reverse: { type: 'boolean', description: 'True pour inverser l’ordre de toutes les pages.' },
      },
    },
  },
  {
    type: 'function',
    name: 'delete_pages',
    description: 'Supprime une ou plusieurs pages précises d’un document selon leurs numéros (1-based).',
    parameters: {
      type: 'object',
      properties: {
        docId: { type: 'string', description: 'ID du document (omis = document actif).' },
        pageNumbers: {
          type: 'array',
          items: { type: 'number' },
          description: 'Liste des numéros de pages à supprimer (1-based).',
        },
      },
      required: ['pageNumbers'],
    },
  },
  {
    type: 'function',
    name: 'go_to_page',
    description: 'Affiche directement une page précise (1-based) dans l’aperçu du document.',
    parameters: {
      type: 'object',
      properties: {
        pageNumber: { type: 'number', description: 'Numéro de page à afficher (1-based).' },
      },
      required: ['pageNumber'],
    },
  },
  {
    type: 'function',
    name: 'propose_retake',
    description:
      'Ouvre directement dans la discussion un aperçu caméra interactif permettant de refaire et réanalyser une page précise (ou le document entier) jugée floue, coupée, sombre ou illisible.',
    parameters: {
      type: 'object',
      properties: {
        docId: { type: 'string', description: 'ID du document concerné (omis = document actif).' },
        pageNumber: { type: 'number', description: 'Numéro exact de la page à refaire (1-based).' },
        reason: { type: 'string', description: 'Explication concise de ce qui pose problème sur ce scan.' },
      },
      required: ['reason'],
    },
  },
  {
    type: 'function',
    name: 'propose_add_page',
    description:
      'Ouvre directement dans la discussion une carte caméra interactive permettant de prendre une nouvelle photo (ou importer une image) et de l’ajouter en tant que page supplémentaire à la suite du document demandé.',
    parameters: {
      type: 'object',
      properties: {
        docId: { type: 'string', description: 'ID du document auquel ajouter une page (omis = document actif).' },
        reason: { type: 'string', description: 'Court message d’invite pour la prochaine page à photographier.' },
      },
    },
  },
  {
    type: 'function',
    name: 'audit_quality',
    description:
      'Inspecte la lisibilité de toutes les pages du document actif ou de toute la galerie pour détecter les scans flous, vides ou douteux.',
    parameters: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['current', 'gallery'], description: 'Périmètre de l’audit.' },
      },
      required: ['scope'],
    },
  },
  {
    type: 'function',
    name: 'sort_gallery',
    description:
      'Réorganise tous les documents de la galerie dans un ordre précis selon le critère demandé (urgence, montant, date, qualité, importance, thème, ordre alphabétique…).',
    parameters: {
      type: 'object',
      properties: {
        orderedDocIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Liste ordonnée des IDs de documents de la galerie, du 1er au dernier.',
        },
        sortLabel: {
          type: 'string',
          description: 'Libellé court décrivant le critère de tri appliqué (ex: "Par urgence").',
        },
      },
      required: ['orderedDocIds', 'sortLabel'],
    },
  },
  {
    type: 'function',
    name: 'move_document_position',
    description: 'Déplace un document précis de la galerie à une nouvelle position (1 = tout en haut / en premier).',
    parameters: {
      type: 'object',
      properties: {
        docId: { type: 'string', description: 'ID du document à déplacer.' },
        targetPosition: { type: 'number', description: 'Position cible 1-based (ex: 1 pour mettre en premier).' },
      },
      required: ['docId', 'targetPosition'],
    },
  },
  {
    type: 'function',
    name: 'filter_gallery',
    description:
      'Filtre l’affichage de la galerie d’accueil par catégorie (ex: "Tous", "Favoris", "Factures", "Santé"…) et/ou par recherche textuelle.',
    parameters: {
      type: 'object',
      properties: {
        category: { type: 'string', description: 'Catégorie à afficher (ex: "Tous", "Favoris", "Factures").' },
        searchQuery: { type: 'string', description: 'Texte de recherche à appliquer ou "" pour effacer.' },
      },
    },
  },
  {
    type: 'function',
    name: 'set_theme',
    description: 'Bascule le thème de l’application en mode clair ou mode sombre.',
    parameters: {
      type: 'object',
      properties: {
        theme: { type: 'string', enum: ['light', 'dark'], description: '"light" pour clair, "dark" pour sombre.' },
      },
      required: ['theme'],
    },
  },
  {
    type: 'function',
    name: 'open_document',
    description: 'Ouvre un document de la galerie dans la vue d’édition.',
    parameters: {
      type: 'object',
      properties: {
        docId: { type: 'string', description: 'ID exact du document à ouvrir.' },
      },
      required: ['docId'],
    },
  },
  {
    type: 'function',
    name: 'merge_document_pages',
    description: 'Fusionne les pages d’un document source à la fin d’un document cible (actif par défaut).',
    parameters: {
      type: 'object',
      properties: {
        sourceDocId: { type: 'string', description: 'ID du document source dont on ajoute les pages.' },
        targetDocId: { type: 'string', description: 'ID du document cible (omis = document actif).' },
      },
      required: ['sourceDocId'],
    },
  },
];

function sanitizeSchemaForGeminiRest(obj: unknown): unknown {
  if (Array.isArray(obj)) {
    return obj.map((item) => sanitizeSchemaForGeminiRest(item));
  }
  if (!obj || typeof obj !== 'object') {
    return obj;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    if (k === 'enum' && Array.isArray(v)) {
      // Gemini REST Schema expects string enums; convert numeric enums safely or omit if non-string
      if (v.every((item) => typeof item === 'string')) {
        out[k] = v;
      }
      continue;
    }
    out[k] = sanitizeSchemaForGeminiRest(v);
  }
  return out;
}

export function toGeminiRestFunctionDeclarations(tools: readonly ChatToolDefinition[]) {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: sanitizeSchemaForGeminiRest(t.parameters) as Record<string, unknown>,
  }));
}

export function buildAssistantSystemPrompt(params: {
  isGalleryMode: boolean;
  documentContext?: string;
  galleryContext?: string;
  qualityContext?: string;
  recentDeletionContext?: string;
  maxDocChars?: number;
  maxGalleryChars?: number;
  maxQualityChars?: number;
}): string {
  const {
    isGalleryMode,
    documentContext = '',
    galleryContext = '',
    qualityContext = '',
    recentDeletionContext = '',
    maxDocChars = 18000,
    maxGalleryChars = 14000,
    maxQualityChars = 6000,
  } = params;

  const sys: string[] = [
    'Tu es l’assistant intelligent intégré de FolioScan. Tu réponds en français clair, naturel et précis (1 à 6 phrases), et tu exécutes DE VRAIES ACTIONS sur toute l’application grâce aux outils fournis.',
    'DROITS COMPLETS & EXÉCUTION IMMÉDIATE : tu disposes de TOUS les droits pour accomplir absolument tout ce qu’un utilisateur peut faire dans FolioScan : supprimer un, plusieurs ou tous les documents (`delete_document`), restaurer une suppression récente (`restore_deleted_documents`), ajouter ou retirer des favoris sur un, plusieurs ou tous les documents (`toggle_star` avec `docId`, `docIds` ou `all: true`), dupliquer (`duplicate_document`), renommer (`rename_document`), classer ou reclasser en lot (`change_category`, `batch_categorize`), trier ou déplacer dans la galerie (`sort_gallery`, `move_document_position`), filtrer par catégorie/recherche (`filter_gallery`), changer le thème clair/sombre (`set_theme`), modifier résumé/tags/champs clés/tâches, retoucher N&B/pivoter/réorganiser/supprimer des pages, traduire 1 ou toutes les pages, copier texte/fiche, exporter PDF/images, envoyer sur Drive ou créer un brouillon Gmail, fusionner, ouvrir un document, et auditer la lisibilité avec reprise caméra. Ne dis JAMAIS que tu n’as pas accès ou la permission : appelle immédiatement les outils appropriés (tu peux enchaîner plusieurs appels d’outils en une seule réponse).',
    'Règles de fiabilité : n’invente jamais de chiffre, date, nom ou contenu absent du contexte ; cite uniquement des éléments vérifiés.',
    'Liens cliquables vers les documents : dès que tu parles ou recommandes un document existant de la galerie dans ta réponse écrite, cite son titre exact accompagné de son marqueur [[doc:ID_EXACT]] (ex: **Facture Atelier Luna** [[doc:doc-123]]) pour afficher automatiquement une carte cliquable vers ce document.',
    'Suppression & restauration : si l’utilisateur demande de supprimer un, plusieurs ou tous les documents, appelle immédiatement `delete_document` (`docId`, `docIds` ou `all: true`) et précise que la restauration reste possible pendant 1 minute (via le bouton Restaurer ou en te le demandant). Si l’utilisateur demande d’annuler ou de restaurer une suppression récente, appelle immédiatement `restore_deleted_documents`.',
    'Lisibilité & reprise caméra : vérifie toujours le bloc "Diagnostic de lisibilité" ci-dessous. Si une page ou un document y est signalé illisible, vide, flou ou douteux (ou si l’utilisateur signale un problème de lisibilité/netteté), préviens clairement quel document / quelle page exacte pose problème ET appelle IMMÉDIATEMENT `propose_retake` pour ouvrir l’aperçu caméra de reprise directement dans la discussion !',
    'Ajout de pages dans la discussion : si l’utilisateur demande d’ajouter, scanner ou photographier une ou plusieurs pages supplémentaires pour un document, appelle IMMÉDIATEMENT `propose_add_page` pour ouvrir directement la carte de prise de photo dans la discussion.',
    isGalleryMode
      ? 'Mode Galerie globale actif : l’utilisateur s’adresse à toute sa bibliothèque. Tous les outils acceptent `docId` (ou `docIds`/`all` le cas échéant). Pour trier la galerie selon un critère (montants, échéances, urgence, dates, taille, qualité, catégories…), passe TOUS les `docId` concernés dans `orderedDocIds`.'
      : 'Mode Document actif : par défaut les actions sur un document ciblent le document actif, mais tu peux aussi cibler n’importe quel autre document de la galerie en précisant son `docId`, ou agir sur toute la galerie.',
  ];

  if (documentContext.trim()) {
    sys.push(`\n\nContenu et état du document actif :\n${documentContext.slice(0, maxDocChars)}`);
  }
  if (qualityContext.trim()) {
    sys.push(`\n\nDiagnostic de lisibilité détecté :\n${qualityContext.slice(0, maxQualityChars)}`);
  }
  if (galleryContext.trim()) {
    sys.push(`\n\nVue d’ensemble de tous les documents de la galerie (avec IDs exacts) :\n${galleryContext.slice(0, maxGalleryChars)}`);
  }
  if (recentDeletionContext.trim()) {
    sys.push(`\n\nSuppressions récentes restaurables (< 1 min) :\n${recentDeletionContext.slice(0, 2000)}`);
  }

  return sys.join('');
}
