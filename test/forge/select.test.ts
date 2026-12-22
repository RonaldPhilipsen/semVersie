import { createForge, resolveToken } from '../../src/forge/select.js';

const inputs: Record<string, string> = {};

vi.mock('@actions/core', () => ({
  getInput: (name: string) => inputs[name] ?? '',
}));

vi.mock('@actions/github', () => ({
  context: { repo: { owner: 'o', repo: 'r' }, payload: {} },
  getOctokit: () => ({ rest: {}, paginate: vi.fn() }),
}));

function setInputs(values: Record<string, string>) {
  for (const key of Object.keys(inputs)) delete inputs[key];
  Object.assign(inputs, values);
}

describe('resolveToken', () => {
  beforeEach(() => setInputs({}));

  test('prefers github-token over token', () => {
    setInputs({ 'github-token': 'old', token: 'new' });
    expect(resolveToken({})).toBe('old');
  });

  test('uses token when github-token is empty', () => {
    setInputs({ 'github-token': '', token: 'new' });
    expect(resolveToken({})).toBe('new');
  });

  test('treats a whitespace-only value as empty', () => {
    setInputs({ 'github-token': '   ', token: '' });
    expect(resolveToken({ FORGEJO_TOKEN: '  ', GITHUB_TOKEN: 'g' })).toBe('g');
  });

  test('falls back to FORGEJO_TOKEN, then GITHUB_TOKEN', () => {
    expect(resolveToken({ FORGEJO_TOKEN: 'f', GITHUB_TOKEN: 'g' })).toBe('f');
    expect(resolveToken({ GITHUB_TOKEN: 'g' })).toBe('g');
  });

  test('returns undefined without a token', () => {
    expect(resolveToken({})).toBeUndefined();
  });
});

describe('createForge', () => {
  test('selects Forgejo when FORGEJO_ACTIONS is true', () => {
    const env = {
      FORGEJO_ACTIONS: 'true',
      GITHUB_API_URL: 'https://forge.example/api/v1',
      GITHUB_REPOSITORY: 'o/r',
    };
    expect(createForge('t', env).name).toBe('Forgejo');
  });

  test('selects GitHub otherwise', () => {
    expect(createForge('t', {}).name).toBe('GitHub');
    expect(createForge('t', { FORGEJO_ACTIONS: 'false' }).name).toBe('GitHub');
  });
});
