// Colors as Office files hold them (RRGGBB), for the presentation writer and
// the previews.

// The default Office theme's colors, by their name in a color scheme: what a
// preview uses when a file has no theme, or its theme leaves one out.
export const OFFICE_THEME_COLORS = Object.freeze({
  dk1: "000000", lt1: "FFFFFF", dk2: "44546A", lt2: "E7E6E6", accent1: "4472C4", accent2: "ED7D31", accent3: "A5A5A5",
  accent4: "FFC000", accent5: "5B9BD5", accent6: "70AD47", hlink: "0563C1", folHlink: "954F72",
});

// Relative luminance of an RRGGBB color: 0 is black, 1 is white.
export function luminance(hex) {
  const channel = (at) => { const value = parseInt(hex.slice(at, at + 2), 16) / 255; return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4);
}
