import { mkdtemp, writeFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import * as core from '@actions/core';
import * as git from '../../src/git.js';
import {
  IMPACT_LABELS,
  applyImpactLabel,
  getMergeRequestCommits,
  loadFile,
  resolveMergeRequest,
} from '../../src/forge/shared.js';
import type { Forge, MergeRequest } from '../../src/forge/forge.js';

vi.mock('@actions/core');
vi.mock('../../src/git.js');

const mr: MergeRequest = {
  number: 7,
  title: 'feat: x',
  labels: [],
  merged: true,
  base: { sha: 'b1', ref: 'main' },
  head: { sha: 'h1', ref: 'feature' },
};

function fakeForge(): Forge {
  return {
    name: 'Fake',
    getMergeRequestFromEvent: vi.fn(),
    findMergeRequestForCommit: vi.fn(),
    listMergeRequestCommits: vi.fn(),
    listTagNames: vi.fn(),
    getFileContent: vi.fn(),
    ensureLabels: vi.fn(),
    addLabel: vi.fn(),
  } as unknown as Forge;
}

let forge: Forge;
beforeEach(() => {
  vi.resetAllMocks();
  forge = fakeForge();
});

describe('resolveMergeRequest', () => {
  test('resolveMergeRequest prefers the event', async () => {
    vi.mocked(forge.getMergeRequestFromEvent).mockReturnValue(mr);
    expect(await resolveMergeRequest(forge, 'abc')).toBe(mr);
    expect(forge.findMergeRequestForCommit).not.toHaveBeenCalled();
  });

  test('resolveMergeRequest falls back to the commit lookup', async () => {
    vi.mocked(forge.getMergeRequestFromEvent).mockReturnValue(undefined);
    vi.mocked(forge.findMergeRequestForCommit).mockResolvedValue(mr);
    expect(await resolveMergeRequest(forge, 'abc')).toBe(mr);
    expect(forge.findMergeRequestForCommit).toHaveBeenCalledWith('abc');
  });

  test('resolveMergeRequest returns undefined without a sha', async () => {
    vi.mocked(forge.getMergeRequestFromEvent).mockReturnValue(undefined);
    expect(await resolveMergeRequest(forge, undefined)).toBeUndefined();
    expect(forge.findMergeRequestForCommit).not.toHaveBeenCalled();
  });

  test('resolveMergeRequest warns and returns undefined on a lookup error', async () => {
    vi.mocked(forge.getMergeRequestFromEvent).mockReturnValue(undefined);
    vi.mocked(forge.findMergeRequestForCommit).mockRejectedValue(
      new Error('boom'),
    );
    expect(await resolveMergeRequest(forge, 'abc')).toBeUndefined();
    expect(core.warning).toHaveBeenCalledTimes(1);
  });
});

describe('getMergeRequestCommits', () => {
  const commits = [
    { sha: '1', title: 'a' },
    { sha: '2', title: 'b' },
  ];

  test('getMergeRequestCommits uses local git by sha first', async () => {
    vi.mocked(git.getCommits).mockResolvedValue(commits);
    expect(await getMergeRequestCommits(forge, mr)).toBe(commits);
    expect(git.getCommits).toHaveBeenCalledWith('b1', 'h1');
    expect(forge.listMergeRequestCommits).not.toHaveBeenCalled();
  });

  test('getMergeRequestCommits falls back to refs, then to the forge', async () => {
    vi.mocked(git.getCommits).mockResolvedValue([]);
    vi.mocked(forge.listMergeRequestCommits).mockResolvedValue(commits);
    expect(await getMergeRequestCommits(forge, mr)).toBe(commits);
    expect(git.getCommits).toHaveBeenNthCalledWith(1, 'b1', 'h1');
    expect(git.getCommits).toHaveBeenNthCalledWith(2, 'main', 'feature');
    expect(forge.listMergeRequestCommits).toHaveBeenCalledWith(7);
  });

  test('getMergeRequestCommits warns and returns [] on a forge error', async () => {
    vi.mocked(git.getCommits).mockResolvedValue([]);
    vi.mocked(forge.listMergeRequestCommits).mockRejectedValue(
      new Error('boom'),
    );
    expect(await getMergeRequestCommits(forge, mr)).toEqual([]);
    expect(core.warning).toHaveBeenCalledTimes(1);
  });
});

describe('loadFile', () => {
  test('loadFile reads a local file first', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'semversie-'));
    try {
      const file = join(dir, 'a.txt');
      await writeFile(file, 'local content');
      expect(await loadFile(forge, file)).toBe('local content');
      expect(forge.getFileContent).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('loadFile falls back to the forge', async () => {
    vi.mocked(forge.getFileContent).mockResolvedValue('remote');
    const path = join(tmpdir(), 'semversie-does-not-exist', 'x.txt');
    expect(await loadFile(forge, path)).toBe('remote');
    expect(forge.getFileContent).toHaveBeenCalledWith(path);
  });

  test('loadFile warns and returns undefined on a forge error', async () => {
    vi.mocked(forge.getFileContent).mockRejectedValue(new Error('boom'));
    expect(
      await loadFile(forge, join(tmpdir(), 'semversie-does-not-exist', 'y')),
    ).toBeUndefined();
    expect(core.warning).toHaveBeenCalledTimes(1);
  });

  test('loadFile returns undefined for an empty path', async () => {
    expect(await loadFile(forge, '')).toBeUndefined();
    expect(forge.getFileContent).not.toHaveBeenCalled();
  });
});

describe('applyImpactLabel', () => {
  test('applyImpactLabel creates the labels with the prefix, then adds one', async () => {
    await applyImpactLabel(forge, 7, 'minor', 'semVersie:');
    const specs = vi.mocked(forge.ensureLabels).mock.calls[0]![0];
    expect(specs).toHaveLength(4);
    for (const s of specs) expect(s.name.startsWith('semVersie:')).toBe(true);
    expect(specs.map((s) => s.name)).toEqual(
      IMPACT_LABELS.map((l) => `semVersie:${l.name}`),
    );
    expect(forge.addLabel).toHaveBeenCalledWith(7, 'semVersie:minor');
  });

  test('applyImpactLabel still adds the label when ensureLabels fails', async () => {
    vi.mocked(forge.ensureLabels).mockRejectedValue(new Error('boom'));
    await applyImpactLabel(forge, 7, 'minor', '');
    expect(core.warning).toHaveBeenCalledTimes(1);
    expect(forge.addLabel).toHaveBeenCalledWith(7, 'minor');
  });

  test('applyImpactLabel warns when addLabel fails', async () => {
    vi.mocked(forge.addLabel).mockRejectedValue(new Error('boom'));
    await applyImpactLabel(forge, 7, 'minor', '');
    expect(core.warning).toHaveBeenCalledTimes(1);
  });
});
