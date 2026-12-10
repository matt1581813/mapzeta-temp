/*! Adapted from CesiumJS Timeline,Copyright 2011-2026 CesiumJS Contributors,Apache-2.0. See THIRD_PARTY_NOTICES.md and artifacts/migration/timeline/referenceManifest.json. */
import { ClockRange, defined, DeveloperError, JulianDate, TimeStandard } from '@cesium/core';
import type { Color, TimeInterval } from '@cesium/core';
import type { ClockHandle } from '../../../src/main/ClockHandle.js';
import type { ClockDate } from '../../../src/shared/protocol/ClockProtocol.js';
import { TimelineHighlightRange } from './TimelineHighlightRange.js';
import { TimelineTrack } from './TimelineTrack.js';
import { timelineStyles } from './timelineStyles.js';
interface TimelineClockState {
  startTime: JulianDate;
  stopTime: JulianDate;
  currentTime: JulianDate;
  clockRange: ClockRange;
}
/** Actual UTC tick/track layout,shared with the original-style auxiliary bands. */
export interface TimelineRenderState {
  startTime: number;
  startJulian: JulianDate;
  epochJulian: JulianDate;
  duration: number;
  timeBarWidth: number;
  getAlpha: (time: number) => number;
  y: number;
}
/** Original DOM settime payload;clock is the asynchronous main handle,not a shadow native Clock. */
export interface TimelineTimeEvent extends Event {
  clientX: number;
  timeSeconds: number;
  timeJulian: JulianDate;
  clock: ClockHandle;
}
/** Original DOM visible-range payload. */
export interface TimelineZoomEvent extends Event {
  startJulian: JulianDate;
  endJulian: JulianDate;
  epochJulian: JulianDate;
  totalSpan: number;
  mainTicSpan: number;
}
let timelineWheelDelta = 1e12;

const timelineMouseMode = {
  none: 0,
  scrub: 1,
  slide: 2,
  zoom: 3,
  touchOnly: 4,
};
const timelineTouchMode = {
  none: 0,
  scrub: 1,
  slideZoom: 2,
  singleTap: 3,
  ignore: 4,
};

const timelineTicScales = [
  0.001,
  0.002,
  0.005,
  0.01,
  0.02,
  0.05,
  0.1,
  0.25,
  0.5,
  1.0,
  2.0,
  5.0,
  10.0,
  15.0,
  30.0,
  60.0, // 1min
  120.0, // 2min
  300.0, // 5min
  600.0, // 10min
  900.0, // 15min
  1800.0, // 30min
  3600.0, // 1hr
  7200.0, // 2hr
  14400.0, // 4hr
  21600.0, // 6hr
  43200.0, // 12hr
  86400.0, // 24hr
  172800.0, // 2days
  345600.0, // 4days
  604800.0, // 7days
  1296000.0, // 15days
  2592000.0, // 30days
  5184000.0, // 60days
  7776000.0, // 90days
  15552000.0, // 180days
  31536000.0, // 365days
  63072000.0, // 2years
  126144000.0, // 4years
  157680000.0, // 5years
  315360000.0, // 10years
  630720000.0, // 20years
  1261440000.0, // 40years
  1576800000.0, // 50years
  3153600000.0, // 100years
  6307200000.0, // 200years
  12614400000.0, // 400years
  15768000000.0, // 500years
  31536000000.0, // 1000years
];

const timelineMonthNames = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

