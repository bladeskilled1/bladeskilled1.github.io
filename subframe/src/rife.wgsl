override IN = 1; override OUT = 1; override IW = 1; override IH = 1; override OW = 1; override OH = 1;
override STRIDE = 1; override ACROSS = 1; override DOWN = 1; override ROWS = 1; override IMAGE = false; override SCALE = 1; override FIRST = false;

@group(0) @binding(0) var<storage, read> input: array<vec2u>;
@group(0) @binding(1) var<storage, read> weights: array<vec4f>;
@group(0) @binding(2) var<storage, read> bias: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> result: array<vec2u>;
@group(0) @binding(4) var<storage, read_write> flow: array<vec4f>;
@group(0) @binding(5) var<storage, read_write> blend: array<f32>;
@group(0) @binding(6) var<storage, read_write> bytes: array<u32>;
@group(0) @binding(7) var<storage, read_write> tiles: array<vec2u>;
@group(0) @binding(8) var<storage, read_write> products: array<vec2u>;
@group(0) @binding(9) var<storage, read_write> marks: array<u32>;
@group(1) @binding(4) var<uniform> top: i32;
@group(1) @binding(0) var first: texture_2d<f32>;
@group(1) @binding(1) var second: texture_2d<f32>;
@group(1) @binding(2) var bilinear: sampler;
@group(1) @binding(3) var<uniform> info: vec4f;
@group(1) @binding(5) var raw_a: texture_2d<f32>;
@group(1) @binding(6) var raw_b: texture_2d<f32>;
@group(1) @binding(7) var image: texture_2d<f32>;
@group(2) @binding(0) var planes: texture_2d<f32>;
@group(2) @binding(1) var rgb: texture_storage_2d<rgba16float, write>;

fn pack(v: vec4f) -> vec2u { return vec2u(pack2x16float(v.xy), pack2x16float(v.zw)); }
fn unpack(v: vec2u) -> vec4f { return vec4f(unpack2x16float(v.x), unpack2x16float(v.y)); }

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
  result[out] = pack(vec4f(a, b.x));
  result[out + OW * OH] = pack(vec4f(b.yz, info.x, m * share));
  if (!FIRST) { result[out + 2 * OW * OH] = pack(f * share / f32(SCALE)); }
}

fn apply(sum: vec4f, w: i32, v: vec4f) -> vec4f {
  return fma(weights[w + 3], v.wwww, fma(weights[w + 2], v.zzzz, fma(weights[w + 1], v.yyyy, fma(weights[w], v.xxxx, sum))));
}

@compute @workgroup_size(8, 8)
fn convolve(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_id) id: vec3u) {
  let x = i32(group.y * 8 + id.x);
  let y = i32(group.z * 8 + id.y);
  let z = i32(group.x);
  if (x >= OW || y >= OH) { return; }
  var at: array<i32, 9>;
  var on: array<f32, 9>;
  for (var k = 0; k < 9; k++) {
    let px = x * STRIDE + k % 3 - 1;
    let py = y * STRIDE + k / 3 - 1;
    on[k] = select(0.0, 1.0, px >= 0 && py >= 0 && px < IW && py < IH);
    at[k] = clamp(py, 0, IH - 1) * IW + clamp(px, 0, IW - 1);
  }
  var sum = bias[z];
  for (var s = 0; s < IN; s++) {
    let w = (z * IN + s) * 36;
    let o = s * IW * IH;
    sum = apply(sum, w + 0, on[0] * unpack(input[o + at[0]]));
    sum = apply(sum, w + 4, on[1] * unpack(input[o + at[1]]));
    sum = apply(sum, w + 8, on[2] * unpack(input[o + at[2]]));
    sum = apply(sum, w + 12, on[3] * unpack(input[o + at[3]]));
    sum = apply(sum, w + 16, on[4] * unpack(input[o + at[4]]));
    sum = apply(sum, w + 20, on[5] * unpack(input[o + at[5]]));
    sum = apply(sum, w + 24, on[6] * unpack(input[o + at[6]]));
    sum = apply(sum, w + 28, on[7] * unpack(input[o + at[7]]));
    sum = apply(sum, w + 32, on[8] * unpack(input[o + at[8]]));
  }
  result[(z * OH + y) * OW + x] = pack(select(sum * 0.2, sum, sum >= vec4f(0.0)));
}

fn spread(v: array<vec4f, 6>) -> array<vec4f, 6> {
  let p = v[4] - 4.0 * v[2];
  let q = v[3] - 4.0 * v[1];
  let r = v[4] - v[2];
  let s = 2.0 * (v[3] - v[1]);
  return array(4.0 * v[0] - 5.0 * v[2] + v[4], p + q, p - q, r + s, r - s, 4.0 * v[1] - 5.0 * v[3] + v[5]);
}

