import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, extname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

export const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * @typedef {object} ProjectConfig
 * @property {{outputDirectory:string, metadataPath:string, entryPoints:Record<string,string>, typecheckProjects:string[]}} build Build outputs, real entry files and TypeScript projects.
 * @property {{hostname:string,port:number}} server Local development bind address.
 * @property {{unitEntries:string[],unitOutputDirectory:string,browserExecutable:string,browserOutputDirectory:string,frameTaskOutputDirectory:string,frameCadenceOutputDirectory:string,clockOutputDirectory:string,geographicOutputDirectory:string,depthStateOutputDirectory:string,cameraOutputDirectory:string,uniformPageOutputDirectory:string,uniformValueHistoryOutputDirectory:string,gBufferOutputDirectory:string,frameTransactionOutputDirectory:string,shaderLayoutOutputDirectory:string,shaderModuleOutputDirectory:string,shaderCompilerOutputDirectory:string,pipelinesOutputDirectory:string,gpuResourcesOutputDirectory:string,bindGroupsOutputDirectory:string,uniformPackingOutputDirectory:string,uniformLayoutReferenceOutputDirectory:string,drawBindingOutputDirectory:string,publicationQueueOutputDirectory:string,fetchTransportOutputDirectory:string,resourceClientOutputDirectory:string,resourceSharingOutputDirectory:string,imageSharingOutputDirectory:string,loadBudgetOutputDirectory:string,indexedBlobStoreOutputDirectory:string,indexedBlobStoreTimeoutMs:number,browserTimeoutMs:number}} tests Test entries, native browser, feature-specific retained evidence directories, ordinary browser deadline and the separately bounded original 32 MiB cache acceptance deadline.
 */

/**
 * Read the checked-in tool configuration at a CLI boundary.
 * @param {string} path Project-relative or absolute configuration path.
 * @returns {Promise<ProjectConfig>} Parsed project tool settings.
 * @throws {Error} File or JSON errors, without silently substituting defaults.
 */
export async function readProjectConfig(path) {
  return JSON.parse(await readFile(resolve(projectRoot, path), "utf8"));
}

/**
 * Run a Node CLI using the current runtime and inherited diagnostic streams.
 * @param {string[]} args Script and arguments, passed without a shell.
 * @returns {Promise<void>} Completion with a zero exit code.
 * @throws {Error} A launch error or nonzero subprocess result.
 */
export function runNode(args, env) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, args, { cwd: projectRoot, stdio: "inherit", windowsHide: true, env: env === undefined ? process.env : { ...process.env, ...env } });
    child.once("error", rejectRun);
    /** Settle the native process callback at its exit boundary. */
    child.once("exit", (code, signal) => {
      if (code === 0) resolveRun();
      else rejectRun(new Error(`Command failed (${code ?? signal}): node ${args.join(" ")}`));
    });
  });
}

/**
 * Start a local server restricted to built output and explicit example/test fixtures.
 * 修改信息：Codex，2026-11-02 — serve an explicit staged distribution for candidate acceptance without replacing ordinary dist.
 * @param {string} hostname Bind address from the checked-in configuration.
 * @param {number} port Configured port, or zero for an isolated test server.
 * @param {string} [distributionDirectory="dist"] Actual project-relative or absolute built distribution root for the public /dist/ route.
 * @returns {Promise<{server:import('node:http').Server,url:string}>} Listening server and its actual origin.
 * @throws {Error} Bind errors such as an already occupied port.
 */
export async function startServer(hostname, port, distributionDirectory="dist") {
  const distributionRoot=resolve(projectRoot,distributionDirectory);
  /** The server captures this one explicit build root;HTTP requests retain the original restricted route/boundary rules. */
  const server = createServer((request,response)=>_serveRequest(request,response,distributionRoot));
  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    /** Node reports successful binding after the real port has been allocated. */
    server.listen(port, hostname, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });
  const address = server.address();
  return { server, url: `http://${hostname}:${address.port}` };
}

/**
 * Close a test/development server after its consumers finish.
 * @param {import('node:http').Server} server This tool's own server.
 * @returns {Promise<void>} Completion of native server shutdown.
 * @throws {Error} A native close error.
 */
export function closeServer(server) {
  return new Promise((resolveClose, rejectClose) => {
    /** Settle the native server shutdown callback. */
    server.close((error) => error ? rejectClose(error) : resolveClose());
  });
}

/**
 * @private Serve an HTTP request without exposing the repository or traversing outside fixture roots.
 * @param {import('node:http').IncomingMessage} request Local incoming request.
 * @param {import('node:http').ServerResponse} response Response owned by this request.
 * @param {string} distributionRoot Absolute build root captured once by startServer.
 * @returns {Promise<void>} The completed response, including bounded HTTP error responses.
 */
async function _serveRequest(request, response, distributionRoot) {
  try {
    const url = new URL(request.url, "http://localhost");
    const pathname = decodeURIComponent(url.pathname === "/" ? "/examples/bootstrap/index.html" : url.pathname);
    let allowedRoot;
    let path;
    if (pathname.startsWith("/dist/")) {allowedRoot=distributionRoot;path=resolve(allowedRoot,pathname.slice('/dist/'.length));}
    else if (pathname.startsWith("/examples/")) allowedRoot = resolve(projectRoot, "examples");
    else if (pathname.startsWith("/tests/browser/")) allowedRoot = resolve(projectRoot, "tests/browser");
    else if (pathname.startsWith("/testAssets/")) {
      allowedRoot = resolve(projectRoot, ".tmp/.build/browserTests");
      path = resolve(allowedRoot, pathname.slice("/testAssets/".length));
    }
    else {
      response.writeHead(404).end();
      return;
    }
    path ??= resolve(projectRoot, `.${pathname}`);
    const child = relative(allowedRoot, path);
    if (child === ".." || child.startsWith(`..${sep}`) || resolve(allowedRoot, child) !== path) {
      response.writeHead(403).end();
      return;
    }
    const body = await readFile(path);
    response.writeHead(200, { "Content-Type": _contentType(path), "Cache-Control": "no-store" }).end(body);
  } catch (error) {
    response.writeHead(error.code === "ENOENT" ? 404 : 400).end("Request could not be served");
  }
}

/** @private Map known fixture suffixes to browser MIME types without dynamic method dispatch. */
function _contentType(path) {
  switch (extname(path)) {
    case ".html": return "text/html; charset=utf-8";
    case ".js": return "text/javascript; charset=utf-8";
    case ".json": return "application/json; charset=utf-8";
    case ".css": return "text/css; charset=utf-8";
    case ".png": return "image/png";
    default: return "application/octet-stream";
  }
}
