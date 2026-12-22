import * as core from '@actions/core';
import * as git from './git.js';
import type { Commit } from './git.js';
import type { Forge, MergeRequest } from './forge/forge.js';
import { createForge, resolveToken } from './forge/select.js';
import {
  applyImpactLabel,
  getMergeRequestCommits,
  loadFile,
  resolveMergeRequest,
} from './forge/shared.js';
import {
  filterRCTagsByBaseline,
  isPrereleaseTag,
  pickLatestReleaseTag,
} from './utils.js';
import { SemanticVersion, Impact } from './semver.js';
import {
  getConventionalImpact,
  ParsedCommitInfo,
} from './conventional_commits.js';
import { generateReleaseNotes } from './release_notes.js';
import { writeFile } from 'fs/promises';

export type ImpactResult = {
  prImpact?: ParsedCommitInfo;
  commitImpacts: ParsedCommitInfo[];
  maxCommitImpact?: Impact;
  finalImpact?: ParsedCommitInfo;
  warning?: string;
};

const RELEASE_NOTES_PLACEHOLDER = '<INSERT_RELEASE_NOTES_HERE>';

export async function getImpactFromMergeRequest(
  pr: MergeRequest,
  commits: Commit[],
): Promise<ImpactResult> {
  const pr_impact = getConventionalImpact(pr);
  core.info(`Determined impact from Pull request: ${pr_impact ?? 'none'}`);

  const commit_impacts: ParsedCommitInfo[] = [];
  // Parse each commit title
  for (const commit of commits) {
    const commit_impact = getConventionalImpact(commit);
    core.debug(`Commit ${commit.sha} title: ${commit.title}`);
    core.debug(`Determined impact from commit: ${commit_impact ?? 'none'}`);
    if (commit_impact !== undefined) {
      commit_impacts.push(commit_impact);
    }
  }

  const max_commit_impact =
    commit_impacts.length > 0
      ? (Math.max(...commit_impacts.map((c) => c.impact)) as Impact)
      : Impact.NOIMPACT;
  core.info(`Maximum impact from commits: ${String(max_commit_impact)}`);

  let final_impact: ParsedCommitInfo | undefined = undefined;
  let warning: string | undefined = undefined;
  if (pr_impact !== undefined && pr_impact.impact != max_commit_impact) {
    warning = `Impact from PR title (${Impact[pr_impact.impact]}) differs from maximum commit impact (${Impact[max_commit_impact]}). Using PR title impact (${Impact[pr_impact.impact]}) for version bump.`;
    core.warning(
      `Impact from PR title (${Impact[pr_impact.impact]}) differs from maximum commit impact (${Impact[max_commit_impact]}).`,
    );
    core.warning(
      `Using PR title impact (${Impact[pr_impact.impact]}) for version bump.`,
    );
    final_impact = pr_impact;
  } else if (pr_impact !== undefined) {
    core.info(
      `Using PR title impact (${Impact[pr_impact.impact]}) for version bump.`,
    );
    final_impact = pr_impact;
  } else if (max_commit_impact !== undefined) {
    core.info(
      `Using maximum commit impact (${Impact[max_commit_impact]}) for version bump.`,
    );
    const commit_impact = commit_impacts.find(
      (c) => c.impact === max_commit_impact,
    );
    final_impact = commit_impact || undefined;
  } else {
    core.error(
      `No conventional commit impacts found in PR title or commits; no version bump will be performed.`,
    );
    core.setFailed('No Impact determined.');
  }

  return {
    prImpact: pr_impact,
    commitImpacts: commit_impacts,
    maxCommitImpact: max_commit_impact,
    finalImpact: final_impact,
    warning,
  };
}

/**
 * Determine impact from commit subjects only (no PR title override).
 * Used for direct pushes where no PR is associated with the commit.
 */