fn join(v: array<vec4f, 6>) -> array<vec4f, 4> {
  let p = v[1] + v[2];
  let q = v[1] - v[2];
  let r = v[3] + v[4];
  let s = v[3] - v[4];
  return array(v[0] + p + r, q + 2.0 * s, p + 4.0 * r, q + 8.0 * s + v[5]);
}

@compute @workgroup_size(8, 8)
fn forward(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_id) id: vec3u) {
  let tile = vec2i(group.yz * 8 + id.xy);
  if (tile.x >= ACROSS || tile.y + top >= DOWN) { return; }
  let z = i32(group.x);
  var rows: array<array<vec4f, 6>, 6>;
  for (var y = 0; y < 6; y++) {
    var row: array<vec4f, 6>;
    for (var x = 0; x < 6; x++) {
      let p = vec2i(tile.x, tile.y + top) * 4 + vec2i(x, y) - 1;
      if (all(p >= vec2i(0)) && p.x < IW && p.y < IH) { row[x] = unpack(input[(z * IH + p.y) * IW + p.x]); }
    }
    rows[y] = spread(row);
  }
  for (var x = 0; x < 6; x++) {
    let column = spread(array(rows[0][x], rows[1][x], rows[2][x], rows[3][x], rows[4][x], rows[5][x]));
    for (var y = 0; y < 6; y++) { tiles[(((y * 6 + x) * IN + z) * ROWS + tile.y) * ACROSS + tile.x] = pack(column[y]); }
  }
}

@compute @workgroup_size(64)
fn multiply(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_id) id: vec3u) {
  let count = ACROSS * ROWS;
  let i = i32(group.y * 64 + id.x);
  let z = i32(group.x) * 4;
  let f = i32(group.z);
  if (i >= min(count, ACROSS * (DOWN - top))) { return; }
  var sums: array<vec4f, 4>;
  for (var s = 0; s < IN; s++) {
    let v = unpack(tiles[(f * IN + s) * count + i]);
    {
      let w = ((f * OUT + z + 0) * IN + s) * 4;
      sums[0] = apply(sums[0], w, v);
    }
    {
      let w = ((f * OUT + z + 1) * IN + s) * 4;
      sums[1] = apply(sums[1], w, v);
    }
    {
      let w = ((f * OUT + z + 2) * IN + s) * 4;
      sums[2] = apply(sums[2], w, v);
    }
    {
      let w = ((f * OUT + z + 3) * IN + s) * 4;
      sums[3] = apply(sums[3], w, v);
    }
  }
  for (var k = 0; k < 4; k++) { products[(f * OUT + z + k) * count + i] = pack(sums[k]); }
}

@compute @workgroup_size(8, 8)
fn inverse(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_id) id: vec3u) {
  let tile = vec2i(group.yz * 8 + id.xy);
  if (tile.x >= ACROSS || tile.y + top >= DOWN) { return; }
  let z = i32(group.x);
  var rows: array<array<vec4f, 4>, 6>;
  for (var y = 0; y < 6; y++) {
    var row: array<vec4f, 6>;
    for (var x = 0; x < 6; x++) { row[x] = unpack(products[(((y * 6 + x) * OUT + z) * ROWS + tile.y) * ACROSS + tile.x]); }
    rows[y] = join(row);
  }
  for (var x = 0; x < 4; x++) {
    let column = join(array(rows[0][x], rows[1][x], rows[2][x], rows[3][x], rows[4][x], rows[5][x]));
    for (var y = 0; y < 4; y++) {
      let p = vec2i(tile.x, tile.y + top) * 4 + vec2i(x, y);
      if (p.x >= IW || p.y >= IH) { continue; }
      let at = (z * IH + p.y) * IW + p.x;
      let sum = column[y] + bias[z] + unpack(input[at]);
      result[at] = pack(select(sum * 0.2, sum, sum >= vec4f(0.0)));
    }
  }
}

