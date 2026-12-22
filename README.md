<img src="docs/resources/logo/semversie-final.svg" alt="Versie banner" width="100%" />

# semVersie

`[vɛrzi]` Is the dutch word for version,

This project calculates semantic-version bumps (major/minor/patch) from
conventional-commit style pull requests and can be used in a GitHub Actions or
Forgejo Actions workflow to automatically determine the next release version.

We explicitly try to keep things simple by having the user deal with the
intricacies of the actual release process, this keeps the action relatively lean
and understandable without limiting the useability to a few languages.

## Usage (GitHub Actions and Forgejo Actions)

The action supports two trigger approaches: `on: pull_request` and `on: push`.
Use whichever fits your workflow.

### Triggering on pull request

Triggering the workflow is to be done `on: pull_request` with the following
various recommended types:

```yaml
on:
  pull_request:
    types:
      - opened
      - closed
      - edited
      - labeled
      - unlabeled
      - synchronize
    branches:
      - main
```

This workflow snippet runs the action and exposes the computed version as a job
output:

```yaml
permissions:
  contents: write

jobs:
  version:
    name: semVersie
    runs-on: ubuntu-latest
    permissions:
      contents: write
    outputs:
      version: ${{ steps.version.outputs.version }}
    steps:
      - name: Calculate version
        id: semVersie
        uses: RonaldPhilipsen/semVersie@vX.Y.Z
        with:
          # Optional: pass build metadata (e.g. commit SHA)
          build-metadata: ${{ github.sha }}
```

#### With PR Labels

To automatically label PRs with their version impact, you will need extra
permissions:

```yaml
permissions:
  contents: write
  pull-requests: write # Required for adding the labels to the PR
  issues: write # Required for adding labels to the repository

jobs:
  version:
    name: semVersie
    runs-on: ubuntu-latest
    steps:
      - name: Calculate version and label PR
        uses: RonaldPhilipsen/semVersie@vX.Y.Z
        with:
          add-pr-label: true
          # Optional: Enable or disable the "semVersie:" prefix of the labels
          label-prefix: false
```

Please note that running this action from a non-fixed version is _not_ supported

### Triggering on push to main

As an alternative to `on: pull_request`, you can trigger the action on every
push to `main`. The action inspects merged PRs between the last tag and the
current commit to determine the version bump.

```yaml
on:
  push:
    branches:
      - main
```

Use the `release` output to gate your release job — the action only sets it to
`true` when there are unreleased merged PRs with a version-bumping title:

```yaml
permissions: {}

jobs:
  version:
    name: semVersie
    runs-on: ubuntu-latest
    permissions:
      contents: read
    outputs:
      release: ${{ steps.semVersie.outputs.release }}
      tag: ${{ steps.semVersie.outputs.tag }}
      version: ${{ steps.semVersie.outputs.version }}
      release-notes: ${{ steps.semVersie.outputs.release-notes }}
    steps:
      - uses: actions/checkout@v4
      - name: Calculate version
        id: semVersie
        uses: RonaldPhilipsen/semVersie@vX.Y.Z

  release:
    name: Create Release
    needs: version
    runs-on: ubuntu-latest
    permissions:
      contents: write
    if: needs.version.outputs.release == 'true'
    steps:
      - uses: actions/checkout@v4
      - name: Create GitHub Release
        env:
          GH_TOKEN: ${{ github.token }}
        run: |
          gh release create "${{ needs.version.outputs.tag }}" \
            --title "${{ needs.version.outputs.tag }}" \
            --notes "${{ needs.version.outputs.release-notes }}"
```

### Forgejo Actions

The action also runs on Forgejo Actions. The minimum Forgejo Runner version is
v7.0.0. Older runners do not set `FORGEJO_ACTIONS`, so the action cannot detect
Forgejo on them. On a runner that sets `FORGEJO_ACTIONS=true`, the action talks
to the Forgejo API. On any other runner, it talks to the GitHub API. The action
writes the selected forge to the log.

