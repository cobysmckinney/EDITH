// The section pages reached from the foot of the sidebar, and where each one
// sits there. Bots have their own group at the top of the sidebar.

// pinned: keeps its own icon at the foot; the others are in the More menu.
// pack: shown only when the overview says this platform has that feature pack.
export const NAV_PAGES = [
  { id: 'history', label: 'History', icon: 'save', pinned: true },
  { id: 'schedule', label: 'Schedule', icon: 'clock' },
  { id: 'skills', label: 'Skills', icon: 'layers' },
  { id: 'scripts', label: 'Scripts', icon: 'code', pack: 'windowsAdmin' },
  { id: 'changes', label: 'Changes', icon: 'shield', pack: 'windowsAdmin' },
  { id: 'memory', label: 'Memory', icon: 'memory' },
  { id: 'usage', label: 'Usage', icon: 'chart' },
  { id: 'help', label: 'Help', icon: 'help' },
];

// What a tour step's `reveal` names to have the More menu held open.
export const MORE_MENU = 'more';

// The section pages this platform offers (featurePacks from the overview).
export const navPagesFor = featurePacks => NAV_PAGES.filter(item => !item.pack || featurePacks?.[item.pack] === true);

// The pages with their own icon, and the pages in the More menu.
export function navLayout(featurePacks) {
  const pages = navPagesFor(featurePacks);
  return { pinned: pages.filter(item => item.pinned), more: pages.filter(item => !item.pinned) };
}

// The menu item an arrow key moves to: wraps around, and Home/End jump.
export function menuIndexAfterKey(key, index, count) {
  if (count <= 0) return -1;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  if (key === 'ArrowDown') return (index + 1) % count;
  if (key === 'ArrowUp') return index <= 0 ? count - 1 : index - 1;
  return index;
}
