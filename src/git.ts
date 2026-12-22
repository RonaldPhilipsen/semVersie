import * as core from '@actions/core';
import { spawn } from 'child_process';
import { SemanticVersion } from './semver.js';
import { filterRCTagsByBaseline, isPrereleaseTag } from './utils.js';

export type Commit = { sha: string; title: string; body?: string };

/** Build a Commit from a full commit message: first line is the title, the rest is the body. */
export function commitFromMessage(
  sha: string,
  message: string | undefined,
): Commit {
  const msg = message ?? '';
  const title = msg ? msg.split('\n')[0] : '';
  const body = msg ? msg.split('\n').slice(1).join('\n').trim() : undefined;
  return { sha, title, body: body || undefined };
}

export type Tag = {
  name: string;
  commit: string;
  author: string;
  date: Date;
  content: string;
};

/**
 * Execute a git command and return the output
 */
export async function execGitCommand(
  args: string[],
): Promise<string | undefined> {
  try {
    return new Promise((resolve, reject) => {
      const git = spawn('git', args, { cwd: process.cwd() });
      let stdout = '';
      let stderr = '';

      git.stdout.on('data', (data) => {
        stdout += data.toString();
      });

      git.stderr.on('data', (data) => {
        stderr += data.toString();
      });

      git.on('close', (code) => {
        if (code === 0) {
          resolve(stdout.trim());
        } else {
          core.debug(`Git command failed with code ${code}: ${stderr}`);
          resolve(undefined);
        }
      });

      git.on('error', (error) => {
        core.debug(`Git command error: ${error.message}`);
        reject(error);
      });
    });
  } catch (error) {
    core.debug(`execGitCommand failed: ${String(error)}`);
    return undefined;
  }
}

/**
 * Get the latest release tag from local git repository. Prerelease tags are skipped.
 */
export async function getLatestTag(): Promise<Tag | undefined> {
  try {
    // getTags sorts by version, newest first.
    const allTags = await getTags();
    const latestTag = allTags.find((t) => !isPrereleaseTag(t.name));
    if (latestTag) {
      core.info(`Found latest tag from local git: ${latestTag.name}`);
      return latestTag;
    }

    core.debug('No tags found in local git repository');
    return undefined;
  } catch (error) {
    core.debug(`getLatestTag failed: ${String(error)}`);
    return undefined;
  }
}

/**
 * Get commits between two refs using git
 */
export async function getCommits(
  baseRef: string,
  headRef: string,
): Promise<Commit[]> {
  try {
    // Get commit hashes and messages between base and head
    const result = await execGitCommand([
      'log',
      '--pretty=format:%H|||%s|||%b',
      '--no-merges',
      `${baseRef}..${headRef}`,
    ]);

    if (!result) {
      return [];
    }
    const commits = parseCommitsOutput(result);

    core.info(
      `Found ${commits.length} commits from local git between ${baseRef} and ${headRef}`,
    );
    return commits;
  } catch (error) {
    core.debug(`getCommits failed: ${String(error)}`);
    return [];
  }
}

/**
 * Parse the output of `git log --pretty=format:%H|||%s|||%b` into Commit[]
 */
export function parseCommitsOutput(result: string): Commit[] {
  const commits: Commit[] = [];
  const commitLines = result
    .split('\n')
    .filter((line) => line.trim().length > 0);

  for (const line of commitLines) {
    const parts = line.split('|||');
    if (parts.length >= 2) {
      const sha = parts[0].trim();
      const title = parts[1].trim();
      const body = parts.length > 2 ? parts[2].trim() : undefined;

      commits.push({
        sha,
        title,
        body: body && body.length > 0 ? body : undefined,
      });
    }
  }

  return commits;
}

/**
 * Get all tags from local git repository with commit info
 */
async function getTags(): Promise<Tag[]> {
  try {
    // Get all git tags (both annotated and lightweight) with their commit hashes, author info, date, and content
    const result = await execGitCommand([
      'for-each-ref',
      '--sort=-version:refname',
      '--format=%(refname:short)|||%(objectname)|||%(authorname)|||%(authordate:iso)|||%(contents)',
      'refs/tags',
    ]);

    if (!result) {
      return [];
    }

    const tags = parseTagsOutput(result);

    core.info(`Found ${tags.length} tags from local git`);
    return tags;
  } catch (error) {
    core.debug(`getTags failed: ${String(error)}`);
    return [];
  }
}

/**
 * Parse the output of `git for-each-ref --format=...` into Tag[]
 */
export function parseTagsOutput(result: string): Tag[] {
  const tags: Tag[] = [];
  const tagLines = result.split('\n').filter((line) => line.trim().length > 0);

  for (const line of tagLines) {
    const parts = line.split('|||');
    if (parts.length >= 5) {
      const name = parts[0].trim();
      const commit = parts[1].trim();
      const author = parts[2].trim();
      const dateStr = parts[3].trim();
      const content = parts[4] ? parts[4].trim() : '';

      // Parse the ISO date string
      const date = new Date(dateStr);

      tags.push({
        name,
        commit,
        author,
        date,
        content,
      });
    }
  }

  return tags;
}

/**
 * Get file content from a specific commit or branch
 */
export async function getFileContent(
  filePath: string,
  ref?: string,
): Promise<string | undefined> {
  try {
    const args = ref
      ? ['show', `${ref}:${filePath}`]
      : ['show', `HEAD:${filePath}`];
    const result = await execGitCommand(args);

    if (result !== undefined) {
      core.info(
        `Retrieved file ${filePath} from git${ref ? ` at ref ${ref}` : ''}`,
      );
      return result;
    }

    core.debug(
      `File ${filePath} not found in git${ref ? ` at ref ${ref}` : ''}`,
    );
    return undefined;
  } catch (error) {
    core.debug(`getFileContent failed: ${String(error)}`);
    return undefined;
  }
}

/**
 * Get all RC (Release Candidate) tags since a baseline version using git.
 * This function filters RC tags from git repository based on version comparison.
 */
export async function getReleaseCandidates(
  baseline: SemanticVersion,
): Promise<Array<{ name: string }>> {
  try {
    const allTags = await getTags();
    const localRCs = allTags.filter((tag) => {
      return tag.name.toLowerCase().includes('rc');
    });

    if (localRCs.length === 0) {
      core.debug('No RC tags found in local git repository');
      return [];
    }

    core.info(`Found ${localRCs.length} RC tags from git`);

    // Filter local RCs based on baseline using shared utility
    const results = filterRCTagsByBaseline(
      localRCs.map((tag) => ({ name: tag.name })),
      baseline,
    );
    core.info(`Found ${results.length} RC tags from local git since baseline`);
    return results;
  } catch (error) {
    core.debug(`getReleaseCandidates failed: ${String(error)}`);
    return [];
  }
}
