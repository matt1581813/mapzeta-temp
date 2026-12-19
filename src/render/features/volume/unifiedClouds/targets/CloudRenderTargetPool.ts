import { unifiedCloudQualitySpecs } from '../../../../../shared/volume/UnifiedClouds.js';
import type { UnifiedCloudQuality } from '../../../../../shared/volume/UnifiedClouds.js';

export interface CloudSizeTargets {
  readonly width: number;
  readonly height: number;
  readonly lowWidth: number;
  readonly lowHeight: number;
  readonly historyWidth: number;
  readonly historyHeight: number;
  readonly historyScale: 0.5 | 0.75 | 1;
  readonly shellWidth: number;
  readonly shellHeight: number;
  readonly quality: UnifiedCloudQuality;
  readonly lightGridNx: number;
  readonly lightGridNy: number;
  readonly lightGridNz: number;
  readonly lightGridCellMetres: number;
  readonly lightGridTex: GPUTexture;
  readonly lightGridView: GPUTextureView;
  readonly lightGridReadGroup: GPUBindGroup;
  readonly lightGridWriteGroup: GPUBindGroup;
  readonly marchColor: GPUTexture;
  readonly marchFront: GPUTexture;
  readonly marchColorView: GPUTextureView;
  readonly marchFrontView: GPUTextureView;
  readonly marchMoments: GPUTexture | undefined;
  readonly marchMomentsView: GPUTextureView | undefined;
  readonly skyShellBack: GPUTexture;
  readonly skyShellFront: GPUTexture;
  readonly skyShellBackView: GPUTextureView;
  readonly skyShellFrontView: GPUTextureView;
  readonly histColor: readonly [GPUTexture, GPUTexture];
  readonly histFront: readonly [GPUTexture, GPUTexture];
  readonly histMeta: readonly [GPUTexture, GPUTexture];
  readonly histColorView: readonly [GPUTextureView, GPUTextureView];
  readonly histFrontView: readonly [GPUTextureView, GPUTextureView];
  readonly histMetaView: readonly [GPUTextureView, GPUTextureView];
  teacherAccum: readonly [GPUTexture, GPUTexture] | undefined;
  teacherAccumView: readonly [GPUTextureView, GPUTextureView] | undefined;
  readonly resolveGroups: readonly [GPUBindGroup, GPUBindGroup];
  teacherGroups: readonly [GPUBindGroup, GPUBindGroup] | undefined;
  compositeRealtimeGroups: readonly [GPUBindGroup, GPUBindGroup] | undefined;
  compositePrepassRealtimeGroups: readonly [GPUBindGroup, GPUBindGroup] | undefined;
  compositeTeacherGroups: readonly [GPUBindGroup, GPUBindGroup] | undefined;
  hdrScene: GPUTexture | undefined;
  hdrSceneView: GPUTextureView | undefined;
  readonly bloomMips: readonly GPUTexture[];
  readonly bloomViews: readonly GPUTextureView[];
  readonly bloomDownGroups: readonly GPUBindGroup[];
  readonly bloomUpGroups: readonly GPUBindGroup[];
  readonly presentGroup: GPUBindGroup | undefined;
}

export interface CloudTargetPoolOptions {
  readonly historyScale?: 0.5 | 0.75 | 1 | undefined;
  readonly includeMarchMoments?: boolean | undefined;
}

export interface CloudTargetPoolLayouts {
  readonly lightGridReadLayout: GPUBindGroupLayout;
  readonly lightGridWriteLayout: GPUBindGroupLayout;
  readonly resolveLayout: GPUBindGroupLayout;
  readonly teacherLayout: GPUBindGroupLayout;
  readonly compositeLayout?: GPUBindGroupLayout | undefined;
  readonly compositePrepassLayout?: GPUBindGroupLayout | undefined;
  readonly sceneCompositeLayout?: GPUBindGroupLayout | undefined;
  readonly sceneCompositePrepassLayout?: GPUBindGroupLayout | undefined;
  readonly sceneOverLayout?: GPUBindGroupLayout | undefined;
  readonly bloomSrcLayout?: GPUBindGroupLayout | undefined;
  readonly presentLayout?: GPUBindGroupLayout | undefined;
}

