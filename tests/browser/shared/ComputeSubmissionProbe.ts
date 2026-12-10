import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';

interface ComputeRecord {
  readonly encoder: number;
  readonly label: string | undefined;
  pipelines: number;
  readonly workgroups: number[][];
  ended: boolean;
}
interface SubmitRecord {
  readonly encoders: number[];
  accepted: boolean;
}

/** Native-boundary observer for one finite functional operation;never imported by ordinary Workers or performance tests. */
export class ComputeSubmissionProbe {
  private readonly _create: GPUDevice['createCommandEncoder'];
  private readonly _submit: GPUQueue['submit'];
  private readonly _commands = new WeakMap<GPUCommandBuffer, number>();
  private readonly _events: { kind: string; encoder: number }[] = [];
  private readonly _compute: ComputeRecord[] = [];
  private readonly _submits: SubmitRecord[] = [];
  private _encoders = 0;
  private _finishes = 0;
  private _renderPasses = 0;

  /** Observe the actual existing factories and optionally reject exactly one native submit boundary.
   * @param backend Sole actual Scene GPU owner,whose submit list is its retained array rather than a one-shot generator.
   * @param rejectSubmit Explicit test fault before native queue acceptance;default false leaves submission unchanged.
   * @throws Actual native encoding/submission errors when the operation executes,without hiding them.
   */
  constructor(
    private readonly _backend: WebGPUBackend,
    rejectSubmit = false
  ) {
    this._create = _backend.device.createCommandEncoder;
    this._submit = _backend.device.queue.submit;
    const observer = this;
    /** Keep the native encoder and original descriptor;only its actual calls gain observations. */
    _backend.device.createCommandEncoder = function (
      this: GPUDevice,
      descriptor?: GPUCommandEncoderDescriptor
    ) {
      const encoder = observer._create.call(this, descriptor);
      const id = ++observer._encoders;
      const compute = encoder.beginComputePass;
      const render = encoder.beginRenderPass;
      const finish = encoder.finish;
      observer._events.push({ kind: 'encoder', encoder: id });
      /** Record actual compute dispatch order while preserving native pipeline/dispatch/end behavior. */
      encoder.beginComputePass = function (this: GPUCommandEncoder, descriptor?: GPUComputePassDescriptor) {
        const pass = compute.call(this, descriptor);
        const record: ComputeRecord = {
          encoder: id,
          label: descriptor?.label,
          pipelines: 0,
          workgroups: [],
          ended: false,
        };
        const pipeline = pass.setPipeline;
        const dispatch = pass.dispatchWorkgroups;
        const end = pass.end;
        observer._compute.push(record);
        observer._events.push({ kind: 'computeBegin', encoder: id });
        /** Native pipeline selection must occur in the same pass as its dispatch. */
        pass.setPipeline = function (this: GPUComputePassEncoder, value: GPUComputePipeline) {
          pipeline.call(this, value);
          record.pipelines++;
          observer._events.push({ kind: 'pipeline', encoder: id });
        };
        /** Capture argument values at the native call;omitted dimensions use WebGPU's defined defaults. */
        pass.dispatchWorkgroups = function (this: GPUComputePassEncoder, x: number, y?: number, z?: number) {
          dispatch.call(this, x, y, z);
          record.workgroups.push([x, y ?? 1, z ?? 1]);
          observer._events.push({ kind: 'dispatch', encoder: id });
        };
        /** Mark closure only after the actual native end succeeds. */
        pass.end = function (this: GPUComputePassEncoder) {
          end.call(this);
          record.ended = true;
          observer._events.push({ kind: 'computeEnd', encoder: id });
        };
        return pass;
      };
      /** Observe the real ordinary surface pass in that same encoder. */
      encoder.beginRenderPass = function (this: GPUCommandEncoder, descriptor: GPURenderPassDescriptor) {
        const pass = render.call(this, descriptor);
        const end = pass.end;
        observer._renderPasses++;
        observer._events.push({ kind: 'renderBegin', encoder: id });
        /** Preserve native surface-pass closure. */ pass.end = function (this: GPURenderPassEncoder) {
          end.call(this);
          observer._events.push({ kind: 'renderEnd', encoder: id });
        };
        return pass;
      };
      /** Bind the actual native CommandBuffer identity to its originating encoder. */
      encoder.finish = function (this: GPUCommandEncoder, descriptor?: GPUCommandBufferDescriptor) {
        const result = finish.call(this, descriptor);
        observer._finishes++;
        observer._commands.set(result, id);
        observer._events.push({ kind: 'finish', encoder: id });
        return result;
      };
      return encoder;
    };
    /** The product supplies a reusable array;observing members does not consume or replace that submit container. */
    _backend.device.queue.submit = function (this: GPUQueue, commands: Iterable<GPUCommandBuffer>) {
      const ids = Array.from(commands, (command) => observer._commands.get(command)!);
      const record = { encoders: ids, accepted: false };
      observer._submits.push(record);
      observer._events.push({ kind: 'submitAttempt', encoder: ids[0]! });
      if (rejectSubmit) {
        rejectSubmit = false;
        throw new Error('intentional compute contract submit rejection');
      }
      observer._submit.call(this, commands);
      record.accepted = true;
      observer._events.push({ kind: 'submitAccepted', encoder: ids[0]! });
    };
  }

  /**
   * @returns Actual native identities/order captured by this finite operation;no GPU objects are exposed or invented.
   */
  get snapshot() {
    const info = this._backend.adapterInfo;
    return {
      adapter: {
        vendor: info.vendor,
        architecture: info.architecture,
        device: info.device,
        description: info.description,
      },
      encoders: this._encoders,
      finishes: this._finishes,
      renderPasses: this._renderPasses,
      compute: this._compute,
      submits: this._submits,
      events: this._events,
    };
  }

  /**
   * @returns No value;restore exactly the factories that were installed before this finite observer.
   * @throws Never.
   */
  stop(): void {
    this._backend.device.createCommandEncoder = this._create;
    this._backend.device.queue.submit = this._submit;
  }
}
