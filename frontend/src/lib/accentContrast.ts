import { contrastRatio } from './explorerPalette';

const AA = 4.5;

/**
 * The text colour to put on a saved accent, when the theme's own one would not
 * read on it.
 *
 * Each theme pairs its accent with an `--accent-contrast` for text on it (the
 * dark theme: a light blue with near-black text). A saved accent replaces the
 * theme's, but its text colour stayed the theme's — near-black on the default
 * #3768f5 is 4.1:1. Returns null when the theme's colour already passes 4.5:1
 * (nothing changes), else whichever of it, white and black reads best.
 * Colours it cannot parse change nothing.
 */
export function readableOnAccent(accent: string, themeContrast: string): string | null {
  const own = contrastRatio(themeContrast, accent);
  if (own === null || own >= AA) return null;
  let best = { color: themeContrast, ratio: own };
  for (const color of ['#ffffff', '#000000']) {
    const ratio = contrastRatio(color, accent) ?? 0;
    if (ratio > best.ratio) best = { color, ratio };
  }
  return best.color === themeContrast ? null : best.color;
}
