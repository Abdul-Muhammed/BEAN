// Glyph-only SVGs for the map cafe markers. The project renders SVGs via
// react-native-svg's SvgXml (xml-string) rather than a file transformer, so the
// markup is inlined here (same pattern as constants/savedScreenIcons.ts).
//
// Unlike the badges in savedScreenIcons.ts, these carry NO background rect — the
// marker pill supplies its own background/border. Each glyph keeps the fill it
// needs to read against its kind's pill colour.

import { CRACKED_BEAN_SVG } from './beans';

// Default pins use the same cracked bean as ratings everywhere else in the
// app (constants/beans.ts, already brand brown #612B05). SvgXml keeps its
// 11x12 aspect inside the square icon box.
// Heart glyph extracted from FAVORITES_SVG in constants/savedScreenIcons.ts,
// re-centred to a 14x14 viewBox around the glyph (#D1495B).
export const HEART_MARKER_SVG = `<svg width="14" height="14" viewBox="9 5 14 14" fill="none" xmlns="http://www.w3.org/2000/svg">
<path d="M16 9.12971C14.6667 6.00008 10 6.33341 10 10.3334C10 14.3335 16 17.6669 16 17.6669C16 17.6669 22 14.3335 22 10.3334C22 6.33341 17.3333 6.00008 16 9.12971Z" fill="#D1495B" stroke="#D1495B" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

// Bookmark glyph extracted from BOOKMARKS_SVG in constants/savedScreenIcons.ts,
// re-centred to a 14x14 viewBox around the glyph (fill #ADAFA4, stroke #0F1312).
export const SAVED_MARKER_SVG = `<svg width="14" height="14" viewBox="9 5 14 14" fill="none" xmlns="http://www.w3.org/2000/svg">
<path d="M12 8.79997V15.1234C12 16.0308 12 16.4844 12.1361 16.762C12.3883 17.2766 12.941 17.5723 13.5091 17.4968C13.8156 17.456 14.1931 17.2043 14.9481 16.701L14.9499 16.6998C15.2491 16.5003 15.3988 16.4005 15.5553 16.3452C15.8428 16.2436 16.1565 16.2436 16.444 16.3452C16.6009 16.4007 16.7511 16.5008 17.0515 16.7011C17.8065 17.2044 18.1844 17.4559 18.4909 17.4967C19.059 17.5722 19.6117 17.2766 19.8639 16.762C20 16.4844 20 16.0306 20 15.1234V8.79778C20 8.0525 20 7.67931 19.8548 7.39437C19.727 7.14349 19.5225 6.93966 19.2716 6.81183C18.9864 6.6665 18.6135 6.6665 17.8668 6.6665H14.1335C13.3867 6.6665 13.0131 6.6665 12.7279 6.81183C12.477 6.93966 12.2732 7.14349 12.1453 7.39437C12 7.67958 12 8.05323 12 8.79997Z" fill="#ADAFA4" stroke="#0F1312" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

export type MarkerKind = 'default' | 'favorite' | 'saved';

export interface MarkerPalette {
  bg: string;
  border: string;
  text: string;
  icon: string;
}

export const MARKER_PALETTE: Record<MarkerKind, MarkerPalette> = {
  default: { bg: '#FFCDAB', border: '#612B05', text: '#612B05', icon: CRACKED_BEAN_SVG },
  favorite: { bg: '#FFBFC8', border: '#D1495B', text: '#D1495B', icon: HEART_MARKER_SVG },
  saved: { bg: '#FFFEFB', border: '#0F1312', text: '#0F1312', icon: SAVED_MARKER_SVG },
};
