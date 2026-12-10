import { closeServer, readProjectConfig, startServer } from "./projectTools.mjs";

/**
 * Serve built output and the framework example on the configured local port.
 * @param {string} configPath Server configuration; build separately before starting.
 * @returns {Promise<void>} Startup completion; the HTTP server keeps the process alive.
 * @throws {Error} Bind/configuration errors.
 */
export async function main(configPath) {
  const config = await readProjectConfig(configPath);
  const host = await startServer(config.server.hostname, config.server.port);
  process.stdout.write(`MapZeta framework: ${host.url}/\n`);
  /** Stop only this tool's server on a user interrupt. */
  process.once("SIGINT", async () => { await closeServer(host.server); });
  /** Stop only this tool's server when its process is terminated normally. */
  process.once("SIGTERM", async () => { await closeServer(host.server); });
}

try {
  await main(process.argv[2] ?? "tools/projectConfig.json");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