/** Cesium's timeline DOM/2D widget,with one bounded bridge to the authoritative Scene Worker Clock. */
export class Timeline {
  readonly container: HTMLElement;
  private readonly _clockHandle: ClockHandle;
  private readonly _clock: TimelineClockState;
  private readonly _topDiv: HTMLDivElement;
  private readonly _timeBarEle: HTMLElement;
  private readonly _trackContainer: HTMLElement;
  private readonly _trackListEle: HTMLCanvasElement;
  private readonly _needleEle: HTMLElement;
  private readonly _rulerEle: HTMLElement;
  private readonly _context: CanvasRenderingContext2D;
  private readonly _removeTick: () => void;
  private readonly _resizeObserver: ResizeObserver;
  private _startJulian = new JulianDate();
  private _endJulian = new JulianDate();
  private _epochJulian = new JulianDate();
  private _scrubJulian = new JulianDate();
  private _timeBarSecondsSpan = 1;
  private _mainTicSpan = -1;
  private _lastXPos: number | undefined;
  private _scrubElement: HTMLElement | undefined;
  private _mouseMode = 0;
  private _touchMode = 0;
  private _touchState = { centerX: 0, spanX: 0 };
  private _mouseX = 0;
  private _timelineDrag = 0;
  private _timelineDragLocation: number | undefined;
  private _lastHeight: number | undefined;
  private _lastWidth: number | undefined;
  private _trackList: TimelineTrack[] = [];
  private _highlightRanges: TimelineHighlightRange[] = [];
  private _destroyed = false;
  private _writeInFlight = false;
  private _pendingTime = false;
  private readonly _selectedTime = new JulianDate();
  /** Minimum minor-tick spacing in CSS pixels,as in Cesium. */
  smallestTicInPixels = 7;
  /** Construct only the main-thread widget,no time-advancement loop.
   * @param container Host element or its DOM ID.
   * @param clock Existing Viewer ClockHandle;its start/stop interval initializes the view.
   * @returns A live widget with original settime/setzoom events.
   * @throws Invalid container,clock interval or native DOM setup failure.
   */
  constructor(container: HTMLElement | string, clock: ClockHandle) {
    //>>includeStart('debug', pragmas.debug);
    if (!defined(container)) {
      throw new DeveloperError('container is required.');
    }
    if (!defined(clock)) {
      throw new DeveloperError('clock is required.');
    }
    //>>includeEnd('debug');

    container = typeof container === 'string' ? document.getElementById(container)! : container;
    if (!(container instanceof HTMLElement)) {
      throw new TypeError('Timeline requires an HTMLElement container.');
    }
    const snapshot = clock.getSnapshot();
    this._clockHandle = clock;
    this._clock = {
      startTime: _date(snapshot.startTime),
      stopTime: _date(snapshot.stopTime),
      currentTime: _date(snapshot.currentTime),
      clockRange: snapshot.clockRange,
    };
    if (!JulianDate.lessThan(this._clock.startTime, this._clock.stopTime)) {
      throw new TypeError('Timeline requires a positive initial visible clock interval.');
    }

    const ownerDocument = container.ownerDocument;

    /**
     * Gets the parent container.
     * @type {Element}
     */
    this.container = container;

    const topDiv = ownerDocument.createElement('div');
    topDiv.className = 'mapzeta-timeline-main';
    container.appendChild(topDiv);
    this._topDiv = topDiv;

    this._lastXPos = undefined;
    this._scrubElement = undefined;

    this._scrubJulian = this._clock.currentTime;
    this._mainTicSpan = -1;
    this._mouseMode = timelineMouseMode.none;
    this._touchMode = timelineTouchMode.none;
    this._touchState = {
      centerX: 0,
      spanX: 0,
    };
    this._mouseX = 0;
    this._timelineDrag = 0;
    this._timelineDragLocation = undefined;
    this._lastHeight = undefined;
    this._lastWidth = undefined;

    this._topDiv.innerHTML =
      '<div class="mapzeta-timeline-bar"></div><div class="mapzeta-timeline-trackContainer">' +
      '<canvas class="mapzeta-timeline-tracks" width="10" height="1">' +
      '</canvas></div><div class="mapzeta-timeline-needle"></div><span class="mapzeta-timeline-ruler"></span>';
    this._timeBarEle = this._topDiv.childNodes[0] as HTMLElement;
    this._trackContainer = this._topDiv.childNodes[1] as HTMLElement;
    this._trackListEle = this._trackContainer.childNodes[0] as HTMLCanvasElement;
    this._needleEle = this._topDiv.childNodes[2] as HTMLElement;
    this._rulerEle = this._topDiv.childNodes[3] as HTMLElement;
    this._context = this._trackListEle.getContext('2d')!;

    this._trackList = [];
    this._highlightRanges = [];

    const style = ownerDocument.createElement('style');
    style.textContent = timelineStyles;
    this._topDiv.append(style);
    this.zoomTo(this._clock.startTime, this._clock.stopTime);

    const timeBarEle = this._timeBarEle;
    ownerDocument.addEventListener('mouseup', this._onMouseUp, false);
    ownerDocument.addEventListener('mousemove', this._onMouseMove, false);
    timeBarEle.addEventListener('mousedown', this._onMouseDown, false);
    timeBarEle.addEventListener('wheel', this._onMouseWheel, { passive: false });
    timeBarEle.addEventListener('touchstart', this._onTouchStart, { passive: false });
    timeBarEle.addEventListener('touchmove', this._onTouchMove, { passive: false });
    timeBarEle.addEventListener('touchend', this._onTouchEnd, false);
    timeBarEle.addEventListener('touchcancel', this._onTouchEnd, false);

    this._topDiv.oncontextmenu = function () {
      return false;
    };

    this._removeTick = clock.onTick.addEventListener(this.updateFromClock, this);
    this._timeBarEle.setAttribute('aria-label', 'Scene time (UTC)');
    this._resizeObserver = new ResizeObserver(this._onResize);
    this._resizeObserver.observe(container);
    this.updateFromClock();
  }

  /** Register an original settime/setzoom DOM listener.
   * @param type Event name.
   * @param listener Main-local listener.
   * @param useCapture DOM capture phase.
   * @returns No value.
   * @throws Native DOM registration error.
   */
  addEventListener(type: string, listener: EventListenerOrEventListenerObject, useCapture = false): void {
    this._topDiv.addEventListener(type, listener, useCapture);
  }

