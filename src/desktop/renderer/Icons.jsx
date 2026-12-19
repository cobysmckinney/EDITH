import React from 'react';

const paths = {
  sliders: <><path d="M3 7h3m5 0h10M3 17h10m5 0h3"/><circle cx="8.5" cy="7" r="2.5"/><circle cx="15.5" cy="17" r="2.5"/></>,
  dice: <><rect x="3" y="3" width="18" height="18" rx="4"/><path d="M8 8h.01M16 8h.01M8 16h.01M16 16h.01M12 12h.01" strokeWidth="3"/></>,
  plus: <path d="M12 5v14M5 12h14" />,
  search: <><circle cx="10.8" cy="10.8" r="6.5" /><path d="m16 16 4 4" /></>,
  settings: <><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.8 1.8 0 0 0 .3 2l-1.7 1.7a1.8 1.8 0 0 0-2-.3l-.8.3-.5 2.3h-2.4l-.5-2.3-.8-.3a1.8 1.8 0 0 0-2 .3L7.3 17a1.8 1.8 0 0 0 .3-2l-.3-.8L5 13.7v-2.4l2.3-.5.3-.8a1.8 1.8 0 0 0-.3-2L9 6.3a1.8 1.8 0 0 0 2 .3l.8-.3.5-2.3h2.4l.5 2.3.8.3a1.8 1.8 0 0 0 2-.3L19.7 8a1.8 1.8 0 0 0-.3 2l.3.8 2.3.5v2.4l-2.3.5-.3.8Z" transform="translate(-1.5 -.75) scale(.94)" /></>,
  arrow: <path d="M5 12h14m-6-6 6 6-6 6" />,
  chevron: <path d="m7 10 5 5 5-5" />,
  back: <path d="m15 18-6-6 6-6M9 12h11" />,
  trash: <><path d="M4 7h16M9 7V5h6v2M7 7l1 13h8l1-13M10 11v5m4-5v5" /></>,
  expand: <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />,
  monitor: <><rect x="2.5" y="4" width="19" height="13" rx="2" /><path d="M12 17v3m-4 0h8" /></>,
  panel: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16" /></>,
  stop: <rect x="7" y="7" width="10" height="10" rx="2" />,
  mic: <><rect x="9" y="3.5" width="6" height="11" rx="3" /><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v2.5" /></>,
  chat: <path d="M5 5h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-8l-5 4v-4H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Z" />,
  memory: <><path d="M6 4h12v16l-6-4-6 4V4Z" /></>,
  bot: <><rect x="5" y="8" width="14" height="11" rx="2" /><path d="M12 4v4M9.5 13h.01M14.5 13h.01M9.5 16.5h5M3 12v3M21 12v3" /></>,
  clock: <><circle cx="12" cy="12" r="8" /><path d="M12 8v4l3 2" /></>,
  layers: <><path d="m12 4 8 4-8 4-8-4 8-4Z" /><path d="m4 12 8 4 8-4M4 16l8 4 8-4" /></>,
  pulse: <path d="M3 12h4l2-5 4 10 2-5h6" />,
  chart: <path d="M4 20h16M7 16v-5M12 16V6M17 16v-8" />,
  check: <path d="m5 12.5 4.5 4.5L19 7.5" />,
  link: <><path d="M10 14a4 4 0 0 0 5.7 0l3-3A4 4 0 0 0 13 5.3l-1 1" /><path d="M14 10a4 4 0 0 0-5.7 0l-3 3A4 4 0 0 0 11 18.7l1-1" /></>,
  folder: <path d="M4 7a1 1 0 0 1 1-1h4l2 2h8a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7Z" />,
  play: <path d="M8 6v12l10-6-10-6Z" />,
  code: <path d="m9 7-5 5 5 5M15 7l5 5-5 5" />,
  pause: <path d="M9 6v12M15 6v12" />,
  pencil: <path d="m5 19 1-4L16 5l3 3L9 18l-4 1Z" />,
  agents: <><circle cx="9" cy="8" r="3" /><path d="M3.5 19a5.5 5.5 0 0 1 11 0" /><circle cx="17" cy="9" r="2.5" /><path d="M16 14a4.5 4.5 0 0 1 5 4.5" /></>,
  shield: <path d="M12 4 5 7v5c0 4 3 7 7 8 4-1 7-4 7-8V7l-7-3Z" />,
  lock: <><rect x="6" y="11" width="12" height="9" rx="2" /><path d="M9 11V8a3 3 0 0 1 6 0v3" /></>,
  reload: <><path d="M19.5 12a7.5 7.5 0 1 1-2.4-5.5" /><path d="M19.5 4.5v4.6h-4.6" /></>,
  bell: <><path d="M6 16v-5a6 6 0 0 1 12 0v5l1.5 2h-15L6 16Z" /><path d="M10 20a2 2 0 0 0 4 0" /></>,
  undo: <><path d="M9 4.5 4.5 9 9 13.5" /><path d="M4.5 9H14a5 5 0 0 1 0 10h-3" /></>,
  globe: <><circle cx="12" cy="12" r="8" /><path d="M4 12h16M12 4c2.5 2.5 2.5 13.5 0 16M12 4c-2.5 2.5-2.5 13.5 0 16" /></>,
  clip: <path d="m20 11.5-7.8 7.8a5 5 0 0 1-7.1-7.1l8.2-8.2a3.3 3.3 0 0 1 4.7 4.7l-8.2 8.2a1.7 1.7 0 0 1-2.4-2.4l7.4-7.4" />,
  more: <><circle cx="5.5" cy="12" r=".9" /><circle cx="12" cy="12" r=".9" /><circle cx="18.5" cy="12" r=".9" /></>,
  save: <><path d="M5 4h12l3 3v13H4V4h1Z" /><path d="M8 4v6h8V4M8 20v-7h8v7" /></>,
  doc: <><path d="M7 3h7l4 4v14H7V3Z" /><path d="M14 3v4h4M10 12h5M10 16h5" /></>,
  slides: <><rect x="3" y="5" width="18" height="12" rx="1.5" /><path d="M12 17v3M8.5 20h7M7.5 13l3-3 2.5 2 3.5-4" /></>,
  table: <><rect x="4" y="4" width="16" height="16" rx="1.5" /><path d="M4 9.5h16M4 14.5h16M10 4v16" /></>,
  download: <path d="M12 4v11m-4.5-4.5L12 15l4.5-4.5M5 19h14" />,
  external: <><path d="M14 4h6v6M20 4l-9 9" /><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" /></>,
  copy: <><rect x="8.5" y="8" width="10.5" height="12" rx="2" /><path d="M5 15.5V6a2 2 0 0 1 2-2h8" /></>,
  help: <><circle cx="12" cy="12" r="8" /><path d="M9.6 9.6a2.5 2.5 0 1 1 3.4 2.3c-.6.3-1 .8-1 1.5v.4M12 16.6h.01" /></>,
  star: <path d="m12 4.5 2.3 4.8 5.2.7-3.8 3.7.9 5.3-4.6-2.5L7.4 19l.9-5.3L4.5 10l5.2-.7L12 4.5Z" />,
  bookmarks: <><path d="M9 7.5h9V20l-4.5-3L9 20V7.5Z" /><path d="M6 16V4h9" /></>,
  pin: <><path d="M9 4h6l-1 6 3 3H7l3-3-1-6Z" /><path d="M12 13v7" /></>,
  library: <path d="M5 4v16M10 4v16M14.5 4.5l4.5 15" />,
  history: <><path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1" /><path d="M3.5 4.5v4h4" /><path d="M12 7.5V12l3 2" /></>,
};

export function Icon({ name, size = 18 }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>;
}

// Always give an icon-only control a name. Its tooltip can add a shortcut
// or explain the action without making the screen reader repeat it.
export function IconButton({ id, label, title = label, icon, size = 16, className, children, ...props }) {
  return <button id={id} type="button" className={className ? `icon-button ${className}` : 'icon-button'} {...props} aria-label={label} title={title}>
    {icon ? <Icon name={icon} size={size} /> : children}
  </button>;
}

export function CloseButton({ label = 'Close', ...props }) {
  return <IconButton label={label} {...props}>×</IconButton>;
}
