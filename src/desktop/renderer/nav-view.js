// Global destinations. Bot tools are opened with an explicit owner.
export const PLACES = [{ id: 'review', label: 'Needs review', icon: 'bell' }, { id: 'usage', label: 'Usage', icon: 'chart' }];
export const FOOT_PLACES = [
  { id: 'help', label: 'Help', icon: 'help' },
  { id: 'settings', label: 'Settings', icon: 'settings' },
];

export const BOT_PLACES = [
  { id: 'bots', label: 'Bot settings' },
  { id: 'skills', label: 'Skills' },
  { id: 'memory', label: 'Memory' },
];
const ALL_PLACES = [...PLACES, ...FOOT_PLACES, ...BOT_PLACES, { id: 'action-history', label: 'Action history' }];
export const PLACE_IDS = Object.freeze(ALL_PLACES.map(place => place.id));
export const placeTitle = id => ALL_PLACES.find(place => place.id === id)?.label;
export const isPlace = id => PLACE_IDS.includes(id);