  /** Remove an original DOM listener.
   * @param type Event name.
   * @param listener Original identity.
   * @param useCapture Original capture phase.
   * @returns No value.
   * @throws Native DOM error.
   */
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject, useCapture = false): void {
    this._topDiv.removeEventListener(type, listener, useCapture);
  }

  /** Report whether DOM and Clock subscriptions were released.
   * @returns Destruction state.
   * @throws Nothing.
   */
  isDestroyed(): boolean {
    return this._destroyed;
  }

  /** Release this widget only;the scene clock and native rendering keep running.
   * @returns No value;repeated calls are inert.
   * @throws Native DOM removal failure.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._pendingTime = false;
    this._removeTick();
    this._resizeObserver.disconnect();
    const doc = this.container.ownerDocument;
    doc.removeEventListener('mouseup', this._onMouseUp);
    doc.removeEventListener('mousemove', this._onMouseMove);
    this._timeBarEle.removeEventListener('mousedown', this._onMouseDown);
    this._timeBarEle.removeEventListener('wheel', this._onMouseWheel);
    this._timeBarEle.removeEventListener('touchstart', this._onTouchStart);
    this._timeBarEle.removeEventListener('touchmove', this._onTouchMove);
    this._timeBarEle.removeEventListener('touchend', this._onTouchEnd);
    this._timeBarEle.removeEventListener('touchcancel', this._onTouchEnd);
    this._topDiv.oncontextmenu = null;
    this._topDiv.remove();
  }

  /** Add an original timeline highlight.
   * @param color CSS colour.
   * @param heightInPx Band height.
   * @param base Offset above the baseline.
   * @returns Mutable original-style interval highlight.
   * @throws Invalid CSS colour or band dimensions.
   */
  addHighlightRange(color: string, heightInPx: number, base = 0): TimelineHighlightRange {
    const newHighlightRange = new TimelineHighlightRange(color, heightInPx, base);
    this._highlightRanges.push(newHighlightRange);
    this.resize();
    return newHighlightRange;
  }

  /** Add an original canvas interval track.
   * @param interval Native time interval.
   * @param heightInPx Row height.
   * @param color Foreground colour.
   * @param backgroundColor Background colour.
   * @returns Mutable interval track.
   * @throws Invalid row height.
   */
  addTrack(
    interval: TimeInterval,
    heightInPx: number,
    color?: Color,
    backgroundColor?: Color
  ): TimelineTrack {
    const newTrack = new TimelineTrack(interval, heightInPx, color, backgroundColor);
    this._trackList.push(newTrack);
    this._lastHeight = undefined;
    this.resize();
    return newTrack;
  }

  /** Set the visible interval with original Cesium clock-range clamping.
   * @param startTime First date.
   * @param stopTime Later date.
   * @returns No value;emits setzoom.
   * @throws Invalid interval.
   */
  zoomTo(startTime: JulianDate, stopTime: JulianDate): void {
    //>>includeStart('debug', pragmas.debug);
    if (!defined(startTime)) {
      throw new DeveloperError('startTime is required.');
    }
    if (!defined(stopTime)) {
      throw new DeveloperError('stopTime is required');
    }
    const span = JulianDate.secondsDifference(stopTime, startTime);
    if (!Number.isFinite(span) || span <= 0) {
      throw new DeveloperError('Start time must come before end time.');
    }
    //>>includeEnd('debug');

    this._startJulian = startTime;
    this._endJulian = stopTime;
    this._timeBarSecondsSpan = span;

    // If clock is not unbounded, clamp timeline range to clock.
    if (this._clock && this._clock.clockRange !== ClockRange.UNBOUNDED) {
      const clockStart = this._clock.startTime;
      const clockEnd = this._clock.stopTime;
      const clockSpan = JulianDate.secondsDifference(clockEnd, clockStart);
      const startOffset = JulianDate.secondsDifference(clockStart, this._startJulian);
      const endOffset = JulianDate.secondsDifference(clockEnd, this._endJulian);

      if (this._timeBarSecondsSpan >= clockSpan) {
        // if new duration longer than clock range duration, clamp to full range.
        this._timeBarSecondsSpan = clockSpan;
        this._startJulian = this._clock.startTime;
        this._endJulian = this._clock.stopTime;
      } else if (startOffset > 0) {
        // if timeline start is before clock start, shift right
        this._endJulian = JulianDate.addSeconds(this._endJulian, startOffset, new JulianDate());
        this._startJulian = clockStart;
        this._timeBarSecondsSpan = JulianDate.secondsDifference(this._endJulian, this._startJulian);
      } else if (endOffset < 0) {
        // if timeline end is after clock end, shift left
        this._startJulian = JulianDate.addSeconds(this._startJulian, endOffset, new JulianDate());
        this._endJulian = clockEnd;
        this._timeBarSecondsSpan = JulianDate.secondsDifference(this._endJulian, this._startJulian);
      }
    }

    this._makeTics();

    const evt = this.container.ownerDocument.createEvent('Event') as TimelineZoomEvent;
    evt.initEvent('setzoom', true, true);
    evt.startJulian = this._startJulian;
    evt.endJulian = this._endJulian;
    evt.epochJulian = this._epochJulian;
    evt.totalSpan = this._timeBarSecondsSpan;
    evt.mainTicSpan = this._mainTicSpan;
    this._topDiv.dispatchEvent(evt);
  }

  /** Scale the visible interval using the original scrub-centred rule.
   * @param amount Positive finite duration multiplier.
   * @returns No value;emits setzoom.
   * @throws Invalid multiplier.
   */
  zoomFrom(amount: number): void {
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new TypeError('Timeline zoom amount must be positive and finite.');
    }
    let centerSec = JulianDate.secondsDifference(this._scrubJulian, this._startJulian);
    if (amount > 1 || centerSec < 0 || centerSec > this._timeBarSecondsSpan) {
      centerSec = this._timeBarSecondsSpan * 0.5;
    } else {
      centerSec += centerSec - this._timeBarSecondsSpan * 0.5;
    }
    const centerSecFlip = this._timeBarSecondsSpan - centerSec;
    this.zoomTo(
      JulianDate.addSeconds(this._startJulian, centerSec - centerSec * amount, new JulianDate()),
      JulianDate.addSeconds(this._endJulian, centerSecFlip * amount - centerSecFlip, new JulianDate())
    );
  }

  /** Format original Gregorian/UTC and subsecond labels.
   * @param time Native Julian date.
   * @returns Original Cesium label text.
   * @throws Native date conversion error.
   */
  makeLabel(time: JulianDate): string {
    const gregorian = JulianDate.toGregorianDate(time);
    const millisecond = gregorian.millisecond;
    let millisecondString = ' UTC';
    if (millisecond > 0 && this._timeBarSecondsSpan < 3600) {
      millisecondString = Math.floor(millisecond).toString();
      while (millisecondString.length < 3) {
        millisecondString = `0${millisecondString}`;
      }
      millisecondString = `.${millisecondString}`;
    }

    return `${timelineMonthNames[gregorian.month - 1]!} ${gregorian.day} ${
      gregorian.year
    } ${_twoDigits(gregorian.hour)}:${_twoDigits(gregorian.minute)}:${_twoDigits(
      gregorian.second
    )}${millisecondString}`;
  }

  /**
   * @private Rebuild ticks and tracks only when range/layout changes;the original spacing/leap-second algorithm is retained.
   */
  private _makeTics(): void {
    const timeBar = this._timeBarEle;

    const seconds = JulianDate.secondsDifference(this._scrubJulian, this._startJulian);
    const xPos = Math.round((seconds * this._topDiv.clientWidth) / this._timeBarSecondsSpan);
    const scrubX = xPos - 8;
    let tic;
    const widget = this;

    this._needleEle.style.left = `${xPos.toString()}px`;

    let tics = '';

    const minimumDuration = 0.01;
    const maximumDuration = 31536000000.0; // ~1000 years
    const epsilon = 1e-10;

    // If time step size is known, enter it here...
    let minSize = 0;

    let duration = this._timeBarSecondsSpan;
    if (duration < minimumDuration) {
      duration = minimumDuration;
      this._timeBarSecondsSpan = minimumDuration;
      this._endJulian = JulianDate.addSeconds(this._startJulian, minimumDuration, new JulianDate());
    } else if (duration > maximumDuration) {
      duration = maximumDuration;
      this._timeBarSecondsSpan = maximumDuration;
      this._endJulian = JulianDate.addSeconds(this._startJulian, maximumDuration, new JulianDate());
    }

    let timeBarWidth = this._timeBarEle.clientWidth;
    if (timeBarWidth < 10) {
      timeBarWidth = 10;
    }
    const startJulian = this._startJulian;

    // epsilonTime: a small fraction of one pixel width of the timeline, measured in seconds.
    const epsilonTime = Math.min((duration / timeBarWidth) * 1e-5, 0.4);

    // epochJulian: a nearby time to be considered "zero seconds", should be a round-ish number by human standards.
    let epochJulian;
    const gregorianDate = JulianDate.toGregorianDate(startJulian);
    if (duration > 315360000) {
      // 3650+ days visible, epoch is start of the first visible century.
      epochJulian = JulianDate.fromDate(new Date(Date.UTC(Math.floor(gregorianDate.year / 100) * 100, 0)));
    } else if (duration > 31536000) {
      // 365+ days visible, epoch is start of the first visible decade.
      epochJulian = JulianDate.fromDate(new Date(Date.UTC(Math.floor(gregorianDate.year / 10) * 10, 0)));
    } else if (duration > 86400) {
      // 1+ day(s) visible, epoch is start of the year.
      epochJulian = JulianDate.fromDate(new Date(Date.UTC(gregorianDate.year, 0)));
    } else {
      // Less than a day on timeline, epoch is midnight of the visible day.
      epochJulian = JulianDate.fromDate(
        new Date(Date.UTC(gregorianDate.year, gregorianDate.month, gregorianDate.day))
      );
    }

    // startTime: Seconds offset of the left side of the timeline from epochJulian.
    const startTime = JulianDate.secondsDifference(
      this._startJulian,
      JulianDate.addSeconds(epochJulian, epsilonTime, new JulianDate())
    );
    // endTime: Seconds offset of the right side of the timeline from epochJulian.
    let endTime = startTime + duration;
    this._epochJulian = epochJulian;

    /**
     * @private First tick at this scale.
     */
    function getStartTic(ticScale: number) {
      return Math.floor(startTime / ticScale) * ticScale;
    }

    /**
     * @private Advance one tick without cumulative drift.
     */
    function getNextTic(tic: number, ticScale: number) {
      return Math.ceil(tic / ticScale + 0.5) * ticScale;
    }

    /**
     * @private Convert epoch seconds to visible interval fraction.
     */
    function getAlpha(time: number) {
      return (time - startTime) / duration;
    }

    /**
     * @private Original near-multiple test for nested tick spacing.
     */
    function remainder(x: number, y: number) {
      //return x % y;
      return x - y * Math.round(x / y);
    }

    // Width in pixels of a typical label, plus padding
    this._rulerEle.innerHTML = this.makeLabel(
      JulianDate.addSeconds(this._endJulian, -minimumDuration, new JulianDate())
    );
    let sampleWidth = this._rulerEle.offsetWidth + 20;
    if (sampleWidth < 30) {
      // Workaround an apparent IE bug with measuring the width after going full-screen from inside an iframe.
      sampleWidth = 180;
    }

    const origMinSize = minSize;
    minSize -= epsilon;

    const renderState: TimelineRenderState = {
      startTime: startTime,
      startJulian: startJulian,
      epochJulian: epochJulian,
      duration: duration,
      timeBarWidth: timeBarWidth,
      getAlpha: getAlpha,
      y: 0,
    };
    this._highlightRanges.forEach(function (highlightRange) {
      tics += highlightRange.render(renderState);
    });

    // Calculate tic mark label spacing in the TimeBar.
    let mainTic = 0.0;
    let subTic = 0.0;
    let tinyTic = 0.0;
    // Ideal labeled tic as percentage of zoom interval
    let idealTic = sampleWidth / timeBarWidth;
    if (idealTic > 1.0) {
      // Clamp to width of window, for thin windows.
      idealTic = 1.0;
    }
    // Ideal labeled tic size in seconds
    idealTic *= this._timeBarSecondsSpan;
    let ticIndex = -1;
    let smallestIndex = -1;

    const ticScaleLen = timelineTicScales.length;
    let i;
    for (i = 0; i < ticScaleLen; ++i) {
      const sc = timelineTicScales[i]!;
      ++ticIndex;
      mainTic = sc;
      // Find acceptable main tic size not smaller than ideal size.
      if (sc > idealTic && sc > minSize) {
        break;
      }
      if (smallestIndex < 0 && timeBarWidth * (sc / this._timeBarSecondsSpan) >= this.smallestTicInPixels) {
        smallestIndex = ticIndex;
      }
    }
    if (ticIndex > 0) {
      while (ticIndex > 0) {
        // Compute sub-tic size that evenly divides main tic.
        --ticIndex;
        if (Math.abs(remainder(mainTic, timelineTicScales[ticIndex]!)) < 0.00001) {
          if (timelineTicScales[ticIndex]! >= minSize) {
            subTic = timelineTicScales[ticIndex]!;
          }
          break;
        }
      }

      if (smallestIndex >= 0) {
        while (smallestIndex < ticIndex) {
          // Compute tiny tic size that evenly divides sub-tic.
          if (
            Math.abs(remainder(subTic, timelineTicScales[smallestIndex]!)) < 0.00001 &&
            timelineTicScales[smallestIndex]! >= minSize
          ) {
            tinyTic = timelineTicScales[smallestIndex]!;
            break;
          }
          ++smallestIndex;
        }
      }
    }

    minSize = origMinSize;
    if (minSize > epsilon && tinyTic < 0.00001 && Math.abs(minSize - mainTic) > epsilon) {
      tinyTic = minSize;
      if (minSize <= mainTic + epsilon) {
        subTic = 0.0;
      }
    }

    let lastTextLeft = -999999;
    let textWidth;
    if (timeBarWidth * (tinyTic / this._timeBarSecondsSpan) >= 3.0) {
      for (tic = getStartTic(tinyTic); tic <= endTime; tic = getNextTic(tic, tinyTic)) {
        tics += `<span class="mapzeta-timeline-ticTiny" style="left: ${Math.round(
          timeBarWidth * getAlpha(tic)
        ).toString()}px;"></span>`;
      }
    }
    if (timeBarWidth * (subTic / this._timeBarSecondsSpan) >= 3.0) {
      for (tic = getStartTic(subTic); tic <= endTime; tic = getNextTic(tic, subTic)) {
        tics += `<span class="mapzeta-timeline-ticSub" style="left: ${Math.round(
          timeBarWidth * getAlpha(tic)
        ).toString()}px;"></span>`;
      }
    }
    if (timeBarWidth * (mainTic / this._timeBarSecondsSpan) >= 2.0) {
      this._mainTicSpan = mainTic;
      endTime += mainTic;
      tic = getStartTic(mainTic);
      const leapSecond = JulianDate.computeTaiMinusUtc(epochJulian);
      while (tic <= endTime) {
        let ticTime = JulianDate.addSeconds(startJulian, tic - startTime, new JulianDate());
        if (mainTic > 2.1) {
          const ticLeap = JulianDate.computeTaiMinusUtc(ticTime);
          if (Math.abs(ticLeap - leapSecond) > 0.1) {
            tic += ticLeap - leapSecond;
            ticTime = JulianDate.addSeconds(startJulian, tic - startTime, new JulianDate());
          }
        }
        const ticLeft = Math.round(timeBarWidth * getAlpha(tic));
        const ticLabel = this.makeLabel(ticTime);
        this._rulerEle.innerHTML = ticLabel;
        textWidth = this._rulerEle.offsetWidth;
        if (textWidth < 10) {
          // IE iframe fullscreen sampleWidth workaround, continued.
          textWidth = sampleWidth;
        }
        const labelLeft = ticLeft - (textWidth / 2 - 1);
        if (labelLeft > lastTextLeft) {
          lastTextLeft = labelLeft + textWidth + 5;
          tics +=
            `<span class="mapzeta-timeline-ticMain" style="left: ${ticLeft.toString()}px;"></span>` +
            `<span class="mapzeta-timeline-ticLabel" style="left: ${labelLeft.toString()}px;">${ticLabel}</span>`;
        } else {
          tics += `<span class="mapzeta-timeline-ticSub" style="left: ${ticLeft.toString()}px;"></span>`;
        }
        tic = getNextTic(tic, mainTic);
      }
    } else {
      this._mainTicSpan = -1;
    }

    tics += `<span class="mapzeta-timeline-icon16" style="left:${scrubX}px;bottom:0;background-position: 0 0;"></span>`;
    timeBar.innerHTML = tics;
    this._scrubElement = timeBar.lastChild as HTMLElement;

    // Clear track canvas.
    this._context.clearRect(0, 0, this._trackListEle.width, this._trackListEle.height);

    renderState.y = 0;
    this._trackList.forEach(function (track) {
      track.render(widget._context, renderState);
      renderState.y += track.height;
    });
  }

  /** Update the needle from confirmed Worker time using the existing low-rate Clock subscription.
   * @returns No value;does not advance simulation.
   * @throws Actual clock-lifetime error.
   */
  updateFromClock(): void {
    this._syncNeedle();
    // Auto-pan follows only the existing low-rate Clock callback,not RPC completion.
    if (this._writeInFlight || this._pendingTime) {
      return;
    }
    if (this._timelineDragLocation !== undefined) {
      this._setTimeBarTime(
        this._timelineDragLocation,
        (this._timelineDragLocation * this._timeBarSecondsSpan) / this._topDiv.clientWidth
      );
      this.zoomTo(
        JulianDate.addSeconds(this._startJulian, this._timelineDrag, new JulianDate()),
        JulianDate.addSeconds(this._endJulian, this._timelineDrag, new JulianDate())
      );
    }
  }

  /**
   * @private Apply confirmed low-rate facts without creating another tick or auto-pan round.
   */
  private _syncNeedle(): void {
    const state = this._clockHandle.getSnapshot();
    _copyDate(state.startTime, this._clock.startTime);
    _copyDate(state.stopTime, this._clock.stopTime);
    _copyDate(state.currentTime, this._clock.currentTime);
    this._clock.clockRange = state.clockRange;
    // An older receipt must not snap an in-progress scrub back to a previous time.
    if (this._writeInFlight || this._pendingTime) {
      return;
    }
    this._scrubJulian = this._clock.currentTime;
    const scrubElement = this._scrubElement;
    if (scrubElement !== undefined) {
      const seconds = JulianDate.secondsDifference(this._scrubJulian, this._startJulian);
      const xPos = Math.round((seconds * this._topDiv.clientWidth) / this._timeBarSecondsSpan);

      if (this._lastXPos !== xPos) {
        this._lastXPos = xPos;

        scrubElement.style.left = `${xPos - 8}px`;
        this._needleEle.style.left = `${xPos}px`;
      }
    }
  }

  /**
   * @private Preview a scrub locally,emit the original event,and retain only the latest pending Worker time.
   */
  private _setTimeBarTime(xPos: number, seconds: number): void {
    xPos = Math.round(xPos);
    this._scrubJulian = JulianDate.addSeconds(this._startJulian, seconds, new JulianDate());
    if (this._scrubElement) {
      const scrubX = xPos - 8;
      this._scrubElement.style.left = `${scrubX.toString()}px`;
      this._needleEle.style.left = `${xPos.toString()}px`;
    }

    const evt = this.container.ownerDocument.createEvent('Event') as TimelineTimeEvent;
    evt.initEvent('settime', true, true);
    evt.clientX = xPos;
    evt.timeSeconds = seconds;
    evt.timeJulian = this._scrubJulian;
    evt.clock = this._clockHandle;
    JulianDate.clone(this._scrubJulian, this._selectedTime);
    this._pendingTime = true;
    void this._flushTime();
    this._topDiv.dispatchEvent(evt);
  }

  /** Fit the original widget to its container.
   * @returns No value;unchanged layout performs no redraw.
   * @throws Native layout/canvas failure.
   */
  resize(): void {
    const width = this.container.clientWidth;
    const height = this.container.clientHeight;

    if (width === this._lastWidth && height === this._lastHeight) {
      return;
    }

    this._trackContainer.style.height = `${height}px`;

    let trackListHeight = 1;
    this._trackList.forEach(function (track) {
      trackListHeight += track.height;
    });
    this._trackListEle.style.height = `${trackListHeight.toString()}px`;
    this._trackListEle.width = this._trackListEle.clientWidth;
    this._trackListEle.height = trackListHeight;
    this._makeTics();

    this._lastXPos = undefined;
    this._lastWidth = width;
    this._lastHeight = height;
  }

  /**
   * @private Original MouseDown gesture;all input stays on the main thread.
   */
  private readonly _onMouseDown = (e: MouseEvent): void => {
    if (this._mouseMode !== timelineMouseMode.touchOnly) {
      if (e.button === 0) {
        this._mouseMode = timelineMouseMode.scrub;
        if (this._scrubElement) {
          this._scrubElement.style.backgroundPosition = '-16px 0';
        }
        this._onMouseMove(e);
      } else {
        this._mouseX = e.clientX;
        if (e.button === 2) {
          this._mouseMode = timelineMouseMode.zoom;
        } else {
          this._mouseMode = timelineMouseMode.slide;
        }
      }
    }
    e.preventDefault();
  };

  /**
   * @private Original MouseUp gesture;all input stays on the main thread.
   */
  private readonly _onMouseUp = (): void => {
    this._mouseMode = timelineMouseMode.none;
    if (this._scrubElement) {
      this._scrubElement.style.backgroundPosition = '0 0';
    }
    this._timelineDrag = 0;
    this._timelineDragLocation = undefined;
  };

  /**
   * @private Original MouseMove gesture;all input stays on the main thread.
   */
  private readonly _onMouseMove = (e: MouseEvent): void => {
    let dx;
    if (this._mouseMode === timelineMouseMode.scrub) {
      e.preventDefault();
      const x = e.clientX - this._topDiv.getBoundingClientRect().left;

      if (x < 0) {
        this._timelineDragLocation = 0;
        this._timelineDrag = -0.01 * this._timeBarSecondsSpan;
      } else if (x > this._topDiv.clientWidth) {
        this._timelineDragLocation = this._topDiv.clientWidth;
        this._timelineDrag = 0.01 * this._timeBarSecondsSpan;
      } else {
        this._timelineDragLocation = undefined;
        this._setTimeBarTime(x, (x * this._timeBarSecondsSpan) / this._topDiv.clientWidth);
      }
    } else if (this._mouseMode === timelineMouseMode.slide) {
      dx = this._mouseX - e.clientX;
      this._mouseX = e.clientX;
      if (dx !== 0) {
        const dsec = (dx * this._timeBarSecondsSpan) / this._topDiv.clientWidth;
        this.zoomTo(
          JulianDate.addSeconds(this._startJulian, dsec, new JulianDate()),
          JulianDate.addSeconds(this._endJulian, dsec, new JulianDate())
        );
      }
    } else if (this._mouseMode === timelineMouseMode.zoom) {
      dx = this._mouseX - e.clientX;
      this._mouseX = e.clientX;
      if (dx !== 0) {
        this.zoomFrom(Math.pow(1.01, dx));
      }
    }
  };

  /**
   * @private Original MouseWheel gesture;all input stays on the main thread.
   */
  private readonly _onMouseWheel = (e: WheelEvent): void => {
    e.preventDefault();
    let dy = -e.deltaY;
    if (e.deltaMode === 1) {
      dy *= 40;
    } else if (e.deltaMode === 2) {
      dy *= this._topDiv.clientHeight;
    }
    timelineWheelDelta = Math.max(Math.min(Math.abs(dy), timelineWheelDelta), 1);
    dy /= timelineWheelDelta;
    this.zoomFrom(Math.pow(1.05, -dy));
  };

  /**
   * @private Original TouchStart gesture;all input stays on the main thread.
   */
  private readonly _onTouchStart = (e: TouchEvent): void => {
    const len = e.touches.length;
    let seconds;
    let xPos;
    const leftX = this._topDiv.getBoundingClientRect().left;
    e.preventDefault();
    this._mouseMode = timelineMouseMode.touchOnly;
    if (len === 1) {
      seconds = JulianDate.secondsDifference(this._scrubJulian, this._startJulian);
      xPos = Math.round((seconds * this._topDiv.clientWidth) / this._timeBarSecondsSpan + leftX);
      if (Math.abs(e.touches[0]!.clientX - xPos) < 50) {
        this._touchMode = timelineTouchMode.scrub;
        if (this._scrubElement) {
          this._scrubElement.style.backgroundPosition = len === 1 ? '-16px 0' : '0 0';
        }
      } else {
        this._touchMode = timelineTouchMode.singleTap;
        this._touchState.centerX = e.touches[0]!.clientX - leftX;
      }
    } else if (len === 2) {
      this._touchMode = timelineTouchMode.slideZoom;
      this._touchState.centerX = (e.touches[0]!.clientX + e.touches[1]!.clientX) * 0.5 - leftX;
      this._touchState.spanX = Math.abs(e.touches[0]!.clientX - e.touches[1]!.clientX);
    } else {
      this._touchMode = timelineTouchMode.ignore;
    }
  };

  /**
   * @private Original TouchEnd gesture;all input stays on the main thread.
   */
  private readonly _onTouchEnd = (e: TouchEvent): void => {
    const len = e.touches.length;
    const leftX = this._topDiv.getBoundingClientRect().left;
    if (this._touchMode === timelineTouchMode.singleTap) {
      this._touchMode = timelineTouchMode.scrub;
      this._onTouchMove(e);
    } else if (this._touchMode === timelineTouchMode.scrub) {
      this._onTouchMove(e);
    }
    this._mouseMode = timelineMouseMode.touchOnly;
    if (len !== 1) {
      this._touchMode = len > 0 ? timelineTouchMode.ignore : timelineTouchMode.none;
    } else if (this._touchMode === timelineTouchMode.slideZoom) {
      this._touchState.centerX = e.touches[0]!.clientX - leftX;
    }
    if (this._scrubElement) {
      this._scrubElement.style.backgroundPosition = '0 0';
    }
  };

  /**
   * @private Original TouchMove gesture;all input stays on the main thread.
   */
  private readonly _onTouchMove = (e: TouchEvent): void => {
    let dx: number;
    let x: number;
    let len: number;
    let newCenter: number | undefined;
    let newSpan = 0;
    let newStartTime: JulianDate;
    let zoom = 1;
    const leftX = this._topDiv.getBoundingClientRect().left;
    if (this._touchMode === timelineTouchMode.singleTap) {
      this._touchMode = timelineTouchMode.slideZoom;
    }
    this._mouseMode = timelineMouseMode.touchOnly;
    if (this._touchMode === timelineTouchMode.scrub) {
      e.preventDefault();
      if (e.changedTouches.length === 1) {
        x = e.changedTouches[0]!.clientX - leftX;
        if (x >= 0 && x <= this._topDiv.clientWidth) {
          this._setTimeBarTime(x, (x * this._timeBarSecondsSpan) / this._topDiv.clientWidth);
        }
      }
    } else if (this._touchMode === timelineTouchMode.slideZoom) {
      len = e.touches.length;
      if (len === 2) {
        newCenter = (e.touches[0]!.clientX + e.touches[1]!.clientX) * 0.5 - leftX;
        newSpan = Math.abs(e.touches[0]!.clientX - e.touches[1]!.clientX);
      } else if (len === 1) {
        newCenter = e.touches[0]!.clientX - leftX;
        newSpan = 0;
      }

      if (newCenter !== undefined) {
        if (newSpan > 0 && this._touchState.spanX > 0) {
          // Zoom and slide
          zoom = this._touchState.spanX / newSpan;
          newStartTime = JulianDate.addSeconds(
            this._startJulian,
            (this._touchState.centerX * this._timeBarSecondsSpan -
              newCenter * this._timeBarSecondsSpan * zoom) /
              this._topDiv.clientWidth,
            new JulianDate()
          );
        } else {
          // Slide to newCenter
          dx = this._touchState.centerX - newCenter;
          newStartTime = JulianDate.addSeconds(
            this._startJulian,
            (dx * this._timeBarSecondsSpan) / this._topDiv.clientWidth,
            new JulianDate()
          );
        }

        this.zoomTo(
          newStartTime,
          JulianDate.addSeconds(newStartTime, this._timeBarSecondsSpan * zoom, new JulianDate())
        );
        this._touchState.centerX = newCenter;
        this._touchState.spanX = newSpan;
      }
    }
  };

  /**
   * @private ResizeObserver is layout-driven;there is no UI rAF or polling loop.
   */
  private readonly _onResize = (): void => {
    this.resize();
  };
  /**
   * @private At most one Clock command and one latest pending value;never queue one RPC per pointer sample.
   */
  private async _flushTime(): Promise<void> {
    if (this._writeInFlight || !this._pendingTime || this._destroyed) {
      return;
    }
    this._pendingTime = false;
    this._writeInFlight = true;
    try {
      await this._clockHandle.configure({ currentTime: this._selectedTime, shouldAnimate: false });
    } catch (error) {
      if (!this._destroyed) {
        this._pendingTime = false;
        this._topDiv.dispatchEvent(
          new ErrorEvent('error', { message: error instanceof Error ? error.message : String(error), error })
        );
      }
      return;
    } finally {
      this._writeInFlight = false;
    }
    if (this._destroyed) {
      return;
    }
    if (this._pendingTime) {
      void this._flushTime();
    } else {
      this._syncNeedle();
    }
  }
}
/**
 * @private Convert an admitted TAI record once,without interpreting it as UTC.
 */
function _date(value: ClockDate): JulianDate {
  const date = new JulianDate(0, 0, TimeStandard.TAI);
  _copyDate(value, date);
  return date;
}
/**
 * @private Reuse three dates when a confirmed low-rate snapshot arrives.
 */
function _copyDate(value: ClockDate, result: JulianDate): void {
  result.dayNumber = value.dayNumber;
  result.secondsOfDay = value.secondsOfDay;
}
/**
 * @private Pad the original Gregorian label fields.
 */
function _twoDigits(num: number): string {
  return num < 10 ? '0' + num.toString() : num.toString();
}
