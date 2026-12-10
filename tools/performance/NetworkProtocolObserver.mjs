import {DevtoolsConnection} from './DevtoolsConnection.mjs';

/** Passive native Network events from this diagnostic's page and actual dedicated Workers. */
export class NetworkProtocolObserver {
  records=[];targets=[];errors=[];overflow=false;_requests=new Map();_pending=new Set();_sessions=new Set();_finished;
  /** @param {DevtoolsConnection} connection Owned local CDP transport;no user browser is inspected. @param {string} prefix Frozen public imagery URL prefix. */
  constructor(connection,prefix){this._connection=connection;this._prefix=prefix;connection._socket.addEventListener('message',this._receive);}
  /** Enable passive Network events before ordinary Workers are created;do not pause or intercept them.
   * @param {{send:(method:string,params?:object)=>Promise<object>}} browserSession Owned test-browser root session.
   * @param {string} pageId Actual owned page target id.
   * @param {string} prefix Public imagery URL prefix to retain;headers/bodies/secrets are not collected.
   * @returns {Promise<NetworkProtocolObserver>} Native records and target identities plus explicit finish/close lifetime.
   * @throws Actual attachment/domain/socket failure.
   */
  static async start(browserSession,pageId,prefix){const connection=await DevtoolsConnection.connect(browserSession),observer=new NetworkProtocolObserver(connection,prefix);try{const {sessionId}=await connection.send('Target.attachToTarget',{targetId:pageId,flatten:true});observer.targets.push({targetId:pageId,sessionId,type:'page'});await connection.send('Network.enable',{},sessionId);await connection.send('Target.setAutoAttach',{autoAttach:true,waitForDebuggerOnStart:false,flatten:true,filter:[{type:'worker',exclude:false},{exclude:true}]},sessionId);return observer;}catch(error){observer.close();throw error;}}
  /** @private Native event ingress only;JSON/domain failures remain observable in the diagnostic result. */
  _receive=(event)=>{try{
    const message=JSON.parse(event.data),p=message.params,sessionId=message.sessionId;
    if(message.method==='Target.attachedToTarget'&&p.targetInfo.type==='worker'){
      if(this._sessions.has(p.sessionId))return;this._sessions.add(p.sessionId);const target={...p.targetInfo,sessionId:p.sessionId};this.targets.push(target);const pending=this._enable(target).catch(error=>{this.errors.push(String(error));});this._pending.add(pending);void pending.finally(()=>this._pending.delete(pending));return;
    }
    if(message.method==='Network.requestWillBeSent'){
      if(!p.request.url.startsWith(this._prefix))return;if(this.records.length>=4096){this.overflow=true;return;}const key=sessionId+'/'+p.requestId,row={sessionId,requestId:p.requestId,url:p.request.url,requestTimestamp:p.timestamp,wallTime:p.wallTime,type:p.type,hostObservedAt:Date.now()};this.records.push(row);this._requests.set(key,row);return;
    }
    if(message.method==='Network.responseReceived'){
      const row=this._requests.get(sessionId+'/'+p.requestId);if(row===undefined)return;const response=p.response;Object.assign(row,{responseTimestamp:p.timestamp,status:response.status,protocol:response.protocol,connectionId:response.connectionId,connectionReused:response.connectionReused,remoteIPAddress:response.remoteIPAddress,remotePort:response.remotePort,fromDiskCache:response.fromDiskCache,fromServiceWorker:response.fromServiceWorker,timing:response.timing});return;
    }
    if(message.method==='Network.loadingFinished'||message.method==='Network.loadingFailed'){
      const row=this._requests.get(sessionId+'/'+p.requestId);if(row===undefined)return;row.finishedTimestamp=p.timestamp;if(message.method==='Network.loadingFinished')row.encodedDataLength=p.encodedDataLength;else{row.errorText=p.errorText;row.cancelled=p.canceled;}this._requests.delete(sessionId+'/'+p.requestId);
    }
  }catch(error){this.errors.push(String(error));}};
  /** @private Enable only the actual native Worker session;Viewer creates both Scene and Resource Workers in main. */
  async _enable(target){await this._connection.send('Network.enable',{},target.sessionId);target.networkEnabledAt=Date.now();}
  /** Finish at the actual public readiness boundary while the Workers still exist.
   * @returns {Promise<{records:object[],targets:object[],errors:string[],overflow:boolean,incompleteRequests:number}>} Actual per-request native facts,real target URLs and explicit observation gaps.
   * @throws Actual target-query failure;no protocol is inferred or replaced with a default.
   */
  finish(){this._finished??=this._finish();return this._finished;}
  /** @private Complete already-started domain attachments and resolve final native Worker identities once. */
  async _finish(){await Promise.all([...this._pending]);const {targetInfos}=await this._connection.send('Target.getTargets');for(const target of this.targets){const actual=targetInfos.find(item=>item.targetId===target.targetId);if(actual!==undefined)Object.assign(target,actual);}return {records:this.records,targets:this.targets,errors:this.errors,overflow:this.overflow,incompleteRequests:this._requests.size};}
  /** Detach this passive observer only;ordinary Worker/frame/request execution remains owned by the product. */
  close(){this._connection._socket.removeEventListener('message',this._receive);this._connection.close();}
}
