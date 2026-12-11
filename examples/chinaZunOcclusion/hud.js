/** Render only completed, serial-numbered Scene Worker samples. Counts exclude depth pre-draw. */
export function attachDrawHud(viewer, parent) {
  const box = document.createElement('section');
  box.style.cssText =
    'position:absolute;top:12px;left:12px;z-index:2;background:#101820eb;color:#f0f6fa;padding:12px 16px;border-radius:5px;font:14px/1.5 system-ui;font-variant-numeric:tabular-nums;pointer-events:none';
  const heading = document.createElement('strong');
  const status = document.createElement('div');
  const performanceRow = document.createElement('div');
  const fps = document.createElement('span');
  const gpu = document.createElement('span');
  fps.textContent = '提交 FPS —';
  gpu.textContent = 'GPU 0 整卡 —';
  performanceRow.append(fps, '　', gpu);
  const telemetry = new EventSource('/metrics/gpu');
  telemetry.onmessage = ({ data }) => {
    const value = JSON.parse(data);
    gpu.textContent = Number.isFinite(value) ? 'GPU 0 整卡 ' + value + '%' : 'GPU 0 整卡不可用';
  };
  telemetry.onerror = () => { gpu.textContent = 'GPU 0 整卡不可用'; };
  telemetry.addEventListener('unavailable', () => {
    gpu.textContent = 'GPU 0 整卡不可用';
    telemetry.close();
  });
  const table = document.createElement('table');
  const header = table.insertRow();
  for (const label of ['通道', '实绘簇 / 候选簇', '实绘三角 / 候选三角']) {
    const cell = document.createElement('th');
    cell.textContent = label;
    cell.style.paddingRight = '14px';
    header.append(cell);
  }
  const rows = ['不透明', '玻璃'].map((label) => {
    const row = table.insertRow();
    row.insertCell().textContent = label;
    return [row.insertCell(), row.insertCell()];
  });
  heading.textContent = '九段中国尊 · HDR / TAA';
  status.textContent = '等候 GPU 样本';
  box.append(heading, performanceRow, status, table);
  parent.append(box);
  const numbers = new Intl.NumberFormat('zh-CN');
  let timer,
    active = true;
  let previousFrame;
  let previousTimestamp;
  function show(s) {
    status.textContent = '已提交帧 #' + s.frameSerial;
    for (const [i, prefix] of ['opaque', 'glass'].entries()) {
      for (const [j, unit] of ['Clusters', 'Triangles'].entries()) {
        rows[i][j].style.paddingRight = '14px';
        rows[i][j].textContent =
          numbers.format(s[prefix + 'Drawn' + unit]) + ' / ' + numbers.format(s[prefix + 'Candidate' + unit]);
      }
    }
  }
  async function sample() {
    if (!active) return;
    try {
      const snapshot = await viewer.inspect({ naniteDraws: true });
      if (!active) return;
      if (previousFrame !== undefined) {
        const frames = snapshot.frameSerial - previousFrame;
        const elapsed = snapshot.timestamp - previousTimestamp;
        if (elapsed > 0 || frames === 0) {
          fps.textContent = '提交 FPS ' + (frames === 0 ? '0.0' : (1000 * frames / elapsed).toFixed(1));
        }
      }
      previousFrame = snapshot.frameSerial;
      previousTimestamp = snapshot.timestamp;
      if (snapshot.gpu?.naniteDraws) show(snapshot.gpu.naniteDraws);
    } catch (error) {
      status.textContent = String(error);
      active = false;
    }
    if (active) timer = setTimeout(sample, 750);
  }
  timer = setTimeout(sample, 0);
  function pause() {
    active = false;
    clearTimeout(timer);
    telemetry.close();
  }
  return {
    show,
    pause,
    setLabel(label) {
      heading.textContent = '九段中国尊 · HDR / TAA · ' + label;
      previousFrame = undefined;
      fps.textContent = '提交 FPS —';
    },
    destroy() {
      pause();
      box.remove();
    },
  };
}
