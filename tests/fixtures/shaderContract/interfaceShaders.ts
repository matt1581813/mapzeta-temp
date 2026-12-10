/** Original location/name conflicts expressed in the actual current WGSL receiving representation;not a replacement Manifest validator. */
export const originalInterfaceShaders: readonly {
  readonly key: string;
  readonly index: number;
  readonly stage: 'vertex' | 'fragment';
  readonly code: string;
}[] = [
  {
    key: 'duplicateAttributes',
    index: 71,
    stage: 'vertex',
    code: '@vertex fn main(@location(0) a:f32,@location(0) b:f32)->@builtin(position) vec4f{return vec4f(a,b,0,1);}',
  },
  {
    key: 'duplicateVaryings',
    index: 72,
    stage: 'vertex',
    code: 'struct Out{@builtin(position) position:vec4f,@location(0) a:f32,@location(0) b:f32};@vertex fn main()->Out{return Out(vec4f(0,0,0,1),0,0);}',
  },
  {
    key: 'duplicateOutputs',
    index: 73,
    stage: 'fragment',
    code: 'struct Out{@location(0) a:vec4f,@location(0) b:vec4f};@fragment fn main()->Out{return Out(vec4f(0),vec4f(0));}',
  },
  {
    key: 'locationNull',
    index: 74,
    stage: 'vertex',
    code: '@vertex fn main(@location(null) a:f32)->@builtin(position) vec4f{return vec4f(a,0,0,1);}',
  },
  {
    key: 'locationNegative',
    index: 75,
    stage: 'vertex',
    code: '@vertex fn main(@location(-1) a:f32)->@builtin(position) vec4f{return vec4f(a,0,0,1);}',
  },
  {
    key: 'locationFraction',
    index: 76,
    stage: 'vertex',
    code: '@vertex fn main(@location(0.5) a:f32)->@builtin(position) vec4f{return vec4f(a,0,0,1);}',
  },
  {
    key: 'locationOverflow',
    index: 77,
    stage: 'vertex',
    code: '@vertex fn main(@location(4294967296) a:f32)->@builtin(position) vec4f{return vec4f(a,0,0,1);}',
  },
  {
    key: 'duplicateFieldName',
    index: 85,
    stage: 'fragment',
    code: 'struct Out{@location(0) x:vec4f,@location(1) x:vec4f};@fragment fn main()->Out{return Out(vec4f(0),vec4f(0));}',
  },
];
