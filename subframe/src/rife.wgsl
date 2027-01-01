override IN = 1; override OUT = 1; override IW = 1; override IH = 1; override OW = 1; override OH = 1;
override STRIDE = 1; override RESIDUAL = false; override SCALE = 1; override FIRST = false;

@group(0) @binding(0) var<storage, read> input: array<vec4f>;
@group(0) @binding(1) var<storage, read> weights: array<mat4x4f>;
@group(0) @binding(2) var<storage, read> bias: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> result: array<vec4f>;
@group(0) @binding(4) var<storage, read_write> flow: array<vec4f>;
@group(0) @binding(5) var<storage, read_write> blend: array<f32>;
@group(0) @binding(6) var<storage, read_write> bytes: array<u32>;
@group(1) @binding(0) var first: texture_2d<f32>;
@group(1) @binding(1) var second: texture_2d<f32>;
@group(1) @binding(2) var bilinear: sampler;
@group(1) @binding(3) var<uniform> time: f32;
@group(2) @binding(0) var planes: texture_2d<f32>;
@group(2) @binding(1) var rgb: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8)
fn load(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(rgb))) { return; }
  let size = vec2i(IW, IH);
  let at = min(vec2i(id.xy), size - 1);
  let y = textureLoad(planes, at, 0).x;
  let near = at / 2;
  let side = clamp(near + (at % 2) * 2 - 1, vec2i(0), size / 2 - 1);
  var uv = vec2f(0.0);
  for (var plane = 0; plane < 2; plane++) {
    let o = vec2i(plane * size.x / 2, size.y);
    uv[plane] = (9.0 * textureLoad(planes, o + near, 0).x + 3.0 * textureLoad(planes, o + vec2i(side.x, near.y), 0).x
      + 3.0 * textureLoad(planes, o + vec2i(near.x, side.y), 0).x + textureLoad(planes, o + side, 0).x) / 16.0;
  }
  let l = (y * 255.0 - 16.0) / 219.0;
  let c = (uv * 255.0 - 128.0) / 224.0;
  textureStore(rgb, id.xy, vec4f(l + 1.5748 * c.y, l - 0.18733 * c.x - 0.46813 * c.y, l + 1.8556 * c.x, 1.0));
}

fn warp(image: texture_2d<f32>, at: vec2i, by: vec2f) -> vec3f {
  return textureSampleLevel(image, bilinear, (vec2f(at) + 0.5 + by) / vec2f(f32(IW), f32(IH)), 0.0).xyz;
}

@compute @workgroup_size(8, 8)
fn gather(@builtin(global_invocation_id) id: vec3u) {
  let at = vec2i(id.xy);
  if (at.x >= OW || at.y >= OH) { return; }
  var a = vec3f(0.0);
  var b = vec3f(0.0);
  var f = vec4f(0.0);
  var m = 0.0;
  let taps = select(4, 1, SCALE == 1);
  for (var i = 0; i < taps; i++) {
    var source = at;
    if (SCALE > 1) { source = at * SCALE + SCALE / 2 - 1 + vec2i(i & 1, i >> 1); }
    var by = vec4f(0.0);
    if (!FIRST) {
      let index = source.y * IW + source.x;
      by = flow[index];
      m += blend[index];
    }
    f += by;
    a += warp(first, source, by.xy);
    b += warp(second, source, by.zw);
  }
  let share = 1.0 / f32(taps);
  a *= share;
  b *= share;
  let out = at.y * OW + at.x;
  result[out] = vec4f(a, b.x);
  result[out + OW * OH] = vec4f(b.yz, time, m * share);
  if (!FIRST) { result[out + 2 * OW * OH] = vec4f(f * share / f32(SCALE)); }
}

@compute @workgroup_size(8, 8)
fn convolve(@builtin(global_invocation_id) id: vec3u) {
  let x = i32(id.x);
  let y = i32(id.y);
  let z = i32(id.z);
  if (x >= OW || y >= OH) { return; }
  var at: array<i32, 9>;
  var on: array<f32, 9>;
  for (var k = 0; k < 9; k++) {
    let px = x * STRIDE + k % 3 - 1;
    let py = y * STRIDE + k / 3 - 1;
    on[k] = select(f32(0.0), f32(1.0), px >= 0 && py >= 0 && px < IW && py < IH);
    at[k] = clamp(py, 0, IH - 1) * IW + clamp(px, 0, IW - 1);
  }
  var sum = vec4f(bias[z]);
  for (var s = 0; s < IN; s++) {
    let w = (z * IN + s) * 9;
    let o = s * IW * IH;
    sum += weights[w] * (on[0] * input[o + at[0]]) + weights[w + 1] * (on[1] * input[o + at[1]])
      + weights[w + 2] * (on[2] * input[o + at[2]]) + weights[w + 3] * (on[3] * input[o + at[3]])
      + weights[w + 4] * input[o + at[4]] + weights[w + 5] * (on[5] * input[o + at[5]])
      + weights[w + 6] * (on[6] * input[o + at[6]]) + weights[w + 7] * (on[7] * input[o + at[7]])
      + weights[w + 8] * (on[8] * input[o + at[8]]);
  }
  if (RESIDUAL) { sum += input[z * IW * IH + at[4]]; }
  result[(z * OH + y) * OW + x] = select(sum * f32(0.2), sum, sum >= vec4f(0.0));
}

