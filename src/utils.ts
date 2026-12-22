import { SemanticVersion } from './semver.js';

/**
 * True when the tag parses as a version with a prerelease part, such as
 * v1.2.0-rc0. A prerelease tag is never the last release: bumping from it
 * would skip the version that the prerelease was a candidate for.
 */
export function isPrereleaseTag(name: string): boolean {
  return SemanticVersion.parse(name)?.prerelease !== undefined;
}

/** Highest tag that parses as a version and is not a prerelease. */
export function pickLatestReleaseTag(names: string[]): string | undefined {
  let best: { name: string; version: SemanticVersion } | undefined;
  for (const name of names) {
    const version = SemanticVersion.parse(name);
    if (!version || version.prerelease !== undefined) continue;
    if (!best || SemanticVersion.compare(version, best.version) > 0) {
      best = { name, version };
    }
  }
  return best?.name;
}

/**
 * Filter RC tags based on baseline version comparison.
 * This is a shared utility function used by both local git and GitHub API functions.
 */
export function filterRCTagsByBaseline(
  tags: Array<{ name: string }>,
  baseline: SemanticVersion,
): Array<{ name: string }> {
  const results: Array<{ name: string }> = [];
  const seen = new Set<string>();

  for (const tag of tags) {
    const name = tag.name;
    if (!name) continue;
    if (seen.has(name)) continue;

    const parsed = SemanticVersion.parse(name);
    if (!parsed) continue;
    if (!parsed.prerelease) continue;
    if (!parsed.prerelease.toLowerCase().includes('rc')) continue;

    const cmp = SemanticVersion.compare(parsed, baseline);
    if (cmp <= 0) {
      if (
        parsed.major === baseline.major &&
        parsed.minor === baseline.minor &&
        parsed.patch === baseline.patch
      ) {
        // allow RC targeting same base version even if cmp < 0
      } else {
        continue; // skip older
      }
    }

    seen.add(name);
    results.push({ name });
  }

  return results;
}
