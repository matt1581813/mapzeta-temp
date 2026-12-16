import { build } from "esbuild";
import { projectRoot, readProjectConfig, runNode } from "./projectTools.mjs";

/**
 * Compile and run the focused Nanite, fracture, rigid-body, and MaterialPhysics unit test suite.
 * @param {string} configPath Checked-in project configuration path.
 * @returns {Promise<void>}
 */
export async function main(configPath) {
  const config = await readProjectConfig(configPath);
  const entryPoints = config.tests.naniteUnitEntries;
  if (!Array.isArray(entryPoints) || entryPoints.length === 0) {
    throw new Error("Missing tests.naniteUnitEntries in project configuration.");
  }
  await runNode(["tools/shaders/checkWgsl.mjs", "tools/shaders/wgslConfig.json"]);
  await runNode(["packages/cesiumCore/tools/build.mjs", "buildConfig.json"]);
  const result = await build({
    absWorkingDir: projectRoot,
    entryPoints,
    outdir: `${config.tests.unitOutputDirectory}/nanite`,
    outbase: "tests",
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    packages: "external",
    metafile: true,
    loader: { ".wgsl": "text" },
  });
  const entries = [];
  for (const [path, output] of Object.entries(result.metafile.outputs)) {
    if (output.entryPoint !== undefined) {
      entries.push(path);
    }
  }
  await runNode(["--test", "--test-concurrency=4", "--test-timeout=60000", ...entries], {
    NODE_OPTIONS: "--max-old-space-size=1024",
  });
}

try {
  await main(process.argv[2] ?? "tools/projectConfig.json");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
