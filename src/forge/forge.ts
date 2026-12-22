import type { Commit } from '../git.js';

export type MergeRequest = {
  number: number;
  title: string;
  body?: string; // a BREAKING CHANGE in the body raises the impact
  labels: string[]; // label names
  merged: boolean;
  base: { sha: string; ref: string };
  head: { sha: string; ref: string };
};

export type LabelSpec = { name: string; color: string; description: string };

export interface Forge {
  readonly name: string; // 'GitHub', 'Forgejo'. Used in log messages.

  /** The commit of the event that started the run. */
  getEventCommitSha(): string | undefined;

  /** The merge request in the event payload, if the event has one. */
  getMergeRequestFromEvent(): MergeRequest | undefined;

  /** The merge request that brought this commit in. undefined if none. */
  findMergeRequestForCommit(sha: string): Promise<MergeRequest | undefined>;

  listMergeRequestCommits(number: number): Promise<Commit[]>;

  /** All tag names of the repository, in any order. */
  listTagNames(): Promise<string[]>;

  /** File content from the repository. undefined if the file is not found. */
  getFileContent(path: string, ref?: string): Promise<string | undefined>;

  /** Create the labels that the repository does not have yet. */
  ensureLabels(labels: LabelSpec[]): Promise<void>;

  addLabel(mergeRequestNumber: number, label: string): Promise<void>;
}
