import { QualityCapture } from '../quality/QualityCapture.mjs';

/** Keep the accepted three-signal capture and append the frozen hard-reject strategy. */
export class AlphaHistoryCapture extends QualityCapture {
  static async create(backend, scene, surface, candidate, baseline, hard, stbn) {
    const owner = new AlphaHistoryCapture(backend, scene, surface, candidate, baseline, stbn);
    owner.hard = hard;
    try { await owner.prepare(); return owner; }
    catch (error) { owner.destroy(); throw error; }
  }
  async prepare() {
    await super.prepare();
    const b = this.backend, s = this.surface;
    this.hardComposed = this.target('Frozen hard-reject GPU composition', 'rgba32float');
    this.hardGroups = [];
    for (const frame of this.hard.history.frames) this.hardGroups.push(await b.createBindGroup({ layout: this.compositePipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: frame.color.view }, { binding: 1, resource: s.source.view }] }));
    const frame = this.hard.output;
    this.hardPlaneIndex = this.planes.length;
    for (const [name, target, channels, bytes] of [['hardColor', frame.color, 4, 4], ['hardFront', frame.front, 1, 4], ['hardComplete', frame.complete, 1, 1], ['hardComposed', this.hardComposed, 4, 4]]) {
      this.planes.push({ name, target, channels, bytes, stride: Math.ceil(s.width * channels * bytes / 256) * 256 });
    }
    let byteLength = 0;
    for (const plane of this.planes) { plane.offset = byteLength; byteLength += plane.stride * s.height; }
    this.reader.destroy();
    this.byteLength = byteLength;
    this.reader = b.device.createBuffer({ label: 'One four-strategy Alpha binary frame', size: byteLength, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  }
  prepareSlice() {
    if (this.candidate.history.phase !== this.hard.history.phase) throw new Error('Frozen hard/new accepted phases diverged');
    super.prepareSlice();
  }
  encode(encoder, view) {
    const frame = this.hard.output;
    this.planes[this.hardPlaneIndex].target = frame.color;
    this.planes[this.hardPlaneIndex + 1].target = frame.front;
    this.planes[this.hardPlaneIndex + 2].target = frame.complete;
    const pass = encoder.beginRenderPass({ label: 'Frozen hard-reject GPU composition', colorAttachments: [{ view: this.hardComposed.view, loadOp: 'clear', storeOp: 'store' }] });
    try { pass.setPipeline(this.compositePipeline); pass.setBindGroup(0, this.hardGroups[this.hard.history.writeIndex]); pass.draw(3); }
    finally { pass.end(); }
    super.encode(encoder, view);
  }
  destroy() { this.hardGroups = undefined; super.destroy(); }
}
