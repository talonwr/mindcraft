# Minecraft 26.3 packages

Mindcraft plays Minecraft Java 26.3 (protocol 777) on packages built from PrismarineJS pull requests, because no
mineflayer, minecraft-protocol, minecraft-data or prismarine-chunk release on npm supports 26.3 yet.

- `build.sh` clones the repositories into `/Users/talon/red/minecraft/vendor`, checks out each pull request at a
  pinned commit, merges them and packs tarballs into `vendor/dist`. Running it again gives the same tarballs, byte for byte.
- `patches/` holds two minecraft-data pull requests (#1353 and #1354) ported onto #1345's file layout.
- `package.json` installs the tarballs: `minecraft-data` and `mineflayer` as dependencies, and through `overrides`
  the same copies for every package that depends on them, plus `minecraft-protocol` and `prismarine-chunk`.
- Mindcraft's own patches (`patches/`, applied by patch-package after `npm install`) are on top of these. The
  mineflayer and minecraft-data patch files are named after the `-red263` versions.

Other changes for 26.3, in Mindcraft itself: prismarine-physics' feature table lists 26.2 to 26.4 (its patch),
the position throttle in `src/utils/mcdata.js` is off on 26.3, and modded blocks the data does not know are one
solid, undiggable `unknown_block` (`src/utils/modded_registry.js`).

When PrismarineJS releases 26.3 support, put the npm versions back in `package.json`, drop the overrides, and rename
the two patch files after the released versions.

Tests for modded servers are in `tests/modded/`.
