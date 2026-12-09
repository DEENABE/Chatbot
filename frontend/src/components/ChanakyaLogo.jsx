import React from 'react';

/**
 * Chanakya AI luminous cosmic lotus/sparkle emblem matching the dark & light UI brand identity.
 */
export default function ChanakyaLogo({ size = 32, className = '', glow = true }) {
  const uid = React.useId().replace(/:/g, '');
  const gradBg = `ch-logo-bg-${uid}`;
  const gradGlow = `ch-logo-glow-${uid}`;

  return (
    <span
      className={`relative inline-flex shrink-0 items-center justify-center ${className}`}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      {glow && (
        <span
          className="pointer-events-none absolute -inset-1 rounded-2xl opacity-55 blur-md"
          style={{
            background:
              'linear-gradient(135deg, rgba(79, 70, 229, 0.85) 0%, rgba(124, 58, 237, 0.85) 60%, rgba(56, 189, 248, 0.7) 100%)',
          }}
        />
      )}
      <svg
        width={size}
        height={size}
        viewBox="0 0 40 40"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        className="relative z-10 block"
      >
        <defs>
          <linearGradient id={gradBg} x1="2" y1="2" x2="38" y2="38" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#4f46e5" />
            <stop offset="52%" stopColor="#6366f1" />
            <stop offset="100%" stopColor="#8b5cf6" />
          </linearGradient>
          <linearGradient id={gradGlow} x1="10" y1="8" x2="30" y2="32" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#ffffff" />
            <stop offset="100%" stopColor="#dbeafe" />
          </linearGradient>
        </defs>
        <rect
          x="1"
          y="1"
          width="38"
          height="38"
          rx="11"
          fill={`url(#${gradBg})`}
          stroke="rgba(255,255,255,0.28)"
          strokeWidth="1.2"
        />
        {/* Luminous Stylized Lotus & AI Sparkle */}
        <path
          d="M20 9.5C21.8 13.8 23.2 17.2 20 25.2C16.8 17.2 18.2 13.8 20 9.5Z"
          fill={`url(#${gradGlow})`}
        />
        <path
          d="M19.2 25.2C15.5 23.2 12.2 19.6 11.4 14.5C15.1 16.4 17.6 19.5 19.2 25.2Z"
          fill={`url(#${gradGlow})`}
          fillOpacity="0.88"
        />
        <path
          d="M20.8 25.2C24.5 23.2 27.8 19.6 28.6 14.5C24.9 16.4 22.4 19.5 20.8 25.2Z"
          fill={`url(#${gradGlow})`}
          fillOpacity="0.88"
        />
        <path
          d="M18.6 26.8C14.2 26.5 10.6 24.4 8.6 20.6C12.5 20.8 15.8 22.8 18.6 26.8Z"
          fill={`url(#${gradGlow})`}
          fillOpacity="0.65"
        />
        <path
          d="M21.4 26.8C25.8 26.5 29.4 24.4 31.4 20.6C27.5 20.8 24.2 22.8 21.4 26.8Z"
          fill={`url(#${gradGlow})`}
          fillOpacity="0.65"
        />
        <ellipse cx="20" cy="29.4" rx="7.2" ry="1.6" fill="#93c5fd" fillOpacity="0.55" />
      </svg>
    </span>
  );
}
