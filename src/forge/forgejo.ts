import { readFileSync } from 'fs';
import type { Commit } from '../git.js';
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
  labels?: { name: string }[];
  base: { sha: string; ref: string };
  head: { sha: string; ref: string };
};

function toMergeRequest(raw: RawMergeRequest): MergeRequest {
  return {
    number: raw.number,
    title: raw.title,
    body: raw.body || undefined,
    merged: Boolean(raw.merged),
    labels: (raw.labels ?? []).map((l) => l.name),
    base: { sha: raw.base.sha, ref: raw.base.ref },
    head: { sha: raw.head.sha, ref: raw.head.ref },
  };
}

function toCommit(raw: { sha: string; commit?: { message?: string } }): Commit {
  const msg = raw.commit?.message ?? '';
  const title = msg ? msg.split('\n')[0] : '';
  const body = msg ? msg.split('\n').slice(1).join('\n').trim() : undefined;
  return { sha: raw.sha, title, body: body || undefined };
}

export function createForgejoForge(options: ForgejoOptions): Forge {
  const env = options.env ?? process.env;
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const apiUrl = (env.FORGEJO_API_URL || env.GITHUB_API_URL || '').replace(
    /\/+$/,
    '',
  );
  const repository = env.FORGEJO_REPOSITORY || env.GITHUB_REPOSITORY || '';
  const repoUrl = `${apiUrl}/repos/${repository}`;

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
    return res;
  }

  function ensureOk(res: Response, what: string): void {
    if (!res.ok) {
      throw new Error(`Forgejo ${what} failed with status ${res.status}`);
    }
  }

  async function getJson<T>(path: string, what: string): Promise<T> {
    const res = await request(path);
    ensureOk(res, what);
    return (await res.json()) as T;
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

    getMergeRequestFromEvent() {
      try {
        const path = env.FORGEJO_EVENT_PATH || env.GITHUB_EVENT_PATH;
        if (!path) return undefined;
        const event = JSON.parse(readFileSync(path, 'utf8'));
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
      }>(`/pulls/${number}/commits`, 'merge request commit list');
      return raw.map(toCommit);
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
      const data = (await res.json()) as { content?: string };
      return Buffer.from(data.content ?? '', 'base64').toString('utf8');
    },

    async ensureLabels(labels: LabelSpec[]) {
      const existing = await getAllPages<{ name: string }>(
        '/labels',
        'label list',
      );
      const known = new Set(existing.map((l) => l.name));
      for (const label of labels) {
        if (known.has(label.name)) continue;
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
