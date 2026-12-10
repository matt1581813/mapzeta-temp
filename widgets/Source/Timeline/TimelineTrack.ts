/*! Adapted from CesiumJS TimelineTrack,Copyright 2011-2026 CesiumJS Contributors,Apache-2.0. */
import { Color, JulianDate } from '@cesium/core';
import type { TimeInterval } from '@cesium/core';
import type { TimelineRenderState } from './Timeline.js';

/** An original-style interval row,drawn only on layout/range changes. */
export class TimelineTrack {
  /** Create a coloured interval row.
   * @param interval Native start/stop interval;the caller may update it before resize.
   * @param height Row height in CSS pixels.
   * @param color Foreground colour,default middle grey.
   * @param backgroundColor Background colour,default transparent.
   * @returns A retained row;no rendering loop is created.
   * @throws TypeError for a nonpositive/nonfinite row height.
   */
  constructor(
    public interval: TimeInterval,
    public height: number,
    public color = new Color(0.5, 0.5, 0.5, 1),
    public backgroundColor = new Color(0, 0, 0, 0)
  ) {
    if (!Number.isFinite(height) || height <= 0) {
      throw new TypeError('Timeline track height must be positive and finite.');
    }
  }
  /** Render the original discrete-pixel coverage algorithm.
   * @param context Widget-owned 2D context,never the WebGPU scene canvas.
   * @param state Current visible date interval,width and row offset.
   * @returns No value;paints this row in place.
   * @throws Native canvas/date error.
   */
  render(context: CanvasRenderingContext2D, state: TimelineRenderState): void {
    const startInterval = this.interval.start;
    const stopInterval = this.interval.stop;
    const spanStart = state.startJulian;
    const spanStop = JulianDate.addSeconds(spanStart, state.duration, new JulianDate());
    if (JulianDate.lessThan(startInterval, spanStart) && JulianDate.greaterThan(stopInterval, spanStop)) {
      context.fillStyle = this.color.toCssColorString();
      context.fillRect(0, state.y, state.timeBarWidth, this.height);
    } else if (
      JulianDate.lessThanOrEquals(startInterval, spanStop) &&
      JulianDate.greaterThanOrEquals(stopInterval, spanStart)
    ) {
      let start: number | undefined;
      let stop: number | undefined;
      // Preserve Cesium's one-pixel minimum and original else-if edge ordering.
      const current = new JulianDate();
      for (let x = 0; x < state.timeBarWidth; x++) {
        JulianDate.addSeconds(spanStart, (x / state.timeBarWidth) * state.duration, current);
        if (start === undefined && JulianDate.greaterThanOrEquals(current, startInterval)) {
          start = x;
        } else if (stop === undefined && JulianDate.greaterThanOrEquals(current, stopInterval)) {
          stop = x;
        }
      }
      context.fillStyle = this.backgroundColor.toCssColorString();
      context.fillRect(0, state.y, state.timeBarWidth, this.height);
      if (start !== undefined) {
        context.fillStyle = this.color.toCssColorString();
        context.fillRect(start, state.y, Math.max((stop ?? state.timeBarWidth) - start, 1), this.height);
      }
    }
  }
}
