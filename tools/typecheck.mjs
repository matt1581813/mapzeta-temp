import { readProjectConfig, runNode } from "./projectTools.mjs";

/**
 * Check each environment independently so Window globals cannot leak into worker implementations.
 * @param {string} configPath Path to the project tool configuration.
 * @returns {Promise<void>} Completion after all real TypeScript projects pass.
 * @throws {Error} The first failed compiler invocation.
 */
export async function main(configPath) {
  const config = await readProjectConfig(configPath);
  await runNode(["tools/shaders/checkWgsl.mjs", "tools/shaders/wgslConfig.json"]);
  await runNode(["packages/cesiumCore/tools/build.mjs", "buildConfig.json"]);
  for (const project of config.build.typecheckProjects) {
    await runNode(["node_modules/typescript/bin/tsc", "--project", project, "--noEmit"]);
    process.stdout.write(`Checked ${project}\n`);
  }
}

try {
  await main(process.argv[2] ?? "tools/projectConfig.json");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
