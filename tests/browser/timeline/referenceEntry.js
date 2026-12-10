export {default as Timeline} from './reference/Timeline.js';
export {Clock,ClockRange,Color,JulianDate,TimeInterval} from './referenceBoundary.js';
import css from './reference/Timeline.css';
import sprite from './reference/TimelineIcons.png';
const style=document.createElement('style');style.textContent=css.replace('../Images/TimelineIcons.png',sprite);document.head.append(style);
