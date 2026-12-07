# Dependency audit — 2026-11-06

The 0.10.2 candidate updates Electron from 43.4.1 to 43.8.7 and
electron-builder from 26.15.7 to 26.18.0, within their existing major versions.
Compatible transitive updates cover brace-expansion, fast-uri, js-yaml and undici.

Electron is an npm development dependency but its runtime **ships in the App**.
`npm audit --omit=dev` alone is not a runtime security assessment. CI and release
checks now run both the production audit and `npm run audit:release`, which
fails on high/critical findings anywhere in the dependency tree. No audit result
is a guarantee that an application is vulnerability-free.

After this update, the registry audit reports **0 high/critical and 6 moderate**
findings; the production-only audit reports 0. Audit databases change: rerun
before each release rather than treating these counts as permanent.

## Remaining build-tool finding

The six moderate entries originate from one
[minimatch pattern-amplification advisory](https://github.com/isaacs/minimatch/security/advisories/GHSA-g3hv-75wg-m249),
propagated through `@electron/universal`, `app-builder-lib`, `dmg-builder`,
`electron-builder-squirrel-windows` and `electron-builder`.

The advisory concerns attacker-controlled glob patterns with
`optimizationLevel >= 2`. The inspected packaging calls use default level 1
(`{ dot: true }` or `{ matchBase: true }`), and this project's packaging patterns
come from reviewed source configuration, not user chats. These build modules
are not application runtime dependencies. This limits the observed exposure;
it does not mark the upstream advisory as fixed.

The registry suggests a breaking downgrade to electron-builder 25.1.0; this
project does not apply that downgrade or force minimatch 11 into consumers that
declare older major versions. Keep the warning visible, use trusted build
configuration, and reevaluate when compatible upstream fixes arrive. Do not
disable audits or run `npm audit fix --force` just to remove the warning count.

References: [Electron 43.8.7 release](https://github.com/electron/electron/releases/tag/v43.8.7),
[Electron preload-cache advisory](https://github.com/electron/electron/security/advisories/GHSA-qmv3-fv6v-rmhq).

## Dated build-only exception — 2026-11-18

The 0.12.0 release review reports a new high-severity
[picomatch repeated-extglob advisory](https://github.com/advisories/GHSA-fc5q-39xc-vjpf),
with no patched version available at review time. The maintainer approved an
exception until **2026-12-18 00:00 UTC**, limited to picomatch **4.0.7** and reports
inherited from that exact advisory. This does not mark the vulnerability fixed.

The path is electron-builder → @electron/rebuild → node-gyp → tinyglobby/fdir →
picomatch. These modules are build-only and absent from the packaged application.
The inspected node-gyp build calls use fixed `build/*.sln` and `build/*.mk`
patterns; chat contents never supply patterns. No runtime dependency exception
is allowed. Production auditing remains unchanged.

`audit:release` still runs the complete npm audit and prints its counts, including
accepted findings. A bounded checker follows inherited advisories and permits
only this exact high advisory on development-only lockfile entries at the
reviewed version. Other high/critical findings, malformed audit responses,
version changes and expiration fail the release gate. Review the exception again
when upstream publishes a fix; do not extend it automatically.

At review: production audit 0; full audit 5 moderate and 6 high entries, with the
6 high entries attributable to this one build-only advisory. Historical counts
above describe earlier releases.

## 0.14.0 build-tool update

The release locks cross-spawn 7.1.2 and overrides the tar version used by
app-builder-lib and node-gyp to 8.1.4. Their declared tar 7 ranges include
versions affected by high-severity archive extraction advisories. Recheck
the override when those upstream ranges support a patched release.
The full audit reported 11 moderate findings, zero high or critical findings,
and no applied exceptions. The production-only audit reported zero findings.
