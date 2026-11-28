import { readdir } from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repository = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

/**
 * Build the macOS status-bar app from the Swift sources in `packaging/macos`.
 *
 * The former chat client bundled Chromium, face recognition and a share
 * extension. The remaining app is a menu-bar-only AppKit/SwiftUI binary, so a
 * plain `swiftc` invocation is enough and no Xcode-only metadata tooling is
 * required.
 */
export async function buildMacOSNative({
  binary,
  architecture = "arm64",
  minimum = "13.0",
}) {
  if (!binary) throw new Error("buildMacOSNative requires an output binary");
  {
    const sourceDirectory = path.join(repository, "packaging/macos");
    const sources = (await readdir(sourceDirectory))
      .filter((name) => name.endsWith(".swift"))
      .sort()
      .map((name) => path.join(sourceDirectory, name));
    if (sources.length === 0) {
      throw new Error("no macOS menu-bar Swift sources were found");
    }
    const target = `${architecture}-apple-macos${minimum}`;
    execFileSync(
      "xcrun",
      [
        "--sdk",
        "macosx",
        "swiftc",
        "-parse-as-library",
        "-O",
        "-whole-module-optimization",
        "-module-name",
        "MultiVibeHost",
        "-target",
        target,
        ...sources,
        "-o",
        binary,
      ],
      { cwd: repository, stdio: "inherit" },
    );
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [binary, architecture] = process.argv.slice(2);
  if (!binary) {
    throw new Error(
      "Usage: build-macos-native.mjs <binary> [architecture]",
    );
  }
  await buildMacOSNative({ binary, architecture });
}
