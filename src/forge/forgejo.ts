import * as core from '@actions/core';
import { readFileSync } from 'fs';
import { commitFromMessage } from '../git.js';
import type { Forge, LabelSpec, MergeRequest } from './forge.js';

export type ForgejoOptions = {
  token: string;
  env?: NodeJS.ProcessEnv; // default process.env
  fetchFn?: typeof fetch; // default globalThis.fetch
};

const PAGE_SIZE = 50;
const MAX_PAGES = 200;

type RawMergeRequest = {
  number: number;
  title: string;
  body?: string | null;
  merged?: boolean;
  labels?: { name?: string }[];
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
      .map((l) => l.name)
      .filter((name): name is string => Boolean(name)),
    base: { sha: raw.base.sha, ref: raw.base.ref },
    head: { sha: raw.head.sha, ref: raw.head.ref },
  };
}

export function createForgejoForge(options: ForgejoOptions): Forge {
  const env = options.env ?? process.env;
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const rawApiUrl = env.FORGEJO_API_URL || env.GITHUB_API_URL;
  if (!rawApiUrl) {
    throw new Error(
      'Forgejo API URL is missing: set FORGEJO_API_URL or GITHUB_API_URL.',
    );
  }
  const repository = env.FORGEJO_REPOSITORY || env.GITHUB_REPOSITORY;
  if (!repository) {
    throw new Error(
      'Forgejo repository is missing: set FORGEJO_REPOSITORY or GITHUB_REPOSITORY.',
    );
  }
  const apiUrl = rawApiUrl.replace(/\/+$/, '');
  const repoUrl = `${apiUrl}/repos/${repository}`;
  // The method and path of each response, for error messages (never the host).
  const requests = new WeakMap<Response, string>();

  async function request(
    path: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<Response> {
    const method = init.method ?? 'GET';
    const headers: Record<string, string> = {
      Authorization: `token ${options.token}`,
      Accept: 'application/json',
    };
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetchFn(`${repoUrl}${path}`, {
      method,
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    requests.set(res, `${method} /repos/${repository}${path}`);
    return res;
  }

  function ensureOk(res: Response, what: string): void {
    if (!res.ok) {
      throw new Error(
        `Forgejo ${requests.get(res) ?? what} failed with status ${res.status}`,
      );
    }
  }

  async function getJson<T>(path: string, what: string): Promise<T> {
    const res = await request(path);
    ensureOk(res, what);
    return (await res.json()) as T;
  }

  function readEvent():
    | { repository?: { default_branch?: string }; pull_request?: unknown }
    | undefined {
    try {
      const path = env.FORGEJO_EVENT_PATH || env.GITHUB_EVENT_PATH;
      if (!path) return undefined;
      return JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      return undefined;
    }
  }

  async function getAllPages<T>(path: string, what: string): Promise<T[]> {
    const sep = path.includes('?') ? '&' : '?';
    const all: T[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const items = await getJson<T[]>(
        `${path}${sep}page=${page}&limit=${PAGE_SIZE}`,
        what,
      );
      if (items.length === 0) return all;
      all.push(...items);
    }
    throw new Error(`Forgejo ${what} did not end after ${MAX_PAGES} pages`);
  }

  return {
    name: 'Forgejo',

    getEventCommitSha() {
      return env.FORGEJO_SHA || env.GITHUB_SHA || undefined;
    },

    getMergeRequestFromEvent() {
      try {
        const event = readEvent();
        if (!event?.pull_request) return undefined;
        return toMergeRequest(event.pull_request as RawMergeRequest);
      } catch {
        return undefined;
      }
    },

    async findMergeRequestForCommit(sha) {
      const res = await request(`/commits/${encodeURIComponent(sha)}/pull`);
      if (res.status !== 404) {
        ensureOk(res, 'commit lookup');
        return toMergeRequest((await res.json()) as RawMergeRequest);
      }
      // GitHub returns open pull requests only for a commit that is not on
      // the default branch. Do the same.
      const defaultBranch = readEvent()?.repository?.default_branch;
      const ref = env.FORGEJO_REF || env.GITHUB_REF;
      if (defaultBranch && ref === `refs/heads/${defaultBranch}`) {
        return undefined;
      }
      const open = await getAllPages<RawMergeRequest>(
        '/pulls?state=open',
        'open merge request list',
      );
      const match = open.find((mr) => mr.head.sha === sha);
      return match ? toMergeRequest(match) : undefined;
    },

    async listMergeRequestCommits(number) {
      const raw = await getAllPages<{
        sha: string;
        commit?: { message?: string };
      }>(
        `/pulls/${number}/commits?files=false&verification=false`,
        'merge request commit list',
      );
      return raw.map((c) => commitFromMessage(c.sha, c.commit?.message));
    },

    async listTagNames() {
      const raw = await getAllPages<{ name: string }>('/tags', 'tag list');
      return raw.map((t) => t.name);
    },

    async getFileContent(path, ref) {
      const encoded = path.split('/').map(encodeURIComponent).join('/');
      const query = ref ? `?ref=${encodeURIComponent(ref)}` : '';
      const res = await request(`/contents/${encoded}${query}`);
      if (res.status === 404) return undefined;
      ensureOk(res, 'file download');
      const data = (await res.json()) as unknown;
      if (
        data &&
        typeof data === 'object' &&
        'content' in data &&
        typeof data.content === 'string'
      ) {
        return Buffer.from(data.content, 'base64').toString('utf8');
      }
      return undefined;
    },

    async ensureLabels(labels: LabelSpec[]) {
      const existing = await getAllPages<{ name: string }>(
        '/labels',
        'label list',
      );
      const known = new Set(existing.map((l) => l.name));
      for (const label of labels) {
        if (known.has(label.name)) continue;
        core.info(`Creating label: ${label.name}`);
        const res = await request('/labels', {
          method: 'POST',
          body: {
            name: label.name,
            color: `#${label.color}`,
            description: label.description,
          },
        });
        ensureOk(res, `label creation (${label.name})`);
      }
    },

    async addLabel(number, label) {
      const res = await request(`/issues/${number}/labels`, {
        method: 'POST',
        body: { labels: [label] },
      });
      ensureOk(res, 'adding a label');
    },
  };
}
