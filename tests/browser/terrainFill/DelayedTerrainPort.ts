import type { ResourcePort } from '../../../src/render/resources/ResourceClient.js';
/** Delay exactly one actually calculated front-facing terrain result. Fill CPU work remains on the formal Resource Worker. */
export class DelayedTerrainPort implements ResourcePort {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null = null;
  readonly held: MessageEvent<unknown>[] = [];
  fillRequests = 0;
  targetTile: { x: number; y: number; level: number } | undefined;
  private _minimumLevel = 1;
  private _longitude = 0;
  private _target: number | undefined;
  private _armed = false;
  constructor(private readonly port: MessagePort) {}
  /** Select one new native request at the current view meridian. */
  arm(minimumLevel: number, longitude: number): void {
    this._minimumLevel = minimumLevel;
    this._longitude = longitude;
    this._target = undefined;
    this.targetTile = undefined;
    this._armed = true;
  }
  /** Pass exact requests and transfers through; record only our explicit test target. */
  postMessage(value: unknown, transfer: Transferable[] = []): void {
    const packet = value as {
      type: string;
      id: number;
      operation?: string;
      options?: { x: number; y: number; level: number };
    };
    if (packet.type === 'request' && packet.operation === 'terrainFill') {
      this.fillRequests++;
    }
    if (
      this._armed &&
      this._target === undefined &&
      packet.type === 'request' &&
      packet.operation === 'ellipsoid'
    ) {
      const tile = packet.options!;
      const meridian = (1 + this._longitude / Math.PI) * 2 ** tile.level;
      if (tile.level >= this._minimumLevel && (tile.x === meridian || tile.x === meridian - 1)) {
        this._target = packet.id;
        this.targetTile = { x: tile.x, y: tile.y, level: tile.level };
      }
    }
    this.port.postMessage(value, transfer);
  }
  /** Retain the real targeted result after its native buffers have transferred, delivering every other native operation normally. */
  start(): void {
    this.port.onmessage = (event) => {
      const packet = event.data as { type: string; id?: number };
      if (this._armed && packet.type === 'result' && packet.id === this._target) {
        this.held.push(event);
      } else {
        this.onmessage?.(event);
      }
    };
    this.port.onmessageerror = (event) => this.onmessageerror?.(event);
    this.port.start();
  }
  /** Deliver actual held results without fabricating source geometry or changing its owner id. */
  flush(): void {
    this._armed = false;
    for (const event of this.held) {
      this.onmessage?.(event);
    }
    this.held.length = 0;
  }
  close(): void {
    this.port.close();
  }
}
