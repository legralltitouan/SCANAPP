export interface TranslationLanguage {
  code: string;
  countryCode: string;
  name: string;
  nativeName: string;
  aliases: string[];
  popular?: boolean;
}

export const TRANSLATION_LANGUAGES: TranslationLanguage[] = [
  { code: 'en', countryCode: 'GB', name: 'Anglais', nativeName: 'English', aliases: ['english', 'usa', 'uk', 'us', 'gb', 'americain', 'britannique'], popular: true },
  { code: 'fr', countryCode: 'FR', name: 'Français', nativeName: 'Français', aliases: ['french', 'france', 'fr'], popular: true },
  { code: 'es', countryCode: 'ES', name: 'Espagnol', nativeName: 'Español', aliases: ['spanish', 'castillan', 'espagne', 'latam'], popular: true },
  { code: 'de', countryCode: 'DE', name: 'Allemand', nativeName: 'Deutsch', aliases: ['german', 'allemagne', 'deutschland', 'autriche'], popular: true },
  { code: 'it', countryCode: 'IT', name: 'Italien', nativeName: 'Italiano', aliases: ['italian', 'italie', 'it'], popular: true },
  { code: 'pt', countryCode: 'PT', name: 'Portugais', nativeName: 'Português', aliases: ['portuguese', 'bresil', 'brazil', 'portugal', 'pt'], popular: true },
  { code: 'ar', countryCode: 'SA', name: 'Arabe', nativeName: 'العربية', aliases: ['arabic', 'maroc', 'algerie', 'tunisie', 'egypte', 'arabie'], popular: true },
  { code: 'zh', countryCode: 'CN', name: 'Chinois (Mandarin)', nativeName: '中文', aliases: ['chinese', 'mandarin', 'chine', 'cantonais', 'zh', 'cn'], popular: true },
  { code: 'ja', countryCode: 'JP', name: 'Japonais', nativeName: '日本語', aliases: ['japanese', 'japon', 'nihongo', 'jp'], popular: true },
  { code: 'nl', countryCode: 'NL', name: 'Néerlandais', nativeName: 'Nederlands', aliases: ['dutch', 'pays-bas', 'hollande', 'flamand', 'belgique'], popular: true },
  { code: 'ko', countryCode: 'KR', name: 'Coréen', nativeName: '한국어', aliases: ['korean', 'coree', 'kr'] },
  { code: 'ru', countryCode: 'RU', name: 'Russe', nativeName: 'Русский', aliases: ['russian', 'russie', 'ru'] },
  { code: 'pl', countryCode: 'PL', name: 'Polonais', nativeName: 'Polski', aliases: ['polish', 'pologne', 'pl'] },
  { code: 'tr', countryCode: 'TR', name: 'Turc', nativeName: 'Türkçe', aliases: ['turkish', 'turquie', 'tr'] },
  { code: 'hi', countryCode: 'IN', name: 'Hindi', nativeName: 'हिन्दी', aliases: ['indian', 'inde', 'in'] },
  { code: 'uk', countryCode: 'UA', name: 'Ukrainien', nativeName: 'Українська', aliases: ['ukrainian', 'ukraine', 'ua'] },
  { code: 'sv', countryCode: 'SE', name: 'Suédois', nativeName: 'Svenska', aliases: ['swedish', 'suede', 'se'] },
  { code: 'el', countryCode: 'GR', name: 'Grec', nativeName: 'Ελληνικά', aliases: ['greek', 'grece', 'gr'] },
  { code: 'th', countryCode: 'TH', name: 'Thaï', nativeName: 'ไทย', aliases: ['thai', 'thailande', 'th'] },
  { code: 'vi', countryCode: 'VN', name: 'Vietnamien', nativeName: 'Tiếng Việt', aliases: ['vietnamese', 'vietnam', 'vn'] },
  { code: 'id', countryCode: 'ID', name: 'Indonésien', nativeName: 'Bahasa Indonesia', aliases: ['indonesian', 'indonesie', 'id'] },
  { code: 'cs', countryCode: 'CZ', name: 'Tchèque', nativeName: 'Čeština', aliases: ['czech', 'tchequie', 'cz'] },
  { code: 'ro', countryCode: 'RO', name: 'Roumain', nativeName: 'Română', aliases: ['romanian', 'roumanie', 'ro'] },
  { code: 'he', countryCode: 'IL', name: 'Hébreu', nativeName: 'עברית', aliases: ['hebrew', 'israel', 'he', 'il'] },
  { code: 'da', countryCode: 'DK', name: 'Danois', nativeName: 'Dansk', aliases: ['danish', 'danemark', 'dk'] },
  { code: 'fi', countryCode: 'FI', name: 'Finnois', nativeName: 'Suomi', aliases: ['finnish', 'finlande', 'fi'] },
  { code: 'no', countryCode: 'NO', name: 'Norvégien', nativeName: 'Norsk', aliases: ['norwegian', 'norvege', 'no'] },
  { code: 'hu', countryCode: 'HU', name: 'Hongrois', nativeName: 'Magyar', aliases: ['hungarian', 'hongrie', 'hu'] },
  { code: 'ca', countryCode: 'ES', name: 'Catalan', nativeName: 'Català', aliases: ['catalan', 'catalogne', 'barcelone'] },
  { code: 'bg', countryCode: 'BG', name: 'Bulgare', nativeName: 'Български', aliases: ['bulgarian', 'bulgarie', 'bg'] },
  { code: 'hr', countryCode: 'HR', name: 'Croate', nativeName: 'Hrvatski', aliases: ['croatian', 'croatie', 'hr'] },
  { code: 'sk', countryCode: 'SK', name: 'Slovaque', nativeName: 'Slovenčina', aliases: ['slovak', 'slovaquie', 'sk'] },
  { code: 'ms', countryCode: 'MY', name: 'Malais', nativeName: 'Bahasa Melayu', aliases: ['malay', 'malaisie', 'my'] },
  { code: 'fa', countryCode: 'IR', name: 'Persan', nativeName: 'فارسی', aliases: ['persian', 'farsi', 'iran', 'fa'] },
];

