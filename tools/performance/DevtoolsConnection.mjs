import {readFile} from 'node:fs/promises';
import {join} from 'node:path';

/** Owned test-browser CDP socket;supports direct Worker heap queries without enabling a debugger or sampling profiler. */
export class DevtoolsConnection{
  _id=0;_pending=new Map();_events=new Map();_failure;
  /** @param {WebSocket} socket Already-open local socket belonging only to this test's browser instance. */
  constructor(socket){this._socket=socket;socket.addEventListener('message',this._receive);socket.addEventListener('close',()=>this._fail(new Error('Test browser CDP connection closed.')));socket.addEventListener('error',()=>this._fail(new Error('Test browser CDP connection failed.')));}
  /** Open the TCP endpoint published by this exact owned Playwright browser.
   * @param {{send:(method:string,params?:object)=>Promise<object>}} browserSession Its existing root CDP session.
   * @returns {Promise<DevtoolsConnection>} Independent root/flattened-session transport;no user browser or other chat is inspected.
   * @throws {Error} Missing actual port/profile identity or native socket failure.
   */
  static async connect(browserSession){const command=await browserSession.send('Browser.getBrowserCommandLine'),profile=command.arguments.find(value=>value.startsWith('--user-data-dir='));if(profile===undefined)throw new Error('Owned test browser did not publish its profile identity');const lines=(await readFile(join(profile.slice('--user-data-dir='.length),'DevToolsActivePort'),'utf8')).trim().split(/\r?\n/),socket=new WebSocket('ws://127.0.0.1:'+lines[0]+lines[1]);await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});return new DevtoolsConnection(socket);}
  /** Send one host-boundary request;never used from a render frame.
   * @param {string} method Fixed native CDP method.
   * @param {object} params Native method arguments,owned by this request.
   * @param {string|undefined} sessionId Actual flattened Worker session,or root.
   * @returns {Promise<object>} Actual response,without inventing unsupported metrics.
   * @throws {Error} Native protocol/socket failure.
   * Modification: Codex,2026-10-31 — retain terminal transport failure so stream cleanup cannot wait for a reply from an already-closed browser.
   */
  send(method,params={},sessionId){if(this._failure!==undefined)return Promise.reject(this._failure);const id=++this._id;return new Promise((resolve,reject)=>{this._pending.set(id,{resolve,reject});try{this._socket.send(JSON.stringify({id,method,params,...(sessionId===undefined?{}:{sessionId})}));}catch(error){this._pending.delete(id);reject(error);}});}
  /** Wait for one real native event,used for trace completion rather than polling.
   * @param {string} method Native event method.
   * @returns {Promise<object>} Actual event params;closed sockets reject pending waits.
   */
  wait(method){if(this._failure!==undefined)return Promise.reject(this._failure);return new Promise((resolve,reject)=>{let listeners=this._events.get(method);if(listeners===undefined){listeners=[];this._events.set(method,listeners);}listeners.push({resolve,reject});});}
  /** Close this owned transport after trace/heap export;it does not close or alter Scene scheduling. */
  close(){this._fail(new Error('Test browser CDP connection closed.'));this._socket.close();}
  /** @private Actual protocol ingress;malformed external JSON or failed requests are reported at this boundary. */
  _receive=(event)=>{try{const value=JSON.parse(event.data);if(value.id!==undefined){const pending=this._pending.get(value.id);this._pending.delete(value.id);if(value.error!==undefined)pending.reject(new Error(value.error.message));else pending.resolve(value.result);}else{const listeners=this._events.get(value.method);if(listeners!==undefined){this._events.delete(value.method);for(const listener of listeners)listener.resolve(value.params);}}}catch(error){this._fail(error);}};
  /** @private Settle only requests/waits whose actual transport has failed. */
  _fail(error){this._failure??=error;for(const pending of this._pending.values())pending.reject(this._failure);this._pending.clear();for(const listeners of this._events.values())for(const listener of listeners)listener.reject(this._failure);this._events.clear();}
}
