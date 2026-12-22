import * as core from '@actions/core';

import type { Forge } from './forge.js';
import { createForgejoForge } from './forgejo.js';
import { createGitHubForge } from './github.js';

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** First value that is not empty: github-token, token, FORGEJO_TOKEN,
 *  GITHUB_TOKEN. */
export function resolveToken(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const input = (name: string) =>
    nonEmpty(core.getInput(name, { required: false, trimWhitespace: true }));
  return (
    input('github-token') ??
    input('token') ??
    nonEmpty(env.FORGEJO_TOKEN) ??
    nonEmpty(env.GITHUB_TOKEN)
  );
}

/** Forgejo if env.FORGEJO_ACTIONS === 'true', otherwise GitHub. */
export function createForge(
  token: string,
  env: NodeJS.ProcessEnv = process.env,
): Forge {
  return env.FORGEJO_ACTIONS === 'true'
    ? createForgejoForge({ token, env })
    : createGitHubForge({ token });
}
