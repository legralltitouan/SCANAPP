import React from 'react';

interface LanguageFlagProps {
  countryCode: string;
  className?: string;
}

/**
 * Crisp inline vector circular country flags so every language renders cleanly across
 * Windows, macOS, Android, iOS, and Linux without missing-emoji glyph fallbacks.
 */
export const LanguageFlag: React.FC<LanguageFlagProps> = ({
  countryCode,
  className = 'w-6 h-6',
}) => {
  const code = countryCode.toUpperCase();
  const uid = React.useId();
  const clipId = `flag-${code}-${uid.replace(/:/g, '')}`;

  const renderFlagGraphic = () => {
    switch (code) {
      case 'FR':
        return (
          <>
            <rect width="8" height="24" x="0" fill="#0055A4" />
            <rect width="8" height="24" x="8" fill="#FFFFFF" />
            <rect width="8" height="24" x="16" fill="#EF4135" />
          </>
        );
      case 'GB':
        return (
          <>
            <rect width="24" height="24" fill="#012169" />
            <path d="M0 0 L24 24 M24 0 L0 24" stroke="#FFFFFF" strokeWidth="4.2" />
            <path d="M0 0 L24 24 M24 0 L0 24" stroke="#C8102E" strokeWidth="2.1" />
            <path d="M12 0 V24 M0 12 H24" stroke="#FFFFFF" strokeWidth="6.2" />
            <path d="M12 0 V24 M0 12 H24" stroke="#C8102E" strokeWidth="3.6" />
          </>
        );
      case 'ES':
        return (
          <>
            <rect width="24" height="6" y="0" fill="#AA151B" />
            <rect width="24" height="12" y="6" fill="#F1BF00" />
            <rect width="24" height="6" y="18" fill="#AA151B" />
            <rect x="6" y="9" width="3.5" height="5" rx="1" fill="#AA151B" opacity="0.85" />
          </>
        );
      case 'DE':
        return (
          <>
            <rect width="24" height="8" y="0" fill="#18181B" />
            <rect width="24" height="8" y="8" fill="#DD0000" />
            <rect width="24" height="8" y="16" fill="#FFCE00" />
          </>
        );
      case 'IT':
        return (
          <>
            <rect width="8" height="24" x="0" fill="#009246" />
            <rect width="8" height="24" x="8" fill="#FFFFFF" />
            <rect width="8" height="24" x="16" fill="#CE2B37" />
          </>
        );
      case 'PT':
        return (
          <>
            <rect width="10" height="24" x="0" fill="#006600" />
            <rect width="14" height="24" x="10" fill="#FF0000" />
            <circle cx="10" cy="12" r="3.6" fill="#FFCC00" />
            <circle cx="10" cy="12" r="2.1" fill="#FFFFFF" />
          </>
        );
      case 'SA':
        return (
          <>
            <rect width="24" height="24" fill="#006C35" />
            <path d="M5 10.5 Q12 8.5 19 10.5" stroke="#FFFFFF" strokeWidth="1.8" strokeLinecap="round" fill="none" />
            <path d="M6 15 H18" stroke="#FFFFFF" strokeWidth="1.5" strokeLinecap="round" />
          </>
        );
      case 'CN':
        return (
          <>
            <rect width="24" height="24" fill="#DE2910" />
            <polygon points="7.5,4.2 8.6,7.4 12,7.4 9.2,9.3 10.2,12.5 7.5,10.6 4.8,12.5 5.8,9.3 3,7.4 6.4,7.4" fill="#FFDE00" />
            <circle cx="13.5" cy="5.5" r="0.9" fill="#FFDE00" />
            <circle cx="15" cy="8.2" r="0.9" fill="#FFDE00" />
            <circle cx="14.5" cy="11.2" r="0.9" fill="#FFDE00" />
          </>
        );
      case 'JP':
        return (
          <>
            <rect width="24" height="24" fill="#FFFFFF" />
            <circle cx="12" cy="12" r="5.5" fill="#BC002D" />
          </>
        );
      case 'NL':
        return (
          <>
            <rect width="24" height="8" y="0" fill="#AE1C28" />
            <rect width="24" height="8" y="8" fill="#FFFFFF" />
            <rect width="24" height="8" y="16" fill="#21468B" />
          </>
        );
      case 'KR':
        return (
          <>
            <rect width="24" height="24" fill="#FFFFFF" />
            <path d="M12 6.5 A5.5 5.5 0 0 1 12 17.5 A2.75 2.75 0 0 1 12 12 A2.75 2.75 0 0 0 12 6.5 Z" fill="#CD2E3A" />
            <path d="M12 17.5 A5.5 5.5 0 0 1 12 6.5 A2.75 2.75 0 0 1 12 12 A2.75 2.75 0 0 0 12 17.5 Z" fill="#0047A0" />
          </>
        );
      case 'RU':
        return (
          <>
            <rect width="24" height="8" y="0" fill="#FFFFFF" />
            <rect width="24" height="8" y="8" fill="#0039A6" />
            <rect width="24" height="8" y="16" fill="#D52B1E" />
          </>
        );
      case 'PL':
        return (
          <>
            <rect width="24" height="12" y="0" fill="#FFFFFF" />
            <rect width="24" height="12" y="12" fill="#DC143C" />
          </>
        );
      case 'TR':
        return (
          <>
            <rect width="24" height="24" fill="#E30A17" />
            <circle cx="10.5" cy="12" r="5" fill="#FFFFFF" />
            <circle cx="11.8" cy="12" r="4" fill="#E30A17" />
            <polygon points="15.5,9.8 16.2,11.4 17.9,11.5 16.6,12.6 17,14.2 15.5,13.3 14,14.2 14.4,12.6 13.1,11.5 14.8,11.4" fill="#FFFFFF" />
          </>
        );
      case 'IN':
        return (
          <>
            <rect width="24" height="8" y="0" fill="#FF9933" />
            <rect width="24" height="8" y="8" fill="#FFFFFF" />
            <rect width="24" height="8" y="16" fill="#138808" />
            <circle cx="12" cy="12" r="2.7" fill="none" stroke="#000080" strokeWidth="1.2" />
          </>
        );
      case 'UA':
        return (
          <>
            <rect width="24" height="12" y="0" fill="#0057B7" />
            <rect width="24" height="12" y="12" fill="#FFD700" />
          </>
        );
      case 'SE':
        return (
          <>
            <rect width="24" height="24" fill="#006AA7" />
            <rect x="7" y="0" width="4" height="24" fill="#FECC00" />
            <rect x="0" y="10" width="24" height="4" fill="#FECC00" />
          </>
        );
      case 'GR':
        return (
          <>
            <rect width="24" height="24" fill="#0D5EAF" />
            <rect y="5" width="24" height="2.6" fill="#FFFFFF" />
            <rect y="11" width="24" height="2.6" fill="#FFFFFF" />
            <rect y="17" width="24" height="2.6" fill="#FFFFFF" />
            <rect x="0" y="0" width="11" height="11" fill="#0D5EAF" />
            <rect x="4.5" y="0" width="2" height="11" fill="#FFFFFF" />
            <rect x="0" y="4.5" width="11" height="2" fill="#FFFFFF" />
          </>
        );
      case 'TH':
        return (
          <>
            <rect width="24" height="4" y="0" fill="#A51931" />
            <rect width="24" height="4" y="4" fill="#FFFFFF" />
            <rect width="24" height="8" y="8" fill="#2D2A4A" />
            <rect width="24" height="4" y="16" fill="#FFFFFF" />
            <rect width="24" height="4" y="20" fill="#A51931" />
          </>
        );
      case 'VN':
        return (
          <>
            <rect width="24" height="24" fill="#DA251D" />
            <polygon points="12,5.5 13.5,10 18.2,10 14.4,12.7 15.8,17.2 12,14.5 8.2,17.2 9.6,12.7 5.8,10 10.5,10" fill="#FFFF00" />
          </>
        );
      case 'ID':
        return (
          <>
            <rect width="24" height="12" y="0" fill="#CE1126" />
            <rect width="24" height="12" y="12" fill="#FFFFFF" />
          </>
        );
      case 'CZ':
        return (
          <>
            <rect width="24" height="12" y="0" fill="#FFFFFF" />
            <rect width="24" height="12" y="12" fill="#D7141A" />
            <polygon points="0,0 13,12 0,24" fill="#11457E" />
          </>
        );
      case 'RO':
        return (
          <>
            <rect width="8" height="24" x="0" fill="#002B7F" />
            <rect width="8" height="24" x="8" fill="#FCD116" />
            <rect width="8" height="24" x="16" fill="#CE1126" />
          </>
        );
      case 'IL':
        return (
          <>
            <rect width="24" height="24" fill="#FFFFFF" />
            <rect y="3" width="24" height="3" fill="#0038B8" />
            <rect y="18" width="24" height="3" fill="#0038B8" />
            <polygon points="12,8 15.4,14 8.6,14" fill="none" stroke="#0038B8" strokeWidth="1.2" />
            <polygon points="12,16 15.4,10 8.6,10" fill="none" stroke="#0038B8" strokeWidth="1.2" />
          </>
        );
      case 'DK':
        return (
          <>
            <rect width="24" height="24" fill="#C60C30" />
            <rect x="7.5" y="0" width="3.5" height="24" fill="#FFFFFF" />
            <rect x="0" y="10.25" width="24" height="3.5" fill="#FFFFFF" />
          </>
        );
      case 'FI':
        return (
          <>
            <rect width="24" height="24" fill="#FFFFFF" />
            <rect x="7" y="0" width="4" height="24" fill="#003580" />
            <rect x="0" y="10" width="24" height="4" fill="#003580" />
          </>
        );
      case 'NO':
        return (
          <>
            <rect width="24" height="24" fill="#BA0C2F" />
            <rect x="6.5" y="0" width="5" height="24" fill="#FFFFFF" />
            <rect x="0" y="9.5" width="24" height="5" fill="#FFFFFF" />
            <rect x="7.75" y="0" width="2.5" height="24" fill="#00205B" />
            <rect x="0" y="10.75" width="24" height="2.5" fill="#00205B" />
          </>
        );
      case 'HU':
        return (
          <>
            <rect width="24" height="8" y="0" fill="#CD2A3E" />
            <rect width="24" height="8" y="8" fill="#FFFFFF" />
            <rect width="24" height="8" y="16" fill="#436F4D" />
          </>
        );
      case 'BG':
        return (
          <>
            <rect width="24" height="8" y="0" fill="#FFFFFF" />
            <rect width="24" height="8" y="8" fill="#00966E" />
            <rect width="24" height="8" y="16" fill="#D62612" />
          </>
        );
      case 'HR':
        return (
          <>
            <rect width="24" height="8" y="0" fill="#FF0000" />
            <rect width="24" height="8" y="8" fill="#FFFFFF" />
            <rect width="24" height="8" y="16" fill="#171796" />
            <rect x="9.5" y="7.5" width="5" height="5" rx="1" fill="#FF0000" />
          </>
        );
      case 'SK':
        return (
          <>
            <rect width="24" height="8" y="0" fill="#FFFFFF" />
            <rect width="24" height="8" y="8" fill="#0B4EA2" />
            <rect width="24" height="8" y="16" fill="#EE1C25" />
          </>
        );
      case 'MY':
        return (
          <>
            <rect width="24" height="24" fill="#CC0001" />
            <rect y="3.5" width="24" height="2.5" fill="#FFFFFF" />
            <rect y="9" width="24" height="2.5" fill="#FFFFFF" />
            <rect y="14.5" width="24" height="2.5" fill="#FFFFFF" />
            <rect y="20" width="24" height="2.5" fill="#FFFFFF" />
            <rect x="0" y="0" width="12" height="12.5" fill="#010066" />
            <circle cx="6.2" cy="6.2" r="3" fill="#FFCC00" />
          </>
        );
      case 'IR':
        return (
          <>
            <rect width="24" height="8" y="0" fill="#239F40" />
            <rect width="24" height="8" y="8" fill="#FFFFFF" />
            <rect width="24" height="8" y="16" fill="#DA0000" />
          </>
        );
      default:
        return (
          <>
            <rect width="24" height="24" fill="#4285F4" />
            <text
              x="12"
              y="15.5"
              textAnchor="middle"
              fontSize="9"
              fontWeight="700"
              fill="#FFFFFF"
              fontFamily="sans-serif"
            >
              {code}
            </text>
          </>
        );
    }
  };

  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={`rounded-full shrink-0 ring-1 ring-black/10 dark:ring-white/15 overflow-hidden ${className}`}
    >
      <defs>
        <clipPath id={clipId}>
          <circle cx="12" cy="12" r="12" />
        </clipPath>
      </defs>
      <g clipPath={`url(#${clipId})`}>{renderFlagGraphic()}</g>
    </svg>
  );
};
