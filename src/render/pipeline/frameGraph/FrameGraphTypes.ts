/** Logical preparation metadata only. Native resources stay with their actual GPU owners. */
export interface GraphResourceInput {
  readonly id: string;
  readonly resourceType: 'texture' | 'buffer';
  readonly lifetime?: 'transient' | 'imported' | 'history' | 'persistent' | 'presentation';
  readonly generation?: number;
}
/** Captured graph resource. All non-transient lifetimes enter a plan with existing contents. */
export interface GraphResource {
  readonly id: string;
  readonly resourceType: GraphResourceInput['resourceType'];
  readonly lifetime: NonNullable<GraphResourceInput['lifetime']>;
  readonly generation: number;
  readonly isImported: boolean;
}
export type GraphResourceReference = string | GraphResource;
export type GraphAccessInput =
  GraphResourceReference | { readonly resource: GraphResourceReference; readonly usage?: string };
/** A role captured once at pass creation; attachment loads are resource reads, not sampled-texture bindings. */
export interface GraphAccess {
  readonly resource: string;
  readonly usage: string | undefined;
}
/** Color/resolve declaration for lifetime and hazard analysis, independent of native attachment descriptors. */
export interface GraphColorAttachment {
  readonly resource: GraphResourceReference;
  readonly resolveTarget?: GraphResourceReference;
  readonly loadOp?: GPULoadOp;
  readonly storeOp?: GPUStoreOp;
}
/** Depth/stencil aspects retain independent read/write semantics in a shared resource. */
export interface GraphDepthStencilAttachment {
  readonly resource: GraphResourceReference;
  readonly depthLoadOp?: GPULoadOp;
  readonly depthStoreOp?: GPUStoreOp;
  readonly depthReadOnly?: boolean;
  readonly stencilLoadOp?: GPULoadOp;
  readonly stencilStoreOp?: GPUStoreOp;
  readonly stencilReadOnly?: boolean;
}
export interface GraphPassInput {
  readonly name: string;
  readonly type?: 'render' | 'compute' | 'copy' | 'clear' | 'resolve' | 'readback';
  readonly reads?: readonly GraphAccessInput[];
  readonly writes?: readonly GraphAccessInput[];
  readonly dependsOn?: readonly (string | number | GraphPass)[];
  readonly requiresSubmissionCommit?: boolean;
  readonly attachments?: {
    readonly colors?: readonly GraphColorAttachment[];
    readonly depthStencil?: GraphDepthStencilAttachment;
  };
}
/** Prepared pass: no callable executor or physical GPU objects, and no descriptor recapture at frame time. */
export interface GraphPass {
  readonly id: number;
  readonly name: string;
  readonly type: NonNullable<GraphPassInput['type']>;
  readonly reads: readonly GraphAccess[];
  readonly writes: readonly GraphAccess[];
  readonly attachmentResources: readonly string[];
  readonly dependsOn: readonly (string | number | GraphPass)[];
  readonly requiresSubmissionCommit: boolean;
}
export interface GraphDependency {
  readonly before: GraphPass;
  readonly after: GraphPass;
  readonly reason: string;
}
/** Exact first/last ordered use; unused declarations have indices -1 and usageCount=0. */
export interface GraphResourceLifetime {
  readonly resource: GraphResource;
  readonly firstPassIndex: number;
  readonly lastPassIndex: number;
  readonly firstPass: GraphPass | undefined;
  readonly lastPass: GraphPass | undefined;
  readonly usageCount: number;
}