export interface CloudTargetResourceTracker {
  readonly trackTexture: (desc: GPUTextureDescriptor) => GPUTexture;
  readonly releaseTexture: (tex: GPUTexture | undefined) => void;
}

type GroupPair = [GPUBindGroup | undefined, GPUBindGroup | undefined];

function pairViews(pair: readonly [GPUTexture, GPUTexture]): [GPUTextureView, GPUTextureView] {
  return [pair[0].createView(), pair[1].createView()];
}

export class CloudRenderTargetPool {
  private _layouts: CloudTargetPoolLayouts | undefined;
  private _sceneIntegration = false;
  private _targets: CloudSizeTargets | undefined;
  private _earthBaseMapView: GPUTextureView | undefined;
  private _sceneCompositeDepthView: GPUTextureView | undefined;
  private readonly _sceneCompositeRealtimeGroups: GroupPair = [undefined, undefined];
  private readonly _sceneCompositeTeacherGroups: GroupPair = [undefined, undefined];
  // Keep both common HDR sources resident, each with its own pair of history bindings.
  private readonly _scenePrepassSourceViews: [GPUTextureView | undefined, GPUTextureView | undefined] = [
    undefined,
    undefined,
  ];
  private readonly _scenePrepassGroups: [GroupPair, GroupPair] = [
    [undefined, undefined],
    [undefined, undefined],
  ];
  private _scenePrepassNextSlot: 0 | 1 = 0;
  private _sceneOverSourceView: GPUTextureView | undefined;
  private _sceneOverGroup: GPUBindGroup | undefined;

  constructor(
    private readonly device: GPUDevice,
    private readonly tracker: CloudTargetResourceTracker
  ) {}

  /** Configure before allocation. Supply the layouts for the selected rendering mode. */
  configure(sceneIntegration: boolean, layouts: CloudTargetPoolLayouts): void {
    if (this._layouts !== layouts || this._sceneIntegration !== sceneIntegration) {
      this.releaseTargets();
    }
    this._sceneIntegration = sceneIntegration;
    this._layouts = layouts;
  }

  /** Bind or hot-swap the Standalone Earth surface basemap view (@group(2) @binding(7)). */
  setEarthBaseMapView(view: GPUTextureView): void {
    this._earthBaseMapView = view;
    const targets = this._targets;
    const layouts = this._layouts;
    if (!targets || !layouts || this._sceneIntegration) {
      return;
    }
    const dev = this.device;
    const makeGroup = (index: 0 | 1, prepass: boolean): GPUBindGroup => {
      const entries: GPUBindGroupEntry[] = [
        { binding: 0, resource: targets.histColorView[index] },
        { binding: 1, resource: targets.histFrontView[index] },
        { binding: 2, resource: targets.histMetaView[index] },
        { binding: 7, resource: view },
      ];
      if (prepass) {
        entries.push(
          { binding: 4, resource: targets.skyShellBackView },
          { binding: 5, resource: targets.skyShellFrontView }
        );
      }
      return dev.createBindGroup({
        layout: prepass ? layouts.compositePrepassLayout! : layouts.compositeLayout!,
        entries,
      });
    };
    targets.compositeRealtimeGroups = [makeGroup(0, false), makeGroup(1, false)];
    targets.compositePrepassRealtimeGroups = [makeGroup(0, true), makeGroup(1, true)];
    if (targets.teacherAccumView && layouts.compositeLayout) {
      const makeTeacherGroup = (resource: GPUTextureView): GPUBindGroup =>
        dev.createBindGroup({
          layout: layouts.compositeLayout!,
          entries: [
            { binding: 0, resource },
            { binding: 1, resource: targets.histFrontView[0] },
            { binding: 2, resource: targets.histMetaView[0] },
            { binding: 7, resource: view },
          ],
        });
      targets.compositeTeacherGroups = [
        makeTeacherGroup(targets.teacherAccumView[0]),
        makeTeacherGroup(targets.teacherAccumView[1]),
      ];
    }
  }

