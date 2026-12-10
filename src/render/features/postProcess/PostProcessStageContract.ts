// Original stage phases/color rules adapted from accepted Cesium (Apache-2.0).
// Source identity: artifacts/migration/postProcess/reference/manifest.json.
export type PostProcessPhase =
  | 'scene-composite'
  | 'hdr-before-temporal'
  | 'temporal'
  | 'hdr-after-temporal'
  | 'display-transform'
  | 'display'
  | 'display-output'
  | 'temporal-display-output'
  | 'output-encode'
  | 'legacy-display';
export type PostProcessColorDomain =
  'scene-linear' | 'display-linear' | 'srgb-encoded' | 'display-encoded' | 'environment-layers';
export type PostProcessResolution = 'internal' | 'output' | 'half-output' | 'quarter-output';
export interface PostProcessStageOptions {
  readonly name: string;
  readonly phase: PostProcessPhase;
  readonly colorInput: string;
  readonly colorOutput: string;
  readonly inputDomain: PostProcessColorDomain;
  readonly outputDomain: PostProcessColorDomain;
  readonly inputResolution: PostProcessResolution;
  readonly outputResolution: PostProcessResolution;
  readonly reads?: readonly string[];
  readonly writes?: readonly string[];
  readonly history?: boolean;
}
const phases: readonly PostProcessPhase[] = Object.freeze([
  'scene-composite',
  'hdr-before-temporal',
  'temporal',
  'hdr-after-temporal',
  'display-transform',
  'display',
  'display-output',
  'temporal-display-output',
  'output-encode',
  'legacy-display',
]);
const domains = new Set<PostProcessColorDomain>([
  'scene-linear',
  'display-linear',
  'srgb-encoded',
  'display-encoded',
  'environment-layers',
]);
const resolutions = new Set<PostProcessResolution>(['internal', 'output', 'half-output', 'quarter-output']);

/** Immutable creation-time color/phase/dependency contract. Uniforms and actual native resources are owned separately. */
export class PostProcessStageContract {
  readonly name: string;
  readonly phase: PostProcessPhase;
  readonly colorInput: string;
  readonly colorOutput: string;
  readonly inputDomain: PostProcessColorDomain;
  readonly outputDomain: PostProcessColorDomain;
  readonly inputResolution: PostProcessResolution;
  readonly outputResolution: PostProcessResolution;
  readonly reads: readonly string[];
  readonly writes: readonly string[];
  readonly history: boolean;
  readonly phaseOrder: number;
  /** Admit the original conversion and dependency rules once at stage creation, before any GPU work.
   * @param options Named logical colors, explicit scene/display domains, extent classes and optional history/auxiliary dependencies.
   * @throws Error for an unsupported phase/conversion or overlapping read/write resource.
   */
  constructor(options: PostProcessStageOptions) {
    const {
      name,
      phase,
      colorInput,
      colorOutput,
      inputDomain,
      outputDomain,
      inputResolution,
      outputResolution,
    } = options;
    const phaseOrder = phases.indexOf(phase);
    if (
      !name ||
      phaseOrder < 0 ||
      !domains.has(inputDomain) ||
      !domains.has(outputDomain) ||
      !resolutions.has(inputResolution) ||
      !resolutions.has(outputResolution)
    ) {
      throw new Error('Invalid post-process stage identity, phase, color domain or resolution.');
    }
    if (!colorInput || !colorOutput || colorInput === colorOutput) {
      throw new Error('Post-process color input and output must be distinct logical resources.');
    }
    const reads = options.reads ?? [colorInput];
    const writes = options.writes ?? [colorOutput];
    const history = options.history === true;
    if (
      !reads.includes(colorInput) ||
      !writes.includes(colorOutput) ||
      reads.some((id) => writes.includes(id))
    ) {
      throw new Error(
        'Post-process dependencies must include distinct color input/output and cannot read a writable resource.'
      );
    }
    // A fused transform/output is an explicit non-history conversion; it does not hide a second scene-linear consumer.
    if (
      phase === 'display-output' &&
      (inputDomain !== 'scene-linear' ||
        (outputDomain !== 'srgb-encoded' && outputDomain !== 'display-encoded') ||
        outputResolution !== 'output' ||
        history)
    ) {
      throw new Error(
        'Fused display output requires scene-linear input and output-size encoded color without history.'
      );
    }
    // Codex,2026-11-09:the fused physical pass declares two separate linear history outputs,not an encoded history.
    if (
      phase === 'temporal-display-output' &&
      (!history ||
        inputDomain !== 'scene-linear' ||
        (outputDomain !== 'srgb-encoded' && outputDomain !== 'display-encoded') ||
        inputResolution !== 'internal' ||
        outputResolution !== 'output' ||
        writes.length !== 3)
    ) {
      throw new Error(
        'Temporal display MRT requires settled linear histories and a separate encoded output.'
      );
    }
    if (
      phase === 'scene-composite' &&
      (outputDomain !== 'scene-linear' ||
        (inputDomain !== 'scene-linear' && inputDomain !== 'environment-layers'))
    ) {
      throw new Error('Scene composition must produce scene-linear color, not an encoded display.');
    }
    if (
      phase === 'temporal' &&
      (!history ||
        inputDomain !== 'scene-linear' ||
        outputDomain !== 'scene-linear' ||
        inputResolution !== 'internal' ||
        outputResolution !== 'output')
    ) {
      throw new Error(
        'Temporal reconstruction requires scene-linear internal-to-output data and submission-settled history.'
      );
    }
    if (
      phase === 'display-transform' &&
      (inputDomain !== 'scene-linear' || outputDomain !== 'display-linear')
    ) {
      throw new Error('Display transform converts scene-linear to display-linear exactly once.');
    }
    if (
      phase === 'output-encode' &&
      (inputDomain !== 'display-linear' || outputDomain !== 'srgb-encoded' || outputResolution !== 'output')
    ) {
      throw new Error('Output encoding converts display-linear to output-size sRGB exactly once.');
    }
    if (phase === 'display' && (inputDomain !== 'display-linear' || outputDomain !== 'display-linear')) {
      throw new Error('Display-domain effects operate before output encoding.');
    }
    if (
      (phase === 'hdr-before-temporal' || phase === 'hdr-after-temporal') &&
      (inputDomain !== 'scene-linear' || outputDomain !== 'scene-linear')
    ) {
      throw new Error('HDR effects require scene-linear color.');
    }
    if (
      phase === 'legacy-display' &&
      (inputDomain !== 'environment-layers' || outputDomain !== 'srgb-encoded' || history)
    ) {
      throw new Error('The fused environment display is an opaque non-temporal compatibility node.');
    }
    this.name = name;
    this.phase = phase;
    this.colorInput = colorInput;
    this.colorOutput = colorOutput;
    this.inputDomain = inputDomain;
    this.outputDomain = outputDomain;
    this.inputResolution = inputResolution;
    this.outputResolution = outputResolution;
    this.history = history;
    this.phaseOrder = phaseOrder;
    this.reads = Object.freeze([...reads]);
    this.writes = Object.freeze([...writes]);
    Object.freeze(this);
  }
}
