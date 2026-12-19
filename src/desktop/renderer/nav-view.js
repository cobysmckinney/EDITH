// Pages open over the active bot. History stays on the sidebar. The other
// tools are grouped together and respect the available feature packs.

// pack: listed only when the overview says this platform has that feature pack.
export const PLACES = [
  { id: 'skills', label: 'Skills', icon: 'layers' },
  { id: 'memory', label: 'Memory', icon: 'memory' },
  { id: 'history', label: 'History', icon: 'history' },
  { id: 'scripts', label: 'Scripts', icon: 'code', pack: 'windowsAdmin' },
  { id: 'changes', label: 'Changes', icon: 'shield', pack: 'windowsAdmin' },
];

// At the foot of the sidebar.
export const FOOT_PLACES = [
  { id: 'help', label: 'Help', icon: 'help' },
  { id: 'settings', label: 'Settings', icon: 'settings' },
];

// Places reached from the Bots band of the sidebar, not from a row of their
// own: the Bots page, which lists the scheduled tasks with the bots (#757).
export const BOT_PLACES = [
  { id: 'bots', label: 'Manage bots' },
];

// The Schedule page became the Bots page's Upcoming view: a request for it
// (the Upcoming link, an older caller, a notification) opens that view.
export const SCHEDULE_PLACE = 'schedule';

// The links under the Bots band: the Bots page, and its Upcoming view (what
// /schedule opens). request: what the link asks navigate() for; view: the
// Bots page's view it shows, so the link is marked while that view shows.
export const BOT_LINKS = [{ id: 'bots', label: 'Manage bots', request: 'bots', view: 'all' }, { id: 'upcoming', label: 'Upcoming', icon: 'clock', request: SCHEDULE_PLACE, view: 'upcoming' }];

// Every place the window can show in its main area.
const ALL_PLACES = [...PLACES, ...FOOT_PLACES, ...BOT_PLACES];
export const PLACE_IDS = Object.freeze(ALL_PLACES.map(place => place.id));
export const placeTitle = id => ALL_PLACES.find(place => place.id === id)?.label;
export const isPlace = id => PLACE_IDS.includes(id);

// Usage is a report, not a place: it is a tab of Settings. A request for the
// old page opens that tab.
export const USAGE_SETTINGS_TAB = 'usage';

// Whether this platform offers a place. featurePacks: the overview's; until
// it arrives every place is offered (the page itself checks again).
export function placeOffered(id, featurePacks) {
  const pack = PLACES.find(place => place.id === id)?.pack;
  return !pack || !featurePacks || featurePacks[pack] === true;
}

// The rows of the sidebar's places (featurePacks from the overview: rows
// that need a pack wait for it).
export function navLayout(featurePacks) {
  return { places: PLACES.filter(item => !item.pack || featurePacks?.[item.pack] === true), foot: FOOT_PLACES };
}
