import { Cartesian3, Cartographic, Ellipsoid } from '@cesium/core';
import type {
  LightningStrikeRequest,
  WeatherLightningEventDetail,
  WeatherLightningOptions,
} from '../../../shared/weather/WeatherTypes.js';
import type { WeatherConfiguration } from '../../../shared/weather/WeatherConfiguration.js';
import { weatherPresets, type WeatherMaterial } from '../../../shared/weather/WeatherPresets.js';
import { advectWeatherZone, type WeatherZone } from '../../../shared/weather/WeatherZoneMath.js';
import templates from './dischargeTemplates.json';
import { createGroundDischarge, groundTrunkSegments } from './GroundDischarge.js';

const rad = Math.PI / 180;
const nodeOffset = 8 + 64 * 8;
const boundsOffset = nodeOffset + 8 * 8;
export const lightningRigBytes = 2688;
interface StormCell {
  readonly id: string;
  readonly seed: number;
  state: number;
  next: number;
  activity: number;
  ratio: number;
  intensity: number;
  zone: WeatherZone | undefined;
}
function random(cell: StormCell): number {
  cell.state = (Math.imul(cell.state, 1664525) + 1013904223) >>> 0;
  return (cell.state + 0.5) / 4294967296;
}
function interval(cell: StormCell): number {
  return (1.2 - 4 * Math.log(random(cell))) / cell.activity;
}

/** One finite discharge on the Scene clock. A manual strike takes ownership of the shared rig immediately. */
export class LightningDirector {
  readonly uniform = new Float32Array(lightningRigBytes / 4);
  private readonly _counts = new Uint32Array(this.uniform.buffer, 0, 4);
  private readonly _fixed = new Float64Array(boundsOffset);
  private readonly _origin = new Cartesian3();
  private readonly _geo = new Cartographic();
  private _cells: StormCell[] = [];
  private _enabled = false;
  private _seed = 1;
  private _intensity = 1;
  private _id = 0;
  private _start = -Infinity;
  private _power = 0;
  private _strokes = 1;
  private _segments = 0;
  private _nodes = 0;
  private _groundStrike = false;
  private _lastTime = -Infinity;
  private _pulse = 0;
  constructor(private readonly _ellipsoid = Ellipsoid.WGS84) {}
  get activeNodes(): number {
    return this._nodes;
  }
  get activeChannels(): number {
    return this._segments;
  }
  get pulse(): number {
    return this._pulse;
  }

  configure(config: WeatherConfiguration, zones: readonly WeatherZone[], seconds: number): void {
    const lightning = config.lightning;
    this._enabled = config.enabled && lightning?.enabled !== false;
    this._seed = lightning?.seed ?? 1;
    this._intensity = lightning?.intensityScale ?? 1;
    if (!this._enabled) {
      this._expire();
    }
    const previous = this._cells;
    this._cells = [];
    if (!this._enabled) {
      return;
    }
    const add = (
      id: string,
      options: WeatherLightningOptions | undefined,
      activity: number,
      zone?: WeatherZone
    ) => {
      const rate = options?.activity ?? activity;
      const intensity = options?.intensityScale ?? this._intensity;
      if (options?.enabled === false || rate === 0 || intensity === 0) {
        return;
      }
      const seed = options?.seed ?? this._seed;
      const prior = previous.find((c) => c.id === id && c.seed === seed);
      const cell: StormCell = {
        id,
        seed,
        state: prior?.state ?? (seed + this._cells.length * 7919) >>> 0,
        activity: rate,
        ratio: options?.intraCloudRatio ?? lightning?.intraCloudRatio ?? 0.72,
        intensity,
        zone,
        next: prior?.next ?? seconds,
      };
      if (!prior || prior.activity !== rate) {
        cell.next = seconds + interval(cell);
      }
      this._cells.push(cell);
    };
    add('', lightning, weatherPresets[config.preset].lightningActivity);
    for (const z of zones) {
      const opt = z.options.overrides?.lightning;
      add(
        z.options.id,
        opt,
        lightning?.activity ?? (z.options.preset ? weatherPresets[z.options.preset].lightningActivity : 0),
        z
      );
    }
  }

