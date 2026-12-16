/** Collapsible interactive styling toolbar for testing per-feature / component / model styling, GPU explode, and destruction. */
import {
  Cartesian3,
  deriveDestructionPhysics,
  deriveTornadoPhysicsFromWindSpeed,
  getTornadoEfRating,
} from '/mapzeta.js';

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

export function attachStylePanel(viewer, parent, onStatus, panelOptions = {}) {
  const defaultOriginVec = Cartesian3.fromDegrees(116.459, 39.912, 0);
  const buildingOriginEcef =
    Array.isArray(panelOptions.originEcef) && panelOptions.originEcef.length === 3
      ? panelOptions.originEcef
      : [defaultOriginVec.x, defaultOriginVec.y, defaultOriginVec.z];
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
    <div style="background:#1e1924;border:1px solid #593b6b;border-radius:5px;padding:8px 9px;margin-bottom:10px;display:flex;flex-direction:column;gap:6px">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:6px">
        <label style="display:inline-flex;align-items:center;gap:5px;font-weight:600;font-size:12px;color:#f3b5ff;cursor:pointer">
          <input type="checkbox" data-role="fractureClickMode" />点击即碎 (物理破坏)
        </label>
        <button type="button" data-action="fractureClear" style="padding:2px 7px;font-size:11px">一键复原</button>
      </div>
      <div style="display:flex;align-items:center;gap:4px;font-size:11px">
        <span style="color:#9eb3c4;width:48px;flex:none">破坏层级</span>
        <button type="button" data-destruction-granularity="feature" style="flex:1;padding:2px 3px;font-size:11px;background:#1f4d3a;border-color:#58d69a;color:#ffffff;font-weight:600">全楼爆碎</button>
        <button type="button" data-destruction-granularity="hybrid" style="flex:1;padding:2px 3px;font-size:11px">混合碎碴</button>
        <button type="button" data-destruction-granularity="primitive" style="flex:1;padding:2px 3px;font-size:11px">图元切碎</button>
      </div>
      <div style="display:flex;align-items:center;gap:6px;font-size:11px">
        <span style="color:#9eb3c4;width:54px;flex:none" title="整个剥离过程中累计剥离的全楼玻璃总百分比（沿龙卷风柱一批批剥离）">总剥离率</span>
        <input type="range" data-role="destructionRatio" min="10" max="100" step="5" value="85" style="flex:1" />
        <span data-role="destructionRatioValue" style="width:36px;text-align:right">85%</span>
      </div>
      <div style="display:flex;align-items:center;gap:4px;font-size:11px">
        <span style="color:#9eb3c4;width:54px;flex:none" title="改良藤田级数 (EF3-EF5)：按真实切向风速物理联动风压、旋转、升力与 12-38m/s 合理扫速">龙卷等级</span>
        <button type="button" data-tornado-ef="68" style="flex:1;padding:2px 3px;font-size:11px">EF3 68</button>
        <button type="button" data-tornado-ef="85" style="flex:1;padding:2px 3px;font-size:11px;background:#264659;border-color:#6bc4e8;color:#ffffff;font-weight:600">EF4 85</button>
        <button type="button" data-tornado-ef="105" style="flex:1;padding:2px 3px;font-size:11px">EF5 105</button>
      </div>
      <div style="display:flex;align-items:center;gap:6px;font-size:11px">
        <span style="color:#9eb3c4;width:54px;flex:none" title="核心切向旋转风速 (EF2 55m/s - 历史极值 EF5 135m/s)，自动推导 12-38m/s 合理风柱扫速">切向风速</span>
        <input type="range" data-role="tornadoWindSpeed" min="55" max="135" step="1" value="85" style="flex:1" />
        <span data-role="tornadoWindSpeedValue" style="width:68px;text-align:right">85m/s EF4</span>
      </div>
      <details open style="background:#151221;border:1px solid #35425e;border-radius:4px;padding:5px 6px">
        <summary style="cursor:pointer;font-size:11px;font-weight:600;color:#8be8cb;user-select:none;display:flex;align-items:center;justify-content:space-between;gap:6px">
          <span>漩涡川流 · 形态与位置</span>
          <span style="display:inline-flex;align-items:center;gap:4px;font-weight:400;font-size:10px;color:#9eb3c4">
            慢<span style="display:inline-block;width:46px;height:6px;border-radius:3px;background:linear-gradient(90deg,#0fdba8,#42f057,#fae029,#ff6b14,#fa2424)"></span>快
          </span>
        </summary>
        <div style="display:flex;flex-direction:column;gap:4px;margin-top:5px;font-size:11px">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:6px">
            <label style="display:inline-flex;align-items:center;gap:4px;color:#cdebe2;cursor:pointer">
              <input type="checkbox" data-role="streamlineEnabled" checked />显示 3D 川流曲线
            </label>
            <button type="button" data-action="vortexResetPos" style="padding:1px 6px;font-size:10px" title="将龙卷风中心复位回中国尊正中央并恢复默认形态">归中复位</button>
          </div>
          <div style="display:flex;align-items:center;gap:6px">
            <span style="color:#9eb3c4;width:54px;flex:none" title="中高层倒锥漏斗水平扩散倍率（同时控制碎玻璃水平抛射宽度与流线外张幅度）">水平扩散</span>
            <input type="range" data-role="funnelSpread" min="0.5" max="2.5" step="0.1" value="1.6" style="flex:1" />
            <span data-role="funnelSpreadValue" style="width:42px;text-align:right">1.6×</span>
          </div>
          <div style="display:flex;align-items:center;gap:6px">
            <span style="color:#9eb3c4;width:54px;flex:none" title="底层风眼壁基础半径（决定核心高速带宽度）">风眼半径</span>
            <input type="range" data-role="vortexCoreRadius" min="20" max="100" step="2" value="44" style="flex:1" />
            <span data-role="vortexCoreRadiusValue" style="width:42px;text-align:right">44m</span>
          </div>
          <div style="display:flex;align-items:center;gap:6px">
            <span style="color:#9eb3c4;width:54px;flex:none" title="川流曲线绕塔身攀升的螺旋缠绕紧度">螺旋紧度</span>
            <input type="range" data-role="streamlineSwirlTurns" min="0.5" max="2.2" step="0.05" value="1.15" style="flex:1" />
            <span data-role="streamlineSwirlTurnsValue" style="width:42px;text-align:right">1.15×</span>
          </div>
          <div style="display:flex;align-items:center;gap:6px">
            <span style="color:#9eb3c4;width:54px;flex:none" title="龙卷风中心相对中国尊的东向水平位置偏移 (米)">位置 X(东)</span>
            <input type="range" data-role="vortexPosX" min="-300" max="300" step="5" value="0" style="flex:1" />
            <span data-role="vortexPosXValue" style="width:42px;text-align:right">0m</span>
          </div>
          <div style="display:flex;align-items:center;gap:6px">
            <span style="color:#9eb3c4;width:54px;flex:none" title="龙卷风中心相对中国尊的北向水平位置偏移 (米)">位置 Y(北)</span>
            <input type="range" data-role="vortexPosY" min="-300" max="300" step="5" value="0" style="flex:1" />
            <span data-role="vortexPosYValue" style="width:42px;text-align:right">0m</span>
          </div>
          <div style="display:flex;align-items:center;gap:6px">
            <span style="color:#9eb3c4;width:54px;flex:none" title="风眼绕中心公转半径（0m=定点抱楼漩涡，>0m=偏心环绕扫楼）">环绕半径</span>
            <input type="range" data-role="vortexOrbitRadius" min="0" max="120" step="2" value="18" style="flex:1" />
            <span data-role="vortexOrbitRadiusValue" style="width:42px;text-align:right">18m</span>
          </div>
          <div style="display:flex;align-items:center;gap:4px">
            <span style="color:#9eb3c4;width:54px;flex:none" title="颜色映射最低参考风速（绿→红下限）：低于此速度呈青绿，越高越靠近红色，避免整场偏红">色带下限</span>
            <input type="range" data-role="streamlineSpeedMin" min="10" max="95" step="1" value="29" style="flex:1" />
            <span data-role="streamlineSpeedMinValue" style="width:40px;text-align:right">29m/s</span>
            <button type="button" data-action="streamlineSpeedAuto" style="padding:1px 4px;font-size:10px" title="恢复自动按当前切向风速约 34% 动态锚定绿色下限">自动</button>
          </div>
          <div style="display:flex;align-items:center;gap:6px">
            <span style="color:#9eb3c4;width:54px;flex:none" title="GPU 实时渲染的 3D 漩涡流线条数">流线密度</span>
            <input type="range" data-role="streamlineCount" min="64" max="800" step="16" value="288" style="flex:1" />
            <span data-role="streamlineCountValue" style="width:42px;text-align:right">288条</span>
          </div>
          <div style="display:flex;align-items:center;gap:6px">
            <span style="color:#9eb3c4;width:54px;flex:none" title="单条 3D 川流丝带的视觉粗细">流线粗细</span>
            <input type="range" data-role="streamlineWidth" min="0.3" max="2.5" step="0.05" value="0.95" style="flex:1" />
            <span data-role="streamlineWidthValue" style="width:42px;text-align:right">0.95m</span>
          </div>
        </div>
      </details>
      <div style="display:flex;align-items:center;gap:6px;font-size:11px">
        <span style="color:#9eb3c4;width:48px;flex:none">切分</span>
        <select data-role="fracturePattern" style="flex:1;background:#14101a;color:#f0f6fa;border:1px solid #523b63;border-radius:4px;padding:2px 6px;font:inherit">
          <option value="auto">自动（按材质匹配切法）</option>
          <option value="radialGlass">放射蜘蛛网玻璃切</option>
          <option value="voronoiSolid">实心 3D Voronoi + 闭口断面</option>
          <option value="woodSplinter">木材长条纤维撕裂</option>
          <option value="clusterSplit">快速空间聚类拆块</option>
        </select>
      </div>
      <div style="display:flex;align-items:center;gap:6px;font-size:11px">
        <span style="color:#9eb3c4;width:48px;flex:none">材质</span>
        <select data-role="fractureMaterial" style="flex:1;background:#14101a;color:#f0f6fa;border:1px solid #523b63;border-radius:4px;padding:2px 6px;font:inherit">
          <option value="auto">自动识别（跟随 SDK 材质绑定）</option>
        </select>
      </div>
      <details data-role="materialSdkSection" style="background:#151221;border:1px solid #483566;border-radius:4px;padding:5px 6px">
        <summary style="cursor:pointer;font-size:11px;font-weight:600;color:#d6b5ff;user-select:none;display:flex;align-items:center;justify-content:space-between;gap:6px">
          <span>互动材质参数 (SDK 调试)</span>
          <span data-role="matSummaryTag" style="font-weight:400;font-size:10px;color:#9eb3c4">22 内置</span>
        </summary>
        <div style="display:flex;flex-direction:column;gap:4px;margin-top:5px;font-size:11px">
          <div style="display:flex;align-items:center;gap:5px">
            <span style="color:#9eb3c4;width:48px;flex:none">编辑项</span>
            <select data-role="matEditSelect" style="flex:1;background:#100d17;color:#f0f6fa;border:1px solid #4b3963;border-radius:4px;padding:2px 5px;font:inherit"></select>
          </div>
          <div style="display:flex;align-items:center;gap:6px">
            <span style="color:#9eb3c4;width:48px;flex:none" title="材料质量密度 (kg/m³)，引擎内部自动按 ×0.001 折算为吨/m³">密度</span>
            <input type="range" data-role="matDensity" min="50" max="10000" step="50" value="2500" style="flex:1" />
            <span data-role="matDensityValue" style="width:62px;text-align:right">2500 kg/m³</span>
          </div>
          <div style="display:flex;align-items:center;gap:6px">
            <span style="color:#9eb3c4;width:48px;flex:none" title="等效破坏荷载阈值 (kPa，玻璃基准 5.0 kPa)">抗破强度</span>
            <input type="range" data-role="matStrength" min="0.5" max="300" step="0.5" value="5" style="flex:1" />
            <span data-role="matStrengthValue" style="width:62px;text-align:right">5.0 kPa</span>
          </div>
          <div style="display:flex;align-items:center;gap:6px">
            <span style="color:#9eb3c4;width:48px;flex:none" title="脆性度 (0=高韧金属/软质, 1=极脆钢化玻璃)">脆性度</span>
            <input type="range" data-role="matBrittleness" min="0" max="1" step="0.02" value="0.9" style="flex:1" />
            <span data-role="matBrittlenessValue" style="width:62px;text-align:right">0.90</span>
          </div>
          <div style="display:flex;align-items:center;gap:6px">
            <span style="color:#9eb3c4;width:48px;flex:none" title="碰撞恢复系数 (0=无弹, 0.95=高弹)">弹性</span>
            <input type="range" data-role="matRestitution" min="0" max="0.95" step="0.02" value="0.34" style="flex:1" />
            <span data-role="matRestitutionValue" style="width:62px;text-align:right">0.34</span>
          </div>
          <div style="display:flex;align-items:center;gap:6px">
            <span style="color:#9eb3c4;width:48px;flex:none" title="接触滑动摩擦系数 (0..2.0)">摩擦</span>
            <input type="range" data-role="matFriction" min="0" max="2" step="0.02" value="0.45" style="flex:1" />
            <span data-role="matFrictionValue" style="width:62px;text-align:right">0.45</span>
          </div>
          <div style="display:flex;align-items:center;gap:5px">
            <span style="color:#9eb3c4;width:48px;flex:none">断口形态</span>
            <select data-role="matFractureType" style="flex:1;background:#100d17;color:#f0f6fa;border:1px solid #4b3963;border-radius:4px;padding:2px 5px;font:inherit">
              <option value="radial">放射蛛网 (radial · 玻璃/瓷砖)</option>
              <option value="chunk">块状剥落 (chunk · 混凝土/砖石)</option>
              <option value="splinter">长条撕裂 (splinter · 木材/纤维)</option>
              <option value="sheet">整片板材 (sheet · 金属/夹胶/铝板)</option>
            </select>
          </div>
          <div data-role="matDerivedInfo" style="background:#100d17;border:1px solid #35274a;border-radius:3px;padding:3px 5px;font-size:10px;color:#b8d7f0;line-height:1.4">
            临界风速 — · 每板碎块 — · 二次自碎 —
          </div>
          <div style="display:flex;align-items:center;gap:4px">
            <button type="button" data-action="matBindGlass" style="flex:1;padding:2px 4px;font-size:10px;background:#1b3847;border-color:#5bb8d9">绑定到幕墙</button>
            <button type="button" data-action="matBindOpaque" style="flex:1;padding:2px 4px;font-size:10px;background:#3a2f22;border-color:#c99c58">绑定到实体</button>
          </div>
          <div style="display:flex;align-items:center;gap:4px">
            <button type="button" data-action="matCreateCustom" style="flex:1;padding:2px 4px;font-size:10px;background:#2a2042;border-color:#9e7ae0">新建自定义</button>
            <button type="button" data-action="matReset" style="flex:1;padding:2px 4px;font-size:10px">恢复默认</button>
            <button type="button" data-action="matClearPhysics" style="flex:1;padding:2px 4px;font-size:10px;background:#3a2024;border-color:#8a4950" title="清空所有模型物理材质，使模型不参与任何物理交互">清空材质</button>
          </div>
          <div data-role="matBindingInfo" style="font-size:10px;color:#9eb3c4">
            物理材质：幕墙→glass · 实体→reinforcedConcrete
          </div>
        </div>
      </details>
      <div style="display:flex;align-items:center;gap:4px;font-size:11px">
        <span style="color:#9eb3c4;width:48px;flex:none" title="快捷设置单块图元切碎精细度与冲量（不改变全楼剥离率）">单块烈度</span>
        <button type="button" data-frac-preset="crisp" style="flex:1;padding:2px 4px;font-size:11px">清脆 25%</button>
        <button type="button" data-frac-preset="heavy" style="flex:1;padding:2px 4px;font-size:11px;background:#3a2248;border-color:#9e62c7">重击 55%</button>
        <button type="button" data-frac-preset="obliterate" style="flex:1;padding:2px 4px;font-size:11px;background:#4c1d2b;border-color:#c95674">粉碎 90%</button>
      </div>
      <div style="display:flex;align-items:center;gap:6px;font-size:11px">
        <span style="color:#9eb3c4;width:48px;flex:none" title="单片幕墙裂解块数精细度（0%=整板掀飞不裂解，60%=每片碎8块，100%=每片碎12块）">局部碎度</span>
        <input type="range" data-role="fractureDensity" min="0" max="100" step="5" value="60" style="flex:1" />
        <span data-role="fractureDensityValue" style="width:36px;text-align:right">60%</span>
      </div>
      <div style="display:flex;align-items:center;gap:6px;font-size:11px">
        <span style="color:#9eb3c4;width:48px;flex:none">冲量</span>
        <input type="range" data-role="fractureImpulse" min="2" max="60" step="1" value="18" style="flex:1" />
        <span data-role="fractureImpulseValue" style="width:42px;text-align:right">18.0m/s</span>
      </div>
      <div style="display:flex;align-items:center;gap:4px;font-size:11px">
        <span style="color:#9eb3c4;width:48px;flex:none">重力</span>
        <button type="button" data-gravity-scale="1" style="flex:1;padding:2px 4px;font-size:11px">1.0× 写实</button>
        <button type="button" data-gravity-scale="2" style="flex:1;padding:2px 4px;font-size:11px;background:#264659;border-color:#6bc4e8;color:#ffffff;font-weight:600">2.0× 高楼</button>
        <button type="button" data-gravity-scale="3" style="flex:1;padding:2px 4px;font-size:11px">3.0× 疾坠</button>
      </div>
      <div style="display:flex;align-items:center;gap:4px;font-size:11px">
        <span style="color:#9eb3c4;width:48px;flex:none">物理核</span>
        <button type="button" data-physics-backend="gpu" style="flex:1;padding:2px 4px;font-size:11px;background:#1f4d3a;border-color:#58d69a;color:#ffffff;font-weight:600">GPU Compute</button>
        <button type="button" data-physics-backend="wasm-rapier" style="flex:1;padding:2px 4px;font-size:11px">CPU Rapier</button>
      </div>
      <div style="display:flex;align-items:center;gap:4px;font-size:11px">
        <label style="display:inline-flex;align-items:center;gap:3px;color:#d6c2e3;cursor:pointer;white-space:nowrap">
          <input type="checkbox" data-role="impactAutoFracture" checked />冲击自碎
        </label>
        <button type="button" data-action="fieldBlast" style="flex:1;padding:2px 4px;font-size:11px;background:#4c231d;border-color:#d46b4b">冲击波</button>
        <button type="button" data-action="fieldVortexToggle" style="flex:1;padding:2px 4px;font-size:11px;background:#193947;border-color:#4ab8d4">龙卷风场</button>
      </div>
      <div style="display:flex;align-items:center;gap:4px;font-size:11px">
        <button type="button" data-action="presetArtillery" style="flex:1;padding:2px 4px;font-size:11px;background:#592222;border-color:#e06c6c">炮弹轰击</button>
        <button type="button" data-action="presetTornadoStrip" style="flex:1;padding:2px 4px;font-size:11px;background:#163d4a;border-color:#5ecbe8">龙卷剥幕墙</button>
        <button type="button" data-action="presetCollapse" style="flex:1;padding:2px 4px;font-size:11px;background:#47341b;border-color:#d9a34a">底座塌落</button>
      </div>
      <div style="display:flex;align-items:center;gap:4px;font-size:11px">
        <button type="button" data-action="presetMassBlast" style="flex:1;padding:3px 6px;font-size:11px;background:#53253c;border-color:#e86ea8;color:#fff;font-weight:600">全楼玻璃爆裂 (GPU 整片/混合)</button>
      </div>
      <div data-role="fractureStatus" style="background:#14101a;border:1px solid #3a2a47;border-radius:4px;padding:4px 6px;font-size:11px;color:#d6c2e3">
        选择“整片全楼”可让 100% 幕墙玻璃以 240 FPS 脱离旋卷；勾选“点击即碎”可单点任意构件实时切碎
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

  // --- Primitive & Full-Building GPU Destruction Controls ---
  const fracModeEl = panel.querySelector('[data-role="fractureClickMode"]');
  const fracPatternEl = panel.querySelector('[data-role="fracturePattern"]');
  const fracMaterialEl = panel.querySelector('[data-role="fractureMaterial"]');
  const matSummaryTagEl = panel.querySelector('[data-role="matSummaryTag"]');
  const matEditSelectEl = panel.querySelector('[data-role="matEditSelect"]');
  const matDensityEl = panel.querySelector('[data-role="matDensity"]');
  const matDensityValEl = panel.querySelector('[data-role="matDensityValue"]');
  const matStrengthEl = panel.querySelector('[data-role="matStrength"]');
  const matStrengthValEl = panel.querySelector('[data-role="matStrengthValue"]');
  const matBrittlenessEl = panel.querySelector('[data-role="matBrittleness"]');
  const matBrittlenessValEl = panel.querySelector('[data-role="matBrittlenessValue"]');
  const matRestitutionEl = panel.querySelector('[data-role="matRestitution"]');
  const matRestitutionValEl = panel.querySelector('[data-role="matRestitutionValue"]');
  const matFrictionEl = panel.querySelector('[data-role="matFriction"]');
  const matFrictionValEl = panel.querySelector('[data-role="matFrictionValue"]');
  const matFractureTypeEl = panel.querySelector('[data-role="matFractureType"]');
  const matDerivedInfoEl = panel.querySelector('[data-role="matDerivedInfo"]');
  const matBindingInfoEl = panel.querySelector('[data-role="matBindingInfo"]');
  const matBindGlassBtn = panel.querySelector('[data-action="matBindGlass"]');
  const matBindOpaqueBtn = panel.querySelector('[data-action="matBindOpaque"]');
  const matCreateCustomBtn = panel.querySelector('[data-action="matCreateCustom"]');
  const matResetBtn = panel.querySelector('[data-action="matReset"]');
  const matClearPhysicsBtn = panel.querySelector('[data-action="matClearPhysics"]');
  const fracDensityEl = panel.querySelector('[data-role="fractureDensity"]');
  const fracDensityValEl = panel.querySelector('[data-role="fractureDensityValue"]');
  const destructionRatioEl = panel.querySelector('[data-role="destructionRatio"]');
  const destructionRatioValEl = panel.querySelector('[data-role="destructionRatioValue"]');
  const windSpeedEl = panel.querySelector('[data-role="tornadoWindSpeed"]');
  const windSpeedValEl = panel.querySelector('[data-role="tornadoWindSpeedValue"]');
  const efButtons = Array.from(panel.querySelectorAll('[data-tornado-ef]'));
  const streamlineEnabledEl = panel.querySelector('[data-role="streamlineEnabled"]');
  const funnelSpreadEl = panel.querySelector('[data-role="funnelSpread"]');
  const funnelSpreadValEl = panel.querySelector('[data-role="funnelSpreadValue"]');
  const vortexCoreRadiusEl = panel.querySelector('[data-role="vortexCoreRadius"]');
  const vortexCoreRadiusValEl = panel.querySelector('[data-role="vortexCoreRadiusValue"]');
  const streamlineSwirlTurnsEl = panel.querySelector('[data-role="streamlineSwirlTurns"]');
  const streamlineSwirlTurnsValEl = panel.querySelector('[data-role="streamlineSwirlTurnsValue"]');
  const vortexPosXEl = panel.querySelector('[data-role="vortexPosX"]');
  const vortexPosXValEl = panel.querySelector('[data-role="vortexPosXValue"]');
  const vortexPosYEl = panel.querySelector('[data-role="vortexPosY"]');
  const vortexPosYValEl = panel.querySelector('[data-role="vortexPosYValue"]');
  const vortexOrbitRadiusEl = panel.querySelector('[data-role="vortexOrbitRadius"]');
  const vortexOrbitRadiusValEl = panel.querySelector('[data-role="vortexOrbitRadiusValue"]');
  const streamlineSpeedMinEl = panel.querySelector('[data-role="streamlineSpeedMin"]');
  const streamlineSpeedMinValEl = panel.querySelector('[data-role="streamlineSpeedMinValue"]');
  const streamlineSpeedAutoBtn = panel.querySelector('[data-action="streamlineSpeedAuto"]');
  const vortexResetPosBtn = panel.querySelector('[data-action="vortexResetPos"]');
  const streamlineCountEl = panel.querySelector('[data-role="streamlineCount"]');
  const streamlineCountValEl = panel.querySelector('[data-role="streamlineCountValue"]');
  const streamlineWidthEl = panel.querySelector('[data-role="streamlineWidth"]');
  const streamlineWidthValEl = panel.querySelector('[data-role="streamlineWidthValue"]');
  let streamlineSpeedMinManual = false;
  const fracImpulseEl = panel.querySelector('[data-role="fractureImpulse"]');
  const fracImpulseValEl = panel.querySelector('[data-role="fractureImpulseValue"]');
  const fracClearBtn = panel.querySelector('[data-action="fractureClear"]');
  const impactAutoEl = panel.querySelector('[data-role="impactAutoFracture"]');
  const fieldBlastBtn = panel.querySelector('[data-action="fieldBlast"]');
  const fieldVortexBtn = panel.querySelector('[data-action="fieldVortexToggle"]');
  const presetArtilleryBtn = panel.querySelector('[data-action="presetArtillery"]');
  const presetTornadoBtn = panel.querySelector('[data-action="presetTornadoStrip"]');
  const presetCollapseBtn = panel.querySelector('[data-action="presetCollapse"]');
  const presetMassBlastBtn = panel.querySelector('[data-action="presetMassBlast"]');
  const fracStatusEl = panel.querySelector('[data-role="fractureStatus"]');
  const granularityButtons = Array.from(panel.querySelectorAll('[data-destruction-granularity]'));
  const gravityButtons = Array.from(panel.querySelectorAll('[data-gravity-scale]'));
  const EARTH_GRAVITY = 9.81;
  let currentGranularity = 'feature';
  let currentGravityScale = 2;
  let currentGravity = EARTH_GRAVITY * currentGravityScale;
  let activeMassSession = null;
  let userManualDensityOverride = false;
  let customMaterialSeq = 1;

  // --- Thin Interactive Physical Material SDK Debug Panel (uses recommended domain('rigidBody') handle) ---
  const materialsApi = viewer.scene.materialPhysics;
  const rigidDomain = materialsApi.domain('rigidBody');
  const MATERIAL_GROUPS = [
    { label: '玻璃与幕墙', ids: ['glass', 'temperedGlass', 'laminatedGlass'] },
    { label: '混凝土与铺装', ids: ['concrete', 'reinforcedConcrete', 'mortar', 'asphalt'] },
    { label: '金属构件', ids: ['metal', 'steel', 'stainlessSteel', 'aluminum', 'copper'] },
    { label: '砌体与石材', ids: ['masonry', 'brick', 'aeratedBlock', 'stone', 'ceramicTile'] },
    { label: '木材与轻质内装', ids: ['wood', 'plywood', 'gypsum', 'plastic', 'insulation'] },
  ];
  let currentEditMaterialId = 'glass';

  const populateMaterialDropdown = (selectEl, includeAuto, preserveValue) => {
    const all = materialsApi.list();
    const byId = new Map(all.map((m) => [m.id, m]));
    const placed = new Set();
    selectEl.textContent = '';
    if (includeAuto) {
      const opt = document.createElement('option');
      opt.value = 'auto';
      opt.textContent = '自动识别（跟随 SDK 材质绑定）';
      selectEl.append(opt);
    }
    for (const grp of MATERIAL_GROUPS) {
      const og = document.createElement('optgroup');
      og.label = grp.label;
      for (const id of grp.ids) {
        const snap = byId.get(id);
        if (!snap) continue;
        placed.add(id);
        const opt = document.createElement('option');
        opt.value = snap.id;
        opt.textContent = snap.label;
        og.append(opt);
      }
      if (og.children.length > 0) selectEl.append(og);
    }
    const customList = all.filter((m) => !placed.has(m.id));
    if (customList.length > 0) {
      const og = document.createElement('optgroup');
      og.label = '自定义材质';
      for (const snap of customList) {
        const opt = document.createElement('option');
        opt.value = snap.id;
        opt.textContent = `${snap.label} (${snap.id})`;
        og.append(opt);
      }
      selectEl.append(og);
    }
    if (preserveValue && (preserveValue === 'auto' || byId.has(preserveValue))) {
      selectEl.value = preserveValue;
    } else {
      selectEl.value = includeAuto ? 'auto' : 'glass';
    }
  };

  const syncMaterialEditorUi = () => {
    const all = materialsApi.list();
    const customCount = all.filter((m) => !m.builtin).length;
    matSummaryTagEl.textContent = customCount > 0 ? `22 内置 + ${customCount} 自定义` : '22 内置';

    const prevFrac = fracMaterialEl.value || 'auto';
    populateMaterialDropdown(fracMaterialEl, true, prevFrac);
    if (!materialsApi.has(currentEditMaterialId)) {
      currentEditMaterialId = 'glass';
    }
    populateMaterialDropdown(matEditSelectEl, false, currentEditMaterialId);

    const snap = materialsApi.get(currentEditMaterialId) ?? materialsApi.get('glass');
    if (snap) {
      const p = snap.properties;
      if (p.density > Number(matDensityEl.max)) {
        matDensityEl.max = String(Math.min(22000, Math.ceil(p.density / 500) * 500));
      }
      if (p.strength > Number(matStrengthEl.max)) {
        matStrengthEl.max = String(Math.min(5000, Math.ceil(p.strength / 50) * 50));
      }
      matDensityEl.value = String(p.density);
      matDensityValEl.textContent = `${Math.round(p.density)} kg/m³`;
      matStrengthEl.value = String(p.strength);
      matStrengthValEl.textContent = `${p.strength.toFixed(1)} kPa`;
      matBrittlenessEl.value = String(p.brittleness);
      matBrittlenessValEl.textContent = p.brittleness.toFixed(2);
      matRestitutionEl.value = String(p.restitution);
      matRestitutionValEl.textContent = p.restitution.toFixed(2);
      matFrictionEl.value = String(p.friction);
      matFrictionValEl.textContent = p.friction.toFixed(2);
      matFractureTypeEl.value = p.fractureType;
      matResetBtn.textContent = snap.builtin ? '恢复默认' : '删除自定义';

      const derived = deriveDestructionPhysics(snap);
      const shardText =
        derived.gpuShardsPerPanel > 0 ? `${derived.gpuShardsPerPanel} 块/板` : '整板掀飞 (0 碎)';
      matDerivedInfoEl.textContent =
        `临界风速 ~${derived.criticalWindSpeedMps}m/s · ${shardText} · 抗风 ${derived.windBondFactor.toFixed(2)}× · ` +
        `${derived.allowSecondaryFracture ? '允许自碎' : '不自碎'} · ${derived.loadBearing ? '承重' : '非承重'}`;
    }

    const models = viewer.scene.models.list();
    const firstModelPhys = models.length > 0 ? models[0].getMaterialPhysics() : undefined;
    const glassMat =
      firstModelPhys?.translucentMaterial?.id ??
      firstModelPhys?.defaultMaterial?.id ??
      materialsApi.getClassDefault('translucent');
    const opaqueMat =
      firstModelPhys?.opaqueMaterial?.id ??
      firstModelPhys?.defaultMaterial?.id ??
      materialsApi.getClassDefault('opaque');
    if (glassMat === undefined && opaqueMat === undefined) {
      matBindingInfoEl.textContent = '物理材质：未配置（不参与物理交互）';
    } else {
      matBindingInfoEl.textContent = `模型物理材质：幕墙→${glassMat ?? '无'} · 实体→${opaqueMat ?? '无'}`;
    }
  };

  let matEditTimer = 0;
  const pushMaterialEditorPatch = () => {
    const id = currentEditMaterialId;
    const properties = {
      density: Number(matDensityEl.value),
      strength: Number(matStrengthEl.value),
      brittleness: Number(matBrittlenessEl.value),
      restitution: Number(matRestitutionEl.value),
      friction: Number(matFrictionEl.value),
      fractureType: matFractureTypeEl.value,
    };
    matDensityValEl.textContent = `${Math.round(properties.density)} kg/m³`;
    matStrengthValEl.textContent = `${properties.strength.toFixed(1)} kPa`;
    matBrittlenessValEl.textContent = properties.brittleness.toFixed(2);
    matRestitutionValEl.textContent = properties.restitution.toFixed(2);
    matFrictionValEl.textContent = properties.friction.toFixed(2);
    clearTimeout(matEditTimer);
    matEditTimer = setTimeout(() => {
      void materialsApi.update(id, { properties }).catch((error) => {
        if (onStatus) onStatus('更新互动材质失败: ' + String(error));
      });
    }, 35);
  };

  for (const el of [matDensityEl, matStrengthEl, matBrittlenessEl, matRestitutionEl, matFrictionEl]) {
    el.addEventListener('input', pushMaterialEditorPatch);
  }
  matFractureTypeEl.addEventListener('change', pushMaterialEditorPatch);

  matEditSelectEl.addEventListener('change', () => {
    currentEditMaterialId = matEditSelectEl.value;
    syncMaterialEditorUi();
  });

  fracMaterialEl.addEventListener('change', () => {
    const val = fracMaterialEl.value;
    if (val !== 'auto' && materialsApi.has(val)) {
      currentEditMaterialId = val;
      syncMaterialEditorUi();
      if (activeMassSession) {
        void activeMassSession.update({ materialId: val }).catch(() => undefined);
      }
    }
  });

  const applyModelClassMaterialPhysics = async (which, id) => {
    const models = viewer.scene.models.list();
    if (models.length === 0) {
      await materialsApi.setClassDefault(which, id);
      return;
    }
    await Promise.all(
      models.map((m) => {
        const cur = m.getMaterialPhysics();
        const curTrans = cur.translucentMaterial?.id ?? cur.defaultMaterial?.id;
        const curOpaque = cur.opaqueMaterial?.id ?? cur.defaultMaterial?.id;
        const nextTrans = which === 'translucent' ? id : curTrans;
        const nextOpaque = which === 'opaque' ? id : curOpaque;
        return m.setMaterialPhysics({
          ...(nextTrans === undefined ? {} : { translucent: nextTrans }),
          ...(nextOpaque === undefined ? {} : { opaque: nextOpaque }),
        });
      })
    );
  };

  matBindGlassBtn.addEventListener('click', () => {
    const id = currentEditMaterialId;
    userManualDensityOverride = false;
    void applyModelClassMaterialPhysics('translucent', id)
      .then(() => {
        if (onStatus) {
          const label = materialsApi.get(id)?.label ?? id;
          onStatus(`已将全楼半透明幕墙绑定为「${label}」(实时同步 GPU MaterialTable 与刚体)`);
        }
      })
      .catch((error) => {
        if (onStatus) onStatus('绑定幕墙材质失败: ' + String(error));
      });
  });

  matBindOpaqueBtn.addEventListener('click', () => {
    const id = currentEditMaterialId;
    void applyModelClassMaterialPhysics('opaque', id)
      .then(() => {
        if (onStatus) {
          const label = materialsApi.get(id)?.label ?? id;
          onStatus(`已将不透明实体构件绑定为「${label}」(实时同步承重塌落与冲击自碎阈值)`);
        }
      })
      .catch((error) => {
        if (onStatus) onStatus('绑定实体材质失败: ' + String(error));
      });
  });

  matClearPhysicsBtn.addEventListener('click', () => {
    void (async () => {
      const models = viewer.scene.models.list();
      await Promise.all(models.map((m) => m.clearMaterialPhysics()));
      await materialsApi.clearBindings();
      syncMaterialEditorUi();
      if (onStatus) {
        onStatus('已清空全部模型物理材质：未配置物理材质的构件不再参与任何物理交互');
      }
    })().catch((error) => {
      if (onStatus) onStatus('清空物理材质失败: ' + String(error));
    });
  });

  matCreateCustomBtn.addEventListener('click', () => {
    const baseId = currentEditMaterialId;
    const baseSnap = rigidDomain.get(baseId) ?? rigidDomain.get('glass');
    const newId = `customMat_${customMaterialSeq++}`;
    void rigidDomain
      .register({
        id: newId,
        label: `自定义_${baseSnap ? baseSnap.id : 'glass'}_${customMaterialSeq - 1}`,
        properties: { ...baseSnap.properties },
        ...(baseSnap?.fallbackInteriorRgba ? { fallbackInteriorRgba: [...baseSnap.fallbackInteriorRgba] } : {}),
      })
      .then((created) => {
        currentEditMaterialId = created.id;
        syncMaterialEditorUi();
        if (onStatus) {
          onStatus(`已通过 SDK 注册自定义互动材质「${created.label}」(GPU 槽位 #${created.slot})`);
        }
      })
      .catch((error) => {
        if (onStatus) onStatus('注册自定义材质失败: ' + String(error));
      });
  });

  matResetBtn.addEventListener('click', () => {
    const snap = materialsApi.get(currentEditMaterialId);
    if (!snap) return;
    if (snap.builtin) {
      void materialsApi
        .reset(snap.id)
        .then(() => {
          if (onStatus) onStatus(`已将内置材质「${snap.label}」恢复默认物理参数`);
        })
        .catch((error) => {
          if (onStatus) onStatus('恢复默认材质失败: ' + String(error));
        });
    } else {
      void materialsApi
        .remove(snap.id)
        .then(() => {
          currentEditMaterialId = 'glass';
          syncMaterialEditorUi();
          if (onStatus) onStatus(`已删除自定义材质「${snap.id}」（槽位保护至一键复原后回收）`);
        })
        .catch((error) => {
          if (onStatus) onStatus('删除自定义材质失败: ' + String(error));
        });
    }
  });

  const unsubscribeMaterials = materialsApi.onChange(() => {
    syncMaterialEditorUi();
  });
  syncMaterialEditorUi();

  const applyGranularity = (granularity, announce) => {
    currentGranularity = granularity;
    for (const btn of granularityButtons) {
      const active = btn.dataset.destructionGranularity === granularity;
      btn.style.background = active
        ? granularity === 'feature'
          ? '#1f4d3a'
          : granularity === 'hybrid'
            ? '#3b2c59'
            : '#264659'
        : '';
      btn.style.borderColor = active
        ? granularity === 'feature'
          ? '#58d69a'
          : granularity === 'hybrid'
            ? '#b68cff'
            : '#6bc4e8'
        : '';
      btn.style.color = active ? '#ffffff' : '';
      btn.style.fontWeight = active ? '600' : '';
    }
    if (announce && onStatus) {
      const labels = {
        feature: '全楼爆碎 (GPU 26万碎片池)：每片剥离幕墙原地裂解为 3-12 块尖锐碎玻璃 (局部碎度=0%可整板掀飞)',
        hybrid: '混合碎碴 (全楼 GPU 爆碎 + 焦点 CPU 精准原几何切碎)',
        primitive: '图元切碎 (CPU 原几何精准切分)：适合近景点击即碎、炮弹轰击与底座塌落',
      };
      onStatus(`已切换破坏层级：${labels[granularity] ?? granularity}`);
    }
  };
  for (const btn of granularityButtons) {
    btn.addEventListener('click', () => {
      applyGranularity(btn.dataset.destructionGranularity, true);
    });
  }
  applyGranularity('feature', false);

  const applyGravityScale = (scale, announce) => {
    currentGravityScale = scale;
    currentGravity = Number((EARTH_GRAVITY * scale).toFixed(2));
    for (const btn of gravityButtons) {
      const active = Number(btn.dataset.gravityScale) === scale;
      btn.style.background = active ? '#264659' : '';
      btn.style.borderColor = active ? '#6bc4e8' : '';
      btn.style.color = active ? '#ffffff' : '';
      btn.style.fontWeight = active ? '600' : '';
    }
    void viewer.scene.destruction.setGravity(currentGravity).catch(() => undefined);
    if (announce && onStatus) {
      onStatus(`已切换破坏重力：${scale.toFixed(1)}× (${currentGravity.toFixed(2)} m/s²)`);
    }
  };
  for (const btn of gravityButtons) {
    btn.addEventListener('click', () => {
      applyGravityScale(Number(btn.dataset.gravityScale), true);
    });
  }
  applyGravityScale(2, false);
  const backendButtons = Array.from(panel.querySelectorAll('[data-physics-backend]'));
  let currentPhysicsBackend = 'gpu';
  const applyPhysicsBackend = async (backend, announce) => {
    currentPhysicsBackend = backend;
    for (const btn of backendButtons) {
      const active = btn.dataset.physicsBackend === backend;
      btn.style.background = active ? (backend === 'gpu' ? '#1f4d3a' : '#264659') : '';
      btn.style.borderColor = active ? (backend === 'gpu' ? '#58d69a' : '#6bc4e8') : '';
      btn.style.color = active ? '#ffffff' : '';
      btn.style.fontWeight = active ? '600' : '';
    }
    try {
      vortexFieldActive = false;
      fieldVortexBtn.textContent = '龙卷风场';
      if (activeMassSession && activeMassSession.windEnabled) {
        await activeMassSession.stopWind();
        presetTornadoBtn.textContent = '龙卷剥幕墙';
      }
      await viewer.scene.destruction.setPhysicsBackend(backend);
      void refreshFractureTelemetry();
      if (announce && onStatus) {
        onStatus(
          backend === 'gpu'
            ? '已切换物理后端：GPU Compute（高刷零慢动作主力）'
            : '已切换物理后端：CPU Rapier3D WASM（高精度刚体备选）'
        );
      }
    } catch (error) {
      if (onStatus) onStatus('切换物理后端失败: ' + String(error));
    }
  };
  for (const btn of backendButtons) {
    btn.addEventListener('click', () => {
      void applyPhysicsBackend(btn.dataset.physicsBackend, true);
    });
  }
  let vortexFieldActive = false;
  let fracTelemetryTimer = 0;

  const stopFractureTelemetry = () => {
    if (fracTelemetryTimer) {
      clearInterval(fracTelemetryTimer);
      fracTelemetryTimer = 0;
    }
  };
  const refreshFractureTelemetry = async () => {
    try {
      const [snap, massSnap] = await Promise.all([
        viewer.scene.models.inspectFractures(),
        viewer.scene.destruction.inspectMassDestruction(),
      ]);
      const lines = [];
      if (massSnap && massSnap.featureProgram) {
        const fp = massSnap.featureProgram;
        const effLabel = massSnap.effect === 'blast' ? '爆裂' : massSnap.windEnabled ? '风柱剥离' : '坠落';
        const intactPeeled = Math.max(0, fp.activeCount - (massSnap.windEnabled ? 9 : 0));
        const shatteredPanels = fp.gpuShatteredPanels ?? 0;
        const gpuShards = fp.gpuActiveShards ?? 0;
        const totalPeeled = intactPeeled + shatteredPanels;
        const targetPct = Math.round((massSnap.detachRatio ?? 1) * 100);
        const efTag =
          massSnap.effect === 'tornado'
            ? ` · ${massSnap.efRating} ${Math.round(massSnap.windSpeed)}m/s (扫速 ${massSnap.sweepSpeed.toFixed(0)}m/s)`
            : '';
        const shatterTag =
          gpuShards > 0
            ? `已剥离 ${totalPeeled} 幕墙 → ${gpuShards} 块尖锐碎玻璃`
            : `已剥离 ${totalPeeled} 片`;
        lines.push(
          `全楼GPU [${massSnap.granularity}·${effLabel}${efTag}] ${shatterTag} (目标 ${targetPct}%) · ` +
            `状态 ${fp.sleepState} · tick ${fp.simulationTick}`
        );
      }
      if (snap.activeFractures > 0) {
        const backendName = snap.physicsBackend ?? 'gpu-compute';
        const stepSuffix =
          backendName === 'wasm-rapier' ? ` · ${(snap.rigidBodyStepMs ?? 0).toFixed(2)}ms` : '';
        const backendTag =
          backendName === 'gpu-compute' || backendName === 'wasm-rapier'
            ? ` · 后端 ${backendName} · 碰撞 ${snap.rigidBodyImpacts ?? 0} · 自碎 ${snap.autoSecondaryFractures ?? 0} · 代理 ${snap.staticProxyCount ?? 0} · 场 ${snap.activeFields ?? 0}${stepSuffix}`
            : ` · 后端 ${backendName}`;
        lines.push(
          `碎裂 ${snap.activeFractures} 处 · 碎片 ${snap.totalPieces} (不透明 ${snap.opaquePieces} / 玻璃 ${snap.glassPieces}) · ` +
            `状态 ${snap.sleepState} · tick ${snap.simulationTick} · dispatch ${snap.dispatchCount}${backendTag}`
        );
      }
      if (lines.length === 0) {
        if (!activeMassSession || !activeMassSession.windEnabled) {
          stopFractureTelemetry();
          fracStatusEl.textContent = fracModeEl.checked
            ? '点击即碎已开启 · 点击任意幕墙玻璃或混凝土构件（落地碎片可再点二次碎裂）'
            : '待命 · 点击“龙卷剥幕墙 / 全楼玻璃爆裂”或勾选“点击即碎”';
        } else {
          fracStatusEl.textContent = '龙卷风剥离运行中 · 正在定位并撕扯外幕墙玻璃…';
        }
        return;
      }
      fracStatusEl.textContent = lines.join(' | ');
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
  const densityPctToGpuShards = (pct) => {
    if (pct <= 0) return 0;
    return Math.max(3, Math.min(12, Math.round(2 + (pct / 100) * 10)));
  };
  fracDensityEl.addEventListener('input', () => {
    userManualDensityOverride = true;
    const pct = Number(fracDensityEl.value);
    fracDensityValEl.textContent = String(pct) + '%';
    if (activeMassSession) {
      void activeMassSession.update({ gpuShardsPerPanel: densityPctToGpuShards(pct) }).catch(() => undefined);
    }
  });
  destructionRatioEl.addEventListener('input', () => {
    const pct = Number(destructionRatioEl.value);
    destructionRatioValEl.textContent = String(pct) + '%';
    if (activeMassSession) {
      void activeMassSession.update({ detachRatio: pct / 100 }).catch(() => undefined);
    }
  });
  const syncWindSpeedUi = (speed, announce) => {
    const v = Math.round(speed);
    const ef = getTornadoEfRating(v);
    const derived = deriveTornadoPhysicsFromWindSpeed(v, currentGravityScale);
    windSpeedEl.value = String(v);
    windSpeedValEl.textContent = `${v}m/s ${ef}`;
    if (!streamlineSpeedMinManual) {
      const autoMin = Math.max(10, Math.min(95, Math.round(v * 0.34)));
      streamlineSpeedMinEl.value = String(autoMin);
      streamlineSpeedMinValEl.textContent = `${autoMin}m/s`;
    }
    for (const btn of efButtons) {
      const targetV = Number(btn.dataset.tornadoEf);
      const active = Math.abs(targetV - v) <= 3;
      btn.style.background = active ? (ef === 'EF5' ? '#59222c' : '#264659') : '';
      btn.style.borderColor = active ? (ef === 'EF5' ? '#ff7b93' : '#6bc4e8') : '';
      btn.style.color = active ? '#ffffff' : '';
      btn.style.fontWeight = active ? '600' : '';
    }
    if (activeMassSession && activeMassSession.effect === 'tornado') {
      void activeMassSession.update({ windSpeed: v }).catch(() => undefined);
    }
    if (announce && onStatus) {
      onStatus(
        `龙卷风速：${ef} (${v}m/s / ${Math.round(v * 3.6)}km/h) · 物理联动扫速 ${derived.sweepSpeed}m/s · 上升气流 ${derived.upwardLift.toFixed(0)}m/s²`
      );
    }
  };
  const readVortexMorphologyPatch = () => ({
    centerOffset: [Number(vortexPosXEl.value), Number(vortexPosYEl.value)],
    funnelSpread: Number(funnelSpreadEl.value),
    coreRadius: Number(vortexCoreRadiusEl.value),
    orbitRadius: Number(vortexOrbitRadiusEl.value),
    streamlineEnabled: Boolean(streamlineEnabledEl.checked),
    streamlineCount: Number(streamlineCountEl.value),
    streamlineWidth: Number(streamlineWidthEl.value),
    streamlineSwirlTurns: Number(streamlineSwirlTurnsEl.value),
    streamlineSpeedMin: streamlineSpeedMinManual ? Number(streamlineSpeedMinEl.value) : 0,
  });
  const syncMorphologyLabelsAndPush = () => {
    funnelSpreadValEl.textContent = `${Number(funnelSpreadEl.value).toFixed(1)}×`;
    vortexCoreRadiusValEl.textContent = `${Math.round(Number(vortexCoreRadiusEl.value))}m`;
    streamlineSwirlTurnsValEl.textContent = `${Number(streamlineSwirlTurnsEl.value).toFixed(2)}×`;
    vortexPosXValEl.textContent = `${Math.round(Number(vortexPosXEl.value))}m`;
    vortexPosYValEl.textContent = `${Math.round(Number(vortexPosYEl.value))}m`;
    vortexOrbitRadiusValEl.textContent = `${Math.round(Number(vortexOrbitRadiusEl.value))}m`;
    streamlineSpeedMinValEl.textContent = `${Math.round(Number(streamlineSpeedMinEl.value))}m/s`;
    streamlineCountValEl.textContent = `${Math.round(Number(streamlineCountEl.value))}条`;
    streamlineWidthValEl.textContent = `${Number(streamlineWidthEl.value).toFixed(2)}m`;
    if (activeMassSession && activeMassSession.effect === 'tornado') {
      void activeMassSession.update(readVortexMorphologyPatch()).catch(() => undefined);
    }
  };
  for (const el of [
    funnelSpreadEl,
    vortexCoreRadiusEl,
    streamlineSwirlTurnsEl,
    vortexPosXEl,
    vortexPosYEl,
    vortexOrbitRadiusEl,
    streamlineCountEl,
    streamlineWidthEl,
  ]) {
    el.addEventListener('input', syncMorphologyLabelsAndPush);
  }
  streamlineEnabledEl.addEventListener('change', syncMorphologyLabelsAndPush);
  streamlineSpeedMinEl.addEventListener('input', () => {
    streamlineSpeedMinManual = true;
    syncMorphologyLabelsAndPush();
  });
  streamlineSpeedAutoBtn.addEventListener('click', () => {
    streamlineSpeedMinManual = false;
    const autoMin = Math.max(10, Math.min(95, Math.round(Number(windSpeedEl.value) * 0.34)));
    streamlineSpeedMinEl.value = String(autoMin);
    syncMorphologyLabelsAndPush();
  });
  vortexResetPosBtn.addEventListener('click', () => {
    vortexPosXEl.value = '0';
    vortexPosYEl.value = '0';
    vortexOrbitRadiusEl.value = '18';
    funnelSpreadEl.value = '1.6';
    vortexCoreRadiusEl.value = '44';
    streamlineSwirlTurnsEl.value = '1.15';
    streamlineCountEl.value = '288';
    streamlineWidthEl.value = '0.95';
    streamlineSpeedMinManual = false;
    streamlineSpeedMinEl.value = String(Math.max(10, Math.min(95, Math.round(Number(windSpeedEl.value) * 0.34))));
    syncMorphologyLabelsAndPush();
    if (onStatus) onStatus('已复位龙卷风位置为中国尊正中心，并恢复默认倒锥漏斗与川流形态');
  });
  for (const btn of efButtons) {
    btn.addEventListener('click', () => {
      syncWindSpeedUi(Number(btn.dataset.tornadoEf), true);
    });
  }
  windSpeedEl.addEventListener('input', () => {
    syncWindSpeedUi(Number(windSpeedEl.value), false);
  });
  syncWindSpeedUi(85, false);
  syncMorphologyLabelsAndPush();
  fracImpulseEl.addEventListener('input', () => {
    fracImpulseValEl.textContent = Number(fracImpulseEl.value).toFixed(1) + 'm/s';
  });
  const fracPresets = {
    crisp: { densityPct: 25, impulse: 13 },
    heavy: { densityPct: 55, impulse: 24 },
    obliterate: { densityPct: 90, impulse: 38 },
  };
  for (const btn of panel.querySelectorAll('[data-frac-preset]')) {
    btn.addEventListener('click', () => {
      const cfg = fracPresets[btn.dataset.fracPreset];
      if (!cfg) return;
      fracDensityEl.value = String(cfg.densityPct);
      fracDensityValEl.textContent = cfg.densityPct + '%';
      fracImpulseEl.value = String(cfg.impulse);
      fracImpulseValEl.textContent = cfg.impulse.toFixed(1) + 'm/s';
      if (!fracModeEl.checked) {
        fracModeEl.checked = true;
        viewer.canvas.style.cursor = 'crosshair';
        void refreshFractureTelemetry();
      }
      if (onStatus) {
        onStatus(
          `已切换单块碎裂烈度：${btn.textContent} · 局部碎度 ${cfg.densityPct}% · 冲量 ${cfg.impulse.toFixed(1)}m/s（剥离率保持 ${destructionRatioEl.value}%）`
        );
      }
    });
  }
  impactAutoEl.addEventListener('change', () => {
    void viewer.scene.models.setImpactFractureConfig({ enabled: Boolean(impactAutoEl.checked) });
  });
  fieldBlastBtn.addEventListener('click', () => {
    void viewer.scene.models
      .setPhysicsField({
        id: 1,
        kind: 'radialBlast',
        center: [0, 0, 12],
        centerSpace: 'anchorRelative',
        radius: 180,
        strength: 22,
        upwardLift: 16,
        angularStrength: 0.8,
        falloff: 'smoothstep',
        oneShot: true,
      })
      .then(() => {
        startFractureTelemetry();
        void refreshFractureTelemetry();
        if (onStatus) onStatus('已引爆地面冲击波场（唤醒所有落地碎片并向外抛射）');
      });
  });
  fieldVortexBtn.addEventListener('click', () => {
    vortexFieldActive = !vortexFieldActive;
    fieldVortexBtn.textContent = vortexFieldActive ? '关闭龙卷风' : '龙卷风场';
    if (vortexFieldActive) {
      void viewer.scene.models
        .setPhysicsField({
          id: 2,
          kind: 'vortex',
          center: [0, 0, 0],
          centerSpace: 'anchorRelative',
          axis: [0, 0, 1],
          radius: 165,
          height: 460,
          strength: 56,
          upwardLift: Math.max(30, currentGravity * 2.5),
          inwardPull: 26,
          turbulence: 8,
          angularStrength: 0.9,
          falloff: 'smoothstep',
          oneShot: false,
        })
        .then(() => {
          startFractureTelemetry();
          void refreshFractureTelemetry();
          if (onStatus) {
            onStatus(
              `已开启 ${currentPhysicsBackend === 'gpu' ? 'GPU Compute' : 'Rapier'} 龙卷风场（持续吸卷并抬升所有落地/飞行刚体碎片）`
            );
          }
        });
    } else {
      void viewer.scene.models.removePhysicsField(2).then(() => {
        void refreshFractureTelemetry();
        if (onStatus) onStatus('已关闭龙卷风场，碎片受重力自然回落');
      });
    }
  });
  presetArtilleryBtn.addEventListener('click', async () => {
    try {
      const ratioPct = Number(destructionRatioEl.value);
      const densityPct = Number(fracDensityEl.value);
      if (onStatus) onStatus(`正在定位爆心周边构件并按 ${ratioPct}% 占比实施炮弹轰击…`);
      const res = await viewer.scene.destruction.triggerArtilleryStrike({
        center: [0, -28, 135],
        centerSpace: 'anchorRelative',
        radius: 26,
        destructionRatio: ratioPct / 100,
        maxTargets: Math.max(3, Math.round(12 * (ratioPct / 100))),
        fractureDensity: Math.max(0.1, Math.min(0.55, (densityPct / 100) * 0.55)),
        material: fracMaterialEl.value,
        blastStrength: 22,
        upwardLift: 2.5,
        triggerSupportCollapse: true,
      });
      startFractureTelemetry();
      void refreshFractureTelemetry();
      if (onStatus) {
        const intact = Math.max(0, res.matched - res.fractured);
        onStatus(
          `炮弹定向轰击完成 (${ratioPct}%)：范围内 ${res.matched} 个构件击碎 ${res.fractured} 个（${res.totalPieces} 块），保留 ${intact} 个 · 级联塌落 ${res.collapseScheduled} 处`
        );
      }
    } catch (error) {
      if (onStatus) onStatus('炮弹轰击失败: ' + String(error));
    }
  });
  presetTornadoBtn.addEventListener('click', async () => {
    if (activeMassSession && activeMassSession.windEnabled && activeMassSession.effect === 'tornado') {
      await activeMassSession.stopWind();
      presetTornadoBtn.textContent = '龙卷剥幕墙';
      void refreshFractureTelemetry();
      if (onStatus) onStatus('已关闭龙卷风力，空中幕墙玻璃正受重力自然坠落至地面并休眠');
      return;
    }
    try {
      const ratioPct = Number(destructionRatioEl.value);
      const densityPct = Number(fracDensityEl.value);
      const windSpd = Number(windSpeedEl.value);
      const derived = deriveTornadoPhysicsFromWindSpeed(windSpd, currentGravityScale);
      presetTornadoBtn.textContent = '停止风力';
      activeMassSession = await viewer.scene.destruction.startMassDestruction({
        effect: 'tornado',
        granularity: currentGranularity,
        originEcef: buildingOriginEcef,
        target: {
          materialFilter: 'glass',
          ...(fracMaterialEl.value !== 'auto' ? { materialId: fracMaterialEl.value } : {}),
          scope: 'building',
          detachRatio: ratioPct / 100,
          heightRange: [0, 560],
        },
        detachment: {
          mode: 'progressive',
          stripRadius: 36,
          stripBandHeight: 80,
          detachJitter: 0.55,
        },
        physics: {
          windSpeed: windSpd,
          gravityScale: currentGravityScale,
          aeroDragScale: 1.0,
          centerOffset: [Number(vortexPosXEl.value), Number(vortexPosYEl.value)],
          funnelSpread: Number(funnelSpreadEl.value),
          coreRadius: Number(vortexCoreRadiusEl.value),
          orbitRadius: Number(vortexOrbitRadiusEl.value),
          vortexRadius: 380,
          buildingCoreRadius: 24,
          roofCeiling: 485,
          groundHeight: 0,
          blastImpulse: Math.max(14, Number(fracImpulseEl.value)),
        },
        streamlines: {
          enabled: Boolean(streamlineEnabledEl.checked),
          count: Number(streamlineCountEl.value),
          width: Number(streamlineWidthEl.value),
          opacity: 0.62,
          speedMin: streamlineSpeedMinManual ? Number(streamlineSpeedMinEl.value) : 0,
          swirlTurns: Number(streamlineSwirlTurnsEl.value),
        },
        shatter: {
          ...(userManualDensityOverride
            ? {
                gpuShardsPerPanel: densityPctToGpuShards(densityPct),
                keepIntactPanelRatio: densityPct >= 90 ? 0.0 : 0.04,
              }
            : {}),
          shatterRatio: currentGranularity === 'primitive' ? ratioPct / 100 : 0.25,
          shatterDensity: Math.max(0.1, Math.min(0.45, (Math.max(10, densityPct) / 100) * 0.45)),
          maxActiveShards: currentGranularity === 'primitive' ? 1600 : 480,
          targetsPerWave: currentGranularity === 'primitive' ? 4 : 3,
          waveIntervalMs: 520,
          maxWaves: 16,
        },
      });
      startFractureTelemetry();
      void refreshFractureTelemetry();
      if (!activeMassSession.active) {
        activeMassSession = null;
        presetTornadoBtn.textContent = '龙卷剥幕墙';
        if (onStatus) onStatus('当前模型未配置物理材质，不参与物理交互（请先在互动材质面板绑定材质）');
        return;
      }
      if (onStatus) {
        const granText =
          currentGranularity === 'feature'
            ? '整片全楼 GPU'
            : currentGranularity === 'hybrid'
              ? '全楼 GPU + 局部碎碴混合'
              : '图元切碎';
        onStatus(
          `龙卷风柱剥离已启动 [${granText} · ${derived.efRating} ${windSpd}m/s · 扫速 ${derived.sweepSpeed}m/s · 总剥离目标 ${ratioPct}%]`
        );
      }
    } catch (error) {
      presetTornadoBtn.textContent = '龙卷剥幕墙';
      if (onStatus) onStatus('龙卷剥幕墙启动失败: ' + String(error));
    }
  });
  presetMassBlastBtn.addEventListener('click', async () => {
    try {
      const ratioPct = Number(destructionRatioEl.value);
      const densityPct = Number(fracDensityEl.value);
      const impulse = Math.max(18, Number(fracImpulseEl.value));
      presetTornadoBtn.textContent = '龙卷剥幕墙';
      activeMassSession = await viewer.scene.destruction.startMassDestruction({
        effect: 'blast',
        granularity: currentGranularity,
        originEcef: buildingOriginEcef,
        target: {
          materialFilter: 'glass',
          ...(fracMaterialEl.value !== 'auto' ? { materialId: fracMaterialEl.value } : {}),
          scope: 'building',
          detachRatio: ratioPct / 100,
          heightRange: [0, 560],
          volumeCenter: [0, 0, 220],
          volumeRadius: 280,
        },
        detachment: {
          mode: 'instant',
          detachJitter: 0.4,
        },
        physics: {
          gravityScale: currentGravityScale,
          aeroDragScale: 1.0,
          buildingCoreRadius: 24,
          roofCeiling: 520,
          groundHeight: 0,
          blastImpulse: impulse,
        },
        shatter: {
          ...(userManualDensityOverride
            ? {
                gpuShardsPerPanel: densityPctToGpuShards(densityPct),
                keepIntactPanelRatio: densityPct >= 90 ? 0.0 : 0.04,
              }
            : {}),
          shatterRatio: 0.35,
          shatterDensity: Math.max(0.15, Math.min(0.5, (Math.max(10, densityPct) / 100) * 0.5)),
          maxActiveShards: 480,
          targetsPerWave: 6,
          maxWaves: 2,
        },
      });
      startFractureTelemetry();
      void refreshFractureTelemetry();
      if (!activeMassSession.active) {
        activeMassSession = null;
        if (onStatus) onStatus('当前模型未配置物理材质，不参与物理交互（请先在互动材质面板绑定材质）');
        return;
      }
      if (onStatus) {
        onStatus(
          `全楼玻璃爆裂已引爆 [${currentGranularity} · 剥离 ${ratioPct}% · 初速 ${impulse.toFixed(1)}m/s]，落地后自动休眠`
        );
      }
    } catch (error) {
      if (onStatus) onStatus('全楼玻璃爆裂失败: ' + String(error));
    }
  });
  presetCollapseBtn.addEventListener('click', async () => {
    try {
      const ratioPct = Number(destructionRatioEl.value);
      const densityPct = Number(fracDensityEl.value);
      if (onStatus) onStatus(`正在按 ${ratioPct}% 占比引爆底部承重带并计算结构连通图塌落…`);
      const res = await viewer.scene.destruction.triggerStructuralCollapse({
        center: [0, 0, 20],
        centerSpace: 'anchorRelative',
        radius: 36,
        slabHeight: 18,
        destructionRatio: ratioPct / 100,
        fractureDensity: Math.max(0.1, Math.min(0.45, (densityPct / 100) * 0.45)),
        material: fracMaterialEl.value,
        maxBaseTargets: Math.max(3, Math.round(12 * (ratioPct / 100))),
        maxCollapseTargets: 10,
      });
      startFractureTelemetry();
      void refreshFractureTelemetry();
      if (onStatus) {
        const intact = Math.max(0, res.matched - res.fractured);
        onStatus(
          `底部承重爆破完成 (${ratioPct}%)：范围内 ${res.matched} 个底座构件击碎 ${res.fractured} 个（${res.totalPieces} 块），保留 ${intact} 个 · 失稳塌落 ${res.collapseScheduled} 处`
        );
      }
    } catch (error) {
      if (onStatus) onStatus('底座塌落失败: ' + String(error));
    }
  });
  fracClearBtn.addEventListener('click', async () => {
    try {
      vortexFieldActive = false;
      fieldVortexBtn.textContent = '龙卷风场';
      activeMassSession = null;
      presetTornadoBtn.textContent = '龙卷剥幕墙';
      await viewer.scene.destruction.clearAll();
      stopFractureTelemetry();
      await refreshFractureTelemetry();
      if (onStatus) onStatus('已清空全部全楼 GPU 破坏、碎片与物理场并复原所有原构件');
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
      const densityPct = Number(fracDensityEl.value);
      const opts = {
        pattern: fracPatternEl.value,
        material: fracMaterialEl.value,
        fractureDensity: densityPct / 100,
        impulse,
        angularImpulse: Math.min(35, Math.max(4, impulse * 0.52)),
        allowSecondaryFracture: true,
        maxFractureLevel: 3,
      };
      const result = await viewer.scene.models.fractureAt(u, v, opts);
      if (!result) {
        if (onStatus) onStatus('未击中可碎裂构件（未配置物理材质或已达最大二次碎裂层级）');
        return null;
      }
      startFractureTelemetry();
      void refreshFractureTelemetry();
      const matSnap = materialsApi.get(result.material);
      const matLabel = matSnap?.label ?? result.material ?? (result.translucent ? '玻璃' : '混凝土');
      const label =
        result.hitKind === 'fracture'
          ? `二次碎裂 (Lv.${result.fractureLevel} · ${matLabel})`
          : `${matLabel}破坏`;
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
      clearTimeout(matEditTimer);
      unsubscribeMaterials();
      stopExplodePlayback();
      stopFractureTelemetry();
      viewer.canvas.style.cursor = '';
      root.remove();
    },
  };
}
