/** Detach native GPUAdapterInfo getter values into a cloneable diagnostic record.
 * @param {{vendor:string,architecture:string,device:string,description:string}} info Native adapter information; its platform object cannot cross MessagePort.
 * @returns {{vendor:string,architecture:string,device:string,description:string}} Plain strings safe for the one-time Worker snapshot boundary.
 * @throws {Error} Native getter failure propagates to the existing RPC error boundary.
 */
export function snapshotAdapter(info){return {vendor:info.vendor,architecture:info.architecture,device:info.device,description:info.description};}
