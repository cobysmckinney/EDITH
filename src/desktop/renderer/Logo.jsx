import React, { useId } from 'react';

// Wingman's mark: an attitude indicator banked into a climb, its aircraft
// symbol (the "waterline") a W in the brand gradient. The tile is the ink
// colour and the sky is cut out in the page colour, so it is black on a
// light page and white on a dark one. src/desktop/icons/wingman.svg is the
// same drawing for the app icon. At 24 px and below (small) the dial ring
// is left out and the W drawn heavier, so it still reads.
export function LogoMark({ size = 24, small = size <= 24, className = '' }) {
  const id = useId().replace(/:/g, '');
  const gradient = `wingman-waterline-${id}`, clip = `wingman-clip-${id}`;
  return <svg className={`logo-mark ${className}`.trim()} width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" focusable="false">
    <defs>
      <linearGradient id={gradient} gradientUnits="userSpaceOnUse" x1={small ? 8 : 10} y1="0" x2={small ? 56 : 54} y2="0">
        <stop offset="0" stopColor="#ff9f7a" /><stop offset=".5" stopColor="#c58bff" /><stop offset="1" stopColor="#6fb4ff" />
      </linearGradient>
      <clipPath id={clip}>{small ? <rect width="64" height="64" rx="16" /> : <circle cx="32" cy="32" r="20" />}</clipPath>
    </defs>
    <rect width="64" height="64" rx="16" fill="currentColor" />
    {small ? <>
      <path d="M0 0H64V24L0 40Z" className="logo-cut" clipPath={`url(#${clip})`} />
      <path d="M8 35H20L26 45L32 35L38 45L44 35H56" fill="none" stroke={`url(#${gradient})`} strokeWidth="7.5" strokeLinecap="round" strokeLinejoin="round" />
    </> : <>
      <path d="M0 0H64V26L0 39Z" className="logo-cut" clipPath={`url(#${clip})`} />
      <circle cx="32" cy="32" r="20" fill="none" className="logo-ring" strokeWidth="3.4" />
      <path d="M11 34H22L27 41.5L32 34L37 41.5L42 34H53" fill="none" stroke={`url(#${gradient})`} strokeWidth="5.2" strokeLinecap="round" strokeLinejoin="round" />
    </>}
  </svg>;
}
