# 辅助纹理工作、正常帧隔离与失败重试

2026-11-01。本切片通过，产品代码未改；继续沿用pass-label版本。原Backend catalog0–5按当前准备/编码/提交接口完成明确API适配。

## 实际行为

- Backend辅助工作每次只finish/submit一次，复用有界命令数组，成功或失败都清除引用，不推进独立的Scene提交serial。
- 已打开Scene帧时，辅助encoder创建及辅助提交均拒绝；原帧encoder/事务保留，能正常提交。辅助工作在其结束后再提交。
- finish与submit边界失败不伪报Scene帧完成，之后用新encoder可以重试。
- Mipmap.generate在活动Scene帧拒绝；prepare/encode可以使用原Scene encoder，没有第二次隐式提交。
- Mipmap编码消费者失败原样传播，调用者仍负责原帧的submit/discard；释放receipt归还临时binding。

原接口允许传任意pass列表和callback并检查其void返回值；当前由固定的实际资源生产者准备typed receipt再编码。没有复刻这些旧私有API，也没有为了字面旧断言增加每帧descriptor或返回值检查；逐项记API适配，不能称旧格式原样通过。

## 真实GPU验证

原6项硬件规格、已有真实frame-lifetime规格保留，新增1项，最终8项全部通过。新增用例：

1. 准备真实4×4三级纹理，源像素为19/73/181/255。
2. 原Scene帧已经打开，Mipmap.encode写入独立encoder；辅助创建/提交拒绝，原帧仍成功结束，Scene serial=1。
3. 在实际queue.submit边界注入一次同步失败，保持真实encoder/finish流程。旧receipt释放，使用新准备/encoder重试；成功辅助提交后Scene serial仍为1。
4. 新事务读取真实mip2，字节为19/73/181/255；三张父纹理mip view复用。读回提交后serial=2，最终buffer/texture/registry/mip-view账本均0，native scope无错误。

补充CPU共6项，完整1694/1694、strict4通过；当前Backend文件21项、Mipmap文件22项。保留原RGBA/BGRA、sRGB、NPOT、压力与退休数值门限。

## 失败留存与来源

证据根目录：`artifacts/migration/backendContractAudit/textureWork/`。

首次native内部8项全过，但新增console检查捕获404，因此整组仍为failed。独立HTML-only诊断没有启动Worker/GPU，明确console.location为`/favicon.ico`；只给测试页增加data favicon，不过滤错误。唯一最终native验证通过，前次结果和242条失败来源/JS保留于failedSourceManifest。最终247条来源/JS/工具/结果归档，内存重建JS与实际测试bundle一致。

```text
npm test
npm run typecheck
node tools/runTextureMipmapAcceptance.mjs tools/projectConfig.json
```

原普通497项源码/产物与父gpuFault检查点逐SHA一致。本切片不需要回滚产品；新测试与运行器均不进入普通Worker。没有性能长测或全局浏览器门禁重跑，不宣称FPS/GC收益。

## 剩余范围

旧Backend93项现3等价/14明确API适配，18首版外后置不计通过，58项仍待核对；旧body/hook未执行。完整模块5/14模块、20/100性能和既有长尾/网络失败仍未完成。128×128 Low保持隔离参考，129层停止。
