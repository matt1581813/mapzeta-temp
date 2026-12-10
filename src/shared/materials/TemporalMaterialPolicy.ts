/** Implemented vertex-motion capability. Publication identities independently decide local history continuity.
 * Static means fixed ECEF terrain; rigid means the accepted local-to-ECEF transform can reconstruct the prior vertex.
 * Both use the existing normal history response. Deformation and pixel-animation responses are not implemented options.
 * 后续 WPO/骨骼/Morph 由真实顶点生产者保存上一已接受提交的参数/顶点；rigid 矩阵不能替代形变前态。
 * 透明多层的 coverage、深度和不同运动需单独定义，不能给混合颜色配一个虚假的统一 velocity。
 * 水体表面形变可接场景 AA；反射/折射及 SSR/GI 去噪历史仍归对应功能 owner，不借用材质发布 token。
 */
export interface TemporalMaterialPolicy {
  readonly motion: 'static' | 'rigid';
}

/** Shared immutable capability for the current terrain/fill/imagery producers. */
export const staticTemporalMaterialPolicy: TemporalMaterialPolicy = Object.freeze({ motion: 'static' });

/** Shared immutable capability for the current opaque model producer. */
export const rigidTemporalMaterialPolicy: TemporalMaterialPolicy = Object.freeze({ motion: 'rigid' });
