import * as core from '@actions/core';
import { createGitHubForge } from '../../src/forge/github.js';

vi.mock('@actions/core', () => ({ info: vi.fn() }));

const mockContext: any = {
  repo: { owner: 'o', repo: 'r' },
  payload: {},
};

const rest = {
  repos: {
    listPullRequestsAssociatedWithCommit: vi.fn(),
    listTags: vi.fn(),
    getContent: vi.fn(),
  },
  pulls: { get: vi.fn(), listCommits: vi.fn() },
  issues: {
    listLabelsForRepo: vi.fn(),
    createLabel: vi.fn(),
    addLabels: vi.fn(),
  },
};
const paginate = vi.fn();

vi.mock('@actions/github', () => ({
  get context() {
    return mockContext;
  },
  getOctokit: () => ({ rest, paginate }),
}));

const rawPr = {
  number: 5,
  title: 'feat: x',
  body: 'pr body',
  merged: true,
  labels: [{ name: 'patch' }, { name: 'other' }],
  base: { sha: 'b1', ref: 'main', repo: {} },
  head: { sha: 'h1', ref: 'feature', repo: {} },
};
const mapped = {
  number: 5,
  title: 'feat: x',
  body: 'pr body',
  merged: true,
  labels: ['patch', 'other'],
  base: { sha: 'b1', ref: 'main' },
  head: { sha: 'h1', ref: 'feature' },
};

function forge(retryDelaysMs?: number[]) {
  return createGitHubForge({ token: 'tok', retryDelaysMs });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockContext.payload = {};
});

