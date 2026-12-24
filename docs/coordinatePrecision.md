# 坐标精度、参考系与深度约定

2026-10-30。用户明确约定：不使用log深度，统一Reverse-Z；GPU世界位置采用Cesium式high/low，后续需要支持卫星轨道计算。本约定适用于后续模型、MRT/motion、TAA、GI及其他实际消费者。

## 计算与呈现的精度分工

- 轨道数值、历元、Cartesian3/Matrix4、地理转换、模型放置及CPU空间查询使用JavaScript Number/Float64，与固定Cesium计算依赖保持一致。不能把GPU的Float32/high-low近似值回写为CPU权威坐标。
- 经纬度采用既有角度入口；Cartographic为弧度；WebMercator XY为米，Z保持椭球高度。两种入口都先得到双精度ECEF/ENU，不改变已有高度语义。
- high/low只属于GPU呈现编码。2026-12-23起由原Cesium 65536固定点拆分升级为IEEE-754双单精度48-bit拆分（`high = Math.fround(v)`、`low = v - high`），每个分量仍保留high和low，UBO布局不变。GPU先算`positionHigh-cameraHigh`、`positionLow-cameraLow`，再相加；禁止先把两半还原成一个大Float32世界坐标再减相机。
- 地形、fill及影像保留原本的局部RTC顶点，加上high/low地理anchor；这是原Cesium地球顶点路径的组合，并非用RTC代替high/low。模型把本地线性变换与世界平移分离，世界平移与相机同样按high/low相减。
- Camera只在位置版本实际改变时更新保留的两组向量；anchor只在地形发布或模型变换时更新。稳定帧不重建数组、快照、字符串，不重复入口校验，不增加pass/RPC/提交。

原Cesium 65536固定点拆分会把高达`65,536 m`的余量留给Float32的`low`分量（地表处约31-bit有效精度，北京CBD处Y轴量化步长约`3.91 mm`，近距`1–2 m`推拉可见阶梯抖动）。升级为`Math.fround` 48-bit拆分后，`low`分量幅度被压在`0.5 ULP_f32(high)`以内（WGS84地表`low`量化步长约`15–30 nm`，GEO轨道约`0.12 μm`），且由Sterbenz引理保证邻近点`positionHigh - cameraHigh`无舍入误差；CPU轨道计算仍保持双精度，不回写GPU编码值。

## 参考系与时间

- ECEF/地固、惯性系ICRF/GCRF和TEME不是同一坐标语义；未来轨道数据入口必须标明实际参考系、单位和历元，不能仅依据XYZ形状猜测。
- Scene Clock既有内部日期为TAI，使用Cesium JulianDate处理UTC/闰秒。未来TT/UT1转换及EOP必须保留其真实时间含义，不能用渲染帧时间或简单UTC角速度替代。
- 已迁入Simon1994太阳/月球位置、IAU月面朝向，以及Cesium的TEME→pseudo-fixed算法。2026-10-30按用户决定集中到本地计算包；EOP/XYS数据及原ICRF↔地固矩阵的包级计算、main/真实Resource Worker加载与原STK数值已验收，见[计算包验收](acceptance/corePackage.md)。**普通Scene已通过显式earthOrientation配置采用精密数据，默认仍近似；quality区分真实EOP、零模型和表外日期，见[Scene验收](acceptance/sceneEarthOrientation.md)。自然天体近似回退不能当成卫星精密定位。**
- 本次没有实现SGP4、TLE/OMM输入或其他轨道传播器。后续实现时先确定传播模型/参考系，再对照相同Cesium变换和独立轨道基准验证；GPU正确显示不等于轨道数值正确。

## 深度

主视图统一`depth32float`和Reverse-Z：透视使用无限远投影，正交使用有限远投影；近端接近1，远端接近0，清深度0。各pass按实际表面/覆盖语义选择`greater`或`greater-equal`，模型默认规则见下文。已有遮挡、天体、GBuffer管理和深度重建沿同一约定；没有log深度路径。

2026-11-16用户确定普通模型与已核对的UE5.9常规表面路径对齐：模型普通颜色/HDR及TAA/MRT采用`greater-equal`，不透明写深度，普通半透明玻璃只读深度。这个约定不把所有专用pass统一改成同一比较函数；Globe及检查管线仍按各自现有语义。未来深度预通道之后是否采用`equal`由实际pass依赖决定，不增加占位pass。比较相等的规则不提高数值精度，仍保留CPU双精度MVP、高低位和原运算顺序。原严格`greater`的第二阶段历史基线/失败证据保留，新语义单独验收。

Shader中的UE颜色LUT `log2`编码、mipmap层数或CPU EV换算不属于log深度，不得因此删掉正确颜色/纹理算法。

## 当前实现与验证

CPU编码：`src/render/gpu/coordinates/encodePositionHighLow.ts`，采用IEEE-754 `Math.fround` 48-bit拆分（`high = Math.fround(v)`、`low = v - high`）；公共入口已准入的数据在内部不重复Check。共用GPU相减：`src/render/gpu/shaderLibrary/translateHighLowRelativeToEye.wgsl`。Camera通过真实FrameView借出高低位，Globe/fill/imagery与模型使用各自保留的UBO。

地表UBO为144字节，模型UBO为208字节，均仍占原256字节对齐槽位；没有增加顶点流或一次性命令对象。旧112/80字节ABI的历史报告仍只描述其当时版本。

实际GPU门禁`test:highLowPosition`在真实双Worker和原生WebGPU呈现下检查：固定点边界1mm移动、地表/LEO/GEO距离1cm移动、原Cesium高低位数值、透视/正交、完整恢复、稳定24新submit无新增稳定资源，最终GPU/请求归零。此门禁是ECEF呈现精度验证，不是轨道传播或惯性转换验收。完整回归和检查点见对应`artifacts/migration/highLowPosition/`记录。

未来TAA/motion必须保留上一**成功提交**的相机和对象高低位/线性变换，不能从本帧覆盖后的浮点矩阵反推历史，不能只迁移当前顶点而遗漏previous clip。
