#!/bin/bash
# Builds the Minecraft 26.3 (protocol 777) packages Mindcraft runs on, from the community pull requests that add 26.3
# to PrismarineJS (none of it is released on npm yet), and packs them as tarballs that package.json installs:
#
#   minecraft-data-3.120.0-red263.tgz      node-minecraft-data 3.120.0 with the data of PrismarineJS/minecraft-data
#                                          #1345 (on #1301 on #1300), #1346 (already in #1345), #1353 and #1354 (ported
#                                          onto #1345's layout, patches/), then #1366 merged
#   minecraft-protocol-1.68.0-red263.tgz   node-minecraft-protocol #1553 (= #1532 + #1538 entityDelta + master)
#   mineflayer-4.39.1-red263.tgz           mineflayer #4206 (has #4194) + master (4.39.1) + #4245
#   prismarine-chunk-1.41.0-red263.tgz     prismarine-chunk #347 (26.2/26.3 chunks, byte-array light masks) + master
#
# Every pull request is pinned to the commit it was built from (PINS below), so a later push to one does not change the
# build. The checkouts go in $VENDOR (default /Users/talon/red/minecraft/vendor), the tarballs in $VENDOR/dist.
# Run it with no arguments; it starts from scratch for a package whose checkout is missing and rebuilds the rest.
# Then, in the mindcraft folder: rm -rf node_modules/{mineflayer,minecraft-protocol,minecraft-data,prismarine-chunk}
# and npm install (package-lock.json is not tracked; delete its entries for these four if their tarballs changed).
set -euo pipefail
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
HERE="$(cd "$(dirname "$0")" && pwd)"
VENDOR="${VENDOR:-/Users/talon/red/minecraft/vendor}"
DIST="$VENDOR/dist"
mkdir -p "$VENDOR" "$DIST"
GIT=(git -c user.email=red@randall.local -c user.name="Red (coder)" -c advice.detachedHead=false)

# repo  ref-name  pull-request-or-branch  commit
PINS=(
  "minecraft-data pr1345 pull/1345/head 312f3cada17a"
  "minecraft-data pr1366 pull/1366/head d96cc4a30aa2"
  "node-minecraft-data base refs/tags/3.120.0 d5aca53"
  "node-minecraft-protocol pr1553 pull/1553/head 3473413d32ee"
  "mineflayer pr4206 pull/4206/head ad4af12611fd"
  "mineflayer pr4245 pull/4245/head a265a764ce54"
  "mineflayer master master 34bcfd254585"
  "prismarine-chunk pr347 pull/347/head a96fd7050163"
  "prismarine-chunk master master 7fe2d54b9875"
)

clone() { # repo [extra clone args]
  local repo=$1; shift
  [ -d "$VENDOR/$repo/.git" ] || "${GIT[@]}" clone -q "$@" "https://github.com/PrismarineJS/$repo.git" "$VENDOR/$repo"
}
fetch_pins() { # repo
  local repo=$1 line r name ref sha
  for line in "${PINS[@]}"; do
    read -r r name ref sha <<<"$line"
    [ "$r" = "$repo" ] || continue
    "${GIT[@]}" -C "$VENDOR/$repo" fetch -q origin "$ref" 2>/dev/null || true
    "${GIT[@]}" -C "$VENDOR/$repo" cat-file -e "$sha^{commit}" 2>/dev/null || "${GIT[@]}" -C "$VENDOR/$repo" fetch -q origin "$sha"
    "${GIT[@]}" -C "$VENDOR/$repo" branch -f "pin-$name" "$sha" >/dev/null
  done
}
pack() { # dir
  (cd "$1" && rm -f "$DIST/$(node -p "require('./package.json').name")"-*.tgz && npm pack --pack-destination "$DIST" 2>/dev/null | tail -1)
}

echo "== minecraft-data (the data)"
clone minecraft-data --filter=blob:none
fetch_pins minecraft-data
cd "$VENDOR/minecraft-data"
"${GIT[@]}" checkout -q -B red-26.3 pin-pr1345
"${GIT[@]}" am -q "$HERE"/patches/minecraft-data-*.patch
"${GIT[@]}" merge -q --no-edit -m "Merge PR #1366 into red-26.3" pin-pr1366

echo "== node-minecraft-data (the npm package minecraft-data)"
clone node-minecraft-data
fetch_pins node-minecraft-data
cd "$VENDOR/node-minecraft-data"
"${GIT[@]}" checkout -q -B red-26.3 pin-base
"${GIT[@]}" config submodule.minecraft-data.url "$VENDOR/minecraft-data"
"${GIT[@]}" -c protocol.file.allow=always submodule update --init -q 2>/dev/null || true
"${GIT[@]}" -C minecraft-data fetch -q origin red-26.3
"${GIT[@]}" -C minecraft-data checkout -q -f FETCH_HEAD
npm pkg set version=3.120.0-red263
[ -d node_modules ] || npm install --ignore-scripts --no-audit --no-fund >/dev/null
"${GIT[@]}" add -A package.json minecraft-data && "${GIT[@]}" commit -q -m "red-26.3: version 3.120.0-red263, data at minecraft-data red-26.3"
pack "$VENDOR/node-minecraft-data" # its prepare script generates data.js and index.d.ts

echo "== node-minecraft-protocol"
clone node-minecraft-protocol
fetch_pins node-minecraft-protocol
cd "$VENDOR/node-minecraft-protocol"
"${GIT[@]}" checkout -q -B red-26.3 pin-pr1553
npm pkg set version=1.68.0-red263
"${GIT[@]}" commit -q -am "red-26.3: version 1.68.0-red263"
pack "$VENDOR/node-minecraft-protocol"

echo "== mineflayer"
clone mineflayer
fetch_pins mineflayer
cd "$VENDOR/mineflayer"
"${GIT[@]}" checkout -q -B red-26.3 pin-pr4206
"${GIT[@]}" merge -q --no-edit pin-master
"${GIT[@]}" merge -q --no-edit pin-pr4245
npm pkg set version=4.39.1-red263 dependencies.minecraft-protocol=1.68.0-red263
"${GIT[@]}" commit -q -am "red-26.3: version 4.39.1-red263, minecraft-protocol from the red-26.3 build"
pack "$VENDOR/mineflayer"

echo "== prismarine-chunk"
clone prismarine-chunk
fetch_pins prismarine-chunk
cd "$VENDOR/prismarine-chunk"
"${GIT[@]}" checkout -q -B red-26.3 pin-pr347
"${GIT[@]}" merge -q --no-edit pin-master
npm pkg set version=1.41.0-red263
"${GIT[@]}" commit -q -am "red-26.3: version 1.41.0-red263"
pack "$VENDOR/prismarine-chunk"

ls -la "$DIST"
