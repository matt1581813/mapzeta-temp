/** Collapsible interactive styling toolbar for testing per-feature / component / model styling. */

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

export function attachStylePanel(viewer, parent, onStatus) {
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
    } else if (Number(els.explodeProgress.value) <= 0.001) {
      els.explodeProgress.value = '0.50';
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

  return {
    setPickedHit(hit) {
      selectTargetFromHit(hit, true);
    },
    destroy() {
      stopExplodePlayback();
      root.remove();
    },
  };
}
