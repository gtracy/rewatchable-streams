const HEX_COLOR_REGEX = /^#[0-9a-fA-F]{3,8}$/;
const IMDB_ID_REGEX = /^tt\d+$/;
const TMDB_POSTER_BASE_URL = 'https://image.tmdb.org/t/p/w342';

/**
 * Validates that a URL uses http: or https: protocol.
 * Returns the normalized URL string, or null if invalid or unsafe.
 */
export const sanitizeHttpUrl = (url) => {
  if (typeof url !== 'string') {
    return null;
  }

  const trimmed = url.trim();
  if (!trimmed) {
    return null;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
};

/**
 * Validates a hex color string against /^#[0-9a-fA-F]{3,8}$/.
 * Returns the color if valid, otherwise returns the fallback color.
 */
export const sanitizeHexColor = (color, fallback = '#444') => {
  if (typeof color === 'string' && HEX_COLOR_REGEX.test(color)) {
    return color;
  }
  return fallback;
};

/**
 * Validates an IMDb title ID against /^tt\d+$/.
 * Returns the ID if valid, or null otherwise.
 */
export const sanitizeImdbId = (imdbId) => {
  if (typeof imdbId === 'string' && IMDB_ID_REGEX.test(imdbId)) {
    return imdbId;
  }
  return null;
};

/**
 * Resolves a reliable, safe poster URL for a movie.
 * Prefers TMDB poster paths (`movie.img`, which do not expire) over `movie.imageSet`
 * (which uses expiring signed CloudFront URLs from movieofthenight.com).
 * Returns a safe http/https URL string, or null if none is available.
 */
export const resolvePosterUrl = (movie) => {
  if (!movie || typeof movie !== 'object') {
    return null;
  }

  if (typeof movie.img === 'string') {
    const img = movie.img.trim();
    if (img.startsWith('/') && !img.startsWith('//')) {
      const tmdbUrl = sanitizeHttpUrl(`${TMDB_POSTER_BASE_URL}${img}`);
      if (tmdbUrl) {
        return tmdbUrl;
      }
    } else if (img) {
      const safeImg = sanitizeHttpUrl(img);
      if (safeImg) {
        return safeImg;
      }
    }
  }

  if (typeof movie.imageSet === 'string') {
    return sanitizeHttpUrl(movie.imageSet);
  }

  if (movie.imageSet && typeof movie.imageSet === 'object') {
    const vertical = movie.imageSet.verticalPoster;
    if (vertical && typeof vertical === 'object') {
      return sanitizeHttpUrl(vertical.w360 || vertical.w240 || vertical.w480 || vertical.w720 || '');
    }
  }

  return null;
};
