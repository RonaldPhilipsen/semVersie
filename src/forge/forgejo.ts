import * as core from '@actions/core';
import { HttpClient } from '@actions/http-client';
import { readFileSync } from 'fs';
import { fetch as undiciFetch } from 'undici';
import { commitFromMessage } from '../git.js';
import type { Forge, LabelSpec, MergeRequest } from './forge.js';

export type ForgejoOptions = {
  token: string;
  env?: NodeJS.ProcessEnv; // default process.env
  fetchFn?: typeof fetch; // default: the fetch of undici, with the proxy
};

const PAGE_SIZE = 50;
// A guard against a server that never ends a list. It is far above the size
// of a real repository, so a long list is not an error.
const MAX_PAGES = 100_000;

// The built-in fetch ignores HTTPS_PROXY and NO_PROXY. Use the fetch of undici
// with the proxy dispatcher of @actions/http-client, as @actions/github does.
function proxyFetch(apiUrl: string): typeof fetch {
  const dispatcher = new HttpClient().getAgentDispatcher(apiUrl);
  return ((url: string, init?: RequestInit) =>
    undiciFetch(url, {
      ...(init as Parameters<typeof undiciFetch>[1]),
      dispatcher,
    })) as unknown as typeof fetch;
}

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
  const fetchFn = options.fetchFn ?? proxyFetch(apiUrl);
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

  // Read pages until a page is empty or repeats the previous page, or until
  // the count in X-Total-Count is reached. The server can lower the page size,
  // so a short page does not mean the last page.
  async function getAllPages<T>(path: string, what: string): Promise<T[]> {
    const sep = path.includes('?') ? '&' : '?';
    const all: T[] = [];
    let previous: string | undefined;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const res = await request(`${path}${sep}page=${page}&limit=${PAGE_SIZE}`);
      ensureOk(res, what);
      const text = await res.text();
      const items = JSON.parse(text) as T[];
      if (items.length === 0 || text === previous) return all;
      previous = text;
      all.push(...items);
      const total = res.headers.get('X-Total-Count');
      if (total && /^\d+$/.test(total) && all.length >= Number(total)) {
        return all;
      }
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
