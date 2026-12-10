import { Cartesian3, Viewer } from "../../dist/mapzeta.js";

/** Demonstrate the built public entry; this example does not import Worker implementation files. */
async function main() {
  const status = document.getElementById("status");
  const inspect = document.getElementById("inspect");
  const destroy = document.getElementById("destroy");
  const viewer = await Viewer.create("viewport", { width: 640, height: 360, pixelRatio: 1 });
  const origin = Cartesian3.fromDegrees(116.4, 39.9, 100);
  status.textContent = `框架已连接。ECEF 示例：${origin.x.toFixed(3)}, ${origin.y.toFixed(3)}, ${origin.z.toFixed(3)} 米。`;
  inspect.disabled = false;
  destroy.disabled = false;
  /** User-triggered inspection is explicit; the example does not poll the Worker each frame. */
  inspect.addEventListener("click", async () => { status.textContent = JSON.stringify(await viewer.inspect(), null, 2); });
  /** Close the real Viewer and its owned canvas/workers. */
  destroy.addEventListener("click", async () => {
    await viewer.destroy();
    inspect.disabled = true;
    destroy.disabled = true;
    status.textContent = "场景已关闭。刷新页面可重新创建。";
  });
  /** Display asynchronous GPU/Worker errors without declaring the scene healthy. */
  viewer.addEventListener("error", (event) => { status.textContent = `运行错误：${event.message}`; });
}

try { await main(); }
catch (error) { document.getElementById("status").textContent = `初始化失败：${error.message}`; }
