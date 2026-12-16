#!/usr/bin/env bash
# Create a release on Forgejo, with the files in the arguments as downloads,
# and copy it to GitHub. The push mirror copies the tag, but not the release.
#
# Environment:
#   TAG, NOTES, PRERELEASE  from semVersie
#   TOKEN                   token of the Forgejo job
#   GH_RELEASE_TOKEN        GitHub token with write access to the contents of
#                           the repository. Without it, GitHub gets no release.
set -euo pipefail

api="${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}"
body() {
  jq -n --arg sha "$GITHUB_SHA" '{tag_name: env.TAG, name: env.TAG, body: env.NOTES,
    target_commitish: $sha, prerelease: (env.PRERELEASE == "true")}'
}

id="$(body | curl -fsS -H "Authorization: token $TOKEN" -H 'Content-Type: application/json' \
  --data @- "$api/releases" | jq -r .id)"
for file in "$@"; do
  curl -fsS -H "Authorization: token $TOKEN" -F "attachment=@$file" \
    "$api/releases/$id/assets?name=$(basename "$file")" >/dev/null
done
echo "Created $TAG on Forgejo"

if [[ -z "${GH_RELEASE_TOKEN:-}" ]]; then
  echo "::warning::GH_RELEASE_TOKEN is not set, so GitHub does not get this release"
  exit 0
fi

github="https://api.github.com/repos/RonaldPhilipsen/${GITHUB_REPOSITORY#*/}"
gh_api() {
  curl -sS -H "Authorization: Bearer $GH_RELEASE_TOKEN" -H 'Accept: application/vnd.github+json' "$@"
}
# Without the tag, GitHub would create it on the wrong commit.
for _ in $(seq 60); do
  sha="$(gh_api "$github/commits/$TAG" | jq -r '.sha // empty')"
  [[ -z "$sha" ]] || break
  echo "Waiting for the push mirror to copy $TAG"
  sleep 10
done
want="$(git ls-remote "$GITHUB_SERVER_URL/$GITHUB_REPOSITORY.git" "refs/tags/$TAG" "refs/tags/$TAG^{}" | tail -1 | cut -f1)"
[[ -n "$sha" && "$sha" == "$want" ]] || { echo "::error::$TAG on GitHub is '$sha', expected '$want'"; exit 1; }
upload="$(body | gh_api --fail-with-body --data @- "$github/releases" | jq -r '.upload_url | sub("{.*"; "")')"
for file in "$@"; do
  gh_api --fail-with-body -H 'Content-Type: application/octet-stream' --data-binary "@$file" \
    "$upload?name=$(basename "$file")" >/dev/null
done
echo "Copied $TAG to GitHub"
