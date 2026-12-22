import * as core from '@actions/core';
import * as github from '@actions/github';
import { commitFromMessage } from '../git.js';
import type { Forge, LabelSpec, MergeRequest } from './forge.js';

export type GitHubOptions = {
  token: string;
  retryDelaysMs?: number[]; // default [5_000, 10_000, 20_000]
};

const PER_PAGE = 100;

type RawMergeRequest = {
  number: number;
  title: string;
  body?: string | null;
  merged?: boolean;
  labels?: ({ name?: string } | string)[];
  base: { sha: string; ref: string };
  head: { sha: string; ref: string };
};

function toMergeRequest(raw: RawMergeRequest): MergeRequest {
  return {
    number: raw.number,
    title: raw.title,
    body: raw.body || undefined,
    merged: Boolean(raw.merged),
    labels: (raw.labels ?? [])
      .map((l) => (typeof l === 'string' ? l : l.name))
      .filter((name): name is string => Boolean(name)),
    base: { sha: raw.base.sha, ref: raw.base.ref },
    head: { sha: raw.head.sha, ref: raw.head.ref },
  };
}

export function createGitHubForge(options: GitHubOptions): Forge {
  const retryDelaysMs = options.retryDelaysMs ?? [5_000, 10_000, 20_000];
  const octokit = github.getOctokit(options.token);
  const { owner, repo } = github.context.repo;

  return {
    name: 'GitHub',

    getEventCommitSha() {
      return github.context.sha || process.env.GITHUB_SHA || undefined;
    },

    getMergeRequestFromEvent() {
      try {
        const payload = github.context.payload as
          | {
              event?: { pull_request?: RawMergeRequest };
              pull_request?: RawMergeRequest;
            }
          | undefined;
        const raw = payload?.event?.pull_request ?? payload?.pull_request;
        return raw ? toMergeRequest(raw) : undefined;
      } catch {
        return undefined;
      }
    },

    async findMergeRequestForCommit(sha) {
      // GitHub's association index can lag after e.g. a squash merge, so an
      // empty list is retried with a delay. The Octokit has no retry plugin.
      // So an API error is retried too. The last error is thrown.
      const attempts = retryDelaysMs.length + 1;
      for (let attempt = 0; attempt < attempts; attempt++) {
        const delayMs = retryDelaysMs[attempt];
        try {
          const list =
            await octokit.rest.repos.listPullRequestsAssociatedWithCommit({
              owner,
              repo,
              commit_sha: sha,
            });
          if (Array.isArray(list.data) && list.data.length > 0) {
            const pr = await octokit.rest.pulls.get({
              owner,
              repo,
              pull_number: list.data[0].number,
            });
            return toMergeRequest(pr.data as RawMergeRequest);
          }
          if (delayMs === undefined) break;
          core.info(
            `No PRs associated with commit ${sha} yet (attempt ${attempt + 1}/${attempts}), retrying in ${delayMs / 1000}s…`,
          );
        } catch (err) {
          if (delayMs === undefined) throw err;
          core.info(
            `Looking up the PR for commit ${sha} failed (attempt ${attempt + 1}/${attempts}): ${String(err)}. Retrying in ${delayMs / 1000}s…`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      return undefined;
    },

    async listMergeRequestCommits(number) {
      const raw = await octokit.paginate(octokit.rest.pulls.listCommits, {
        owner,
        repo,
        pull_number: number,
        per_page: PER_PAGE,
      });
      return raw.map((c) => commitFromMessage(c.sha, c.commit?.message));
    },

    async listTagNames() {
      const raw = await octokit.paginate(octokit.rest.repos.listTags, {
        owner,
        repo,
        per_page: PER_PAGE,
      });
      return raw.map((t) => t.name);
    },

    async getFileContent(path, ref) {
      try {
        const res = await octokit.rest.repos.getContent({
          owner,
          repo,
          path,
          ...(ref ? { ref } : {}),
        });
        const data = res.data as unknown;
        if (
          data &&
          typeof data === 'object' &&
          'content' in data &&
          typeof data.content === 'string'
        ) {
          return Buffer.from(data.content, 'base64').toString('utf8');
        }
        return undefined;
      } catch (err) {
        if ((err as { status?: number })?.status === 404) return undefined;
        throw err;
      }
    },

    async ensureLabels(labels: LabelSpec[]) {
      const existing = await octokit.paginate(
        octokit.rest.issues.listLabelsForRepo,
        { owner, repo, per_page: PER_PAGE },
      );
      const known = new Set(existing.map((l) => l.name));
      for (const label of labels) {
        if (known.has(label.name)) continue;
        core.info(`Creating label: ${label.name}`);
        await octokit.rest.issues.createLabel({
          owner,
          repo,
          name: label.name,
          color: label.color,
          description: label.description,
        });
      }
    },

    async addLabel(number, label) {
      await octokit.rest.issues.addLabels({
        owner,
        repo,
        issue_number: number,
        labels: [label],
      });
    },
  };
}