  advance(
    seconds: number,
    camera: Readonly<Cartesian3>,
    longitude: number,
    latitude: number,
    material: WeatherMaterial
  ): WeatherLightningEventDetail | undefined {
    if (!this._enabled) {
      return;
    }
    this._setTime(seconds);
    const age = seconds - this._start;
    if (age >= (this._strokes - 1) * 0.06 + 0.06 || age < 0) {
      this._expire();
    } else if (this._nodes) {
      const stroke = Math.min(this._strokes - 1, Math.floor(age / 0.06));
      const t = age - stroke * 0.06;
      this._pulse =
        Math.pow(0.78, stroke) * (t < 0.003 ? 0.08 + (0.92 * t) / 0.003 : Math.exp(-((t - 0.003) / 0.013)));
    }
    if (this._nodes) {
      return;
    }
    for (const cell of this._cells) {
      if (seconds < cell.next) {
        continue;
      }
      cell.next = seconds + interval(cell);
      const z = cell.zone;
      let range = 18000;
      if (z) {
        advectWeatherZone(z.options, seconds - z.originSeconds, z.center);
        longitude = z.center[0]!;
        latitude = z.center[1]!;
        range = z.options.innerRadiusMetres;
      }
      // Great-circle placement remains defined at the poles and wraps the date line.
      const angle = 2 * Math.PI * random(cell);
      const arc = (Math.sqrt(random(cell)) * range) / this._ellipsoid.maximumRadius;
      const lat = latitude * rad;
      const sinLat = Math.sin(lat) * Math.cos(arc) + Math.cos(lat) * Math.sin(arc) * Math.cos(angle);
      const lon =
        longitude * rad +
        Math.atan2(Math.sin(angle) * Math.sin(arc) * Math.cos(lat), Math.cos(arc) - Math.sin(lat) * sinLat);
      return this._strike(
        {
          kind: random(cell) < cell.ratio ? 'ic' : 'cg',
          longitudeDegrees: ((lon / rad + 540) % 360) - 180,
          latitudeDegrees: Math.asin(Math.max(-1, Math.min(1, sinLat))) / rad,
          seed: Math.floor(random(cell) * 4294967296),
        },
        seconds,
        camera,
        z?.material ?? material,
        cell.intensity
      );
    }
  }

  trigger(
    request: LightningStrikeRequest,
    seconds: number,
    camera: Readonly<Cartesian3>,
    material: WeatherMaterial
  ): WeatherLightningEventDetail {
    if (!this._enabled) {
      throw new Error('Lightning requires enabled weather and lightning.');
    }
    this._setTime(seconds);
    return this._strike(request, seconds, camera, material, this._intensity);
  }

  private _setTime(seconds: number): void {
    if (seconds < this._lastTime) {
      this._expire();
      for (const c of this._cells) {
        c.next = seconds + interval(c);
      }
    }
    this._lastTime = seconds;
  }