@compute @workgroup_size(8, 8)
fn expand(@builtin(global_invocation_id) id: vec3u) {
  let at = vec2i(id.xy);
  if (at.x >= OW || at.y >= OH) { return; }
  let o = at / 2;
  let part = (at.y & 1) * 2 + (at.x & 1);
  var head = vec4f(0.0);
  var tail = f32(0.0);
  for (var i = 0; i < 4; i++) {
    let tap = vec2i(i & 1, i >> 1);
    let source = (o + 1) / 2 - tap;
    if (source.x < 0 || source.y < 0 || source.x >= IW || source.y >= IH) { continue; }
    let k = (o + 1) % 2 + tap * 2;
    let w = (part * 16 + k.y * 4 + k.x) * IN * 2;
    for (var s = 0; s < IN; s++) {
      let value = input[(s * IH + source.y) * IW + source.x];
      head += weights[w + s * 2] * value;
      tail += (weights[w + s * 2 + 1] * value).x;
    }
  }
  let out = at.y * OW + at.x;
  result[out] = head + vec4f(bias[part * 2]);
  result[out + OW * OH] = vec4f(tail + f32(bias[part * 2 + 1].x));
}

@compute @workgroup_size(8, 8)
fn refine(@builtin(global_invocation_id) id: vec3u) {
  let at = vec2i(id.xy);
  if (at.x >= OW || at.y >= OH) { return; }
  let size = vec2i(IW, IH);
  let place = clamp((vec2f(at) + 0.5) / f32(SCALE) - 0.5, vec2f(0.0), vec2f(size - 1));
  let low = vec2i(place);
  let high = min(low + 1, size - 1);
  let t = place - vec2f(low);
  let weight = vec4f((1.0 - t.x) * (1.0 - t.y), t.x * (1.0 - t.y), (1.0 - t.x) * t.y, t.x * t.y);
  let source = vec4i(low.y * IW + low.x, low.y * IW + high.x, high.y * IW + low.x, high.y * IW + high.x);
  var f = vec4f(0.0);
  var m = 0.0;
  for (var i = 0; i < 4; i++) {
    f += weight[i] * vec4f(input[source[i]]);
    m += weight[i] * f32(input[source[i] + IW * IH].x);
  }
  let index = at.y * OW + at.x;
  f *= f32(SCALE);
  if (!FIRST) {
    f += flow[index];
    m += blend[index];
  }
  flow[index] = f;
  blend[index] = m;
}

fn made(at: vec2i) -> vec3f {
  let index = at.y * IW + at.x;
  let m = 1.0 / (1.0 + exp(-blend[index]));
  return clamp(mix(warp(second, at, flow[index].zw), warp(first, at, flow[index].xy), m), vec3f(0.0), vec3f(1.0));
}

fn luma(c: vec3f) -> f32 { return dot(c, vec3f(0.2126, 0.7152, 0.0722)); }

@compute @workgroup_size(8, 8)
fn store(@builtin(global_invocation_id) id: vec3u) {
  let at = vec2i(id.xy);
  let x = at.x * 4;
  if (x >= OW || at.y >= OH) { return; }
  var word = vec4f(0.0);
  for (var i = 0; i < 4; i++) { word[i] = (16.0 + 219.0 * luma(made(vec2i(x + i, at.y)))) / 255.0; }
  bytes[at.y * OW / 4 + at.x] = pack4x8unorm(word);
}

@compute @workgroup_size(8, 8)
fn colour(@builtin(global_invocation_id) id: vec3u) {
  let at = vec2i(id.xy);
  let count = OW * OH / 16;
  let word = at.y * (OW / 8) + at.x;
  if (at.x >= OW / 8 || at.y >= OH / 2) { return; }
  var u = vec4f(0.0);
  var v = vec4f(0.0);
  for (var i = 0; i < 4; i++) {
    let source = vec2i(at.x * 8 + i * 2, at.y * 2);
    let c = (made(source) + made(source + vec2i(1, 0)) + made(source + vec2i(0, 1)) + made(source + vec2i(1, 1))) / 4.0;
    u[i] = (128.0 + 224.0 * (c.z - luma(c)) / 1.8556) / 255.0;
    v[i] = (128.0 + 224.0 * (c.x - luma(c)) / 1.5748) / 255.0;
  }
  bytes[count * 4 + word] = pack4x8unorm(u);
  bytes[count * 5 + word] = pack4x8unorm(v);
}
