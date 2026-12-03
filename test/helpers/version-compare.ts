// Minimal dotted-version comparison for the dependency lock guards.
// Compares the three numeric core segments (missing segments count as 0).
// A prerelease (`11.0.7-beta.1`) sorts BELOW its release (`11.0.7`), as in
// semver, so a prerelease of a patched floor never passes a floor check.
// Build metadata (`+build.5`) is ignored.

function parseVersion(v: string): { core: number[]; prerelease: boolean } {
  const withoutBuild = v.split('+')[0] ?? v;
  const dash = withoutBuild.indexOf('-');
  const coreText = dash === -1 ? withoutBuild : withoutBuild.slice(0, dash);
  const core = coreText.split('.').map(Number);
  return { core, prerelease: dash !== -1 };
}

export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  for (let i = 0; i < 3; i++) {
    const diff = (pa.core[i] ?? 0) - (pb.core[i] ?? 0);
    if (diff !== 0) return diff;
  }
  if (pa.prerelease === pb.prerelease) return 0;
  return pa.prerelease ? -1 : 1;
}