  get current(): CloudSizeTargets | undefined {
    return this._targets;
  }

  private _texture(label: string, width: number, height: number, format: GPUTextureFormat): GPUTexture {
    return this.tracker.trackTexture({
      label,
      size: [width, height],
      format,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
  }

  private _pair(
    label: string,
    width: number,
    height: number,
    format: GPUTextureFormat
  ): [GPUTexture, GPUTexture] {
    return [
      this._texture(label + '0', width, height, format),
      this._texture(label + '1', width, height, format),
    ];
  }

  private _sourceGroup(layout: GPUBindGroupLayout, resource: GPUTextureView): GPUBindGroup {
    return this.device.createBindGroup({ layout, entries: [{ binding: 0, resource }] });
  }

  /** onRecreated invalidates renderer-owned history and Teacher counters after publication. */
  ensureTargets(
    width: number,
    height: number,
    quality: UnifiedCloudQuality,
    onRecreated?: () => void,
    options?: CloudTargetPoolOptions
  ): CloudSizeTargets {
    const stride = unifiedCloudQualitySpecs[quality].bayerStride;
    const lowWidth = Math.max(1, Math.ceil(width / stride));
    const lowHeight = Math.max(1, Math.ceil(height / stride));
    const shellStride = quality === 'low' ? 5 : quality === 'medium' ? 4 : 3;
    const shellWidth = Math.max(1, Math.ceil(width / shellStride));
    const shellHeight = Math.max(1, Math.ceil(height / shellStride));
    const historyScale = options?.historyScale ?? 1;
    const historyWidth = historyScale === 1 ? width : Math.max(1, Math.ceil(width * historyScale));
    const historyHeight = historyScale === 1 ? height : Math.max(1, Math.ceil(height * historyScale));
    const includeMarchMoments = options?.includeMarchMoments === true;
    const lightGridNx = quality === 'low' ? 48 : quality === 'medium' ? 64 : 96;
    const lightGridNy = lightGridNx;
    const lightGridNz = quality === 'low' ? 8 : quality === 'medium' ? 12 : 14;
    const lightGridCellMetres = quality === 'low' ? 1600.0 : quality === 'medium' ? 1300.0 : 1100.0;
    const existing = this._targets;
    if (
      existing &&
      existing.quality === quality &&
      existing.width === width &&
      existing.height === height &&
      existing.lowWidth === lowWidth &&
      existing.lowHeight === lowHeight &&
      existing.historyWidth === historyWidth &&
      existing.historyHeight === historyHeight &&
      existing.historyScale === historyScale &&
      (existing.marchMoments !== undefined) === includeMarchMoments &&
      existing.shellWidth === shellWidth &&
      existing.shellHeight === shellHeight &&
      existing.lightGridNx === lightGridNx &&
      existing.lightGridNz === lightGridNz
    ) {
      return existing;
    }
    this.releaseTargets();

    const dev = this.device;
    const layouts = this._layouts!;
    const lightGridTex = this.tracker.trackTexture({
      label: 'ucLightGrid3D',
      size: [lightGridNx, lightGridNy, lightGridNz],
      dimension: '3d',
      format: 'rgba16float',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    });
    const lightGridView = lightGridTex.createView({ dimension: '3d' });
    const lightGridReadGroup = dev.createBindGroup({
      layout: layouts.lightGridReadLayout,
      entries: [{ binding: 0, resource: lightGridView }],
    });
    const lightGridWriteGroup = dev.createBindGroup({
      layout: layouts.lightGridWriteLayout,
      entries: [{ binding: 0, resource: lightGridView }],
    });
    const marchColor = this._texture('ucMarchColor', lowWidth, lowHeight, 'rgba16float');
    const marchFront = this._texture('ucMarchFront', lowWidth, lowHeight, 'r32float');
    const marchMoments = includeMarchMoments
      ? this._texture('ucMarchMoments', lowWidth, lowHeight, 'rg16float')
      : undefined;
    const skyShellBack = this._texture('ucSkyShellBack', shellWidth, shellHeight, 'rgba16float');
    const skyShellFront = this._texture('ucSkyShellFront', shellWidth, shellHeight, 'rgba16float');
    const histColor = this._pair('ucHistColor', historyWidth, historyHeight, 'rgba16float');
    const histFront = this._pair('ucHistFront', historyWidth, historyHeight, 'r32float');
    const histMeta = this._pair('ucHistMeta', historyWidth, historyHeight, 'rg8unorm');
    const marchColorView = marchColor.createView();
    const marchFrontView = marchFront.createView();
    const skyShellBackView = skyShellBack.createView();
    const skyShellFrontView = skyShellFront.createView();
    const histColorView = pairViews(histColor);
    const histFrontView = pairViews(histFront);
    const histMetaView = pairViews(histMeta);

    // Lab bloom always starts from full-size HDR. Scene mode only needs fallback HDR on demand.
    let hdrScene: GPUTexture | undefined;
    let hdrSceneView: GPUTextureView | undefined;
    const bloomMips: GPUTexture[] = [];
    const bloomViews: GPUTextureView[] = [];
    const bloomDownGroups: GPUBindGroup[] = [];
    const bloomUpGroups: GPUBindGroup[] = [];
    let presentGroup: GPUBindGroup | undefined;
    if (!this._sceneIntegration) {
      hdrScene = this._texture('ucHdrScene', width, height, 'rgba16float');
      hdrSceneView = hdrScene.createView();
      const bloomLayout = layouts.bloomSrcLayout!;
      let bw = width;
      let bh = height;
      for (let lvl = 0; lvl < 6; lvl++) {
        bw = Math.max(1, Math.floor(bw / 2));
        bh = Math.max(1, Math.floor(bh / 2));
        const tex = this._texture(`ucBloomMip_${lvl}`, bw, bh, 'rgba16float');
        bloomMips.push(tex);
        bloomViews.push(tex.createView());
      }
      bloomDownGroups.push(this._sourceGroup(bloomLayout, hdrSceneView));
      for (let lvl = 0; lvl < 5; lvl++) {
        bloomDownGroups.push(this._sourceGroup(bloomLayout, bloomViews[lvl]!));
      }
      for (let lvl = 5; lvl >= 1; lvl--) {
        bloomUpGroups.push(this._sourceGroup(bloomLayout, bloomViews[lvl]!));
      }
      presentGroup = dev.createBindGroup({
        layout: layouts.presentLayout!,
        entries: [
          { binding: 0, resource: hdrSceneView },
          { binding: 1, resource: bloomViews[0]! },
        ],
      });
    }

    const makeResolveGroup = (readIdx: 0 | 1): GPUBindGroup =>
      dev.createBindGroup({
        layout: layouts.resolveLayout,
        entries: [
          { binding: 0, resource: marchColorView },
          { binding: 1, resource: marchFrontView },
          { binding: 2, resource: histColorView[readIdx] },
          { binding: 3, resource: histFrontView[readIdx] },
          { binding: 4, resource: histMetaView[readIdx] },
        ],
      });

    const makeCompositeGroup = (index: 0 | 1, prepass: boolean): GPUBindGroup => {
      const entries: GPUBindGroupEntry[] = [
        { binding: 0, resource: histColorView[index] },
        { binding: 1, resource: histFrontView[index] },
        { binding: 2, resource: histMetaView[index] },
        { binding: 7, resource: this._earthBaseMapView! },
      ];
      if (prepass) {
        entries.push({ binding: 4, resource: skyShellBackView }, { binding: 5, resource: skyShellFrontView });
      }
      return dev.createBindGroup({
        layout: prepass ? layouts.compositePrepassLayout! : layouts.compositeLayout!,
        entries,
      });
    };

    const targets: CloudSizeTargets = {
      width,
      height,
      lowWidth,
      lowHeight,
      historyWidth,
      historyHeight,
      historyScale,
      shellWidth,
      shellHeight,
      quality,
      lightGridNx,
      lightGridNy,
      lightGridNz,
      lightGridCellMetres,
      lightGridTex,
      lightGridView,
      lightGridReadGroup,
      lightGridWriteGroup,
      marchColor,
      marchFront,
      marchColorView,
      marchFrontView,
      marchMoments,
      marchMomentsView: marchMoments?.createView(),
      skyShellBack,
      skyShellFront,
      skyShellBackView,
      skyShellFrontView,
      histColor,
      histFront,
      histMeta,
      histColorView,
      histFrontView,
      histMetaView,
      teacherAccum: undefined,
      teacherAccumView: undefined,
      resolveGroups: [makeResolveGroup(0), makeResolveGroup(1)],
      teacherGroups: undefined,
      compositeRealtimeGroups: this._sceneIntegration
        ? undefined
        : [makeCompositeGroup(0, false), makeCompositeGroup(1, false)],
      compositePrepassRealtimeGroups: this._sceneIntegration
        ? undefined
        : [makeCompositeGroup(0, true), makeCompositeGroup(1, true)],
      compositeTeacherGroups: undefined,
      hdrScene,
      hdrSceneView,
      bloomMips,
      bloomViews,
      bloomDownGroups,
      bloomUpGroups,
      presentGroup,
    };

    this._targets = targets;
    onRecreated?.();
    return targets;
  }

  /** Allocate full-resolution FP32 accumulators only when entering Teacher mode. */
  ensureTeacherTargets(targets: CloudSizeTargets): void {
    if (targets.teacherAccum !== undefined) {
      return;
    }
    const { teacherLayout, compositeLayout } = this._layouts!;
    const pair = this._pair('ucTeacher', targets.width, targets.height, 'rgba32float');
    const views = pairViews(pair);
    targets.teacherAccum = pair;
    targets.teacherAccumView = views;
    targets.teacherGroups = [
      this._sourceGroup(teacherLayout, views[0]),
      this._sourceGroup(teacherLayout, views[1]),
    ];
    if (!this._sceneIntegration && compositeLayout !== undefined) {
      const group = (resource: GPUTextureView): GPUBindGroup =>
        this.device.createBindGroup({
          layout: compositeLayout,
          entries: [
            { binding: 0, resource },
            { binding: 1, resource: targets.histFrontView[0] },
            { binding: 2, resource: targets.histMetaView[0] },
            { binding: 7, resource: this._earthBaseMapView! },
          ],
        });
      targets.compositeTeacherGroups = [group(views[0]), group(views[1])];
    }
  }

  /** The non-fused Scene path needs an intermediate full-resolution HDR layer. */
  ensureSceneFallbackHdr(targets: CloudSizeTargets): GPUTextureView {
    if (targets.hdrSceneView !== undefined) {
      return targets.hdrSceneView;
    }
    const hdrScene = this._texture('ucHdrSceneFallback', targets.width, targets.height, 'rgba16float');
    targets.hdrScene = hdrScene;
    targets.hdrSceneView = hdrScene.createView();
    this._sceneOverGroup = undefined;
    return targets.hdrSceneView;
  }

  clearSceneBindGroups(): void {
    this._resetDepthGroups(undefined);
    this._sceneOverSourceView = undefined;
    this._sceneOverGroup = undefined;
  }

  private _resetDepthGroups(depthView: GPUTextureView | undefined): void {
    this._sceneCompositeDepthView = depthView;
    this._sceneCompositeRealtimeGroups.fill(undefined);
    this._sceneCompositeTeacherGroups.fill(undefined);
    this._scenePrepassSourceViews.fill(undefined);
    this._scenePrepassGroups[0].fill(undefined);
    this._scenePrepassGroups[1].fill(undefined);
    this._scenePrepassNextSlot = 0;
  }

  getSceneCompositeBindGroup(
    targets: CloudSizeTargets,
    depthView: GPUTextureView,
    index: 0 | 1,
    isTeacher: boolean
  ): GPUBindGroup {
    if (this._sceneCompositeDepthView !== depthView) {
      this._resetDepthGroups(depthView);
    }
    const cache = isTeacher ? this._sceneCompositeTeacherGroups : this._sceneCompositeRealtimeGroups;
    const cached = cache[index];
    if (cached !== undefined) {
      return cached;
    }
    if (isTeacher) {
      this.ensureTeacherTargets(targets);
    }
    const group = this.device.createBindGroup({
      layout: this._layouts!.sceneCompositeLayout!,
      entries: [
        {
          binding: 0,
          resource: isTeacher ? targets.teacherAccumView![index] : targets.histColorView[index],
        },
        { binding: 1, resource: targets.histFrontView[index] },
        { binding: 3, resource: depthView },
      ],
    });
    cache[index] = group;
    return group;
  }

  getSceneCompositePrepassBindGroup(
    targets: CloudSizeTargets,
    depthView: GPUTextureView,
    sourceColorView: GPUTextureView,
    index: 0 | 1
  ): GPUBindGroup {
    if (this._sceneCompositeDepthView !== depthView) {
      this._resetDepthGroups(depthView);
    }
    let slot: 0 | 1;
    if (this._scenePrepassSourceViews[0] === sourceColorView) {
      slot = 0;
    } else if (this._scenePrepassSourceViews[1] === sourceColorView) {
      slot = 1;
    } else {
      slot = this._scenePrepassNextSlot;
      this._scenePrepassNextSlot = slot === 0 ? 1 : 0;
      this._scenePrepassSourceViews[slot] = sourceColorView;
      this._scenePrepassGroups[slot][0] = undefined;
      this._scenePrepassGroups[slot][1] = undefined;
    }
    const cached = this._scenePrepassGroups[slot][index];
    if (cached !== undefined) {
      return cached;
    }
    const group = this.device.createBindGroup({
      layout: this._layouts!.sceneCompositePrepassLayout!,
      entries: [
        { binding: 0, resource: targets.histColorView[index] },
        { binding: 1, resource: targets.histFrontView[index] },
        { binding: 3, resource: depthView },
        { binding: 4, resource: targets.skyShellBackView },
        { binding: 5, resource: targets.skyShellFrontView },
        { binding: 6, resource: sourceColorView },
      ],
    });
    this._scenePrepassGroups[slot][index] = group;
    return group;
  }

  getSceneOverBindGroup(targets: CloudSizeTargets, sourceColorView: GPUTextureView): GPUBindGroup {
    const hdrSceneView = this.ensureSceneFallbackHdr(targets);
    if (this._sceneOverSourceView !== sourceColorView || this._sceneOverGroup === undefined) {
      this._sceneOverSourceView = sourceColorView;
      this._sceneOverGroup = this.device.createBindGroup({
        layout: this._layouts!.sceneOverLayout!,
        entries: [
          { binding: 0, resource: hdrSceneView },
          { binding: 1, resource: sourceColorView },
        ],
      });
    }
    return this._sceneOverGroup;
  }

  releaseTargets(): void {
    this.clearSceneBindGroups();
    const t = this._targets;
    if (!t) {
      return;
    }
    this.tracker.releaseTexture(t.lightGridTex);
    this.tracker.releaseTexture(t.marchColor);
    this.tracker.releaseTexture(t.marchFront);
    if (t.marchMoments !== undefined) {
      this.tracker.releaseTexture(t.marchMoments);
    }
    this.tracker.releaseTexture(t.skyShellBack);
    this.tracker.releaseTexture(t.skyShellFront);
    this.tracker.releaseTexture(t.histColor[0]);
    this.tracker.releaseTexture(t.histColor[1]);
    this.tracker.releaseTexture(t.histFront[0]);
    this.tracker.releaseTexture(t.histFront[1]);
    this.tracker.releaseTexture(t.histMeta[0]);
    this.tracker.releaseTexture(t.histMeta[1]);
    if (t.teacherAccum !== undefined) {
      this.tracker.releaseTexture(t.teacherAccum[0]);
      this.tracker.releaseTexture(t.teacherAccum[1]);
    }
    if (t.hdrScene !== undefined) {
      this.tracker.releaseTexture(t.hdrScene);
    }
    for (const tex of t.bloomMips) {
      this.tracker.releaseTexture(tex);
    }
    this._targets = undefined;
  }

  destroy(): void {
    this.releaseTargets();
    this._layouts = undefined;
  }
}
