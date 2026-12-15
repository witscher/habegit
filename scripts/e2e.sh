#!/usr/bin/env bash
# End-to-end git protocol test against a habegit instance.
#   HABEGIT_URL=https://habegit.davebuilds.net HABEGIT_TOKEN=hbg_… OWNER=david scripts/e2e.sh
# Creates (via push-to-create) and deletes a temporary repository.
set -euo pipefail
# never hand the test token to a credential helper (osxkeychain would store it or block on a dialog)
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=credential.helper GIT_CONFIG_VALUE_0= GIT_TERMINAL_PROMPT=0
URL="${HABEGIT_URL:-http://localhost:8787}"; URL="${URL%/}"
: "${HABEGIT_TOKEN:?set HABEGIT_TOKEN}"; : "${OWNER:?set OWNER (your username)}"
NAME="e2e-$(date +%s)"
HOSTPART="${URL#*://}"; SCHEME="${URL%%://*}"
REMOTE="$SCHEME://x:$HABEGIT_TOKEN@$HOSTPART/git/$OWNER/$NAME.git"
API() { curl -fsS -H "Authorization: Bearer $HABEGIT_TOKEN" -H 'content-type: application/json' "$@"; }
W="$(mktemp -d)"; trap 'rm -rf "$W"; API -X DELETE "$URL/api/v1/repos/$OWNER/$NAME" >/dev/null 2>&1 || true' EXIT
ok() { printf '  ✔ %s\n' "$1"; }
check() { if eval "$1" >/dev/null 2>&1; then ok "$2"; else printf '  ✘ %s\n' "$2"; exit 1; fi; }
cd "$W"
echo "== source repository"
git clone -q --bare https://github.com/octocat/Spoon-Knife.git src.git
git clone -q src.git work && cd work && git config user.email e2e@test && git config user.name e2e
for i in 1 2 3; do echo "line $i" >> notes.txt; git add notes.txt; git commit -qm "commit $i"; done
git tag -a v1 -m "tag v1"
echo "== push (push-to-create)"; git push -q "$REMOTE" --all && git push -q "$REMOTE" --tags && ok "pushed"
cd "$W"
for v in 2 0; do
  echo "== protocol v$v"
  git -c protocol.version=$v clone -q "$REMOTE" c$v && git -C c$v fsck --full >/dev/null 2>&1 && ok "clone + fsck"
  [ "$(git -C c$v rev-parse HEAD)" = "$(git -C work rev-parse HEAD)" ] && ok "HEAD matches"
  git -c protocol.version=$v clone -q --depth 1 "$REMOTE" s$v && [ "$(git -C s$v rev-list --count HEAD)" = 1 ] && ok "shallow clone"
  git -C s$v -c protocol.version=$v fetch -q --unshallow && git -C s$v fsck >/dev/null 2>&1 && ok "unshallow"
done
git clone -q --filter=blob:none "$REMOTE" partial && ok "partial clone"
echo "== incremental push/fetch"
cd work && echo more >> notes.txt && git commit -qam "commit 4" && git push -q "$REMOTE" HEAD && cd ../c2 && git fetch -q && [ "$(git rev-parse origin/HEAD 2>/dev/null || git rev-parse origin/main)" = "$(git -C ../work rev-parse HEAD)" ] && ok "fetch picks up new commit"
echo "== merge request via push option"
cd ../work && git switch -q -c e2e-feature && echo feature > feature.txt && git add . && git commit -qm "feature" \
  && git push -q -o mr.create -o mr.title="e2e MR" "$REMOTE" HEAD 2>/dev/null
MR=$(API "$URL/api/v1/repos/$OWNER/$NAME/merge_requests" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).merge_requests[0].number))')
API -X POST "$URL/api/v1/repos/$OWNER/$NAME/merge_requests/$MR/merge" -d '{"method":"merge"}' >/dev/null && ok "MR !$MR created and merged"
echo "== private branches"
API -X PATCH "$URL/api/v1/repos/$OWNER/$NAME" -d '{"visibility":"public","private_branches":["secret/*"]}' >/dev/null
git switch -q -c secret/x && echo s > s.txt && git add . && git commit -qm secret && git push -q "$REMOTE" HEAD
# anonymous = without the global git config (it may contain the habeGit include file that sends the token)
ANON="$SCHEME://$HOSTPART/git/$OWNER/$NAME.git"
# local dev treats tokenless requests as the dev user unless they ask to be anonymous
ANONHDR=""; case "$HOSTPART" in localhost*|127.0.0.1*) ANONHDR="x-habegit-dev-anon: 1" ;; esac
REFS_ANON="$(GIT_CONFIG_GLOBAL=/dev/null git ${ANONHDR:+-c "http.extraHeader=$ANONHDR"} ls-remote "$ANON")"; REFS_TOK="$(git -c http.extraHeader="X-Habegit-Token: $HABEGIT_TOKEN" ls-remote "$ANON")"
check '[[ "$REFS_ANON" != *secret/x* ]]' "private branch hidden from anonymous ls-remote"
git init -q ../anon
check '! GIT_CONFIG_GLOBAL=/dev/null git ${ANONHDR:+-c "http.extraHeader=$ANONHDR"} -C ../anon fetch -q "$ANON" "$(git rev-parse HEAD)"' "private commit not fetchable anonymously"
check '[[ "$REFS_TOK" == *secret/x* ]]' "private branch visible with token"
echo "All checks passed."
