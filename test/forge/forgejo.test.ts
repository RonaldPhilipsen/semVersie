import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import * as core from '@actions/core';
import { createForgejoForge } from '../../src/forge/forgejo.js';

vi.mock('@actions/core', () => ({ info: vi.fn() }));

const undiciFetch = vi.hoisted(() => vi.fn());
vi.mock('undici', async (importOriginal) => ({
  ...(await importOriginal<typeof import('undici')>()),
  fetch: undiciFetch,
}));

const pr = {
  number: 7,
  title: 'feat: x',
  body: 'pr body',
  merged: true,
  labels: [{ name: 'release-candidate' }],
  base: { sha: 'b1', ref: 'main' },
  head: { sha: 'h1', ref: 'feature' },
};
const mapped = {
  number: 7,
  title: 'feat: x',
  body: 'pr body',
  merged: true,
  labels: ['release-candidate'],
  base: { sha: 'b1', ref: 'main' },
  head: { sha: 'h1', ref: 'feature' },
};

const BASE = 'https://fj.test/api/v1/repos/o/r';
const ENV = {
  FORGEJO_API_URL: 'https://fj.test/api/v1',
  FORGEJO_REPOSITORY: 'o/r',
};

type Queued = {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
};

function setup(queue: Queued[], env: NodeJS.ProcessEnv = ENV) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchFn = vi.fn(
    async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      const next = queue.shift();
      if (!next) throw new Error(`unexpected request ${String(url)}`);
      return new Response(JSON.stringify(next.body ?? null), {
        status: next.status ?? 200,
        headers: next.headers,
      });
    },
  ) as unknown as typeof fetch;
  const forge = createForgejoForge({ token: 'tok', env, fetchFn });
  return { forge, calls, fetchFn };
}

const tags = (n: number, offset = 0) =>
  Array.from({ length: n }, (_, i) => ({ name: `v${offset + i}` }));

