/*! Adapted from CesiumJS TimelineHighlightRange,Copyright 2011-2026 CesiumJS Contributors,Apache-2.0. */
import { JulianDate } from '@cesium/core';
import type { TimelineRenderState } from './Timeline.js';

/** Original clipped interval highlight;no simulation ownership. */
export class TimelineHighlightRange {
  private _start: JulianDate | undefined;
  private _stop: JulianDate | undefined;
  private readonly _color: string;
  /** Prepare one CSS band at the public creation boundary.
   * @param color Valid CSS colour,canonicalized before insertion into original-style markup.
   * @param _height Nonnegative CSS pixel height.
   * @param _base Finite offset from the bar baseline.
   * @returns A retained band;setRange supplies its dates.
   * @throws TypeError for invalid CSS colour or dimensions.
   */
  constructor(
    color: string,
    private readonly _height: number,
    private readonly _base = 0
  ) {
    if (typeof color !== 'string' || !Number.isFinite(_height) || _height < 0 || !Number.isFinite(_base)) {
      throw new TypeError('Invalid Timeline highlight.');
    }
    const style = document.createElement('span').style;
    style.color = color;
    if (style.color === '') {
      throw new TypeError('Timeline highlight requires a CSS colour.');
    }
    this._color = style.color;
  }
  /**
   * @returns Band height in CSS pixels.
   * @throws Nothing.
   */
  getHeight(): number {
    return this._height;
  }
  /**
   * @returns Band baseline offset.
   * @throws Nothing.
   */
  getBase(): number {
    return this._base;
  }
  /**
   * @returns Original start-date reference,or undefined before setRange.
   * @throws Nothing.
   */
  getStartTime(): JulianDate | undefined {
    return this._start;
  }
  /**
   * @returns Original stop-date reference,or undefined before setRange.
   * @throws Nothing.
   */
  getStopTime(): JulianDate | undefined {
    return this._stop;
  }
  /** Set the original mutable-reference range.
   * @param start First native date.
   * @param stop Last native date.
   * @returns No value;call Timeline.resize after changing a visible band.
   * @throws Nothing.
   */
  setRange(start: JulianDate, stop: JulianDate): void {
    this._start = start;
    this._stop = stop;
  }
  /** Build the original clipped band markup on range/layout changes.
   * @param state Visible epoch,interval mapping and CSS pixel width.
   * @returns A safe CSS-colour band,or empty text for absent/outside coverage.
   * @throws Native date arithmetic error.
   */
  render(state: TimelineRenderState): string {
    if (this._start === undefined || this._stop === undefined) {
      return '';
    }
    let left = Math.round(
      state.timeBarWidth * state.getAlpha(JulianDate.secondsDifference(this._start, state.epochJulian))
    );
    let width =
      Math.round(
        state.timeBarWidth * state.getAlpha(JulianDate.secondsDifference(this._stop, state.epochJulian))
      ) - left;
    if (left < 0) {
      width += left;
      left = 0;
    }
    if (left + width > state.timeBarWidth) {
      width = state.timeBarWidth - left;
    }
    return width > 0
      ? `<span class="mapzeta-timeline-highlight" style="left: ${left}px; width: ${width}px; bottom: ${this._base}px; height: ${this._height}px; background-color: ${this._color};"></span>`
      : '';
  }
}
