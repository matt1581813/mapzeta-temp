import {FetchTransport} from "../../../src/resource/transport/FetchTransport.js";
/** Original-spec compatibility spelling for the actual decoded HTTP transport dependency only; no cache implementation lives here. */
export default {_Implementations:{get fetch(){return FetchTransport.requestPrepared;},set fetch(value){FetchTransport.requestPrepared=value;}}};
