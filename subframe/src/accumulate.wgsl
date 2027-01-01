struct Params { words: u32, luma_words: u32, weight: f32, gamma: f32, first: u32 };
@group(0) @binding(0) var<uniform> p: Params;
@group(0) @binding(1) var<storage, read_write> frame: array<u32>;
@group(0) @binding(2) var<storage, read_write> sum: array<vec4f>;

@compute @workgroup_size(256)
fn accumulate(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= p.words) { return; }
  var value = unpack4x8unorm(frame[i]);
  // gamma is for brightness only, chroma has no light level to weigh
  if (p.gamma != 1.0 && i < p.luma_words) { value = pow(value, vec4f(p.gamma)); }
  value *= p.weight;
  if (p.first == 0u) { value += sum[i]; }
  sum[i] = value;
}

@compute @workgroup_size(256)
fn resolve(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= p.words) { return; }
  var value = max(sum[i], vec4f(0.0));
  if (p.gamma != 1.0 && i < p.luma_words) { value = pow(value, vec4f(1.0 / p.gamma)); }
  frame[i] = pack4x8unorm(value);
}