export async function getImpactFromCommits(
  commits: Commit[],
): Promise<ImpactResult> {
  const commit_impacts: ParsedCommitInfo[] = [];
  for (const commit of commits) {
    const commit_impact = getConventionalImpact(commit);
    core.debug(`Commit ${commit.sha} title: ${commit.title}`);
    core.debug(`Determined impact from commit: ${commit_impact ?? 'none'}`);
    if (commit_impact !== undefined) {
      commit_impacts.push(commit_impact);
    }
  }

  const max_commit_impact =
    commit_impacts.length > 0
      ? (Math.max(...commit_impacts.map((c) => c.impact)) as Impact)
      : Impact.NOIMPACT;
  core.info(`Maximum impact from commits: ${String(max_commit_impact)}`);

  let final_impact: ParsedCommitInfo | undefined = undefined;
  if (max_commit_impact !== Impact.NOIMPACT) {
    core.info(
      `Using maximum commit impact (${Impact[max_commit_impact]}) for version bump.`,
    );
    const commit_impact = commit_impacts.find(
      (c) => c.impact === max_commit_impact,
    );
    final_impact = commit_impact || undefined;
  } else {
    core.info(
      'No conventional commit impacts found; no version bump will be performed.',
    );
  }

  return {
    prImpact: undefined,
    commitImpacts: commit_impacts,
    maxCommitImpact: max_commit_impact,
    finalImpact: final_impact,
  };
}

export async function write_job_summary(
  impactRes: ImpactResult,
  impact: Impact,
  last_release_version: SemanticVersion,
  new_version: SemanticVersion,
  release_notes: string,
) {
  try {
    const prImpactStr =
      impactRes.prImpact !== undefined
        ? Impact[impactRes.prImpact.impact]
        : 'none';
    const commitImpactsStr =
      impactRes.commitImpacts && impactRes.commitImpacts.length > 0
        ? impactRes.commitImpacts.map((i) => Impact[i.impact]).join(', ')
        : 'none';
    const finalImpactStr = impact !== undefined ? Impact[impact] : 'none';

    core.summary.addHeading('semVersie summary', 2).addTable([
      ['Item', 'Value'],
      ['Previous', last_release_version.toString()],
      ['New', `${new_version.toString()}`],
      ['PEP 440', new_version.as_pep_440()],
      ['PR impact', prImpactStr],
      ['Commit impacts', commitImpactsStr],
      ['Final impact', finalImpactStr],
    ]);

    if (impactRes.warning) {
      core.summary.addRaw(`\n⚠️ **Warning:** ${impactRes.warning}`);
    }

    core.summary
      .addHeading('Release Notes', 3)
      .addCodeBlock(release_notes, 'markdown');

    await core.summary.write();
    core.info('Wrote job summary via core.summary');
  } catch (err) {
    core.debug(`Failed to write job summary via core.summary: ${String(err)}`);
  }
}

function get_last_release_version(
  tagName: string | undefined,
): SemanticVersion {
  let last_release_version = new SemanticVersion(0, 0, 0);
  if (tagName !== undefined) {
    core.info('Previous release found.');
    const releaseName = tagName;
    const parsedVersion = SemanticVersion.parse(releaseName);
    if (parsedVersion !== undefined) {
      last_release_version = parsedVersion;
    } else {
      core.setFailed('Failed to parse version from previous release tag');
    }
  } else {
    core.info('No Previous release found, assuming this is v0.0.0.');
  }

  return last_release_version;
}

