import { describe, it, expect } from 'vitest';
import { sanitizeHttpUrl, sanitizeHexColor, sanitizeImdbId, resolvePosterUrl } from './sanitize';

describe('sanitize utilities', () => {
  describe('sanitizeHttpUrl', () => {
    it('allows valid http and https URLs', () => {
      expect(sanitizeHttpUrl('https://example.com/path?q=1')).toBe('https://example.com/path?q=1');
      expect(sanitizeHttpUrl('http://example.com/audio.mp3')).toBe('http://example.com/audio.mp3');
      expect(sanitizeHttpUrl('  https://netflix.com/watch/123  ')).toBe('https://netflix.com/watch/123');
    });

    it('rejects javascript:, data:, vbscript:, file:, and malformed URLs', () => {
      expect(sanitizeHttpUrl('javascript:alert(1)')).toBeNull();
      expect(sanitizeHttpUrl('JAVASCRIPT:alert(document.cookie)')).toBeNull();
      expect(sanitizeHttpUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
      expect(sanitizeHttpUrl('data:image/svg+xml,<svg onload=alert(1)>')).toBeNull();
      expect(sanitizeHttpUrl('vbscript:msgbox(1)')).toBeNull();
      expect(sanitizeHttpUrl('file:///etc/passwd')).toBeNull();
      expect(sanitizeHttpUrl('/relative/path')).toBeNull();
      expect(sanitizeHttpUrl('not a url')).toBeNull();
      expect(sanitizeHttpUrl('')).toBeNull();
      expect(sanitizeHttpUrl(null)).toBeNull();
      expect(sanitizeHttpUrl(undefined)).toBeNull();
      expect(sanitizeHttpUrl(12345)).toBeNull();
    });
  });

  describe('sanitizeHexColor', () => {
    it('allows valid 3 to 8 digit hex colors', () => {
      expect(sanitizeHexColor('#fff')).toBe('#fff');
      expect(sanitizeHexColor('#e50914')).toBe('#e50914');
      expect(sanitizeHexColor('#AABBCCDD')).toBe('#AABBCCDD');
    });

    it('falls back to #444 for CSS injection payloads and invalid values', () => {
      expect(sanitizeHexColor('red; background: url(https://evil.com/x)')).toBe('#444');
      expect(sanitizeHexColor('#fff; expression(alert(1))')).toBe('#444');
      expect(sanitizeHexColor('#12')).toBe('#444');
      expect(sanitizeHexColor('#123456789')).toBe('#444');
      expect(sanitizeHexColor('#gggggg')).toBe('#444');
      expect(sanitizeHexColor('rgb(255, 0, 0)')).toBe('#444');
      expect(sanitizeHexColor(null)).toBe('#444');
      expect(sanitizeHexColor(undefined, '#000')).toBe('#000');
    });
  });

  describe('sanitizeImdbId', () => {
    it('allows valid IMDb title IDs', () => {
      expect(sanitizeImdbId('tt0113277')).toBe('tt0113277');
      expect(sanitizeImdbId('tt12345678')).toBe('tt12345678');
    });

    it('rejects path traversal, query injection, and non-matching IDs', () => {
      expect(sanitizeImdbId('tt0113277/../../evil')).toBeNull();
      expect(sanitizeImdbId('../name/nm0000199')).toBeNull();
      expect(sanitizeImdbId('tt0113277?foo=bar')).toBeNull();
      expect(sanitizeImdbId('nm0000199')).toBeNull();
      expect(sanitizeImdbId('tt')).toBeNull();
      expect(sanitizeImdbId('')).toBeNull();
      expect(sanitizeImdbId(null)).toBeNull();
    });
  });

  describe('resolvePosterUrl', () => {
    it('prefers TMDB poster path in movie.img over movie.imageSet', () => {
      expect(
        resolvePosterUrl({
          img: '/6YmeO4pB7XTh8P8F960O1uA14JO.jpg',
          imageSet: 'https://cdn.movieofthenight.com/expired.jpg',
        })
      ).toBe('https://image.tmdb.org/t/p/w342/6YmeO4pB7XTh8P8F960O1uA14JO.jpg');
    });

    it('accepts full http/https URLs in movie.img', () => {
      expect(
        resolvePosterUrl({
          img: 'https://image.tmdb.org/t/p/w342/custom.jpg',
          imageSet: 'https://cdn.movieofthenight.com/fallback.jpg',
        })
      ).toBe('https://image.tmdb.org/t/p/w342/custom.jpg');
    });

    it('falls back to movie.imageSet string when movie.img is missing or unsafe', () => {
      expect(
        resolvePosterUrl({
          imageSet: 'https://img.example.com/heat.jpg',
        })
      ).toBe('https://img.example.com/heat.jpg');

      expect(
        resolvePosterUrl({
          img: 'javascript:alert(1)',
          imageSet: 'https://img.example.com/heat.jpg',
        })
      ).toBe('https://img.example.com/heat.jpg');

      expect(
        resolvePosterUrl({
          img: '//evil.com/poster.jpg',
          imageSet: 'https://img.example.com/heat.jpg',
        })
      ).toBe('https://img.example.com/heat.jpg');
    });

    it('falls back to movie.imageSet.verticalPoster object when movie.img is missing', () => {
      expect(
        resolvePosterUrl({
          imageSet: {
            verticalPoster: {
              w240: 'https://img.example.com/w240.jpg',
              w360: 'https://img.example.com/w360.jpg',
            },
          },
        })
      ).toBe('https://img.example.com/w360.jpg');
    });

    it('returns null when movie is missing or has no valid poster URLs', () => {
      expect(resolvePosterUrl(null)).toBeNull();
      expect(resolvePosterUrl(undefined)).toBeNull();
      expect(resolvePosterUrl({})).toBeNull();
      expect(resolvePosterUrl({ img: 'javascript:alert(1)', imageSet: 'data:image/png;base64,abc' })).toBeNull();
      expect(resolvePosterUrl({ img: '//evil.com/poster.jpg' })).toBeNull();
    });
  });
});
