export interface ReleaseAsset {
  name: string;
  browser_download_url: string;
}

export interface Release {
  tag_name: string;
  draft?: boolean;
  assets?: ReleaseAsset[];
}

/** Zips that are not the plain x64 CPU build for Windows. */
const OTHER_BUILD = /cuda|clblast|hip|sycl|blas|vulkan|opencl|openvino|arm|linux|ubuntu|mac|ios|xcframework/i;

function findWindowsCpuAsset(assets: ReleaseAsset[]): ReleaseAsset | undefined {
  return (
    assets.find((a) => a.name.toLowerCase() === 'whisper-bin-x64.zip') ??
    assets.find((a) => /x64.*\.zip$/i.test(a.name) && !OTHER_BUILD.test(a.name))
  );
}

/**
 * Picks the Windows x64 CPU build from the newest release that has one.
 *
 * Looking only at the "latest" release is not enough: whisper.cpp publishes
 * stable releases with source code only (v1.9.5, v1.9.6) and attaches the
 * binaries to its nightly prereleases (bNNNN).
 *
 * @param releases newest first, as returned by GitHub's "list releases" API
 */
export function pickWindowsCpuAsset(releases: Release[]): ReleaseAsset | null {
  for (const release of releases) {
    if (release.draft) continue;
    const asset = findWindowsCpuAsset(release.assets ?? []);
    if (asset) return asset;
  }
  return null;
}