export async function run_local_git(release_notes_format_file: string) {
  core.info('Running semVersie using local git repository...');

  let release_notes_format = '%S'; // Default format

  const formatContent = await git.getFileContent(release_notes_format_file);
  if (formatContent !== undefined) {
    release_notes_format = formatContent;
    core.info(
      `Successfully loaded release notes format from ${release_notes_format_file}`,
    );
  } else {
    core.warning(
      `Could not load release notes format from ${release_notes_format_file}, using default format`,
    );
  }
  const tag = await git.getLatestTag();
  const last_release_version = get_last_release_version(tag?.name);
  const commits = await git.getCommits(tag ? tag.name : '', 'HEAD');
  core.info('Resolving pull request title...');
  const impacts = commits.map((commit) => getConventionalImpact(commit));
  const max_impact =
    impacts.length > 0
      ? (Math.max(
          ...impacts.map((i) => (i ? i.impact : Impact.NOIMPACT)),
        ) as Impact)
      : Impact.NOIMPACT;
  core.info(`Determined maximum impact from commits: ${String(max_impact)}`);
  const bumped_base = last_release_version.bump(max_impact);

  let prerelease = undefined;
  const is_prerelease = false; // TODO: Figure out how to to get prerelease info from non-github context
  if (is_prerelease) {
    const localResults = await git.getReleaseCandidates(bumped_base);

    if (localResults.length > 0) {
      const rcVersions = localResults
        .map((result) => SemanticVersion.parse(result.name))
        .filter((version): version is SemanticVersion => version !== undefined);
      core.info(`Found ${rcVersions.length} RC tags from local git`);

      const nextRc = SemanticVersion.nextRcIndex(
        bumped_base,
        rcVersions.map((v) => v.toString()),
      );
      prerelease = `rc${nextRc}`;
    }
  }

  const new_version = new SemanticVersion(
    bumped_base.major,
    bumped_base.minor,
    bumped_base.patch,
    prerelease,
    undefined, // TODO: build metadata from local git context
  );
  core.info(
    `Bumping version from ${last_release_version.toString()} to ${new_version.toString()}`,
  );

  const generated_release_notes = generateReleaseNotes(commits);
  const release_notes = release_notes_format.replace(
    RELEASE_NOTES_PLACEHOLDER,
    generated_release_notes,
  );
  const filePath = './release-notes.md';
  await writeFile(filePath, release_notes, 'utf8');
}

const MAX_TAGS_SHOWN = 5;

/** True when the tag holds a version number, such as 1.4 in v1.4. */
function looksLikeVersion(name: string): boolean {
  return /\d+\.\d+/.test(name);
}

/** Name the first few tags, and say how many more there are. */
function describeTags(names: string[]): string {
  const shown = names.slice(0, MAX_TAGS_SHOWN).join(', ');
  const rest = names.length - MAX_TAGS_SHOWN;
  const more = rest > 0 ? ` and ${rest} more` : '';
  return `No tag is a release version. Found: ${shown}${more}.`;
}

