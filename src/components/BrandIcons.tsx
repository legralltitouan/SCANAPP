import React from 'react';

export const GoogleDriveIcon: React.FC<{ className?: string }> = ({ className = 'w-5 h-5' }) => (
  <svg viewBox="0 0 87.3 78" className={className} aria-hidden="true">
    <path
      d="m6.6 66.85 3.85 6.65c.8 1.4 1.95 2.5 3.3 3.3l13.75-23.8h-27.5c0 1.55.4 3.1 1.2 4.5z"
      fill="#0066da"
    />
    <path
      d="m43.65 25-13.75-23.8c-1.35.8-2.5 1.9-3.3 3.3l-25.4 44a9.06 9.06 0 0 0 -1.2 4.5h27.5z"
      fill="#00ac47"
    />
    <path
      d="m73.55 76.8c1.35-.8 2.5-1.9 3.3-3.3l1.6-2.75 7.65-13.25c.8-1.4 1.2-2.95 1.2-4.5h-27.502l5.852 11.5z"
      fill="#ea4335"
    />
    <path
      d="m43.65 25 13.75-23.8c-1.35-.8-2.9-1.2-4.5-1.2h-18.5c-1.6 0-3.15.45-4.5 1.2z"
      fill="#00832d"
    />
    <path
      d="m59.8 53h-32.3l-13.75 23.8c1.35.8 2.9 1.2 4.5 1.2h50.8c1.6 0 3.15-.45 4.5-1.2z"
      fill="#2684fc"
    />
    <path
      d="m73.4 26.5-12.7-22c-.8-1.4-1.95-2.5-3.3-3.3l-13.75 23.8 16.15 28h27.45c0-1.55-.4-3.1-1.2-4.5z"
      fill="#ffba00"
    />
  </svg>
);

export const GmailIcon: React.FC<{ className?: string }> = ({ className = 'w-5 h-5' }) => (
  <svg viewBox="0 0 48 48" className={className} aria-hidden="true">
    <path fill="#4caf50" d="M45,16.2l-5,2.75l-5,4.75L35,40h7c1.657,0,3-1.343,3-3V16.2z" />
    <path fill="#1e88e5" d="M3,16.2l3.614,1.71L13,23.7V40H6c-1.657,0-3-1.343-3-3V16.2z" />
    <polygon fill="#e53935" points="35,11.2 24,19.45 13,11.2 12,17 13,23.7 24,31.95 35,23.7 36,17" />
    <path
      fill="#c62828"
      d="M3,12.298V16.2l10,7.5V11.2L9.876,8.859C9.132,8.301,8.228,8,7.298,8h0C4.924,8,3,9.924,3,12.298z"
    />
    <path
      fill="#fbc02d"
      d="M45,12.298V16.2l-10,7.5V11.2l3.124-2.341C38.868,8.301,39.772,8,40.702,8h0C43.076,8,45,9.924,45,12.298z"
    />
  </svg>
);

export const GeminiSparkle: React.FC<{
  className?: string;
  solid?: boolean;
  id?: string;
}> = ({ className = 'w-4 h-4', solid = false, id = 'gemini-sparkle-grad' }) => (
  <svg viewBox="0 0 28 28" className={className} aria-hidden="true" fill="none">
    {!solid && (
      <defs>
        <linearGradient id={id} x1="2" y1="2" x2="26" y2="26" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#4285F4" />
          <stop offset="42%" stopColor="#9B72CB" />
          <stop offset="78%" stopColor="#D94126" />
          <stop offset="100%" stopColor="#F59E0B" />
        </linearGradient>
      </defs>
    )}
    <path
      d="M14 1.5C14.3 8.4 19.6 13.7 26.5 14C19.6 14.3 14.3 19.6 14 26.5C13.7 19.6 8.4 14.3 1.5 14C8.4 13.7 13.7 8.4 14 1.5Z"
      fill={solid ? 'currentColor' : `url(#${id})`}
    />
  </svg>
);

export const ExportDocIcon: React.FC<{
  className?: string;
  active?: boolean;
}> = ({ className = 'w-5 h-5', active = false }) => {
  const uid = React.useId().replace(/:/g, '');
  const gradId = `export-doc-${uid}`;
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true" fill="none">
      <defs>
        <linearGradient id={gradId} x1="3" y1="3" x2="21" y2="21" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#D94126" />
          <stop offset="55%" stopColor="#F59E0B" />
          <stop offset="100%" stopColor="#9B72CB" />
        </linearGradient>
      </defs>
      {/* Layered stacked sheet */}
      <rect
        x="4.5"
        y="3.2"
        width="12.5"
        height="15.2"
        rx="3"
        stroke="currentColor"
        strokeOpacity={active ? 0.35 : 0.45}
        strokeWidth="1.6"
      />
      <rect
        x="6.8"
        y="5.5"
        width="12.7"
        height="15.3"
        rx="3.2"
        fill={active ? `url(#${gradId})` : 'none'}
        fillOpacity={active ? 0.14 : 0}
        stroke={active ? `url(#${gradId})` : 'currentColor'}
        strokeWidth="1.8"
      />
      {/* Crisp outward arrow */}
      <path
        d="M13.15 15.6V10.1M13.15 10.1L10.7 12.55M13.15 10.1L15.6 12.55"
        stroke={active ? '#D94126' : 'currentColor'}
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
};
