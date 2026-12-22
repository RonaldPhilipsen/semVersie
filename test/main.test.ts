// Tests for getImpactFromMergeRequest and run() in src/main.ts (ESM-compatible mocking)
import { SemanticVersion, Impact } from '../src/semver.js';
import type { Forge, MergeRequest } from '../src/forge/forge.js';

/** A fake Forge. Every method is a vi.fn; pass overrides for the ones a test needs. */
function fakeForge(overrides: Partial<Forge> = {}): Forge {
  return {
    name: 'Fake',
    getMergeRequestFromEvent: vi.fn(() => undefined),
    findMergeRequestForCommit: vi.fn(async () => undefined),
    listMergeRequestCommits: vi.fn(async () => []),
    listTagNames: vi.fn(async () => []),
    getEventCommitSha: vi.fn(() => undefined),
    getFileContent: vi.fn(async () => undefined),
    ensureLabels: vi.fn(async () => {}),
    addLabel: vi.fn(async () => {}),
    ...overrides,
  };
}

/** Make run() use this forge (or local git when forge is undefined), and stub local git. */
function mockForgeModules(forge: Forge | undefined, commits: any[] = []) {
  const getCommits = vi.fn(async () => commits);
  vi.doMock('../src/forge/select.js', () => ({
    resolveToken: () => (forge ? 'tok' : undefined),
    createForge: vi.fn(() => forge),
  }));
  vi.doMock('../src/git.js', () => ({
    getCommits,
    getFileContent: async () => undefined,
    getLatestTag: async () => undefined,
    getReleaseCandidates: async () => [],
  }));
  return { getCommits };
}

function mergeRequest(overrides: Partial<MergeRequest> = {}): MergeRequest {
  return {
    number: 1,
    title: 'chore: x',
    labels: [],
    merged: false,
    base: { ref: 'main', sha: 'b' },
    head: { ref: 'b', sha: 's' },
    ...overrides,
  };
}

function makeCore(getBooleanInput: (name: string) => boolean = () => false) {
  return {
    info: vi.fn(),
    debug: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    setFailed: vi.fn(),
    getInput: vi.fn(() => ''),
    getBooleanInput: vi.fn(getBooleanInput),
    setOutput: vi.fn(),
    summary: {
      addHeading: vi.fn(() => ({
        addTable: vi.fn(() => ({ addRaw: vi.fn(), write: vi.fn() })),
      })),
      write: vi.fn(),
    },
  } as any;
}