export async function run_forge(
  forge: Forge,
  release_notes_format_file: string,
): Promise<void> {
  // The tag list is the one forge call that fails the run. Call it first,
  // before any output is set, and do not catch its error.
  const tagNames = await forge.listTagNames();
  const tagName = pickLatestReleaseTag(tagNames);
  if (tagName === undefined) {
    // No tag is a release. A tag such as "nightly" is not a version, so the
    // repository has no release yet and the count starts from v0.0.0. A tag
    // such as "v1.4" or "release-2.1.0" looks like a version that this action
    // cannot read. Stop there. Do not start again from v0.0.0.
    const unreadable = tagNames.filter(
      (name) => !isPrereleaseTag(name) && looksLikeVersion(name),
    );
    if (unreadable.length > 0) {
      core.setFailed(
        `Failed to parse version from previous release tag. ${describeTags(unreadable)}`,
      );
      return;
    }
  }

  let release_notes_format = RELEASE_NOTES_PLACEHOLDER; // Default format
  const formatContent = await loadFile(forge, release_notes_format_file);
  if (formatContent !== undefined) {
    release_notes_format = formatContent;
    core.info(
      `Successfully loaded release notes format from ${release_notes_format_file}`,
    );
  } else {
    core.warning(
      `Could not load release notes format from ${release_notes_format_file}, using default format`,
    );
  }

  const last_release_version = get_last_release_version(tagName);
  core.info('Resolving pull request title...');
  const pr = await resolveMergeRequest(forge);
  let commits: Commit[];
  let impactRes: ImpactResult;
  if (!pr) {
    core.info(
      'No PR found; falling back to commits since last tag (direct push).',
    );
    if (!tagName) {
      core.info('No previous tag found; using all commits.');
      commits = await git.getCommits('HEAD~100', 'HEAD');
    } else {
      commits = await git.getCommits(tagName, 'HEAD');
    }
    impactRes = await getImpactFromCommits(commits);
  } else {
    core.info(`Found PR #${pr.number} title: ${pr.title}`);
    commits = await getMergeRequestCommits(forge, pr);
    impactRes = await getImpactFromMergeRequest(pr, commits);
  }
  if (
    !impactRes ||
    impactRes == undefined ||
    impactRes.finalImpact == undefined
  ) {
    core.info('No impact determined; skipping version bump.');
    return;
  }
  const impact = impactRes.finalImpact.impact;
  let is_prerelease = false;
  if (pr) {
    is_prerelease = pr.labels.some(
      (l) => l.toLowerCase() === 'release-candidate',
    );
    if (pr.merged) {
      core.info('PR is merged; skipping release-candidate handling.');
      is_prerelease = false;
    }
  }
  // Compute the bumped base version first so we can reason about prereleases
  const bumped_base_version = last_release_version.bump(impact);
  let prerelease = undefined;
  if (is_prerelease) {
    core.info('PR is marked as a release candidate.');
    const forgeResults = filterRCTagsByBaseline(
      tagNames.map((name) => ({ name })),
      bumped_base_version,
    );

    const previous_release_candidates = forgeResults
      .map((result) => SemanticVersion.parse(result.name))
      .filter((version): version is SemanticVersion => version !== undefined);
    core.info(
      `Found ${previous_release_candidates.length} release-candidate entry(s) from ${forge.name} since latest release`,
    );
    const rcNames = previous_release_candidates.map((version) =>
      version.toString(),
    );
    const nextRc = SemanticVersion.nextRcIndex(bumped_base_version, rcNames);
    prerelease = `rc${nextRc}`;
  }

  const build_metadata = core.getInput('build-metadata');

  const new_version = new SemanticVersion(
    bumped_base_version.major,
    bumped_base_version.minor,
    bumped_base_version.patch,
    prerelease,
    build_metadata,
  );

  core.info(
    `Bumping version from ${last_release_version.toString()} to ${new_version.toString()}`,
  );

  core.info(`Final determined impact: ${String(impact)}`);

  // Add PR label if requested (only when a PR is present)
  const shouldAddLabel = core.getBooleanInput('add-pr-label');
  if (shouldAddLabel && pr) {
    const useLabelPrefix = core.getBooleanInput('label-prefix');
    const labelPrefix = useLabelPrefix ? 'semVersie:' : '';

    // Ensure the impact labels exist and add the appropriate one to the PR
    const impactName = Impact[impact].toLowerCase();
    await applyImpactLabel(forge, pr.number, impactName, labelPrefix);
  }

  const generated_release_notes = generateReleaseNotes(commits);
  const release_notes = release_notes_format.replace(
    RELEASE_NOTES_PLACEHOLDER,
    generated_release_notes,
  );
  const filePath = './release-notes.md';
  await writeFile(filePath, release_notes, 'utf8');
  core.info(`Wrote release notes to ${filePath}`);

  if (release_notes.length < 10000) {
    core.setOutput('release-notes', release_notes);
  } else {
    core.error(
      `Release notes length (${release_notes.length}) exceeds 10,000 characters, Refusing to populate output.
      Consider using the 'release-notes-file' output for large release notes.`,
    );
  }
  core.setOutput(
    'release',
    (pr ? pr.merged : true) && impact !== Impact.NOIMPACT
      ? true
      : prerelease !== undefined,
  );

  core.setOutput('release-notes-file', filePath);
  core.setOutput('prerelease', prerelease !== undefined);
  core.setOutput('tag', new_version.as_tag());
  core.setOutput('version', new_version.toString());
  core.setOutput('version-pep-440', new_version.as_pep_440());

  await write_job_summary(
    impactRes,
    impact,
    last_release_version,
    new_version,
    release_notes,
  );
}

export async function run() {
  try {
    const token = resolveToken();

    const release_notes_format_input = core.getInput('release-notes-format', {
      required: false,
      trimWhitespace: true,
    });

    if (!token) {
      core.warning(
        'No token found (inputs token and github-token, FORGEJO_TOKEN, GITHUB_TOKEN). Running via local git.',
      );
      await run_local_git(release_notes_format_input);
      return;
    }

    const forge = createForge(token);
    core.info(`Running semVersie on ${forge.name}...`);
    await run_forge(forge, release_notes_format_input);
  } catch (err) {
    core.setFailed(String(err));
  }
}
