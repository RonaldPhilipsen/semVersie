import { isPrereleaseTag, pickLatestReleaseTag } from '../src/utils.js';

describe('isPrereleaseTag', () => {
  test('detects prerelease versions', () => {
    expect(isPrereleaseTag('v1.2.0-rc0')).toBe(true);
    expect(isPrereleaseTag('1.2.0-rc.1')).toBe(true);
    expect(isPrereleaseTag('v1.2.0')).toBe(false);
    expect(isPrereleaseTag('v1.2.0+build.5')).toBe(false);
    expect(isPrereleaseTag('not-a-version')).toBe(false);
  });
});

describe('pickLatestReleaseTag', () => {
  test('pickLatestReleaseTag picks the highest version in any order', () => {
    expect(pickLatestReleaseTag(['v1.2.0', 'v1.10.0', 'v1.9.3'])).toBe(
      'v1.10.0',
    );
  });
  test('pickLatestReleaseTag skips prerelease tags', () => {
    expect(pickLatestReleaseTag(['v2.0.0-rc1', 'v1.4.0'])).toBe('v1.4.0');
  });
  test('pickLatestReleaseTag ignores names that are not versions', () => {
    expect(pickLatestReleaseTag(['latest', 'v1.0.0', 'nightly'])).toBe(
      'v1.0.0',
    );
  });
  test('pickLatestReleaseTag returns undefined for an empty list', () => {
    expect(pickLatestReleaseTag([])).toBeUndefined();
    expect(pickLatestReleaseTag(['v1.0.0-rc0'])).toBeUndefined();
  });
});
