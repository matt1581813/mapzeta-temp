// Original Cesium IAU2006 XYS window and Lagrange operation order (Apache-2.0).
import { JulianDate, TimeStandard, RuntimeError } from '../../upstream/index.js';
import { Iau2006XysSample } from './Iau2006XysSample.js';
/** Bounded loaded table plus original interpolation workspace,with execution-side IO explicitly supplied. */
export class Iau2006XysData {
    _loader;
    interpolationOrder;
    totalSamples;
    samplesPerXysFile;
    stepSizeDays;
    urlTemplate;
    _epoch;
    _samples;
    _loaded;
    _denominators;
    _xTable;
    _work;
    _coef;
    _pending = new Map();
    _failed = new Map();
    _abort = new AbortController();
    _closed = false;
    _error;
    _revision = 0;
    /** Prepare immutable dataset configuration and reusable interpolation storage at the receiving boundary.
     * @param options Original XYS table/step/order settings; no mutable caller table is retained.
     * @param loader Actual execution-side JSON owner; shared math imports no network implementation.
     * @returns Finite unloaded table owner; no request starts until preload or a real missing-window query.
     * @throws TypeError for malformed dataset dimensions/URL/epoch before allocation.
     */
    constructor(options, _loader) {
        this._loader = _loader;
        this.interpolationOrder = options.interpolationOrder ?? 9;
        this.totalSamples = options.totalSamples ?? 27426;
        this.samplesPerXysFile = options.samplesPerXysFile ?? 1000;
        this.stepSizeDays = options.stepSizeDays ?? 1;
        this.urlTemplate = options.xysFileUrlTemplate ?? 'Assets/IAU2006_XYS/IAU2006_XYS_{0}.json';
        const epoch = options.sampleZeroJulianEphemerisDate ?? 2442396.5;
        if (!Number.isSafeInteger(this.interpolationOrder) ||
            this.interpolationOrder < 0 ||
            !Number.isSafeInteger(this.totalSamples) ||
            this.totalSamples <= this.interpolationOrder ||
            !Number.isSafeInteger(this.samplesPerXysFile) ||
            this.samplesPerXysFile < 1 ||
            !Number.isFinite(this.stepSizeDays) ||
            this.stepSizeDays <= 0 ||
            !Number.isFinite(epoch) ||
            typeof this.urlTemplate !== 'string' ||
            this.urlTemplate.length === 0) {
            throw new TypeError('Invalid XYS dataset configuration.');
        }
        // Native URL.href escapes template braces. Admit that equivalent token once,not during frame queries or each request.
        this.urlTemplate = this.urlTemplate.replace(/%7B0%7D/gi, '{0}');
        this._epoch = new JulianDate(epoch, 0, TimeStandard.TAI);
        this._samples = new Float64Array(this.totalSamples * 3);
        this._loaded = new Uint8Array(Math.ceil(this.totalSamples / this.samplesPerXysFile));
        const length = this.interpolationOrder + 1;
        this._denominators = new Float64Array(length);
        this._xTable = new Float64Array(length);
        this._work = new Float64Array(length);
        this._coef = new Float64Array(length);
        const stepN = this.stepSizeDays ** this.interpolationOrder;
        for (let i = 0; i < length; i++) {
            let denom = stepN;
            this._xTable[i] = i * this.stepSizeDays;
            for (let j = 0; j < length; j++) {
                if (j !== i) {
                    denom *= i - j;
                }
            }
            this._denominators[i] = 1 / denom;
        }
    }
    /**
     * @returns Actual newly loaded chunk revision; data completion can change a frozen Scene's reference-frame result.
     */
    get revision() {
        return this._revision;
    }
    /**
     * @returns Last actual load/parse error,not a fabricated successful zero correction.
     */
    get error() {
        return this._error;
    }
    /** Report the original finite TT query domain without starting native work or allocating query storage.
     * @param dayTT TT Julian day.
     * @param secondTT TT seconds,including the original cross-day overflow convention.
     * @returns Whether this dataset supports the date; loaded readiness is a separate condition.
     * @throws No input or table validation is repeated by this mathematical range query.
     */
    containsDate(dayTT, secondTT) {
        const days = this._days(dayTT, secondTT);
        return days >= 0 && days / this.stepSizeDays < this.totalSamples;
    }
    /** Preload original TT interval data and await real native completion.
     * @param startDayTT TT Julian day number.
     * @param startSecondTT TT seconds after noon,which may cross86400 as in the original algorithm.
     * @param stopDayTT Interval end TT day.
     * @param stopSecondTT Interval end TT seconds.
     * @returns Real needed chunks loaded; concurrent callers share the same per-chunk native work.
     * @throws Actual load/parse/cancellation failure; failed work is not automatically retried each frame.
     */
    async preload(startDayTT, startSecondTT, stopDayTT, stopSecondTT) {
        this._active();
        const start = this._days(startDayTT, startSecondTT);
        const stop = this._days(stopDayTT, stopSecondTT);
        if (stop < 0 || start >= this.totalSamples * this.stepSizeDays) {
            return;
        }
        const degree = this.interpolationOrder;
        const half = (degree / 2) | 0;
        const startCenter = (start / this.stepSizeDays) | 0;
        const stopCenter = (stop / this.stepSizeDays) | 0;
        // Match the real compute window,including its backward shift at the end of the finite table.
        // The inherited bitwise-OR stop expression missed sample1000 for center995,so an awaited preload could still leave a required chunk missing.
        const first = Math.min(Math.max(0, startCenter - half), this.totalSamples - degree - 1);
        const last = Math.min(Math.max(0, stopCenter - half) + degree, this.totalSamples - 1);
        const work = [];
        for (let index = (first / this.samplesPerXysFile) | 0; index <= ((last / this.samplesPerXysFile) | 0); index++) {
            work.push(this._request(index));
        }
        await Promise.all(work);
    }
    /** Evaluate the actual loaded original interpolation window without shape checks or new scratch storage.
     * @param dayTT TT Julian day.
     * @param secondTT TT seconds,including original cross-midnight overflow.
     * @param result Reusable X/Y/s result; omitted means explicit caller-requested result allocation.
     * @returns Original interpolated radians,or undefined for missing/failed/out-of-table data. The explicit error getter/preload reports failures.
     * @throws Actual retired owner; no schema validation or silent approximate transform is performed here.
     */
    computeXysRadians(dayTT, secondTT, result) {
        this._active();
        const days = this._days(dayTT, secondTT);
        if (days < 0) {
            return undefined;
        }
        const center = (days / this.stepSizeDays) | 0;
        if (center >= this.totalSamples) {
            return undefined;
        }
        const degree = this.interpolationOrder;
        let first = center - ((degree / 2) | 0);
        if (first < 0) {
            first = 0;
        }
        let last = first + degree;
        if (last >= this.totalSamples) {
            last = this.totalSamples - 1;
            first = last - degree;
            if (first < 0) {
                first = 0;
            }
        }
        let missing = false;
        for (let index = (first / this.samplesPerXysFile) | 0; index <= ((last / this.samplesPerXysFile) | 0); index++) {
            if (this._loaded[index] === 0) {
                missing = true;
                if (!this._failed.has(index)) {
                    void this._request(index);
                }
            }
        }
        if (missing) {
            return undefined;
        }
        const output = result ?? new Iau2006XysSample();
        output.x = 0;
        output.y = 0;
        output.s = 0;
        const x = days - first * this.stepSizeDays;
        const work = this._work;
        const coef = this._coef;
        const denom = this._denominators;
        for (let i = 0; i <= degree; i++) {
            work[i] = x - this._xTable[i];
        }
        for (let i = 0; i <= degree; i++) {
            coef[i] = 1;
            for (let j = 0; j <= degree; j++) {
                if (j !== i) {
                    coef[i] *= work[j];
                }
            }
            coef[i] *= denom[i];
            let sample = (first + i) * 3;
            output.x += coef[i] * this._samples[sample++];
            output.y += coef[i] * this._samples[sample++];
            output.s += coef[i] * this._samples[sample];
        }
        return output;
    }
    /** Explicitly allow retry after a real failed request; no render-frame retry loop is installed.
     * @returns No value; subsequent preload/query can start only the failed missing chunks again.
     * @throws Retired owner.
     */
    retryFailed() {
        this._active();
        this._failed.clear();
        this._error = undefined;
    }
    /** Cancel owned pending IO; loaded numeric data belongs solely to this now-retired owner.
     * @returns No value; actual native tails are observed and cannot republish after abort.
     */
    destroy() {
        if (this._closed) {
            return;
        }
        this._closed = true;
        this._abort.abort();
    }
    /**
     * @private Exact original daysDifference operation order,without creating or validating a date on each query.
     */
    _days(day, seconds) {
        return day - this._epoch.dayNumber + (seconds - this._epoch.secondsOfDay) / 86400;
    }
    /**
     * @private An actual public owner retirement is distinct from stable dataset/parameter validation.
     */
    _active() {
        if (this._closed) {
            throw new Error('XYS owner is retired.');
        }
    }
    /**
     * @private Share one finite chunk operation; asynchronous errors remain observable to preload and error metadata.
     */
    _request(index) {
        if (this._loaded[index] !== 0) {
            return Promise.resolve();
        }
        const pending = this._pending.get(index);
        if (pending !== undefined) {
            return pending;
        }
        const failed = this._failed.get(index);
        if (this._failed.has(index)) {
            return Promise.reject(failed);
        }
        const work = this._load(index);
        this._pending.set(index, work);
        void work.then(() => {
            this._pending.delete(index);
        }, (error) => {
            this._pending.delete(index);
            if (!this._closed) {
                this._failed.set(index, error);
                this._error = error;
            }
        });
        return work;
    }
    /**
     * @private Validate real external JSON once,before publishing its exact numeric range; late cancellation cannot mutate a retired dataset.
     */
    async _load(index) {
        const data = await this._loader.loadJson(this.urlTemplate.replace('{0}', String(index)), this._abort.signal);
        if (this._closed) {
            throw new DOMException('XYS loading cancelled.', 'AbortError');
        }
        const raw = data;
        const start = index * this.samplesPerXysFile;
        const count = Math.min(this.samplesPerXysFile, this.totalSamples - start);
        if (raw === null ||
            typeof raw !== 'object' ||
            !Array.isArray(raw.samples) ||
            raw.samples.length !== count * 3 ||
            (raw.startIndex !== undefined && raw.startIndex !== start) ||
            (raw.numberOfSamples !== undefined && raw.numberOfSamples !== count)) {
            throw new RuntimeError('Invalid XYS chunk extent at index ' + index + '.');
        }
        const samples = raw.samples;
        for (const value of samples) {
            if (typeof value !== 'number' || !Number.isFinite(value)) {
                throw new RuntimeError('XYS samples must be finite numbers.');
            }
        }
        this._samples.set(samples, start * 3);
        this._loaded[index] = 1;
        this._revision++;
    }
}