@compute @workgroup_size(8, 8)
fn expand(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_id) id: vec3u) {
  let at = vec2i(group.yz * 8 + id.xy);
  let part = vec2i(vec2u(group.x & 1, group.x >> 1));
  let corner = (at * 2 - 1 + part) * 2;
  if (any(corner < vec2i(0)) || corner.x >= OW || corner.y >= OH) { return; }
  var sums: array<vec4f, 5>;
  for (var i = 0; i < 4; i++) {
    let tap = vec2i(i & 1, i >> 1);
    let source = at - tap;
    if (any(source < vec2i(0)) || source.x >= IW || source.y >= IH) { continue; }
    let k = part + tap * 2;
    for (var s = 0; s < IN; s++) {
      let value = unpack(input[(s * IH + source.y) * IW + source.x]);
      let w = ((k.y * 4 + k.x) * IN + s) * 20;
      sums[0] = apply(sums[0], w + 0, value);
      sums[1] = apply(sums[1], w + 4, value);
      sums[2] = apply(sums[2], w + 8, value);
      sums[3] = apply(sums[3], w + 12, value);
      sums[4] = apply(sums[4], w + 16, value);
    }
  }
  for (var i = 0; i < 4; i++) {
    let out = (corner.y + (i >> 1)) * OW + corner.x + (i & 1);
    result[out] = pack(sums[i] + bias[i * 2]);
    result[out + OW * OH] = pack(vec4f(sums[4][i] + bias[i * 2 + 1].x));
  }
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
    f += weight[i] * unpack(input[source[i]]);
    m += weight[i] * unpack(input[source[i] + IW * IH]).x;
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

fn pair(at: vec2i) -> vec2f { return round(255.0 * vec2f(textureLoad(raw_a, at, 0).x, textureLoad(raw_b, at, 0).x)); }

@compute @workgroup_size(8, 8)
fn mark(@builtin(global_invocation_id) id: vec3u) {
  let last = vec2i(OW, OH) - 1;
  let corner = vec2i(i32(id.x) * 4, i32(id.y)) - 1;
  if (corner.x >= last.x || corner.y >= last.y) { return; }
  var pairs: array<vec2f, 28>;
  for (var i = 0; i < 28; i++) { pairs[i] = pair(clamp(corner + vec2i(i % 7, i / 7), vec2i(0), last)); }
  var same: array<u32, 18>;
  for (var i = 0; i < 18; i++) {
    let at = clamp(corner + vec2i(i % 6, i / 6), vec2i(0), last) - corner;
    let q = at.y * 7 + at.x;
    let detail = pairs[q] - (pairs[q] + pairs[q + 1] + pairs[q + 7] + pairs[q + 8]) / 4.0;
    let strength = max(abs(detail.x), abs(detail.y));
    same[i] = select(0u, 1u, abs(pairs[q].x - pairs[q].y) <= info.y + 0.001
      || (strength > info.z + 0.001 && abs(detail.x - detail.y) <= info.w * strength + 0.001));
  }
  var found = 0u;
  for (var i = 0; i < 4; i++) {
    let c = 7 + i;
    let up = (same[c - 7] & same[c - 6] & same[c - 1]) | (same[c - 5] & same[c - 6] & same[c + 1]);
    let down = (same[c + 5] & same[c + 6] & same[c - 1]) | (same[c + 7] & same[c + 6] & same[c + 1]);
    found |= (same[c] & (up | down)) << u32(i);
  }
  marks[i32(id.y) * OW / 4 + i32(id.x)] = found;
}

fn share(at: vec2i) -> f32 {
  if (IMAGE) { return textureLoad(image, at, 0).x; }
  return f32((marks[(at.y * OW + at.x) / 4] >> u32(at.x & 3)) & 1);
}

fn held(word: u32, at: vec2i, amount: vec4f) -> u32 {
  var out = round(255.0 * unpack4x8unorm(word));
  for (var i = 0; i < 4; i++) {
    let source = pair(at + vec2i(i, 0));
    if (IMAGE) { out[i] = floor(source.x + (out[i] - source.x) * amount[i] + 0.5); }
    else if (amount[i] > 0.3) { out[i] = floor(source.x + (source.y - source.x) * floor(info.x * 256.0 + 0.5) / 256.0 + 0.5); }
  }
  return pack4x8unorm(out / 255.0);
}

@compute @workgroup_size(8, 8)
fn keep(@builtin(global_invocation_id) id: vec3u) {
  let at = vec2i(i32(id.x) * 4, i32(id.y));
  if (at.x >= OW || at.y >= OH) { return; }
  let word = at.y * OW / 4 + i32(id.x);
  bytes[word] = held(bytes[word], at, vec4f(share(at), share(at + vec2i(1, 0)), share(at + vec2i(2, 0)), share(at + vec2i(3, 0))));
}

@compute @workgroup_size(8, 8)
fn keep_colour(@builtin(global_invocation_id) id: vec3u) {
  let at = vec2i(id.xy);
  if (at.x >= OW / 8 || at.y >= OH / 2) { return; }
  var amount = vec4f(0.0);
  for (var i = 0; i < 16; i++) { amount[i / 4] += share(vec2i(at.x * 8 + i / 4 * 2 + (i & 1), at.y * 2 + ((i >> 1) & 1))) / 4.0; }
  for (var plane = 0; plane < 2; plane++) {
    let word = OW * OH / 16 * (4 + plane) + at.y * (OW / 8) + at.x;
    bytes[word] = held(bytes[word], vec2i(at.x * 4 + plane * OW / 2, OH + at.y), amount);
  }
}