describe('forgejo adapter', () => {
  test('has the name Forgejo', () => {
    expect(setup([]).forge.name).toBe('Forgejo');
  });

  test('sends the token header', async () => {
    const { forge, calls } = setup([{ body: [] }]);
    await forge.listTagNames();
    const headers = calls[0].init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe('token tok');
  });

  test('falls back to the GITHUB_* variables', async () => {
    const { forge, calls } = setup([{ body: [] }], {
      GITHUB_API_URL: 'https://fj.test/api/v1',
      GITHUB_REPOSITORY: 'o/r',
    });
    await forge.listTagNames();
    expect(calls[0].url).toBe(`${BASE}/tags?page=1&limit=50`);
  });

  test('removes a slash at the end of the API URL', async () => {
    const { forge, calls } = setup([{ body: [] }], {
      ...ENV,
      FORGEJO_API_URL: 'https://fj.test/api/v1/',
    });
    await forge.listTagNames();
    expect(calls[0].url.startsWith(`${BASE}/`)).toBe(true);
  });

  test('findMergeRequestForCommit returns the merged merge request', async () => {
    const { forge, calls } = setup([{ body: pr }]);
    const result = await forge.findMergeRequestForCommit('abc');
    expect(result).toEqual(mapped);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${BASE}/commits/abc/pull`);
  });

  test('findMergeRequestForCommit maps a null or empty body to undefined', async () => {
    for (const body of [null, '']) {
      const { forge } = setup([{ body: { ...pr, body } }]);
      const result = await forge.findMergeRequestForCommit('abc');
      expect(result?.number).toBe(7);
      expect(result?.body).toBeUndefined();
    }
  });

  test('getMergeRequestFromEvent maps a null body to undefined', () => {
    const dir = mkdtempSync(join(tmpdir(), 'forgejo-'));
    const file = join(dir, 'event.json');
    writeFileSync(
      file,
      JSON.stringify({ pull_request: { ...pr, body: null } }),
    );
    const { forge } = setup([], { ...ENV, FORGEJO_EVENT_PATH: file });
    const result = forge.getMergeRequestFromEvent();
    expect(result?.number).toBe(7);
    expect(result?.body).toBeUndefined();
  });

  test('findMergeRequestForCommit searches open merge requests after a 404', async () => {
    const { forge, calls } = setup([
      { status: 404, body: {} },
      {
        body: [
          { ...pr, merged: false, head: { sha: 'other', ref: 'x' } },
          { ...pr, merged: false },
        ],
      },
      { body: [] },
    ]);
    const result = await forge.findMergeRequestForCommit('h1');
    expect(result).toEqual({ ...mapped, merged: false });
    expect(calls.map((c) => c.url)).toEqual([
      `${BASE}/commits/h1/pull`,
      `${BASE}/pulls?state=open&page=1&limit=50`,
      `${BASE}/pulls?state=open&page=2&limit=50`,
    ]);
  });

  describe('search of open merge requests', () => {
    function eventFile(payload: unknown): string {
      const dir = mkdtempSync(join(tmpdir(), 'forgejo-'));
      const file = join(dir, 'event.json');
      writeFileSync(file, JSON.stringify(payload));
      return file;
    }

    test('is skipped for a push to the default branch', async () => {
      const file = eventFile({ repository: { default_branch: 'main' } });
      const { forge, calls } = setup([{ status: 404, body: {} }], {
        ...ENV,
        FORGEJO_EVENT_PATH: file,
        FORGEJO_REF: 'refs/heads/main',
      });
      expect(await forge.findMergeRequestForCommit('h1')).toBeUndefined();
      expect(calls).toHaveLength(1);
    });

    test('runs for a push to another branch', async () => {
      const file = eventFile({ repository: { default_branch: 'main' } });
      const { forge, calls } = setup(
        [
          { status: 404, body: {} },
          { body: [{ ...pr, merged: false }] },
          { body: [] },
        ],
        {
          ...ENV,
          GITHUB_EVENT_PATH: file,
          GITHUB_REF: 'refs/heads/feature',
        },
      );
      expect((await forge.findMergeRequestForCommit('h1'))?.number).toBe(7);
      expect(calls).toHaveLength(3);
    });

    test('runs when the event payload is missing', async () => {
      const { forge, calls } = setup(
        [{ status: 404, body: {} }, { body: [] }],
        { ...ENV, FORGEJO_REF: 'refs/heads/main' },
      );
      expect(await forge.findMergeRequestForCommit('h1')).toBeUndefined();
      expect(calls).toHaveLength(2);
    });
  });

  test('findMergeRequestForCommit returns undefined when nothing matches', async () => {
    const { forge } = setup([{ status: 404, body: {} }, { body: [] }]);
    expect(await forge.findMergeRequestForCommit('zzz')).toBeUndefined();
  });

  test('findMergeRequestForCommit throws on a 500', async () => {
    const { forge } = setup([{ status: 500, body: {} }]);
    await expect(forge.findMergeRequestForCommit('abc')).rejects.toThrow(/500/);
  });

  test('listTagNames reads pages until an empty page', async () => {
    const { forge, calls } = setup([
      { body: tags(50) },
      { body: tags(3, 50) },
      { body: [] },
    ]);
    const names = await forge.listTagNames();
    expect(names).toHaveLength(53);
    expect(calls.map((c) => c.url)).toEqual([
      `${BASE}/tags?page=1&limit=50`,
      `${BASE}/tags?page=2&limit=50`,
      `${BASE}/tags?page=3&limit=50`,
    ]);
  });

  test('listTagNames returns an empty list for a repository without tags', async () => {
    const { forge, calls } = setup([{ body: [] }]);
    expect(await forge.listTagNames()).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  test('listTagNames throws on a 401 with the method, path and status', async () => {
    const { forge } = setup([{ status: 401, body: {} }]);
    await expect(forge.listTagNames()).rejects.toThrow(
      'Forgejo GET /repos/o/r/tags?page=1&limit=50 failed with status 401',
    );
  });

  test('an error message never contains the token or the host', async () => {
    const { forge } = setup([{ status: 401, body: {} }]);
    const err = await forge.listTagNames().catch((e: Error) => e);
    expect((err as Error).message).not.toContain('tok');
    expect((err as Error).message).not.toContain('fj.test');
  });

  test('listTagNames rejects with the error of a failed request', async () => {
    const boom = new Error('network down');
    const fetchFn = vi.fn(async () => {
      throw boom;
    }) as unknown as typeof fetch;
    const forge = createForgejoForge({ token: 'tok', env: ENV, fetchFn });
    await expect(forge.listTagNames()).rejects.toBe(boom);
  });

  test('throws at once when the API URL variables are missing', () => {
    expect(() =>
      createForgejoForge({
        token: 'tok',
        env: { FORGEJO_REPOSITORY: 'o/r' },
      }),
    ).toThrow(/FORGEJO_API_URL.*GITHUB_API_URL/);
  });

  test('throws at once when the repository variables are missing', () => {
    expect(() =>
      createForgejoForge({
        token: 'tok',
        env: { FORGEJO_API_URL: 'https://fj.test/api/v1' },
      }),
    ).toThrow(/FORGEJO_REPOSITORY.*GITHUB_REPOSITORY/);
  });

  test('a label without a name is dropped', async () => {
    const { forge } = setup([
      { body: { ...pr, labels: [{ name: 'patch' }, {}, { name: '' }] } },
    ]);
    const result = await forge.findMergeRequestForCommit('abc');
    expect(result?.labels).toEqual(['patch']);
  });

  test('getEventCommitSha reads FORGEJO_SHA, then GITHUB_SHA', () => {
    expect(
      setup([], {
        ...ENV,
        FORGEJO_SHA: 'f',
        GITHUB_SHA: 'g',
      }).forge.getEventCommitSha(),
    ).toBe('f');
    expect(
      setup([], { ...ENV, GITHUB_SHA: 'g' }).forge.getEventCommitSha(),
    ).toBe('g');
    expect(
      setup([], { ...ENV, FORGEJO_SHA: '' }).forge.getEventCommitSha(),
    ).toBeUndefined();
  });

  test('listTagNames reads more than 200 pages', async () => {
    let page = 0;
    const fetchFn = (async () => {
      page++;
      const body = page <= 250 ? tags(50, (page - 1) * 50) : [];
      return new Response(JSON.stringify(body), { status: 200 });
    }) as unknown as typeof fetch;
    const forge = createForgejoForge({ token: 'tok', env: ENV, fetchFn });
    expect(await forge.listTagNames()).toHaveLength(250 * 50);
    expect(page).toBe(251);
  });

  test('paging stops when the X-Total-Count header is reached', async () => {
    const total = { 'X-Total-Count': '53' };
    const { forge, calls } = setup([
      { body: tags(50), headers: total },
      { body: tags(3, 50), headers: total },
    ]);
    expect(await forge.listTagNames()).toHaveLength(53);
    expect(calls).toHaveLength(2);
  });

  test('paging ignores an X-Total-Count header that is not a number', async () => {
    const bad = { 'X-Total-Count': '' };
    const { forge, calls } = setup([
      { body: tags(50), headers: bad },
      { body: [], headers: bad },
    ]);
    expect(await forge.listTagNames()).toHaveLength(50);
    expect(calls).toHaveLength(2);
  });

  test('paging stops when a page repeats the previous page', async () => {
    const fetchFn = vi.fn(
      async () => new Response(JSON.stringify(tags(50)), { status: 200 }),
    ) as unknown as typeof fetch;
    const forge = createForgejoForge({ token: 'tok', env: ENV, fetchFn });
    expect(await forge.listTagNames()).toHaveLength(50);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  describe('without an injected fetch', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    function useUndici() {
      undiciFetch.mockImplementation(
        async () => new Response('[]', { status: 200 }),
      );
      return createForgejoForge({ token: 'tok', env: ENV });
    }

    test('sends the requests through the proxy in HTTPS_PROXY', async () => {
      vi.stubEnv('HTTPS_PROXY', 'http://proxy.test:3128');
      vi.stubEnv('NO_PROXY', '');
      await useUndici().listTagNames();
      expect(undiciFetch).toHaveBeenCalledTimes(1);
      const [url, init] = undiciFetch.mock.calls[0];
      expect(url).toBe(`${BASE}/tags?page=1&limit=50`);
      expect(init.dispatcher?.constructor.name).toBe('ProxyAgent');
      expect(init.headers.Authorization).toBe('token tok');
    });

    test('does not use the proxy for a host in NO_PROXY', async () => {
      vi.stubEnv('HTTPS_PROXY', 'http://proxy.test:3128');
      vi.stubEnv('NO_PROXY', 'fj.test');
      await useUndici().listTagNames();
      expect(undiciFetch).toHaveBeenCalledTimes(1);
      expect(undiciFetch.mock.calls[0][1].dispatcher).toBeUndefined();
    });
  });

  test('listMergeRequestCommits maps sha, title, and body', async () => {
    const { forge, calls } = setup([
      { body: [{ sha: 's1', commit: { message: 'fix: a\n\nbody text' } }] },
      { body: [] },
    ]);
    const commits = await forge.listMergeRequestCommits(7);
    expect(commits).toEqual([
      { sha: 's1', title: 'fix: a', body: 'body text' },
    ]);
    expect(calls[0].url).toBe(
      `${BASE}/pulls/7/commits?files=false&verification=false&page=1&limit=50`,
    );
  });

  test('getFileContent decodes base64 and encodes the path', async () => {
    const { forge, calls } = setup([
      {
        body: {
          type: 'file',
          content: Buffer.from('hello').toString('base64'),
        },
      },
    ]);
    const content = await forge.getFileContent('docs/my file#1.md', 'main');
    expect(content).toBe('hello');
    expect(calls[0].url).toBe(
      `${BASE}/contents/docs/my%20file%231.md?ref=main`,
    );
  });

  test('getFileContent returns undefined for a directory', async () => {
    const { forge } = setup([{ body: [{ type: 'file', name: 'a.md' }] }]);
    expect(await forge.getFileContent('docs')).toBeUndefined();
  });

  test('getFileContent returns undefined for a symlink', async () => {
    const { forge } = setup([{ body: { type: 'symlink', content: null } }]);
    expect(await forge.getFileContent('link')).toBeUndefined();
  });

  test('getFileContent returns an empty string for an empty file', async () => {
    const { forge } = setup([{ body: { type: 'file', content: '' } }]);
    expect(await forge.getFileContent('empty.md')).toBe('');
  });

  test('getFileContent returns undefined on a 404', async () => {
    const { forge } = setup([{ status: 404, body: {} }]);
    expect(await forge.getFileContent('nope.md')).toBeUndefined();
  });

  test('ensureLabels creates only the missing labels, with a # color', async () => {
    const { forge, calls } = setup([
      { body: [{ name: 'patch' }] },
      { body: [] },
      { status: 201, body: {} },
    ]);
    await forge.ensureLabels([
      { name: 'patch', color: 'aaaaaa', description: 'p' },
      { name: 'minor', color: '1d76db', description: 'd' },
    ]);
    expect(core.info).toHaveBeenCalledWith('Creating label: minor');
    expect(calls).toHaveLength(3);
    expect(calls[0].url).toBe(`${BASE}/labels?page=1&limit=50`);
    expect(calls[1].url).toBe(`${BASE}/labels?page=2&limit=50`);
    expect(calls[2].url).toBe(`${BASE}/labels`);
    expect(calls[2].init?.method).toBe('POST');
    expect(JSON.parse(calls[2].init?.body as string)).toEqual({
      name: 'minor',
      color: '#1d76db',
      description: 'd',
    });
  });

  test('addLabel posts the label name', async () => {
    const { forge, calls } = setup([{ body: [] }]);
    await forge.addLabel(7, 'minor');
    expect(calls[0].url).toBe(`${BASE}/issues/7/labels`);
    expect(calls[0].init?.method).toBe('POST');
    expect(JSON.parse(calls[0].init?.body as string)).toEqual({
      labels: ['minor'],
    });
  });

  test('getMergeRequestFromEvent reads pull_request from the event file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'forgejo-'));
    const file = join(dir, 'event.json');
    writeFileSync(file, JSON.stringify({ pull_request: pr }));
    const { forge } = setup([], { ...ENV, FORGEJO_EVENT_PATH: file });
    expect(forge.getMergeRequestFromEvent()).toEqual(mapped);
  });

  test('getMergeRequestFromEvent returns undefined for a bad event file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'forgejo-'));
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, 'not json');
    expect(setup([]).forge.getMergeRequestFromEvent()).toBeUndefined();
    expect(
      setup([], {
        ...ENV,
        FORGEJO_EVENT_PATH: join(dir, 'missing.json'),
      }).forge.getMergeRequestFromEvent(),
    ).toBeUndefined();
    expect(
      setup([], {
        ...ENV,
        FORGEJO_EVENT_PATH: bad,
      }).forge.getMergeRequestFromEvent(),
    ).toBeUndefined();
  });
});