describe('getImpactFromMergeRequest - concise scenarios', () => {
  beforeEach(() => {
    vi.resetModules();
    // vi.doMock registrations outlive resetModules; drop the per-test ones.
    vi.doUnmock('../src/conventional_commits.js');
    vi.doUnmock('../src/forge/shared.js');
  });

  test('PR title impact can override higher commit impact and warns', async () => {
    const coreMock = {
      info: vi.fn(),
      debug: vi.fn(),
      warning: vi.fn(),
      error: vi.fn(),
      setFailed: vi.fn(),
    };
    const mockedGetConventionalImpact = vi
      .fn()
      .mockImplementationOnce(() => ({ type: 'chore', impact: Impact.PATCH }))
      .mockImplementationOnce(() => ({ type: 'feat', impact: Impact.MAJOR }));
    const mockedGetPrCommits = (vi.fn() as any).mockResolvedValue([
      { sha: 'x', title: 'feat!: break', body: undefined },
    ]);

    vi.doMock('@actions/core', () => coreMock);

    vi.doMock('../src/conventional_commits.js', () => ({
      getConventionalImpact: mockedGetConventionalImpact,
    }));

    const mod = await import('../src/main.js');
    const { getImpactFromMergeRequest } = mod;
    const pr = mergeRequest({ title: 'chore: trivial' });
    const res = await getImpactFromMergeRequest(pr, await mockedGetPrCommits());
    expect(res.finalImpact?.impact).toBe(Impact.PATCH);
    expect(res.warning).toBeDefined();
  });

  describe('run() behavior', () => {
    test('unparsable latest release -> setFailed', async () => {
      const coreMock = {
        info: vi.fn(),
        debug: vi.fn(),
        warning: vi.fn(),
        error: vi.fn(),
        setFailed: vi.fn(),
        getInput: vi.fn(),
        summary: {
          addHeading: vi.fn(() => ({
            addTable: vi.fn(() => ({ addRaw: vi.fn(), write: vi.fn() })),
          })),
          write: vi.fn(),
        },
      } as any;

      vi.resetModules();

      // This test covers local git mode. The forge path has its own tests
      // for tags that do not parse.
      vi.doMock('../src/forge/select.js', () => ({
        resolveToken: () => undefined,
        createForge: vi.fn(),
      }));
      vi.doMock('../src/git.js', () => ({
        getLatestTag: async () => ({ name: 'not-a-version' }),
        getCommits: async () => [],
        getFileContent: async () => undefined,
        getReleaseCandidates: async () => [],
      }));
      // mock core

      vi.doMock('@actions/core', () => coreMock);
      const mod = await import('../src/main.js');
      await mod.run();
      expect(coreMock.setFailed).toHaveBeenCalledWith(
        'Failed to parse version from previous release tag',
      );
    });

    test('no PR (direct push) -> falls back to commits since last tag', async () => {
      const coreMock = {
        info: vi.fn(),
        debug: vi.fn(),
        warning: vi.fn(),
        error: vi.fn(),
        setFailed: vi.fn(),
        getInput: vi.fn(() => ''),
        getBooleanInput: vi.fn(() => false),
        setOutput: vi.fn(),
        summary: {
          addHeading: vi.fn(() => ({
            addTable: vi.fn(() => ({ addRaw: vi.fn(), write: vi.fn() })),
          })),
          write: vi.fn(),
        },
      } as any;

      vi.resetModules();

      const forge = fakeForge({ listTagNames: async () => ['v1.2.3'] });
      const { getCommits } = mockForgeModules(forge, [
        { sha: 'abc1234', title: 'fix: something broke', body: undefined },
      ]);

      vi.doMock('../src/conventional_commits.js', () => ({
        getConventionalImpact: (obj: any) => {
          if (obj.title?.startsWith('fix:')) {
            return { type: 'fix', impact: 1 };
          }
          return undefined;
        },
        ParseConventionalTitle: () => undefined,
        ParseConventionalBody: () => undefined,
        TypeToImpactMapping: {},
      }));

      vi.doMock('@actions/core', () => coreMock);
      const mod = await import('../src/main.js');
      await mod.run();

      expect(coreMock.setFailed).not.toHaveBeenCalled();
      expect(coreMock.setOutput).toHaveBeenCalledWith('release', true);
      expect(coreMock.setOutput).toHaveBeenCalledWith('tag', 'v1.2.4');
      expect(coreMock.setOutput).toHaveBeenCalledWith('version', '1.2.4');
      expect(getCommits).toHaveBeenCalledWith('v1.2.3', 'HEAD');
    });

    test('forge mode without merge request and tag uses HEAD~100', async () => {
      const coreMock = {
        info: vi.fn(),
        debug: vi.fn(),
        warning: vi.fn(),
        error: vi.fn(),
        setFailed: vi.fn(),
        getInput: vi.fn(() => ''),
        getBooleanInput: vi.fn(() => false),
        setOutput: vi.fn(),
        summary: {
          addHeading: vi.fn(() => ({
            addTable: vi.fn(() => ({ addRaw: vi.fn(), write: vi.fn() })),
          })),
          write: vi.fn(),
        },
      } as any;

      vi.resetModules();
      const forge = fakeForge({ listTagNames: async () => [] });
      const { getCommits } = mockForgeModules(forge, []);
      vi.doMock('@actions/core', () => coreMock);
      const mod = await import('../src/main.js');
      await mod.run();

      expect(getCommits).toHaveBeenCalledWith('HEAD~100', 'HEAD');
    });

    test('happy path -> outputs tag and version', async () => {
      const coreMock = {
        info: vi.fn(),
        debug: vi.fn(),
        warning: vi.fn(),
        error: vi.fn(),
        setFailed: vi.fn(),
        getInput: vi.fn(() => ''),
        getBooleanInput: vi.fn(() => false),
        setOutput: vi.fn(),
        summary: {
          addHeading: vi.fn(() => ({
            addTable: vi.fn(() => ({ addRaw: vi.fn(), write: vi.fn() })),
          })),
          write: vi.fn(),
        },
      } as any;

      vi.resetModules();

      const pr = mergeRequest({ number: 5, title: 'chore: x' });

      // mock the forge and conventional_commits and patch core

      mockForgeModules(
        fakeForge({
          listTagNames: async () => ['v1.2.3'],
          getMergeRequestFromEvent: () => pr,
        }),
      );

      vi.doMock('../src/conventional_commits.js', () => ({
        getConventionalImpact: () => ({ type: 'fix', impact: Impact.PATCH }),
      }));

      vi.doMock('@actions/core', () => coreMock);
      const mod = await import('../src/main.js');
      await mod.run();

      // bumped from v1.2.3 with impact 1 (PATCH) => 1.2.4
      expect(coreMock.setOutput).toHaveBeenCalledWith('tag', 'v1.2.4');
      expect(coreMock.setOutput).toHaveBeenCalledWith('version', '1.2.4');
      expect(coreMock.setOutput).toHaveBeenCalledWith(
        'version-pep-440',
        '1.2.4',
      );
    });

    test('pr with release-candidate label sets prerelease and outputs rc index', async () => {
      const coreMock = {
        info: vi.fn(),
        debug: vi.fn(),
        warning: vi.fn(),
        error: vi.fn(),
        setFailed: vi.fn(),
        getInput: vi.fn(() => ''),
        getBooleanInput: vi.fn(() => false),
        setOutput: vi.fn(),
        summary: {
          addHeading: vi.fn(() => ({
            addTable: vi.fn(() => ({ addRaw: vi.fn(), write: vi.fn() })),
          })),
          write: vi.fn(),
        },
      } as any;

      vi.resetModules();

      const pr = mergeRequest({
        number: 42,
        title: 'feat: new',
        labels: ['release-candidate'],
      });

      // mock the forge to provide baseline v1.0.0 and existing rc tags for 1.0.1

      mockForgeModules(
        fakeForge({
          listTagNames: async () => ['v1.0.0', 'v1.0.1-rc.0', 'v1.0.1-rc.1'],
          getMergeRequestFromEvent: () => pr,
        }),
      );

      // mock conventional_commits to give a PATCH impact (1)

      vi.doMock('../src/conventional_commits.js', () => ({
        getConventionalImpact: () => ({ type: 'fix', impact: Impact.PATCH }),
      }));

      vi.doMock('@actions/core', () => coreMock);

      const mod = await import('../src/main.js');

      await mod.run();

      // Expect that the produced tag is a prerelease containing an rc index
      const calls = coreMock.setOutput.mock.calls.map((c: any[]) => c[1]);
      const tag = calls.find(
        (c: string) => typeof c === 'string' && c.startsWith('v'),
      );
      expect(tag).toMatch(/-rc[0-9]+$/);
    });

    test('SemanticVersion.nextRcIndex returns the next index for existing RCs', () => {
      const base = new SemanticVersion(1, 0, 1);
      const tags = ['v1.0.1-rc.0', 'v1.0.1-rc.1'];
      const next = SemanticVersion.nextRcIndex(base, tags);
      expect(next).toBe(2);
    });

    test('add-pr-label enabled calls applyImpactLabel', async () => {
      const applyImpactLabel = vi.fn();

      const coreMock = {
        info: vi.fn(),
        debug: vi.fn(),
        warning: vi.fn(),
        error: vi.fn(),
        setFailed: vi.fn(),
        getInput: vi.fn(() => ''),
        getBooleanInput: vi.fn((name: string) => {
          if (name === 'add-pr-label') return true;
          if (name === 'label-prefix') return true;
          return false;
        }),
        setOutput: vi.fn(),
        summary: {
          addHeading: vi.fn(() => ({
            addTable: vi.fn(() => ({ addRaw: vi.fn(), write: vi.fn() })),
          })),
          write: vi.fn(),
        },
      } as any;

      vi.resetModules();

      const pr = mergeRequest({ number: 10, title: 'feat: new feature' });
      const forge = fakeForge({
        listTagNames: async () => ['v1.0.0'],
        getMergeRequestFromEvent: () => pr,
      });
      mockForgeModules(forge);
      vi.doMock('../src/forge/shared.js', async (importOriginal) => ({
        ...(await importOriginal<typeof import('../src/forge/shared.js')>()),
        applyImpactLabel,
      }));

      vi.doMock('../src/conventional_commits.js', () => ({
        getConventionalImpact: () => ({ type: 'feat', impact: Impact.MINOR }),
      }));

      vi.doMock('@actions/core', () => coreMock);
      const mod = await import('../src/main.js');
      await mod.run();

      // Verify that label functions were called
      expect(applyImpactLabel).toHaveBeenCalledWith(
        forge,
        10,
        'minor',
        'semVersie:',
      );
    });

    test('add-pr-label with NOIMPACT adds no-impact label', async () => {
      const applyImpactLabel = vi.fn();

      const coreMock = {
        info: vi.fn(),
        debug: vi.fn(),
        warning: vi.fn(),
        error: vi.fn(),
        setFailed: vi.fn(),
        getInput: vi.fn(() => ''),
        getBooleanInput: vi.fn((name: string) => {
          if (name === 'add-pr-label') return true;
          return false;
        }),
        setOutput: vi.fn(),
        summary: {
          addHeading: vi.fn(() => ({
            addTable: vi.fn(() => ({ addRaw: vi.fn(), write: vi.fn() })),
          })),
          write: vi.fn(),
        },
      } as any;

      vi.resetModules();

      const pr = mergeRequest({ number: 42, title: 'docs: update readme' });
      const forge = fakeForge({
        listTagNames: async () => ['v1.0.0'],
        getMergeRequestFromEvent: () => pr,
      });
      mockForgeModules(forge);
      vi.doMock('../src/forge/shared.js', async (importOriginal) => ({
        ...(await importOriginal<typeof import('../src/forge/shared.js')>()),
        applyImpactLabel,
      }));

      vi.doMock('../src/conventional_commits.js', () => ({
        getConventionalImpact: () => ({
          type: 'docs',
          impact: Impact.NOIMPACT,
        }),
      }));

      vi.doMock('@actions/core', () => coreMock);
      const mod = await import('../src/main.js');
      await mod.run();

      // Verify that label functions were called with no-impact
      expect(applyImpactLabel).toHaveBeenCalledWith(forge, 42, 'noimpact', '');
    });

    test('run_forge fails with no outputs when the tag list fails', async () => {
      const coreMock = makeCore();
      vi.resetModules();
      mockForgeModules(
        fakeForge({
          listTagNames: vi.fn(async () => {
            throw new Error('401');
          }),
          getMergeRequestFromEvent: () =>
            mergeRequest({ title: 'feat: x', merged: true }),
        }),
      );
      vi.doMock('@actions/core', () => coreMock);
      const mod = await import('../src/main.js');
      await mod.run();

      expect(coreMock.setFailed).toHaveBeenCalledWith('Error: 401');
      expect(coreMock.setOutput).not.toHaveBeenCalled();
    });

    test('run_forge starts from v0.0.0 for an empty tag list', async () => {
      const coreMock = makeCore();
      vi.resetModules();
      mockForgeModules(
        fakeForge({
          listTagNames: async () => [],
          getMergeRequestFromEvent: () =>
            mergeRequest({ title: 'feat: x', merged: true }),
        }),
      );
      vi.doMock('@actions/core', () => coreMock);
      const mod = await import('../src/main.js');
      await mod.run();

      expect(coreMock.setFailed).not.toHaveBeenCalled();
      expect(coreMock.setOutput).toHaveBeenCalledWith('tag', 'v0.1.0');
      expect(coreMock.setOutput).toHaveBeenCalledWith('release', true);
    });

    test('run_forge fails with no outputs when no tag parses as a release', async () => {
      const coreMock = makeCore();
      vi.resetModules();
      mockForgeModules(
        fakeForge({
          listTagNames: async () => ['v1.5', 'v1.4', 'release-2.1.0'],
          getMergeRequestFromEvent: () =>
            mergeRequest({ title: 'fix: y', merged: true }),
        }),
      );
      vi.doMock('@actions/core', () => coreMock);
      const mod = await import('../src/main.js');
      await mod.run();

      expect(coreMock.setFailed).toHaveBeenCalledTimes(1);
      const message = coreMock.setFailed.mock.calls[0][0] as string;
      expect(message).toContain('v1.5');
      expect(message).toContain('release-2.1.0');
      expect(coreMock.setOutput).not.toHaveBeenCalled();
    });

    test('run_forge starts from v0.0.0 when no tag looks like a version', async () => {
      const coreMock = makeCore();
      vi.resetModules();
      mockForgeModules(
        fakeForge({
          listTagNames: async () => ['nightly', 'latest'],
          getMergeRequestFromEvent: () =>
            mergeRequest({ title: 'fix: y', merged: true }),
        }),
      );
      vi.doMock('@actions/core', () => coreMock);
      const mod = await import('../src/main.js');
      await mod.run();

      expect(coreMock.setFailed).not.toHaveBeenCalled();
      expect(coreMock.setOutput).toHaveBeenCalledWith('tag', 'v0.0.1');
    });

    test('run_forge names only the tags that look like a version', async () => {
      const coreMock = makeCore();
      vi.resetModules();
      mockForgeModules(
        fakeForge({
          listTagNames: async () => ['nightly', 'v1.4'],
          getMergeRequestFromEvent: () =>
            mergeRequest({ title: 'fix: y', merged: true }),
        }),
      );
      vi.doMock('@actions/core', () => coreMock);
      const mod = await import('../src/main.js');
      await mod.run();

      const message = coreMock.setFailed.mock.calls[0][0] as string;
      expect(message).toContain('v1.4');
      expect(message).not.toContain('nightly');
      expect(coreMock.setOutput).not.toHaveBeenCalled();
    });

    test('run_forge names at most five tags when no tag parses', async () => {
      const coreMock = makeCore();
      vi.resetModules();
      const names = ['1.1', '1.2', '1.3', '1.4', '1.5', '1.6', '1.7'];
      mockForgeModules(
        fakeForge({
          listTagNames: async () => names,
          getMergeRequestFromEvent: () =>
            mergeRequest({ title: 'fix: y', merged: true }),
        }),
      );
      vi.doMock('@actions/core', () => coreMock);
      const mod = await import('../src/main.js');
      await mod.run();

      const message = coreMock.setFailed.mock.calls[0][0] as string;
      expect(message).toContain('1.5');
      expect(message).not.toContain('1.6');
      expect(message).toContain('2 more');
      expect(coreMock.setOutput).not.toHaveBeenCalled();
    });

    test('run_forge starts from v0.0.0 when every tag is a prerelease', async () => {
      const coreMock = makeCore();
      vi.resetModules();
      mockForgeModules(
        fakeForge({
          listTagNames: async () => ['v0.1.0-rc0', 'v0.1.0-rc1'],
          getMergeRequestFromEvent: () =>
            mergeRequest({ title: 'feat: x', merged: true }),
        }),
      );
      vi.doMock('@actions/core', () => coreMock);
      const mod = await import('../src/main.js');
      await mod.run();

      expect(coreMock.setFailed).not.toHaveBeenCalled();
      expect(coreMock.setOutput).toHaveBeenCalledWith('tag', 'v0.1.0');
    });

    test('run_forge picks the latest release tag from an unordered list', async () => {
      const coreMock = makeCore();
      vi.resetModules();
      mockForgeModules(
        fakeForge({
          listTagNames: async () => [
            'v1.2.0',
            'latest',
            'v1.10.0',
            'v2.0.0-rc0',
          ],
          getMergeRequestFromEvent: () =>
            mergeRequest({ title: 'fix: y', merged: true }),
        }),
      );
      vi.doMock('@actions/core', () => coreMock);
      const mod = await import('../src/main.js');
      await mod.run();

      expect(coreMock.setFailed).not.toHaveBeenCalled();
      expect(coreMock.setOutput).toHaveBeenCalledWith('tag', 'v1.10.1');
    });

    test('run_forge numbers a release candidate from the tag list', async () => {
      const coreMock = makeCore();
      vi.resetModules();
      mockForgeModules(
        fakeForge({
          listTagNames: async () => ['v1.0.0', 'v1.1.0-rc0'],
          getMergeRequestFromEvent: () =>
            mergeRequest({
              title: 'feat: z',
              merged: false,
              labels: ['release-candidate'],
            }),
        }),
      );
      vi.doMock('@actions/core', () => coreMock);
      const mod = await import('../src/main.js');
      await mod.run();

      expect(coreMock.setFailed).not.toHaveBeenCalled();
      expect(coreMock.setOutput).toHaveBeenCalledWith('tag', 'v1.1.0-rc1');
      expect(coreMock.setOutput).toHaveBeenCalledWith('prerelease', true);
    });

    test('run_forge calls listTagNames once', async () => {
      const coreMock = makeCore();
      vi.resetModules();
      const listTagNames = vi.fn(async () => ['v1.0.0', 'v1.1.0-rc0']);
      mockForgeModules(
        fakeForge({
          listTagNames,
          getMergeRequestFromEvent: () =>
            mergeRequest({
              title: 'feat: z',
              merged: false,
              labels: ['release-candidate'],
            }),
        }),
      );
      vi.doMock('@actions/core', () => coreMock);
      const mod = await import('../src/main.js');
      await mod.run();

      expect(listTagNames).toHaveBeenCalledTimes(1);
    });

    test('run_forge logs the forge name', async () => {
      const coreMock = makeCore();
      vi.resetModules();
      mockForgeModules(
        fakeForge({
          name: 'Forgejo',
          listTagNames: async () => ['v1.0.0'],
          getMergeRequestFromEvent: () =>
            mergeRequest({ title: 'fix: y', merged: true }),
        }),
      );
      vi.doMock('@actions/core', () => coreMock);
      const mod = await import('../src/main.js');
      await mod.run();

      expect(coreMock.info).toHaveBeenCalledWith(
        expect.stringContaining('Forgejo'),
      );
    });
  });
});

// Ensure any release notes file created by tests is cleaned up
import { access, unlink } from 'fs/promises';
import { constants } from 'fs';

afterEach(async () => {
  const path = './release-notes.md';
  try {
    await access(path, constants.F_OK);
    // If file exists, remove it
    await unlink(path);
  } catch {
    // ignore if file does not exist or cannot be removed
  }
});