The triggers, the outputs, the PR labels (`add-pr-label`), and the release
candidates (the `release-candidate` label) work the same as on GitHub. Forgejo
needs the full URL of the action in `uses:`:

```yaml
- uses: actions/checkout@v4
- name: Calculate version
  id: semVersie
  uses: https://github.com/RonaldPhilipsen/semVersie@vX.Y.Z
```

You can use one of two sources for the action:

- `https://github.com/RonaldPhilipsen/semVersie@vX.Y.Z` is the GitHub mirror.
- `https://git.rphilipsen.nl/ronald245/semVersie@vX.Y.Z` is the Forgejo host.

Both sources have the same tags.

As on GitHub, semVersie does not create the release. You do that in a later
step.

### Inputs

| Input                  | Description                                                                                      | Required | Default                                                                                                            |
| ---------------------- | ------------------------------------------------------------------------------------------------ | -------- | ------------------------------------------------------------------------------------------------------------------ |
| `token`                | Token for API access to the forge (GitHub or Forgejo)                                            | No       | `${{ github.token }}`                                                                                              |
| `github-token`         | Deprecated, use `token`. If set, it wins over `token`.                                           | No       | (empty)                                                                                                            |
| `build-metadata`       | Build metadata to include in the semver                                                          | No       | (empty)                                                                                                            |
| `release-notes-format` | Format to fill in for the release notes generation                                               | No       | `<INSERT_RELEASE_NOTES_HERE>` key will be replaced with release notes, [example](docs/resources/release-format.md) |
| `add-pr-label`         | Whether to add a label to the PR indicating the version impact                                   | No       | `false`                                                                                                            |
| `label-prefix`         | Whether to add the "semVersie:" prefix to PR labels (e.g., "semVersie:minor" instead of "minor") | No       | `true`                                                                                                             |

> **Note:** The `token` input has a default value and typically does not need to
> be specified. The action uses the first non-empty value of: the `github-token`
> input, the `token` input, the `FORGEJO_TOKEN` environment variable, and the
> `GITHUB_TOKEN` environment variable. Without a token, the action uses local
> git, writes `release-notes.md`, and sets no outputs. To force local git mode,
> set both the `token` and `github-token` inputs to an empty string. Also make
> sure that the job has no `FORGEJO_TOKEN` or `GITHUB_TOKEN` environment
> variable. Setting only `github-token` to empty is not enough, because `token`
> has a default.
>
> If the call that lists the tags fails, the action fails and sets no outputs. A
> 401 or a 500 is an example of a failure. A repository without tags is not a
> failure. The action starts from v0.0.0.

### outputs

| Output               | Description                                                                                   | Example                                                                         |
| -------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `release`            | Boolean indicating whether a new release should be created                                    | `true`                                                                          |
| `release-notes`      | Generated release notes in markdown                                                           | See [example](https://github.com/RonaldPhilipsen/semVersie/releases/tag/v1.0.3) |
| `release-notes-file` | Generated release notes in markdown, dumped to a file on disk, useful for large release notes |                                                                                 |
| `prerelease`         | Boolean indicating whether the created release is a prerelease                                | `false`                                                                         |
| `tag`                | The semantic version in `tag` format,                                                         | `v1.2.3-rc0`                                                                    |
| `version`            | The semantic version in `semver` format,                                                      | `1.2.3-rc.0`                                                                    |
| `version-pep-440`    | The semantic version in `pep-440` format,                                                     | `1.2.3rc0`                                                                      |

## Development

The project uses Node.js for tests/build. Useful scripts (from `package.json`):

- npm run build — build the distribution with tsdown
- npm test — run tests
- npm run lint — run ESLint

## Contributing

Contributions are welcome. Please open issues or pull requests on the GitHub
repository. Follow the conventional commits format for PR titles so the tool can
infer versions correctly.
