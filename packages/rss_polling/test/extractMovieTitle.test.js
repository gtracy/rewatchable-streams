import { describe, it, expect, vi } from 'vitest';
import { extractMovieTitle, isNonMovieEpisode } from '../title.js';

// Cases folded in from the old ad-hoc packages/rss_polling/test.js scratch
// file (deleted as part of the Vitest harness setup, issue #61).
describe('extractMovieTitle', () => {
  it.each([
    ['‘Rudy’ With Bill Simmons and Kyle Brandt', 'Rudy'],
    ["'Rudy' With Bill Simmons and Kyle Brandt", 'Rudy'],
    ["'Greg' Tracy", 'Greg'],
    ["'Greg' Fred Tracy", 'Greg'],
  ])('extracts the quoted title from %s', (input, expected) => {
    expect(extractMovieTitle(input)).toBe(expected);
  });

  it('applies the known title fixes', () => {
    expect(extractMovieTitle('‘A Few Good (Re)Men’ With Bill Simmons')).toBe('A Few Good Men');
    expect(extractMovieTitle('‘Kicking and Screaming (1995)’ With Bill Simmons')).toBe('Kicking and Screaming');
    expect(extractMovieTitle('‘The Re-Heat’ With Bill Simmons')).toBe('Heat');
    expect(extractMovieTitle('‘The Re-Departed’ With Bill Simmons')).toBe('The Departed');
    expect(extractMovieTitle('‘Wayne’ With Bill Simmons')).toBe("Wayne's World");
  });

  it('handles titles without quotes', () => {
    expect(extractMovieTitle('Creed With Bill Simmons, Wesley Morris, Sean Fennessey, and K. Austin Collins')).toBe('Creed');
    expect(extractMovieTitle('The Omen’ With Bill Simmons and Chris Ryan')).toBe('The Omen');
    expect(extractMovieTitle('Miami Vice: Calderone’s Return (Part 1 + 2)')).toBe('Miami Vice');
  });

  it('returns null and logs debug for known non-movie episodes', () => {
    const log = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };

    expect(extractMovieTitle('A 2026 Rewatchables Mailbag', log)).toBeNull();
    expect(log.debug).toHaveBeenCalledWith(
      { title: 'A 2026 Rewatchables Mailbag' },
      'Skipping non-movie episode'
    );
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });

  it('still extracts a quoted movie title even if it contains a non-movie keyword', () => {
    expect(extractMovieTitle('‘The Mailbag’ With Bill Simmons')).toBe('The Mailbag');
  });

  it('returns null and logs warn when no title can be found', () => {
    const log = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };

    expect(extractMovieTitle('No quoted title here at all', log)).toBeNull();
    expect(log.warn).toHaveBeenCalledWith(
      { title: 'No quoted title here at all' },
      'Missing movie title'
    );
    expect(log.error).not.toHaveBeenCalled();
  });

  it('handles non-string inputs safely', () => {
    expect(extractMovieTitle(undefined)).toBeNull();
    expect(extractMovieTitle(null)).toBeNull();
  });
});

describe('isNonMovieEpisode', () => {
  it('matches known non-movie episode patterns case-insensitively', () => {
    expect(isNonMovieEpisode('A 2026 Rewatchables Mailbag')).toBe(true);
    expect(isNonMovieEpisode('A 2025 Rewatchables mailbag')).toBe(true);
    expect(isNonMovieEpisode('MAILBAG: Listener Questions')).toBe(true);
  });

  it('does not match regular movie episodes or non-strings', () => {
    expect(isNonMovieEpisode('‘Heat’ With Bill Simmons and Chris Ryan')).toBe(false);
    expect(isNonMovieEpisode('No quoted title here at all')).toBe(false);
    expect(isNonMovieEpisode(undefined)).toBe(false);
    expect(isNonMovieEpisode(null)).toBe(false);
  });
});
