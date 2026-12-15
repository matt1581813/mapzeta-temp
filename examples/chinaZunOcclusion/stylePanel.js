/** Collapsible interactive styling toolbar for testing per-feature / component / model styling and S3 stateful GPU physics. */
import { createGlassTornadoProgramOptions, createShellImpactProgramOptions } from './physicsDemos.js';

function srgbByteToLinear(byte) {
  const c = byte / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function hexToLinearRgb(hex) {
  const n = Number.parseInt(hex.slice(1), 16);
  return [
    srgbByteToLinear((n >> 16) & 255),
    srgbByteToLinear((n >> 8) & 255),
    srgbByteToLinear(n & 255),
  ];
}

function hexToSrgbRgba(hex, alpha = 1) {
  const n = Number.parseInt(hex.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, alpha];
}

function createDefaultState() {
  return {
    show: true,
    useColor: false,
    colorHex: '#ff4d4d',
    colorMode: 'replace',
    alpha: 1.0,
    highlight: false,
    highlightIntensity: 1.5,
    outline: false,
    outlineHex: '#00f2ff',
    outlineWidth: 3.0,
    xray: false,
    xrayDash: true,
    xrayFillAlpha: 0.0,
    tx: 0,
    ty: 0,
    tz: 0,
    rotZDeg: 0,
    scale: 1.0,
  };
}

function buildTarget(hit, scope) {
  if (!hit) return undefined;
  if (scope === 'model') {
    return { kind: 'model', modelId: hit.modelId };
  }
  if (scope === 'component' && hit.component !== undefined) {
    return { kind: 'component', modelId: hit.modelId, component: hit.component };
  }
  if (hit.featureId !== undefined) {
    return {
      kind: 'feature',
      modelId: hit.modelId,
      featureId: hit.featureId,
      ...(hit.component === undefined ? {} : { component: hit.component }),
      ...(hit.geometry === undefined ? {} : { geometry: hit.geometry }),
      ...(hit.sourceMesh === undefined ? {} : { sourceMesh: hit.sourceMesh }),
      ...(hit.sourcePrimitive === undefined ? {} : { sourcePrimitive: hit.sourcePrimitive }),
    };
  }
  if (hit.sourcePrimitive !== undefined) {
    return {
      kind: 'primitive',
      modelId: hit.modelId,
      sourcePrimitive: hit.sourcePrimitive,
      ...(hit.sourceMesh === undefined ? {} : { sourceMesh: hit.sourceMesh }),
      ...(hit.component === undefined ? {} : { component: hit.component }),
      ...(hit.geometry === undefined ? {} : { geometry: hit.geometry }),
    };
  }
  if (hit.component !== undefined) {
    return { kind: 'component', modelId: hit.modelId, component: hit.component };
  }
  return { kind: 'model', modelId: hit.modelId };
}

function targetKey(target) {
  if (target.kind === 'model') return `m:${target.modelId}`;
  if (target.kind === 'component') return `c:${target.modelId}:${target.component}`;
  if (target.kind === 'primitive') {
    return `p:${target.modelId}:${target.component ?? '-'}:${target.sourceMesh ?? '-'}:${target.sourcePrimitive}`;
  }
  return `f:${target.modelId}:${target.component ?? '-'}:${String(target.featureId)}`;
}

function targetShortLabel(target) {
  if (target.kind === 'model') return `M${target.modelId} 整段`;
  if (target.kind === 'component') return `M${target.modelId} C${target.component}`;
  if (target.kind === 'primitive') return `M${target.modelId} P${target.sourcePrimitive}`;
  return `M${target.modelId} C${target.component ?? '-'} F${String(target.featureId)}`;
}

function hasManualTransform(state) {
  return (
    Math.abs(state.tx) > 1e-4 ||
    Math.abs(state.ty) > 1e-4 ||
    Math.abs(state.tz) > 1e-4 ||
    Math.abs(state.rotZDeg) > 1e-3 ||
    Math.abs(state.scale - 1.0) > 1e-3
  );
}

function stateToPatch(state) {
  const outlineRgba = hexToSrgbRgba(state.outlineHex, 1.0);
  const manual = hasManualTransform(state);
  return {
    show: state.show ? null : false,
    color: state.useColor ? hexToLinearRgb(state.colorHex) : null,
    colorMode: state.useColor ? state.colorMode : null,
    alpha: state.alpha < 0.999 ? Number(state.alpha.toFixed(2)) : null,
    highlight: state.highlight
      ? { color: [1.0, 0.85, 0.28], intensity: Number(state.highlightIntensity.toFixed(2)), blend: 0.4 }
      : null,
    outline: state.outline
      ? {
          color: outlineRgba,
          width: Number(state.outlineWidth.toFixed(1)),
          xray: state.xray,
          occludedColor: [outlineRgba[0], outlineRgba[1], outlineRgba[2], 0.55],
          xrayDash: state.xrayDash,
          xrayFillAlpha: Number(state.xrayFillAlpha.toFixed(2)),
        }
      : null,
    transform: manual
      ? {
          translation: [state.tx, state.ty, state.tz],
          rotation: [0, 0, (state.rotZDeg * Math.PI) / 180],
          scale: [state.scale, state.scale, state.scale],
        }
      : null,
  };
}

function isDefaultState(state) {
  return (
    state.show &&
    !state.useColor &&
    state.alpha >= 0.999 &&
    !state.highlight &&
    !state.outline &&
    !hasManualTransform(state)
  );
}

const PREVIEW_PATCH = {
  outline: {
    color: [0.0, 0.95, 1.0, 1.0],
    width: 2.5,
    xray: false,
  },
};

export function attachStylePanel(viewer, parent, onStatus, geoContext) {
  const root = document.createElement('aside');
  root.dataset.testid = 'style-panel-root';
  root.style.cssText =
    'position:absolute;top:12px;right:12px;z-index:3;display:flex;flex-direction:column;align-items:flex-end;gap:8px;font:13px/1.45 system-ui;color:#f0f6fa;pointer-events:none;user-select:none';

  const stop = (event) => event.stopPropagation();

  const toggleBtn = document.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.dataset.testid = 'style-panel-toggle';
  toggleBtn.textContent = '样式与炸开 ▸';
  toggleBtn.setAttribute('aria-expanded', 'false');
  toggleBtn.style.cssText =
    'pointer-events:auto;background:#101820eb;color:#f0f6fa;border:1px solid #4c6478;border-radius:5px;padding:6px 12px;cursor:pointer;font:13px system-ui';

  const panel = document.createElement('div');
  panel.dataset.testid = 'style-panel-body';
  panel.hidden = true;
  panel.style.cssText =
    'pointer-events:auto;width:316px;max-height:calc(100vh - 76px);overflow-y:auto;background:#101820f2;border:1px solid #35495a;border-radius:6px;padding:12px 14px;box-shadow:0 8px 28px rgba(0,0,0,0.45);font-variant-numeric:tabular-nums';

  for (const type of ['pointerdown', 'mousedown', 'click', 'wheel', 'dblclick']) {
    panel.addEventListener(type, stop);
    toggleBtn.addEventListener(type, stop);
  }

  panel.innerHTML = `
    <div style="background:#152230;border:1px solid #2b4459;border-radius:5px;padding:8px 9px;margin-bottom:10px;display:flex;flex-direction:column;gap:6px">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:6px">
        <label style="display:inline-flex;align-items:center;gap:5px;font-weight:600;cursor:pointer">
          <input type="checkbox" data-role="explodeEnabled" />GPU 炸开特效
        </label>
        <div style="display:inline-flex;gap:4px">
          <button type="button" data-action="explodePlay" style="padding:2px 7px;font-size:11px">自动播放</button>
          <button type="button" data-action="explodeReset" style="padding:2px 7px;font-size:11px">复位</button>
        </div>
      </div>
      <div style="display:flex;align-items:center;gap:6px;font-size:12px">
        <span style="color:#9eb3c4;width:36px;flex:none">模式</span>
        <select data-role="explodeMode" style="flex:1;background:#101a24;color:#f0f6fa;border:1px solid #42596d;border-radius:4px;padding:2px 6px;font:inherit">
          <option value="layered">建筑分层 (Layered)</option>
          <option value="radial">球形径向 (Radial)</option>
          <option value="spiral">螺旋自转 (Spiral)</option>
        </select>
      </div>
      <div style="display:flex;align-items:center;gap:6px;font-size:12px">
        <span style="color:#9eb3c4;width:36px;flex:none">进度</span>
        <input type="range" data-role="explodeProgress" min="0" max="1" step="0.01" value="0" style="flex:1" />
        <span data-role="explodeProgressValue" style="width:34px;text-align:right">0.00</span>
      </div>
      <div style="display:flex;align-items:center;gap:6px;font-size:12px">
        <span style="color:#9eb3c4;width:36px;flex:none">半径</span>
        <input type="range" data-role="explodeRadius" min="20" max="360" step="5" value="150" style="flex:1" />
        <span data-role="explodeRadiusValue" style="width:38px;text-align:right">150m</span>
      </div>
      <div style="display:flex;align-items:center;gap:6px;font-size:12px">
        <span style="color:#9eb3c4;width:36px;flex:none">自转</span>
        <input type="range" data-role="explodeSpin" min="0" max="360" step="10" value="0" style="flex:1" />
        <span data-role="explodeSpinValue" style="width:38px;text-align:right">0°</span>
      </div>
      <div style="display:flex;align-items:center;gap:6px;font-size:12px">
        <span style="color:#9eb3c4;width:36px;flex:none">缩放</span>
        <input type="range" data-role="explodeScale" min="0.3" max="1" step="0.05" value="0.90" style="flex:1" />
        <span data-role="explodeScaleValue" style="width:38px;text-align:right">0.90</span>
      </div>
    </div>
    <div style="background:#1a1e2e;border:1px solid #403766;border-radius:5px;padding:8px 9px;margin-bottom:10px;display:flex;flex-direction:column;gap:6px">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:6px">
        <strong style="font-size:12px;color:#ffd08a">GPU 物理破坏 (S3 Stateful)</strong>
        <div style="display:inline-flex;gap:4px">
          <button type="button" data-action="s3Pause" disabled style="padding:2px 6px;font-size:11px">暂停</button>
          <button type="button" data-action="s3Reset" disabled style="padding:2px 6px;font-size:11px">复原</button>
          <button type="button" data-action="s3Stop" disabled style="padding:2px 6px;font-size:11px">关闭</button>
        </div>
      </div>
      <div style="display:flex;gap:5px">
        <button type="button" data-action="s3ShellFire" style="flex:1;padding:4px 6px;font-size:11px;background:#402124;border-color:#a84d57">炮弹击毁 · 开炮</button>
        <button type="button" data-action="s3TornadoToggle" style="flex:1;padding:4px 6px;font-size:11px;background:#1a3642;border-color:#4ba1bf">龙卷风卷玻璃</button>
      </div>
      <div style="display:flex;align-items:center;gap:6px;font-size:11px">
        <span style="color:#9eb3c4;width:48px;flex:none">炮击高度</span>
        <input type="range" data-role="s3BlastHeight" min="45" max="440" step="15" value="230" style="flex:1" />
        <span data-role="s3BlastHeightValue" style="width:38px;text-align:right">230m</span>
      </div>
      <div style="display:flex;align-items:center;gap:6px;font-size:11px">
        <span style="color:#9eb3c4;width:48px;flex:none">风力开关</span>
        <label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer">
          <input type="checkbox" data-role="s3WindOn" checked />刮风
        </label>
        <label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;margin-left:8px">
          <input type="checkbox" data-role="s3TornadoOrbit" checked />风眼环绕
        </label>
      </div>
      <div data-role="s3Status" style="background:#121726;border:1px solid #2b334f;border-radius:4px;padding:4px 6px;font-size:11px;color:#b8cbe0">
        待命 · 仅需点击“炮弹击毁”或“龙卷风卷玻璃”启动
      </div>
    </div>
    <div style="background:#1e1924;border:1px solid #593b6b;border-radius:5px;padding:8px 9px;margin-bottom:10px;display:flex;flex-direction:column;gap:6px">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:6px">
        <label style="display:inline-flex;align-items:center;gap:5px;font-weight:600;font-size:12px;color:#f3b5ff;cursor:pointer">
          <input type="checkbox" data-role="fractureClickMode" />点击即碎 (Primitive 损毁)
        </label>
        <button type="button" data-action="fractureClear" style="padding:2px 7px;font-size:11px">一键复原</button>
      </div>
      <div style="display:flex;align-items:center;gap:6px;font-size:11px">
        <span style="color:#9eb3c4;width:44px;flex:none">切分</span>
        <select data-role="fracturePattern" style="flex:1;background:#14101a;color:#f0f6fa;border:1px solid #523b63;border-radius:4px;padding:2px 6px;font:inherit">
          <option value="auto">自动（玻璃放射 / 实心3D切）</option>
          <option value="radialGlass">放射蜘蛛网玻璃切</option>
          <option value="voronoiSolid">实心 3D Voronoi + 闭口断面</option>
          <option value="clusterSplit">快速空间聚类拆块</option>
        </select>
      </div>
      <div style="display:flex;align-items:center;gap:4px;font-size:11px">
        <span style="color:#9eb3c4;width:44px;flex:none">烈度</span>
        <button type="button" data-frac-preset="crisp" style="flex:1;padding:2px 4px;font-size:11px">清脆 24</button>
        <button type="button" data-frac-preset="heavy" style="flex:1;padding:2px 4px;font-size:11px;background:#3a2248;border-color:#9e62c7">重击 48</button>
        <button type="button" data-frac-preset="obliterate" style="flex:1;padding:2px 4px;font-size:11px;background:#4c1d2b;border-color:#c95674">粉碎 84</button>
      </div>
      <div style="display:flex;align-items:center;gap:6px;font-size:11px">
        <span style="color:#9eb3c4;width:44px;flex:none">碎块数</span>
        <input type="range" data-role="fracturePieces" min="6" max="96" step="2" value="36" style="flex:1" />
        <span data-role="fracturePiecesValue" style="width:32px;text-align:right">36</span>
      </div>
      <div style="display:flex;align-items:center;gap:6px;font-size:11px">
        <span style="color:#9eb3c4;width:44px;flex:none">冲量</span>
        <input type="range" data-role="fractureImpulse" min="2" max="60" step="1" value="18" style="flex:1" />
        <span data-role="fractureImpulseValue" style="width:42px;text-align:right">18.0m/s</span>
      </div>
      <div data-role="fractureStatus" style="background:#14101a;border:1px solid #3a2a47;border-radius:4px;padding:4px 6px;font-size:11px;color:#d6c2e3">
        勾选“点击即碎”后，直接点击玻璃或混凝土构件即可实时切碎（点击碎片支持二次碎裂）
      </div>
    </div>
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;border-bottom:1px solid #263645;padding-bottom:6px">
      <strong style="font-size:13px">构件样式与独立矩阵</strong>
      <label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;color:#b8cbd9;cursor:pointer">
        <input type="checkbox" data-role="autoPreview" checked />点选自动描边
      </label>
    </div>
    <div data-role="hitInfo" style="background:#17232e;border:1px solid #293c4d;border-radius:4px;padding:6px 8px;margin-bottom:8px;color:#cfe2f0;font-size:12px">
      点击画布上任意构件以选中；取消显隐或设 α=0 后，可再点同一像素穿透选到内部构件。
    </div>
    <div style="display:flex;align-items:center;gap:6px;margin-bottom:8px">
      <span style="color:#9eb3c4;width:54px;flex:none">作用范围</span>
      <select data-role="scope" style="flex:1;background:#17232e;color:#f0f6fa;border:1px solid #42596d;border-radius:4px;padding:3px 6px;font:inherit">
        <option value="feature">Feature / 图元级</option>
        <option value="component">Component 构件级</option>
        <option value="model">整段模型级</option>
      </select>
    </div>
    <div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:10px">
      <button type="button" data-preset="focus" style="padding:4px 8px;font-size:12px">高亮+青描边</button>
      <button type="button" data-preset="glass" style="padding:4px 8px;font-size:12px">半透+X-Ray</button>
      <button type="button" data-preset="hide" style="padding:4px 8px;font-size:12px">隐藏穿透</button>
    </div>
    <fieldset data-role="controls" disabled style="border:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px">
      <div style="display:flex;align-items:center;justify-content:space-between">
        <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer">
          <input type="checkbox" data-role="show" checked />显示构件 (show)
        </label>
        <button type="button" data-action="resetCurrent" style="padding:3px 8px;font-size:12px">还原当前</button>
      </div>
      <div style="border-top:1px solid #22313f;padding-top:7px;display:flex;flex-direction:column;gap:5px">
        <div style="display:flex;align-items:center;gap:6px">
          <label style="display:inline-flex;align-items:center;gap:5px;cursor:pointer">
            <input type="checkbox" data-role="useColor" />改色
          </label>
          <input type="color" data-role="colorHex" value="#ff4d4d" style="width:28px;height:22px;border:none;background:none;padding:0;cursor:pointer" />
          <select data-role="colorMode" style="background:#17232e;color:#f0f6fa;border:1px solid #42596d;border-radius:4px;padding:2px 5px;font-size:12px">
            <option value="replace">replace</option>
            <option value="tint">tint</option>
          </select>
          <div style="display:inline-flex;gap:4px;margin-left:auto">
            <button type="button" data-swatch="#ff4d4d" title="红" style="width:16px;height:16px;padding:0;border-radius:3px;background:#ff4d4d;border:1px solid #fff4"></button>
            <button type="button" data-swatch="#00e5ff" title="青" style="width:16px;height:16px;padding:0;border-radius:3px;background:#00e5ff;border:1px solid #fff4"></button>
            <button type="button" data-swatch="#ffc400" title="金" style="width:16px;height:16px;padding:0;border-radius:3px;background:#ffc400;border:1px solid #fff4"></button>
            <button type="button" data-swatch="#4d88ff" title="蓝" style="width:16px;height:16px;padding:0;border-radius:3px;background:#4d88ff;border:1px solid #fff4"></button>
          </div>
        </div>
      </div>
      <div style="border-top:1px solid #22313f;padding-top:7px;display:flex;flex-direction:column;gap:4px">
        <div style="display:flex;align-items:center;justify-content:space-between">
          <span>透明度 (alpha)</span>
          <span data-role="alphaValue">1.00</span>
        </div>
        <div style="display:flex;align-items:center;gap:6px">
          <input type="range" data-role="alpha" min="0" max="1" step="0.05" value="1" style="flex:1" />
          <button type="button" data-alpha="0" style="padding:2px 6px;font-size:11px">0</button>
          <button type="button" data-alpha="0.35" style="padding:2px 6px;font-size:11px">0.35</button>
          <button type="button" data-alpha="1" style="padding:2px 6px;font-size:11px">1</button>
        </div>
      </div>
      <div style="border-top:1px solid #22313f;padding-top:7px;display:flex;align-items:center;gap:8px">
        <label style="display:inline-flex;align-items:center;gap:5px;cursor:pointer;white-space:nowrap">
          <input type="checkbox" data-role="highlight" />高亮
        </label>
        <input type="range" data-role="highlightIntensity" min="0.5" max="4" step="0.1" value="1.5" style="flex:1" />
        <span data-role="highlightValue" style="width:32px;text-align:right">1.5</span>
      </div>
      <div style="border-top:1px solid #22313f;padding-top:7px;display:flex;flex-direction:column;gap:5px">
        <div style="display:flex;align-items:center;gap:6px">
          <label style="display:inline-flex;align-items:center;gap:5px;cursor:pointer">
            <input type="checkbox" data-role="outline" />描边
          </label>
          <input type="color" data-role="outlineHex" value="#00f2ff" style="width:28px;height:22px;border:none;background:none;padding:0;cursor:pointer" />
          <input type="range" data-role="outlineWidth" min="1" max="6" step="0.5" value="3" style="flex:1" />
          <span data-role="outlineWidthValue" style="width:34px;text-align:right">3.0px</span>
        </div>
        <div style="display:flex;align-items:center;gap:10px;padding-left:4px;font-size:12px">
          <label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer">
            <input type="checkbox" data-role="xray" />X-Ray 透视
          </label>
          <label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer">
            <input type="checkbox" data-role="xrayDash" checked />虚线
          </label>
        </div>
        <div style="display:flex;align-items:center;gap:6px;padding-left:4px;font-size:12px">
          <span style="color:#9eb3c4;white-space:nowrap">透视填充</span>
          <input type="range" data-role="xrayFillAlpha" min="0" max="0.4" step="0.05" value="0" style="flex:1" />
          <span data-role="xrayFillValue" style="width:32px;text-align:right">0.00</span>
        </div>
      </div>
      <div style="border-top:1px solid #22313f;padding-top:7px;display:flex;flex-direction:column;gap:4px;font-size:12px">
        <div style="display:flex;align-items:center;justify-content:space-between">
          <span style="color:#b8cbd9;font-weight:600">单构件独立矩阵 (叠加)</span>
          <button type="button" data-action="resetTransform" style="padding:2px 6px;font-size:11px">复位矩阵</button>
        </div>
        <div style="display:flex;align-items:center;gap:5px">
          <span style="color:#9eb3c4;width:28px">ΔX</span>
          <input type="range" data-role="tx" min="-60" max="60" step="1" value="0" style="flex:1" />
          <span data-role="txValue" style="width:36px;text-align:right">0m</span>
        </div>
        <div style="display:flex;align-items:center;gap:5px">
          <span style="color:#9eb3c4;width:28px">ΔY</span>
          <input type="range" data-role="ty" min="-60" max="60" step="1" value="0" style="flex:1" />
          <span data-role="tyValue" style="width:36px;text-align:right">0m</span>
        </div>
        <div style="display:flex;align-items:center;gap:5px">
          <span style="color:#9eb3c4;width:28px">ΔZ</span>
          <input type="range" data-role="tz" min="-60" max="60" step="1" value="0" style="flex:1" />
          <span data-role="tzValue" style="width:36px;text-align:right">0m</span>
        </div>
        <div style="display:flex;align-items:center;gap:5px">
          <span style="color:#9eb3c4;width:28px">自转</span>
          <input type="range" data-role="rotZDeg" min="-180" max="180" step="5" value="0" style="flex:1" />
          <span data-role="rotZValue" style="width:36px;text-align:right">0°</span>
        </div>
        <div style="display:flex;align-items:center;gap:5px">
          <span style="color:#9eb3c4;width:28px">缩放</span>
          <input type="range" data-role="scale" min="0.3" max="2" step="0.05" value="1" style="flex:1" />
          <span data-role="scaleValue" style="width:36px;text-align:right">1.00</span>
        </div>
      </div>
    </fieldset>
    <div style="border-top:1px solid #263645;margin-top:10px;padding-top:8px">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px">
        <span data-role="savedTitle" style="font-size:12px;color:#9eb3c4">已修改目标 (0)</span>
        <button type="button" data-action="clearAll" style="padding:3px 8px;font-size:12px;background:#3a2024;border-color:#8a4950">清除全部样式</button>
      </div>
      <div data-role="savedList" style="display:flex;flex-wrap:wrap;gap:5px;max-height:92px;overflow-y:auto"></div>
    </div>
  `;

  root.append(toggleBtn, panel);
  parent.append(root);

  const $ = (role) => panel.querySelector(`[data-role="${role}"]`);
  const els = {
    explodeEnabled: $('explodeEnabled'),
    explodeMode: $('explodeMode'),
    explodeProgress: $('explodeProgress'),
    explodeProgressValue: $('explodeProgressValue'),
    explodeRadius: $('explodeRadius'),
    explodeRadiusValue: $('explodeRadiusValue'),
    explodeSpin: $('explodeSpin'),
    explodeSpinValue: $('explodeSpinValue'),
    explodeScale: $('explodeScale'),
    explodeScaleValue: $('explodeScaleValue'),
    autoPreview: $('autoPreview'),
    hitInfo: $('hitInfo'),
    scope: $('scope'),
    controls: $('controls'),
    show: $('show'),
    useColor: $('useColor'),
    colorHex: $('colorHex'),
    colorMode: $('colorMode'),
    alpha: $('alpha'),
    alphaValue: $('alphaValue'),
    highlight: $('highlight'),
    highlightIntensity: $('highlightIntensity'),
    highlightValue: $('highlightValue'),
    outline: $('outline'),
    outlineHex: $('outlineHex'),
    outlineWidth: $('outlineWidth'),
    outlineWidthValue: $('outlineWidthValue'),
    xray: $('xray'),
    xrayDash: $('xrayDash'),
    xrayFillAlpha: $('xrayFillAlpha'),
    xrayFillValue: $('xrayFillValue'),
    tx: $('tx'),
    txValue: $('txValue'),
    ty: $('ty'),
    tyValue: $('tyValue'),
    tz: $('tz'),
    tzValue: $('tzValue'),
    rotZDeg: $('rotZDeg'),
    rotZValue: $('rotZValue'),
    scale: $('scale'),
    scaleValue: $('scaleValue'),
    savedTitle: $('savedTitle'),
    savedList: $('savedList'),
  };
  const explodePlayBtn = panel.querySelector('[data-action="explodePlay"]');

  let expanded = false;
  let explodePlaying = false;
  let explodePlaySession = 0;
  let explodeRaf = 0;
  let explodePlayStart = 0;
  let explodeInflight = false;
  let explodeFlushPromise = Promise.resolve();
  let explodePending = undefined;
  let hasExplodePending = false;
  let activeHit;
  let activeTarget;
  let activeKey;
  let previewTarget;
  let previewKey;
  const saved = new Map();
  let applyChain = Promise.resolve();

  function readExplodeOptions() {
    const enabled = els.explodeEnabled.checked;
    const progress = Number(els.explodeProgress.value);
    const radius = Number(els.explodeRadius.value);
    const spinDeg = Number(els.explodeSpin.value);
    const scale = Number(els.explodeScale.value);
    els.explodeProgressValue.textContent = progress.toFixed(2);
    els.explodeRadiusValue.textContent = Math.round(radius) + 'm';
    els.explodeSpinValue.textContent = Math.round(spinDeg) + '°';
    els.explodeScaleValue.textContent = scale.toFixed(2);
    if (!enabled) {
      return null;
    }
    return {
      enabled: true,
      mode: els.explodeMode.value,
      progress,
      radius,
      spin: (spinDeg * Math.PI) / 180,
      scale,
    };
  }

  function pushExplodeOptions(opts) {
    explodePending = opts;
    hasExplodePending = true;
    if (explodeInflight) {
      return explodeFlushPromise;
    }
    const flush = async () => {
      explodeInflight = true;
      try {
        while (hasExplodePending) {
          const next = explodePending;
          hasExplodePending = false;
          await viewer.scene.models.setExplodeEffect(next);
        }
      } catch (error) {
        if (onStatus) onStatus('炸开特效失败: ' + String(error));
      } finally {
        explodeInflight = false;
      }
    };
    explodeFlushPromise = flush();
    return explodeFlushPromise;
  }

  function stopExplodePlayback() {
    explodePlaying = false;
    explodePlaySession++;
    cancelAnimationFrame(explodeRaf);
    explodeRaf = 0;
    if (explodePlayBtn) explodePlayBtn.textContent = '自动播放';
  }

  function stepExplodePlayback(now) {
    if (!explodePlaying) return;
    const elapsedSec = (now - explodePlayStart) / 1000;
    // Smooth 7-second ping-pong 0 -> 1 -> 0
    const p = 0.5 - 0.5 * Math.cos((elapsedSec * 2 * Math.PI) / 7);
    els.explodeProgress.value = p.toFixed(3);
    pushExplodeOptions(readExplodeOptions());
    explodeRaf = requestAnimationFrame(stepExplodePlayback);
  }

  function enqueue(work) {
    applyChain = applyChain.then(work, work).catch((error) => {
      if (onStatus) onStatus('样式操作失败: ' + String(error));
    });
    return applyChain;
  }

  function renderSavedList() {
    els.savedTitle.textContent = `已修改目标 (${saved.size})`;
    els.savedList.textContent = '';
    for (const [key, item] of saved.entries()) {
      const chip = document.createElement('button');
      chip.type = 'button';
      const tags = [];
      if (!item.state.show) tags.push('隐');
      else if (item.state.alpha <= 0.001) tags.push('α0');
      else if (item.state.alpha < 0.999) tags.push(`α${item.state.alpha.toFixed(1)}`);
      if (item.state.outline) tags.push(item.state.xray ? 'X线' : '边');
      if (hasManualTransform(item.state)) tags.push('矩阵');
      chip.textContent = tags.length ? `${item.label} [${tags.join('/')}]` : item.label;
      const isCurrent = key === activeKey;
      chip.style.cssText =
        `padding:2px 6px;font-size:11px;border-radius:3px;cursor:pointer;background:${isCurrent ? '#2e5975' : '#1b2a38'};border:1px solid ${isCurrent ? '#6ec4ff' : '#3a5166'}`;
      chip.addEventListener('click', () => {
        activeTarget = item.target;
        activeKey = key;
        activeHit = item.hit;
        els.scope.value = item.target.kind === 'model' || item.target.kind === 'component' ? item.target.kind : 'feature';
        syncHitBanner();
        syncControls(item.state);
        renderSavedList();
      });
      els.savedList.append(chip);
    }
  }

  function syncHitBanner() {
    if (!activeTarget) {
      els.hitInfo.textContent =
        '点击画布上任意构件以选中；取消显隐或设 α=0 后，可再点同一像素穿透选到内部构件。';
      els.controls.disabled = true;
      return;
    }
    els.controls.disabled = false;
    const parts = [`模型 #${activeTarget.modelId}`];
    if (activeTarget.component !== undefined) parts.push(`Component ${activeTarget.component}`);
    if (activeTarget.featureId !== undefined) parts.push(`Feature ${String(activeTarget.featureId)}`);
    if (activeTarget.sourceMesh !== undefined) parts.push(`Mesh ${activeTarget.sourceMesh}`);
    if (activeTarget.sourcePrimitive !== undefined) parts.push(`Prim ${activeTarget.sourcePrimitive}`);
    if (activeTarget.kind === 'model') parts.push('(整段模型)');
    els.hitInfo.textContent = parts.join(' · ');
  }

  function syncControls(state) {
    els.show.checked = state.show;
    els.useColor.checked = state.useColor;
    els.colorHex.value = state.colorHex;
    els.colorMode.value = state.colorMode;
    els.alpha.value = String(state.alpha);
    els.alphaValue.textContent = state.alpha.toFixed(2);
    els.highlight.checked = state.highlight;
    els.highlightIntensity.value = String(state.highlightIntensity);
    els.highlightValue.textContent = state.highlightIntensity.toFixed(1);
    els.outline.checked = state.outline;
    els.outlineHex.value = state.outlineHex;
    els.outlineWidth.value = String(state.outlineWidth);
    els.outlineWidthValue.textContent = state.outlineWidth.toFixed(1) + 'px';
    els.xray.checked = state.xray;
    els.xrayDash.checked = state.xrayDash;
    els.xrayFillAlpha.value = String(state.xrayFillAlpha);
    els.xrayFillValue.textContent = state.xrayFillAlpha.toFixed(2);
    els.tx.value = String(state.tx);
    els.txValue.textContent = Math.round(state.tx) + 'm';
    els.ty.value = String(state.ty);
    els.tyValue.textContent = Math.round(state.ty) + 'm';
    els.tz.value = String(state.tz);
    els.tzValue.textContent = Math.round(state.tz) + 'm';
    els.rotZDeg.value = String(state.rotZDeg);
    els.rotZValue.textContent = Math.round(state.rotZDeg) + '°';
    els.scale.value = String(state.scale);
    els.scaleValue.textContent = state.scale.toFixed(2);
  }

  function readControls() {
    return {
      show: els.show.checked,
      useColor: els.useColor.checked,
      colorHex: els.colorHex.value,
      colorMode: els.colorMode.value,
      alpha: Number(els.alpha.value),
      highlight: els.highlight.checked,
      highlightIntensity: Number(els.highlightIntensity.value),
      outline: els.outline.checked,
      outlineHex: els.outlineHex.value,
      outlineWidth: Number(els.outlineWidth.value),
      xray: els.xray.checked,
      xrayDash: els.xrayDash.checked,
      xrayFillAlpha: Number(els.xrayFillAlpha.value),
      tx: Number(els.tx.value),
      ty: Number(els.ty.value),
      tz: Number(els.tz.value),
      rotZDeg: Number(els.rotZDeg.value),
      scale: Number(els.scale.value),
    };
  }

  function clearPreviewIfUnmodified() {
    if (!previewKey || !previewTarget) return;
    const prevTarget = previewTarget;
    const prevKey = previewKey;
    previewKey = undefined;
    previewTarget = undefined;
    if (!saved.has(prevKey)) {
      enqueue(() => viewer.scene.models.clearFeatureStyles([prevTarget]));
    }
  }

  function commitCurrentControls() {
    if (!activeTarget || !activeKey) return;
    const state = readControls();
    els.alphaValue.textContent = state.alpha.toFixed(2);
    els.highlightValue.textContent = state.highlightIntensity.toFixed(1);
    els.outlineWidthValue.textContent = state.outlineWidth.toFixed(1) + 'px';
    els.xrayFillValue.textContent = state.xrayFillAlpha.toFixed(2);
    els.txValue.textContent = Math.round(state.tx) + 'm';
    els.tyValue.textContent = Math.round(state.ty) + 'm';
    els.tzValue.textContent = Math.round(state.tz) + 'm';
    els.rotZValue.textContent = Math.round(state.rotZDeg) + '°';
    els.scaleValue.textContent = state.scale.toFixed(2);

    const target = activeTarget;
    const key = activeKey;
    if (previewKey === key) {
      previewKey = undefined;
      previewTarget = undefined;
    }
    if (isDefaultState(state)) {
      saved.delete(key);
      renderSavedList();
      enqueue(() => viewer.scene.models.clearFeatureStyles([target]));
      return;
    }
    saved.set(key, { target, hit: activeHit, label: targetShortLabel(target), state });
    renderSavedList();
    const patch = stateToPatch(state);
    enqueue(() => viewer.scene.models.setFeatureStyles([{ target, style: patch }]));
  }

  function selectTargetFromHit(hit, allowAutoPreview) {
    activeHit = hit;
    const nextTarget = buildTarget(hit, els.scope.value);
    const nextKey = nextTarget ? targetKey(nextTarget) : undefined;
    if (previewKey && previewKey !== nextKey) {
      clearPreviewIfUnmodified();
    }
    activeTarget = nextTarget;
    activeKey = nextKey;
    syncHitBanner();
    if (!activeTarget || !activeKey) {
      syncControls(createDefaultState());
      renderSavedList();
      return;
    }
    const existing = saved.get(activeKey);
    if (existing) {
      syncControls(existing.state);
      renderSavedList();
      return;
    }
    const fresh = createDefaultState();
    if (allowAutoPreview && expanded && els.autoPreview.checked) {
      fresh.outline = true;
      fresh.outlineHex = '#00f2ff';
      fresh.outlineWidth = 2.5;
      previewKey = activeKey;
      previewTarget = activeTarget;
      const target = activeTarget;
      enqueue(() => viewer.scene.models.setFeatureStyles([{ target, style: PREVIEW_PATCH }]));
    }
    syncControls(fresh);
    renderSavedList();
  }

  toggleBtn.addEventListener('click', () => {
    expanded = !expanded;
    panel.hidden = !expanded;
    toggleBtn.setAttribute('aria-expanded', String(expanded));
    toggleBtn.textContent = expanded ? '样式与炸开 ▾' : '样式与炸开 ▸';
    if (!expanded) {
      clearPreviewIfUnmodified();
    } else if (activeHit && !activeTarget) {
      selectTargetFromHit(activeHit, false);
    }
  });

  els.scope.addEventListener('change', () => {
    if (activeHit) selectTargetFromHit(activeHit, false);
  });

  els.explodeEnabled.addEventListener('change', () => {
    if (!els.explodeEnabled.checked) {
      stopExplodePlayback();
    } else {
      void stopS3Program(false);
      if (Number(els.explodeProgress.value) <= 0.001) {
        els.explodeProgress.value = '0.50';
      }
    }
    pushExplodeOptions(readExplodeOptions());
  });
  els.explodeMode.addEventListener('change', () => {
    const mode = els.explodeMode.value;
    els.explodeSpin.value = mode === 'layered' ? '0' : mode === 'radial' ? '90' : '270';
    if (els.explodeEnabled.checked) {
      pushExplodeOptions(readExplodeOptions());
    } else {
      readExplodeOptions();
    }
  });
  for (const role of ['explodeProgress', 'explodeRadius', 'explodeSpin', 'explodeScale']) {
    els[role].addEventListener('input', () => {
      if (role === 'explodeProgress') {
        stopExplodePlayback();
        if (Number(els.explodeProgress.value) > 0.001 && !els.explodeEnabled.checked) {
          els.explodeEnabled.checked = true;
        }
      }
      pushExplodeOptions(readExplodeOptions());
    });
  }
  explodePlayBtn.addEventListener('click', () => {
    if (explodePlaying) {
      stopExplodePlayback();
      return;
    }
    els.explodeEnabled.checked = true;
    explodePlaying = true;
    const session = ++explodePlaySession;
    explodePlayBtn.textContent = '暂停';
    const curP = Math.min(1, Math.max(0, Number(els.explodeProgress.value)));
    const phase = Math.acos(1 - 2 * curP);
    void pushExplodeOptions(readExplodeOptions()).then(() => {
      if (!explodePlaying || session !== explodePlaySession) {
        return;
      }
      explodePlayStart = performance.now() - (phase * 7000) / (2 * Math.PI);
      explodeRaf = requestAnimationFrame(stepExplodePlayback);
    });
  });
  panel.querySelector('[data-action="explodeReset"]').addEventListener('click', () => {
    stopExplodePlayback();
    els.explodeEnabled.checked = false;
    els.explodeProgress.value = '0';
    pushExplodeOptions(readExplodeOptions());
  });

  panel.querySelector('[data-action="resetTransform"]').addEventListener('click', () => {
    els.tx.value = '0';
    els.ty.value = '0';
    els.tz.value = '0';
    els.rotZDeg.value = '0';
    els.scale.value = '1';
    commitCurrentControls();
  });

  for (const role of [
    'alpha',
    'highlightIntensity',
    'outlineWidth',
    'xrayFillAlpha',
    'colorHex',
    'outlineHex',
    'tx',
    'ty',
    'tz',
    'rotZDeg',
    'scale',
  ]) {
    els[role].addEventListener('input', commitCurrentControls);
  }
  for (const role of ['show', 'useColor', 'colorMode', 'highlight', 'outline', 'xray', 'xrayDash']) {
    els[role].addEventListener('change', commitCurrentControls);
  }

  for (const btn of panel.querySelectorAll('button[data-swatch]')) {
    btn.addEventListener('click', () => {
      els.useColor.checked = true;
      els.colorHex.value = btn.dataset.swatch;
      commitCurrentControls();
    });
  }

  for (const btn of panel.querySelectorAll('button[data-alpha]')) {
    btn.addEventListener('click', () => {
      els.alpha.value = btn.dataset.alpha;
      commitCurrentControls();
    });
  }

  for (const btn of panel.querySelectorAll('button[data-preset]')) {
    btn.addEventListener('click', () => {
      if (!activeTarget) return;
      const preset = btn.dataset.preset;
      const state = createDefaultState();
      if (preset === 'focus') {
        state.useColor = true;
        state.colorHex = '#ff4d4d';
        state.colorMode = 'replace';
        state.highlight = true;
        state.highlightIntensity = 1.6;
        state.outline = true;
        state.outlineHex = '#00f2ff';
        state.outlineWidth = 3.0;
      } else if (preset === 'glass') {
        state.alpha = 0.35;
        state.outline = true;
        state.outlineHex = '#ffc400';
        state.outlineWidth = 3.0;
        state.xray = true;
        state.xrayDash = true;
        state.xrayFillAlpha = 0.12;
      } else if (preset === 'hide') {
        state.show = false;
      }
      syncControls(state);
      commitCurrentControls();
    });
  }

  panel.querySelector('[data-action="resetCurrent"]').addEventListener('click', () => {
    if (!activeTarget || !activeKey) return;
    const target = activeTarget;
    if (previewKey === activeKey) {
      previewKey = undefined;
      previewTarget = undefined;
    }
    saved.delete(activeKey);
    syncControls(createDefaultState());
    renderSavedList();
    enqueue(() => viewer.scene.models.clearFeatureStyles([target]));
  });

  panel.querySelector('[data-action="clearAll"]').addEventListener('click', () => {
    saved.clear();
    previewKey = undefined;
    previewTarget = undefined;
    syncControls(createDefaultState());
    renderSavedList();
    enqueue(() => viewer.scene.models.clearFeatureStyles());
  });

  // --- S3 Stateful GPU Physics Demos (Shell Impact + Moving Glass Tornado) ---
  const s3StatusEl = panel.querySelector('[data-role="s3Status"]');
  const s3BlastHeightEl = panel.querySelector('[data-role="s3BlastHeight"]');
  const s3BlastHeightValEl = panel.querySelector('[data-role="s3BlastHeightValue"]');
  const s3WindOnEl = panel.querySelector('[data-role="s3WindOn"]');
  const s3TornadoOrbitEl = panel.querySelector('[data-role="s3TornadoOrbit"]');
  const s3PauseBtn = panel.querySelector('[data-action="s3Pause"]');
  const s3ResetBtn = panel.querySelector('[data-action="s3Reset"]');
  const s3StopBtn = panel.querySelector('[data-action="s3Stop"]');
  const s3ShellBtn = panel.querySelector('[data-action="s3ShellFire"]');
  const s3TornadoBtn = panel.querySelector('[data-action="s3TornadoToggle"]');

  let s3Program = null;
  let s3Kind = 'none'; // 'none' | 'shell' | 'tornado'
  let s3BlastSeq = 0;
  let s3InspectTimer = 0;
  let s3OrbitTimer = 0;
  let s3OrbitAngle = 0;
  let s3Busy = false;

  function computeLocalOriginAndGround(localX, localY, localZ) {
    if (!geoContext || !geoContext.enu || !geoContext.Cartesian3 || !geoContext.Matrix4) {
      return { originEcef: [localX, localY, localZ], groundOffset: -localZ };
    }
    const { enu, up, Cartesian3, Matrix4 } = geoContext;
    const pt = Matrix4.multiplyByPoint(enu, new Cartesian3(localX, localY, localZ), new Cartesian3());
    const groundPt = Matrix4.multiplyByPoint(enu, new Cartesian3(0, 0, 0), new Cartesian3());
    const delta = Cartesian3.subtract(groundPt, pt, new Cartesian3());
    const groundOffset = Cartesian3.dot(delta, up);
    return { originEcef: [pt.x, pt.y, pt.z], groundOffset };
  }

  function updateS3Buttons() {
    const active = s3Program !== null;
    s3PauseBtn.disabled = !active;
    s3ResetBtn.disabled = !active;
    s3StopBtn.disabled = !active;
    s3PauseBtn.textContent = active && s3Program.paused ? '继续' : '暂停';
    s3TornadoBtn.textContent = s3Kind === 'tornado' ? '龙卷风运行中' : '龙卷风卷玻璃';
  }

  function stopS3Timers() {
    if (s3InspectTimer) {
      clearInterval(s3InspectTimer);
      s3InspectTimer = 0;
    }
    if (s3OrbitTimer) {
      clearInterval(s3OrbitTimer);
      s3OrbitTimer = 0;
    }
  }

  async function stopS3Program(updateText = true) {
    stopS3Timers();
    const prog = s3Program;
    s3Program = null;
    s3Kind = 'none';
    s3BlastSeq = 0;
    updateS3Buttons();
    if (prog) {
      try {
        await prog.destroy();
      } catch {
        // Ignore teardown race.
      }
    }
    if (updateText && s3StatusEl) {
      s3StatusEl.textContent = '待命 · 仅需点击“炮弹击毁”或“龙卷风卷玻璃”启动';
    }
  }

  function startS3Telemetry() {
    if (s3InspectTimer) clearInterval(s3InspectTimer);
    s3InspectTimer = setInterval(async () => {
      if (!s3Program || s3Program.destroyed) return;
      try {
        const snap = await s3Program.inspect();
        if (!snap || !s3Program) return;
        const label =
          snap.sleepState === 'sleeping'
            ? '已休眠 (0 GPU 开销)'
            : snap.paused
              ? '已暂停'
              : snap.sleepState === 'sleepPending'
                ? '待休眠确认'
                : '模拟活跃';
        s3StatusEl.textContent =
          `${s3Kind === 'shell' ? '炮弹' : '龙卷风'} · ${label} · Tick ${snap.simulationTick} · 活跃 ${snap.activeCount} · Disp ${snap.dispatchCount} · Refit ${snap.refitCount}`;
      } catch {
        // Ignore transient inspect errors during destroy.
      }
    }, 350);
  }

  s3BlastHeightEl.addEventListener('input', () => {
    s3BlastHeightValEl.textContent = `${s3BlastHeightEl.value}m`;
  });

  s3ShellBtn.addEventListener('click', async () => {
    if (s3Busy) return;
    s3Busy = true;
    try {
      stopExplodePlayback();
      if (els.explodeEnabled.checked) {
        els.explodeEnabled.checked = false;
        els.explodeProgress.value = '0';
        await pushExplodeOptions(readExplodeOptions());
      }
      const height = Number(s3BlastHeightEl.value);
      const angle = (s3BlastSeq * 2.15) % (Math.PI * 2);
      const radiusOff = 26;
      const { originEcef, groundOffset } = computeLocalOriginAndGround(
        Math.cos(angle) * radiusOff,
        Math.sin(angle) * radiusOff,
        height
      );
      if (s3Kind !== 'shell' || !s3Program) {
        await stopS3Program(false);
        s3BlastSeq = 1;
        s3Program = await viewer.scene.models.createFeatureTransformProgram(
          createShellImpactProgramOptions({
            originEcef,
            groundOffset,
            blastSeq: s3BlastSeq,
          })
        );
        s3Kind = 'shell';
        startS3Telemetry();
      } else {
        s3BlastSeq++;
        await s3Program.setUniforms(
          { blastSeq: s3BlastSeq, groundOffset },
          { originEcef }
        );
      }
      updateS3Buttons();
      if (onStatus) onStatus(`S3 炮弹第 ${s3BlastSeq} 发命中高度 ${height}m（落地停稳后自动 0 开销休眠）`);
    } catch (error) {
      if (onStatus) onStatus('S3 炮弹启动失败: ' + String(error));
    } finally {
      s3Busy = false;
    }
  });

  s3TornadoBtn.addEventListener('click', async () => {
    if (s3Busy) return;
    s3Busy = true;
    try {
      stopExplodePlayback();
      if (els.explodeEnabled.checked) {
        els.explodeEnabled.checked = false;
        els.explodeProgress.value = '0';
        await pushExplodeOptions(readExplodeOptions());
      }
      await stopS3Program(false);
      s3OrbitAngle = 0;
      const { originEcef, groundOffset } = computeLocalOriginAndGround(55, 0, 140);
      s3Program = await viewer.scene.models.createFeatureTransformProgram(
        createGlassTornadoProgramOptions({
          originEcef,
          groundOffset,
          windStrength: s3WindOnEl.checked ? 1.0 : 0.0,
        })
      );
      s3Kind = 'tornado';
      startS3Telemetry();
      s3OrbitTimer = setInterval(async () => {
        if (s3Kind !== 'tornado' || !s3Program || s3Program.destroyed || s3Program.paused) return;
        if (!s3TornadoOrbitEl.checked || !s3WindOnEl.checked) return;
        s3OrbitAngle += 0.06;
        const nx = Math.cos(s3OrbitAngle) * 72;
        const ny = Math.sin(s3OrbitAngle) * 72;
        const nextGeo = computeLocalOriginAndGround(nx, ny, 140);
        try {
          await s3Program.setUniforms(
            { windStrength: 1.0, groundOffset: nextGeo.groundOffset },
            { originEcef: nextGeo.originEcef }
          );
        } catch {
          // Ignore teardown race.
        }
      }, 60);
      updateS3Buttons();
      if (onStatus) onStatus('S3 龙卷风已激活：仅卷起幕墙玻璃 (FEATURE_MATERIAL_TRANSLUCENT)，取消“刮风”后自动落地休眠');
    } catch (error) {
      if (onStatus) onStatus('S3 龙卷风启动失败: ' + String(error));
    } finally {
      s3Busy = false;
    }
  });

  s3WindOnEl.addEventListener('change', async () => {
    if (s3Kind !== 'tornado' || !s3Program || s3Program.destroyed) return;
    try {
      await s3Program.setUniforms({ windStrength: s3WindOnEl.checked ? 1.0 : 0.0 });
      if (onStatus) {
        onStatus(
          s3WindOnEl.checked
            ? 'S3 龙卷风风力已恢复，重新卷起幕墙玻璃'
            : 'S3 龙卷风已停风：玻璃自然飘落，停稳后将自动进入 0 GPU 休眠'
        );
      }
    } catch (error) {
      if (onStatus) onStatus('更新风力失败: ' + String(error));
    }
  });

  s3PauseBtn.addEventListener('click', async () => {
    if (!s3Program || s3Program.destroyed) return;
    try {
      await s3Program.setPaused(!s3Program.paused);
      updateS3Buttons();
    } catch (error) {
      if (onStatus) onStatus('暂停切换失败: ' + String(error));
    }
  });

  s3ResetBtn.addEventListener('click', async () => {
    if (!s3Program || s3Program.destroyed) return;
    try {
      s3BlastSeq = 0;
      if (s3Kind === 'shell') {
        await s3Program.setUniforms({ blastSeq: 0 });
      }
      await s3Program.resetState();
      if (onStatus) onStatus('S3 建筑状态已一键复原');
    } catch (error) {
      if (onStatus) onStatus('复位失败: ' + String(error));
    }
  });

  s3StopBtn.addEventListener('click', () => {
    void stopS3Program(true);
  });

  // --- Primitive Click-to-Fracture Controls ---
  const fracModeEl = panel.querySelector('[data-role="fractureClickMode"]');
  const fracPatternEl = panel.querySelector('[data-role="fracturePattern"]');
  const fracPiecesEl = panel.querySelector('[data-role="fracturePieces"]');
  const fracPiecesValEl = panel.querySelector('[data-role="fracturePiecesValue"]');
  const fracImpulseEl = panel.querySelector('[data-role="fractureImpulse"]');
  const fracImpulseValEl = panel.querySelector('[data-role="fractureImpulseValue"]');
  const fracClearBtn = panel.querySelector('[data-action="fractureClear"]');
  const fracStatusEl = panel.querySelector('[data-role="fractureStatus"]');
  let fracTelemetryTimer = 0;

  const stopFractureTelemetry = () => {
    if (fracTelemetryTimer) {
      clearInterval(fracTelemetryTimer);
      fracTelemetryTimer = 0;
    }
  };
  const refreshFractureTelemetry = async () => {
    try {
      const snap = await viewer.scene.models.inspectFractures();
      if (snap.activeFractures === 0) {
        stopFractureTelemetry();
        fracStatusEl.textContent = fracModeEl.checked
          ? '点击即碎已开启 · 点击任意幕墙玻璃或混凝土构件（落地碎片可再点二次碎裂）'
          : '待命 · 勾选“点击即碎”后点击建筑构件实时损毁';
        return;
      }
      fracStatusEl.textContent =
        `碎裂 ${snap.activeFractures} 处 · 碎片 ${snap.totalPieces} (不透明 ${snap.opaquePieces} / 玻璃 ${snap.glassPieces}) · ` +
        `状态 ${snap.sleepState} · tick ${snap.simulationTick} · dispatch ${snap.dispatchCount}`;
    } catch {
      // Ignore teardown races.
    }
  };
  const startFractureTelemetry = () => {
    if (fracTelemetryTimer) return;
    fracTelemetryTimer = setInterval(() => {
      void refreshFractureTelemetry();
    }, 350);
  };

  fracModeEl.addEventListener('change', () => {
    viewer.canvas.style.cursor = fracModeEl.checked ? 'crosshair' : '';
    void refreshFractureTelemetry();
    if (onStatus) {
      onStatus(
        fracModeEl.checked
          ? '点击即碎模式已开启：左键点击任意玻璃/墙体即刻实时切碎（点击碎片支持二次碎裂）'
          : '已切换回普通点选模式'
      );
    }
  });
  fracPiecesEl.addEventListener('input', () => {
    fracPiecesValEl.textContent = String(fracPiecesEl.value);
  });
  fracImpulseEl.addEventListener('input', () => {
    fracImpulseValEl.textContent = Number(fracImpulseEl.value).toFixed(1) + 'm/s';
  });
  const fracPresets = {
    crisp: { pieces: 24, impulse: 13 },
    heavy: { pieces: 48, impulse: 24 },
    obliterate: { pieces: 84, impulse: 38 },
  };
  for (const btn of panel.querySelectorAll('[data-frac-preset]')) {
    btn.addEventListener('click', () => {
      const cfg = fracPresets[btn.dataset.fracPreset];
      if (!cfg) return;
      fracPiecesEl.value = String(cfg.pieces);
      fracPiecesValEl.textContent = String(cfg.pieces);
      fracImpulseEl.value = String(cfg.impulse);
      fracImpulseValEl.textContent = cfg.impulse.toFixed(1) + 'm/s';
      if (!fracModeEl.checked) {
        fracModeEl.checked = true;
        viewer.canvas.style.cursor = 'crosshair';
        void refreshFractureTelemetry();
      }
      if (onStatus) {
        onStatus(`已切换碎裂烈度：${btn.textContent} · 冲量 ${cfg.impulse.toFixed(1)}m/s（大构件自动按尺度再加细）`);
      }
    });
  }
  fracClearBtn.addEventListener('click', async () => {
    try {
      await viewer.scene.models.clearFractures();
      stopFractureTelemetry();
      await refreshFractureTelemetry();
      if (onStatus) onStatus('已清空全部碎片并复原所有原构件');
    } catch (error) {
      if (onStatus) onStatus('复原失败: ' + String(error));
    }
  });

  return {
    isFractureMode() {
      return Boolean(fracModeEl.checked);
    },
    async handleFractureClick(u, v) {
      const impulse = Number(fracImpulseEl.value);
      const opts = {
        pattern: fracPatternEl.value,
        pieceCount: Number(fracPiecesEl.value),
        impulse,
        angularImpulse: Math.min(35, Math.max(4, impulse * 0.52)),
        allowSecondaryFracture: true,
        maxFractureLevel: 3,
      };
      const result = await viewer.scene.models.fractureAt(u, v, opts);
      if (!result) {
        if (onStatus) onStatus('未击中可碎裂构件（或已达最大二次碎裂层级）');
        return null;
      }
      startFractureTelemetry();
      void refreshFractureTelemetry();
      const label =
        result.hitKind === 'fracture'
          ? `二次碎裂 (Lv.${result.fractureLevel})`
          : result.translucent
            ? '玻璃放射碎裂'
            : '实心3D块切';
      if (onStatus) {
        onStatus(
          `${label} [${result.pattern}] · 生成 ${result.pieceCount} 块 (${result.triangleCount} 三角) · ` +
            `抽 ${result.extractMs.toFixed(1)}ms / 切 ${result.fractureMs.toFixed(1)}ms`
        );
      }
      return result;
    },
    setPickedHit(hit) {
      selectTargetFromHit(hit, true);
    },
    destroy() {
      stopExplodePlayback();
      stopFractureTelemetry();
      viewer.canvas.style.cursor = '';
      void stopS3Program(false);
      root.remove();
    },
  };
}