describe('github adapter', () => {
  test('name is GitHub', () => {
    expect(forge().name).toBe('GitHub');
  });

  test('getMergeRequestFromEvent maps payload.pull_request', () => {
    mockContext.payload = { pull_request: rawPr };
    expect(forge().getMergeRequestFromEvent()).toEqual(mapped);
  });

  test('getMergeRequestFromEvent maps payload.event.pull_request', () => {
    mockContext.payload = { event: { pull_request: rawPr } };
    expect(forge().getMergeRequestFromEvent()).toEqual(mapped);
  });

  test('getMergeRequestFromEvent maps a null or empty body to undefined', () => {
    for (const body of [null, '', undefined]) {
      mockContext.payload = { pull_request: { ...rawPr, body } };
      const result = forge().getMergeRequestFromEvent();
      expect(result?.title).toBe('feat: x');
      expect(result?.body).toBeUndefined();
    }
  });

  test('findMergeRequestForCommit maps a null body to undefined', async () => {
    rest.repos.listPullRequestsAssociatedWithCommit.mockResolvedValue({
      data: [{ number: 5 }],
    });
    rest.pulls.get.mockResolvedValue({ data: { ...rawPr, body: null } });
    const result = await forge().findMergeRequestForCommit('abc');
    expect(result?.number).toBe(5);
    expect(result?.body).toBeUndefined();
  });

  test('a label object without a name is dropped', () => {
    mockContext.payload = {
      pull_request: { ...rawPr, labels: [{ name: 'patch' }, {}, 'str'] },
    };
    expect(forge().getMergeRequestFromEvent()?.labels).toEqual([
      'patch',
      'str',
    ]);
  });

  test('getEventCommitSha reads context.sha, then GITHUB_SHA', () => {
    mockContext.sha = 'ctx';
    expect(forge().getEventCommitSha()).toBe('ctx');
    mockContext.sha = '';
    vi.stubEnv('GITHUB_SHA', 'envsha');
    expect(forge().getEventCommitSha()).toBe('envsha');
    vi.stubEnv('GITHUB_SHA', '');
    expect(forge().getEventCommitSha()).toBeUndefined();
    vi.unstubAllEnvs();
    mockContext.sha = undefined;
  });

  test('getMergeRequestFromEvent returns undefined without a pull request', () => {
    mockContext.payload = { ref: 'x' };
    expect(forge().getMergeRequestFromEvent()).toBeUndefined();
  });

  test('getMergeRequestFromEvent never throws', () => {
    mockContext.payload = { pull_request: { number: 1 } };
    expect(forge().getMergeRequestFromEvent()).toBeUndefined();
  });

  test('findMergeRequestForCommit returns the full pull request', async () => {
    rest.repos.listPullRequestsAssociatedWithCommit.mockResolvedValue({
      data: [{ number: 5 }],
    });
    rest.pulls.get.mockResolvedValue({ data: rawPr });
    expect(await forge().findMergeRequestForCommit('abc')).toEqual(mapped);
    expect(
      rest.repos.listPullRequestsAssociatedWithCommit,
    ).toHaveBeenCalledWith({ owner: 'o', repo: 'r', commit_sha: 'abc' });
    expect(rest.pulls.get).toHaveBeenCalledWith({
      owner: 'o',
      repo: 'r',
      pull_number: 5,
    });
  });

  test('findMergeRequestForCommit retries on an empty list', async () => {
    rest.repos.listPullRequestsAssociatedWithCommit
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValueOnce({ data: [{ number: 5 }] });
    rest.pulls.get.mockResolvedValue({ data: rawPr });
    expect(await forge([0, 0]).findMergeRequestForCommit('abc')).toEqual(
      mapped,
    );
    expect(
      rest.repos.listPullRequestsAssociatedWithCommit,
    ).toHaveBeenCalledTimes(3);
    expect(core.info).toHaveBeenCalledWith(
      'No PRs associated with commit abc yet (attempt 1/3), retrying in 0s…',
    );
    expect(core.info).toHaveBeenCalledWith(
      'No PRs associated with commit abc yet (attempt 2/3), retrying in 0s…',
    );
  });

  test('findMergeRequestForCommit returns undefined after all retries', async () => {
    rest.repos.listPullRequestsAssociatedWithCommit.mockResolvedValue({
      data: [],
    });
    expect(await forge([0]).findMergeRequestForCommit('abc')).toBeUndefined();
    expect(
      rest.repos.listPullRequestsAssociatedWithCommit,
    ).toHaveBeenCalledTimes(2);
  });

  test('findMergeRequestForCommit throws on an API error', async () => {
    rest.repos.listPullRequestsAssociatedWithCommit.mockRejectedValue(
      new Error('boom'),
    );
    await expect(forge([0]).findMergeRequestForCommit('abc')).rejects.toThrow(
      'boom',
    );
  });

  test('findMergeRequestForCommit retries after an API error', async () => {
    rest.repos.listPullRequestsAssociatedWithCommit
      .mockRejectedValueOnce(new Error('502 Bad Gateway'))
      .mockResolvedValueOnce({ data: [{ number: 5 }] });
    rest.pulls.get.mockResolvedValue({ data: rawPr });
    expect(await forge([0, 0]).findMergeRequestForCommit('abc')).toEqual(
      mapped,
    );
    expect(
      rest.repos.listPullRequestsAssociatedWithCommit,
    ).toHaveBeenCalledTimes(2);
    expect(core.info).toHaveBeenCalledWith(
      'Looking up the PR for commit abc failed (attempt 1/3): Error: 502 Bad Gateway. Retrying in 0s…',
    );
  });

  test('findMergeRequestForCommit retries after a pulls.get error', async () => {
    rest.repos.listPullRequestsAssociatedWithCommit.mockResolvedValue({
      data: [{ number: 5 }],
    });
    rest.pulls.get
      .mockRejectedValueOnce(new Error('rate limited'))
      .mockResolvedValueOnce({ data: rawPr });
    expect(await forge([0]).findMergeRequestForCommit('abc')).toEqual(mapped);
    expect(rest.pulls.get).toHaveBeenCalledTimes(2);
  });

  test('findMergeRequestForCommit throws the last error after all retries', async () => {
    rest.repos.listPullRequestsAssociatedWithCommit
      .mockRejectedValueOnce(new Error('first'))
      .mockRejectedValueOnce(new Error('second'))
      .mockRejectedValueOnce(new Error('last'));
    await expect(
      forge([0, 0]).findMergeRequestForCommit('abc'),
    ).rejects.toThrow('last');
    expect(
      rest.repos.listPullRequestsAssociatedWithCommit,
    ).toHaveBeenCalledTimes(3);
  });

  test('findMergeRequestForCommit throws when pulls.get fails', async () => {
    rest.repos.listPullRequestsAssociatedWithCommit.mockResolvedValue({
      data: [{ number: 5 }],
    });
    rest.pulls.get.mockRejectedValue(new Error('nope'));
    await expect(forge([0]).findMergeRequestForCommit('abc')).rejects.toThrow(
      'nope',
    );
  });

  test('listTagNames reads all pages', async () => {
    paginate.mockResolvedValue(
      Array.from({ length: 150 }, (_, i) => ({ name: `v${i}` })),
    );
    const names = await forge().listTagNames();
    expect(names).toHaveLength(150);
    expect(names[149]).toBe('v149');
    expect(paginate).toHaveBeenCalledWith(rest.repos.listTags, {
      owner: 'o',
      repo: 'r',
      per_page: 100,
    });
  });

  test('listTagNames throws on an API error', async () => {
    paginate.mockRejectedValue(new Error('boom'));
    await expect(forge().listTagNames()).rejects.toThrow('boom');
  });

  test('listMergeRequestCommits reads all pages and maps the commits', async () => {
    paginate.mockResolvedValue([
      { sha: 'a', commit: { message: 'feat: x\n\nbody line' } },
      { sha: 'b', commit: { message: 'fix: y' } },
    ]);
    expect(await forge().listMergeRequestCommits(5)).toEqual([
      { sha: 'a', title: 'feat: x', body: 'body line' },
      { sha: 'b', title: 'fix: y', body: undefined },
    ]);
    expect(paginate).toHaveBeenCalledWith(rest.pulls.listCommits, {
      owner: 'o',
      repo: 'r',
      pull_number: 5,
      per_page: 100,
    });
  });

  test('getFileContent decodes base64', async () => {
    rest.repos.getContent.mockResolvedValue({
      data: { content: Buffer.from('héllo').toString('base64') },
    });
    expect(await forge().getFileContent('a b/c.md', 'main')).toBe('héllo');
    expect(rest.repos.getContent).toHaveBeenCalledWith({
      owner: 'o',
      repo: 'r',
      path: 'a b/c.md',
      ref: 'main',
    });
  });

  test('getFileContent omits ref when none is given', async () => {
    rest.repos.getContent.mockResolvedValue({
      data: { content: Buffer.from('x').toString('base64') },
    });
    await forge().getFileContent('c.md');
    expect(rest.repos.getContent).toHaveBeenCalledWith({
      owner: 'o',
      repo: 'r',
      path: 'c.md',
    });
  });

  test('getFileContent returns undefined on a 404', async () => {
    rest.repos.getContent.mockRejectedValue(
      Object.assign(new Error('Not Found'), { status: 404 }),
    );
    expect(await forge().getFileContent('x.md')).toBeUndefined();
  });

  test('getFileContent returns undefined for a directory', async () => {
    rest.repos.getContent.mockResolvedValue({ data: [{ name: 'a' }] });
    expect(await forge().getFileContent('dir')).toBeUndefined();
  });

  test('getFileContent throws on other errors', async () => {
    rest.repos.getContent.mockRejectedValue(
      Object.assign(new Error('Server'), { status: 500 }),
    );
    await expect(forge().getFileContent('x.md')).rejects.toThrow('Server');
  });

  test('ensureLabels creates only the missing labels', async () => {
    paginate.mockResolvedValue([{ name: 'patch' }]);
    rest.issues.createLabel.mockResolvedValue({});
    await forge().ensureLabels([
      { name: 'patch', color: '0e8a16', description: 'p' },
      { name: 'minor', color: '1d76db', description: 'm' },
    ]);
    expect(paginate).toHaveBeenCalledWith(rest.issues.listLabelsForRepo, {
      owner: 'o',
      repo: 'r',
      per_page: 100,
    });
    expect(rest.issues.createLabel).toHaveBeenCalledTimes(1);
    expect(core.info).toHaveBeenCalledWith('Creating label: minor');
    expect(rest.issues.createLabel).toHaveBeenCalledWith({
      owner: 'o',
      repo: 'r',
      name: 'minor',
      color: '1d76db',
      description: 'm',
    });
  });

  test('ensureLabels throws on an API error', async () => {
    paginate.mockResolvedValue([]);
    rest.issues.createLabel.mockRejectedValue(new Error('boom'));
    await expect(
      forge().ensureLabels([{ name: 'a', color: 'fff', description: '' }]),
    ).rejects.toThrow('boom');
  });

  test('addLabel calls issues.addLabels with the label name', async () => {
    rest.issues.addLabels.mockResolvedValue({});
    await forge().addLabel(5, 'patch');
    expect(rest.issues.addLabels).toHaveBeenCalledWith({
      owner: 'o',
      repo: 'r',
      issue_number: 5,
      labels: ['patch'],
    });
  });

  test('addLabel throws on an API error', async () => {
    rest.issues.addLabels.mockRejectedValue(new Error('boom'));
    await expect(forge().addLabel(5, 'patch')).rejects.toThrow('boom');
  });
});