export function normalizeSearchText(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

export function getSuggestedTargetLanguage(sourceLanguage?: string): string {
  const norm = normalizeSearchText(sourceLanguage || '');
  if (!norm || norm.includes('fr')) return 'Anglais';
  return 'Français';
}

export function getLanguageShortCode(languageName?: string): string {
  if (!languageName) return 'TR';
  const norm = normalizeSearchText(languageName);
  const found = TRANSLATION_LANGUAGES.find(
    (l) =>
      normalizeSearchText(l.name) === norm ||
      norm.startsWith(normalizeSearchText(l.name)) ||
      l.code === norm
  );
  return (found?.code || languageName.slice(0, 2)).toUpperCase();
}

export function filterLanguages(query: string, sourceLanguage?: string): TranslationLanguage[] {
  const q = normalizeSearchText(query);
  const suggested = getSuggestedTargetLanguage(sourceLanguage);

  if (!q) {
    return [...TRANSLATION_LANGUAGES].sort((a, b) => {
      if (a.name === suggested && b.name !== suggested) return -1;
      if (b.name === suggested && a.name !== suggested) return 1;
      if (Boolean(a.popular) !== Boolean(b.popular)) return a.popular ? -1 : 1;
      return 0;
    });
  }

  const scored: Array<{ lang: TranslationLanguage; score: number }> = [];
  for (const lang of TRANSLATION_LANGUAGES) {
    const nameN = normalizeSearchText(lang.name);
    const nativeN = normalizeSearchText(lang.nativeName);
    const codeN = lang.code.toLowerCase();
    const aliasHit = lang.aliases.some((a) => normalizeSearchText(a).includes(q));
    const aliasPrefix = lang.aliases.some((a) => normalizeSearchText(a).startsWith(q));

    let score = 0;
    if (nameN === q || codeN === q || nativeN === q) score = 100;
    else if (nameN.startsWith(q) || nativeN.startsWith(q) || aliasPrefix) score = 80;
    else if (nameN.includes(q) || nativeN.includes(q) || aliasHit) score = 55;

    if (score > 0) {
      if (lang.popular) score += 5;
      if (lang.name === suggested) score += 3;
      scored.push({ lang, score });
    }
  }

  return scored.sort((a, b) => b.score - a.score).map((s) => s.lang);
}