  private _strike(
    req: LightningStrikeRequest,
    seconds: number,
    camera: Readonly<Cartesian3>,
    m: WeatherMaterial,
    intensity: number
  ): WeatherLightningEventDetail {
    const strikeId = ++this._id;
    const seed = (req.seed ?? this._seed + strikeId * 65537) >>> 0;
    const cg = req.kind === 'cg';
    const template = cg ? createGroundDischarge(seed) : templates[seed % 2]!;
    this._groundStrike = cg;
    const lon = req.longitudeDegrees * rad;
    const lat = req.latitudeDegrees * rad;
    const cloudHeight = cg
      ? Math.max(
          200,
          m.cloudBaseAltitudeMetres + 0.46154 * (m.cloudTopAltitudeMetres - m.cloudBaseAltitudeMetres)
        )
      : m.cloudBaseAltitudeMetres +
        ((m.cloudTopAltitudeMetres - m.cloudBaseAltitudeMetres) * template.height) / 9900;
    const height = cg ? 0 : (req.altitudeMetres ?? cloudHeight);
    this._geo.longitude = lon;
    this._geo.latitude = lat;
    this._geo.height = height;
    this._ellipsoid.cartographicToCartesian(this._geo, this._origin);
    const distanceToCameraMetres = Cartesian3.distance(camera, this._origin);
    const phase = Math.floor(seed / 2) * 2.399963229728653;
    const cs = Math.cos(phase);
    const sn = Math.sin(phase);
    const vertical = cg
      ? cloudHeight / template.height
      : Math.min(1.35, Math.max(0.15, (m.cloudTopAltitudeMetres - m.cloudBaseAltitudeMetres) / 9900));
    const sinLon = Math.sin(lon);
    const cosLon = Math.cos(lon);
    const sinLat = Math.sin(lat);
    const cosLat = Math.cos(lat);
    // Continuous warp preserves all shared branch endpoints and co-located emitters.
    const writePoint = (index: number, point: readonly number[]) => {
      const x = point[0]!;
      const y = point[1]!;
      const h = point[2]! * vertical;
      const bend = sn * 65 * Math.sin(x * 0.003 + y * 0.002 + h * 0.0007);
      const e = cs * x - sn * y + bend;
      const n = sn * x + cs * y + 0.5 * bend;
      const up = h - (e * e + n * n) / (2 * this._ellipsoid.maximumRadius);
      this._fixed[index] = this._origin.x - sinLon * e - sinLat * cosLon * n + cosLat * cosLon * up;
      this._fixed[index + 1] = this._origin.y + cosLon * e - sinLat * sinLon * n + cosLat * sinLon * up;
      this._fixed[index + 2] = this._origin.z + cosLat * n + sinLat * up;
    };
    let count = 0;
    for (const branch of template.branches) {
      for (let j = 1; j < branch.points.length; j++) {
        const i = 8 + 8 * count++;
        const t = (j - 1) / Math.max(1, branch.points.length - 2);
        writePoint(i, branch.points[j - 1]!);
        writePoint(i + 4, branch.points[j]!);
        this._fixed[i + 3] = branch.intensity[0]! * (1 - t) + branch.intensity[1]! * t;
        this._fixed[i + 7] = branch.radius[0]! * (1 - t) + branch.radius[1]! * t;
      }
    }
    for (let j = 0; j < template.nodes.length; j++) {
      const node = template.nodes[j]!;
      const i = nodeOffset + j * 8;
      writePoint(i, node);
      this._fixed[i + 3] = node[3]!;
      this.uniform[i + 4] = node[4]!;
      this.uniform[i + 5] = node[5]!;
    }
    this._power = (req.powerScale ?? 1) * intensity;
    this._segments = this._power > 0 ? count : 0;
    this._nodes = this._power > 0 ? template.nodes.length : 0;
    this._start = seconds;
    this._pulse = 0.08;
    this._strokes = req.strokes ?? 1 + (seed % 4);
    return Object.freeze({
      strikeId,
      kind: req.kind,
      longitudeDegrees: req.longitudeDegrees,
      latitudeDegrees: req.latitudeDegrees,
      altitudeMetres: height,
      distanceToCameraMetres,
      thunderDelaySeconds: distanceToCameraMetres / 343,
      peakPowerScale: this._power,
    });
  }

  private _expire(): void {
    this._segments = 0;
    this._nodes = 0;
    this._pulse = 0;
    this._counts[0] = 0;
    this._counts[1] = 0;
  }

  /** Map double-precision Earth-fixed points through the very same scaled ellipsoid and ENU basis as densityContext. */
  pack(state: Float32Array, rainScale: number): void {
    const u = this.uniform;
    this._counts[0] = this._segments;
    this._counts[1] = this._nodes;
    this._counts[2] = 1;
    this._counts[3] = this._groundStrike ? 1 : 0;
    u[4] = rainScale;
    const power = this._power * this._pulse;
    const forkPower = this._groundStrike ? power * Math.sqrt(this._pulse) : power;
    const end = nodeOffset + 8 * this._nodes;
    for (let k = 0; k < 3; k++) {
      u[boundsOffset + k] = Infinity;
      u[boundsOffset + 4 + k] = -Infinity;
    }
    for (let i = 8; i < end; i += 4) {
      if (i >= 8 + 8 * this._segments && i < nodeOffset) {
        continue;
      }
      const node = i >= nodeOffset;
      if (node && (i - nodeOffset) % 8 !== 0) {
        continue;
      }
      const x = (this._fixed[i]! - state[28]! - state[32]!) * state[36]!;
      const y = (this._fixed[i + 1]! - state[29]! - state[33]!) * state[37]!;
      const z = (this._fixed[i + 2]! - state[30]! - state[34]!) * state[38]!;
      for (let k = 0; k < 3; k++) {
        const row = 16 + 4 * k;
        const pos = x * state[row]! + y * state[row + 1]! + z * state[row + 2]!;
        u[i + k] = pos;
        if (node) {
          u[boundsOffset + k] = Math.min(u[boundsOffset + k]!, pos);
          u[boundsOffset + 4 + k] = Math.max(u[boundsOffset + 4 + k]!, pos);
        }
      }
      const flux = !node && i >= 8 + groundTrunkSegments * 8 ? forkPower : power;
      u[i + 3] = this._fixed[i + 3]! * (node || (i - 8) % 8 === 0 ? flux : 1);
    }
  }
}
