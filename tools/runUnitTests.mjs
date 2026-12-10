import { build } from "esbuild";
import { projectRoot, readProjectConfig, runNode } from "./projectTools.mjs";

/**
 * Compile tests of actual production modules and run the Node test runner.
 * @param {string} configPath Checked-in test entries and intermediate output directory.
 * @returns {Promise<void>} Successful test execution.
 * @throws {Error} Compile errors or failed production assertions.
 */
export async function main(configPath) {
  const config = await readProjectConfig(configPath);
  await runNode(["tools/shaders/checkWgsl.mjs", "tools/shaders/wgslConfig.json"]);
  await runNode(["packages/cesiumCore/tools/build.mjs", "buildConfig.json"]);
  const result = await build({ absWorkingDir: projectRoot, entryPoints: config.tests.unitEntries, outdir: config.tests.unitOutputDirectory, outbase: "tests", bundle: true, platform: "node", format: "esm", target: "node22", packages: "external", metafile: true,loader:{".wgsl":"text"} });
  const entries = [];
  for (const [path, output] of Object.entries(result.metafile.outputs)) {
    if (output.entryPoint !== undefined) entries.push(path);
  }
  // Codex,2026-11-05:node --test defaults to one process per logical core (31 here),each with
  // its own unbounded heap;a failing object-graph assertion in several at once exhausted 64 GB.
  // Bound both the parallelism and each file process's heap.
  await runNode(["--test", "--test-concurrency=4", "--test-timeout=60000", ...entries], { NODE_OPTIONS: "--max-old-space-size=1024" });
}

try {
  await main(process.argv[2] ?? "tools/projectConfig.json");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
