import * as core from '@actions/core';
import { readFile } from 'fs/promises';
import * as git from '../git.js';
import type { Commit } from '../git.js';
import type { Forge, LabelSpec, MergeRequest } from './forge.js';

export const IMPACT_LABELS: LabelSpec[] = [
  { name: 'noimpact', color: '8b949e', description: 'No version bump needed' },
  {
    name: 'patch',
    color: '0e8a16',
    description: 'Patch version bump (bug fixes)',
  },
  {
    name: 'minor',
    color: '1d76db',
    description: 'Minor version bump (new features)',
  },
  {
    name: 'major',
    color: 'd93f0b',
    description: 'Major version bump (breaking changes)',
  },
];

/** Event first, then the commit lookup. A lookup error becomes a warning. */
export async function resolveMergeRequest(
  forge: Forge,
): Promise<MergeRequest | undefined> {
  const fromEvent = forge.getMergeRequestFromEvent();
  if (fromEvent) return fromEvent;
  const sha = forge.getEventCommitSha();
  if (!sha) return undefined;
  try {
    const found = await forge.findMergeRequestForCommit(sha);
    if (found) {
      core.info(`Resolved merge request #${found.number} from commit ${sha}`);
    }
    return found;
  } catch (err) {
    core.warning(
      `Failed to look up the merge request for commit ${sha} on ${forge.name}: ${String(err)}`,
    );
    return undefined;
  }
}

async function localCommits(base: string, head: string): Promise<Commit[]> {
  try {
    return await git.getCommits(base, head);
  } catch (err) {
    core.warning(`Local git lookup ${base}..${head} failed: ${String(err)}`);
    return [];
  }
}

/** Local git by sha, local git by ref, then the forge. Never throws. */
export async function getMergeRequestCommits(
  forge: Forge,
  mergeRequest: MergeRequest,
): Promise<Commit[]> {
  const { base, head } = mergeRequest;
  if (base.sha && head.sha) {
    const commits = await localCommits(base.sha, head.sha);
    if (commits.length > 0) return commits;
  }
  if (base.ref && head.ref) {
    const commits = await localCommits(base.ref, head.ref);
    if (commits.length > 0) return commits;
  }
  try {
    const commits = await forge.listMergeRequestCommits(mergeRequest.number);
    core.info(`Found ${commits.length} commits in merge request`);
    return commits;
  } catch (err) {
    core.warning(
      `Failed to list the commits of merge request #${mergeRequest.number} on ${forge.name}: ${String(err)}`,
    );
    return [];
  }
}

/** Local file first, then the forge. Never throws. */
export async function loadFile(
  forge: Forge,
  path: string,
): Promise<string | undefined> {
  if (!path) return undefined;
  try {
    const content = await readFile(path, 'utf8');
    core.info(`Found file locally: ${path}`);
    return content;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      core.debug(`File not found locally: ${path}`);
    } else {
      core.warning(`Failed to read ${path} locally: ${String(err)}`);
    }
  }
  try {
    return await forge.getFileContent(path);
  } catch (err) {
    core.warning(
      `Failed to get file content for ${path} from ${forge.name}: ${String(err)}`,
    );
    return undefined;
  }
}

/** Creates the missing impact labels, then adds one. Never throws. */
export async function applyImpactLabel(
  forge: Forge,
  mergeRequestNumber: number,
  impactName: string,
  labelPrefix: string,
): Promise<void> {
  try {
    await forge.ensureLabels(
      IMPACT_LABELS.map((l) => ({ ...l, name: `${labelPrefix}${l.name}` })),
    );
  } catch (err) {
    core.warning(`Failed to ensure impact labels: ${String(err)}`);
  }
  const label = `${labelPrefix}${impactName}`;
  try {
    core.info(
      `Adding label '${label}' to merge request #${mergeRequestNumber}`,
    );
    await forge.addLabel(mergeRequestNumber, label);
  } catch (err) {
    core.warning(
      `Failed to add label to merge request #${mergeRequestNumber}: ${String(err)}`,
    );
  }
}
