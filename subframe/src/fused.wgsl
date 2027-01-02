struct Phase { time: i32, sad_blend: f32, weight: f32, unused: f32 };
override MASK: i32 = 0;
struct Blend { count: u32, first: u32, gamma: f32, unused: f32, limits: vec4f, phases: array<Phase, 256> };
@group(0) @binding(7) var<uniform> blend: Blend;
@group(0) @binding(8) var<storage, read_write> sum: array<vec4f>;
@group(0) @binding(9) var raw_f: texture_2d<f32>;
@group(0) @binding(10) var raw_b: texture_2d<f32>;
@group(0) @binding(11) var image: texture_2d<f32>;
@group(0) @binding(12) var stacked: texture_2d_array<f32>;
override FILTER: bool = false;
@group(0) @binding(5) var smooth_source: sampler;
@group(0) @binding(13) var<storage, read_write> marks: array<u32>;
var<private> layer: i32;

fn mix4(part: vec2f) -> vec4f {
  let k = floor(part * 256.0 + 0.5);
  let a = 256.0 - k;
  return floor(vec4f(a.x, k.x, a.x, k.x) * vec4f(a.y, a.y, k.y, k.y) / 256.0 + vec4f(128.0, 127.0, 127.0, 128.0) / 256.0);
}

fn picture(source: texture_2d<f32>, at: vec2f, texel: vec2f) -> f32 {
  if (CUBIC_REF) { return 255.0 * cubic_sample(source, at + 0.5, source_kind()).x; }
  if (FILTER) { return 255.0 * textureSampleLevel(source, smooth_source, (at + 0.5) * texel, 0.0).x; }
  let base = floor(at);
  let w = mix4(at - base);
  let t = textureGather(0, source, smooth_source, (base + 1.0) * texel).wzxy;
  if (LINEAR_LUMA) { return dot(w, t) * (255.0 / 256.0); }
  return floor(dot(w, round(t * 255.0)) * (257.0 / 256.0) + 0.5) * (255.0 / 65535.0);
}

fn luma_pair(at: vec2i) -> vec2f {
  let inside = clamp(at, vec2i(0), vec2i(p.width * p.x_ratio, p.height * p.y_ratio) - 1);
  return 255.0 * vec2f(textureLoad(raw_f, inside, 0).x, textureLoad(raw_b, inside, 0).x);
}

var<private> pairs: array<vec2f, 28>;
var<private> alike: array<bool, 18>;

fn same(at: vec2i, corner: vec2i) -> bool {
  let q = clamp(at, vec2i(0), vec2i(p.width, p.height) - 1) - corner;
  return alike[q.y * 6 + q.x];
}

fn still(at: vec2i, corner: vec2i) -> bool {
  let left = same(at + vec2i(-1, 0), corner);
  let right = same(at + vec2i(1, 0), corner);
  let above = same(at + vec2i(0, -1), corner) && ((left && same(at + vec2i(-1, -1), corner)) || (right && same(at + vec2i(1, -1), corner)));
  let below = same(at + vec2i(0, 1), corner) && ((left && same(at + vec2i(-1, 1), corner)) || (right && same(at + vec2i(1, 1), corner)));
  return same(at, corner) && (above || below);
}

@compute @workgroup_size(8, 8)
fn mark(@builtin(global_invocation_id) id: vec3u) {
  let here = vec2i(i32(id.x) * 4, i32(id.y));
  if (here.x >= p.width || here.y >= p.height) { return; }
  let corner = here - 1;
  for (var i = 0; i < 28; i++) { pairs[i] = luma_pair(corner + vec2i(i % 7, i / 7)); }
  for (var i = 0; i < 18; i++) {
    let q = i / 6 * 7 + i % 6;
    let detail = pairs[q] - (pairs[q] + pairs[q + 1] + pairs[q + 7] + pairs[q + 8]) / 4.0;
    let strength = max(abs(detail.x), abs(detail.y));
    alike[i] = abs(pairs[q].x - pairs[q].y) <= blend.limits.x + 0.001
      || (strength > blend.limits.y + 0.001 && abs(detail.x - detail.y) <= blend.limits.z * strength + 0.001);
  }
  var found = 0u;
  for (var lane = 0; lane < 4; lane++) { found |= select(0u, 1u << u32(lane), still(here + vec2i(lane, 0), corner)); }
  marks[id.y * (u32(p.width) >> 2u) + id.x] = found;
}

struct Kept { pair: vec2f, still: bool, weight: f32 };

fn kept_at(x: i32, y: i32) -> Kept {
  var kept = Kept(vec2f(0.0), false, 1.0);
  if (MASK == 0) { return kept; }
  let here = vec2i(x + p.offset_x, y + p.offset_y);
  kept.pair = 255.0 * vec2f(textureLoad(raw_f, here, 0).x, textureLoad(raw_b, here, 0).x);
  var total = 0.0;
  for (var dy = 0; dy < p.y_ratio; dy++) {
    for (var dx = 0; dx < p.x_ratio; dx++) {
      let at = vec2i(x * p.x_ratio + dx, y * p.y_ratio + dy);
      if (MASK == 1) { total += f32((marks[(at.y * p.width * p.x_ratio + at.x) >> 2u] >> u32(at.x & 3)) & 1u); } else { total += textureLoad(image, at, 0).x; }
    }
  }
  let share = total / f32(p.x_ratio * p.y_ratio);
  if (MASK == 1) { kept.still = share > 0.4; } else { kept.weight = share; }
  return kept;
}

fn light(value: f32) -> f32 {
  if (blend.gamma != 1.0 && p.out_base == 0u) { return pow(value, blend.gamma); }
  return value;
}

var<private> cells: array<vec4f, 20>;

fn tap(part: vec2f, first: i32, shifted: bool) -> vec4f {
  let w = mix4(part);
  let sum = w.x * select(cells[first], cells[first + 1], shifted) + w.y * select(cells[first + 1], cells[first + 2], shifted)
    + w.z * select(cells[first + 5], cells[first + 6], shifted) + w.w * select(cells[first + 6], cells[first + 7], shifted);
  return floor(sum / 256.0 + 0.5) / 65535.0;
}

fn spline(position: vec2f, first: vec2f) -> vec4f {
  let grid = position - vec2f(0.5, 0.5);
  let shifted = grid.x >= first.x + 1.0;
  let index = first + vec2f(select(0.0, 1.0, shifted), 0.0);
  let f = grid - index;
  let r = 1.0 - f;
  let r2 = r * r;
  let f2 = f * f;
  let w0 = 1.0 / 6.0 * r2 * r;
  let w1 = 2.0 / 3.0 - 0.5 * f2 * (2.0 - f);
  let w2 = 2.0 / 3.0 - 0.5 * r2 * (2.0 - r);
  let w3 = 1.0 / 6.0 * f2 * f;
  let g0 = w0 + w1;
  let g1 = w2 + w3;
  let h0 = w1 / g0;
  let h1 = w3 / g1;
  let a = tap(h0, 0, shifted);
  let b = tap(vec2f(h1.x, h0.y), 2, shifted);
  let c = tap(vec2f(h0.x, h1.y), 10, shifted);
  let d = tap(h1, 12, shifted);
  return lerp4(lerp4(d, b, g0.y), lerp4(c, a, g0.y), g0.x);
}

fn fill(image: texture_2d<f32>, first: vec2f) {
  let corner = vec2i(first) - 1;
  let last = vec2i(textureDimensions(image)) - 1;
  for (var i = 0; i < 20; i++) { cells[i] = round(textureLoad(image, clamp(corner + vec2i(i % 5, i / 5), vec2i(0), last), 0)); }
}

fn fill_layer(first: vec2f) {
  let corner = vec2i(first) - 1;
  let last = vec2i(textureDimensions(stacked)) - 1;
  for (var i = 0; i < 20; i++) { cells[i] = round(textureLoad(stacked, clamp(corner + vec2i(i % 5, i / 5), vec2i(0), last), layer, 0) * 255.0) * 257.0; }
}

fn field_position(x: i32, y: i32) -> vec2f {
  return vec2f(f32(x * p.x_ratio - p.origin_x), f32(y * p.y_ratio - p.origin_y)) / vec2f(f32(p.block_w), f32(p.block_h));
}

fn fused_pixels(x: i32, y: i32, start: vec4f) -> vec4f {
  let split = CUBIC && p.block_w < 3 * p.x_ratio;
  var first = floor(field_position(x, y) - vec2f(0.5, 0.5));
  let rate = 1.0 / (vec2f(f32(p.x_ratio * p.pel), f32(p.y_ratio * p.pel)) * 256.0);
  let edge = vec2f(f32(p.width - 1), f32(p.height - 1));
  let shift = vec2f(f32(p.offset_x), f32(p.offset_y));
  let texel = 1.0 / vec2f(textureDimensions(source_f));
  var moves: array<vec4f, 4>;
  var others: array<vec4f, 4>;
  var still_f: vec4f;
  var still_b: vec4f;
  var kept: array<Kept, 4>;
  if (CUBIC) { fill(vectors, first); }
  for (var lane = 0; lane < 4; lane++) {
    let at = field_position(x + lane, y);
    let gid = vec2f(f32(x + lane), f32(y));
    var vector: vec4f;
    if (split) {
      first = floor(at - vec2f(0.5, 0.5));
      fill(vectors, first);
    }
    if (CUBIC) { vector = spline(at, first); } else { vector = field_sample(vectors, at, RAW16); }
    moves[lane] = (vector * 65535.0 - 1024.0) * rate.xyxy;
    if (ALGO == 13) {
      still_f[lane] = base_sample(source_f, gid);
      still_b[lane] = base_sample(source_b, gid);
    }
    kept[lane] = kept_at(x + lane, y);
  }
  if (ALGO == 23) {
    first = floor(field_position(x, y) - vec2f(0.5, 0.5));
    if (CUBIC) { fill(vectors_ext, first); }
    for (var lane = 0; lane < 4; lane++) {
      let at = field_position(x + lane, y);
      if (split) {
        first = floor(at - vec2f(0.5, 0.5));
        fill(vectors_ext, first);
      }
      if (CUBIC) { others[lane] = spline(at, first); } else { others[lane] = field_sample(vectors_ext, at, RAW16); }
    }
  }
  var total = start;
  for (var i = 0u; i < blend.count; i++) {
    let phase = blend.phases[i];
    let to_b = f32(256 - phase.time);
    let to_f = f32(phase.time);
    if (ALGO == 23) {
      layer = i32(i);
      first = floor(field_position(x, y) - vec2f(0.5, 0.5));
      if (CUBIC) { fill_layer(first); }
    }
    for (var lane = 0; lane < 4; lane++) {
      if (kept[lane].still) {
        total[lane] += light(round_half_up(lerp(kept[lane].pair.x, kept[lane].pair.y, to_f / 256.0)) / 255.0) * phase.weight;
        continue;
      }
      let gid = vec2f(f32(x + lane), f32(y));
      let b = picture(source_b, clamp(gid + moves[lane].zy * to_b, vec2f(0.0), edge) + shift, texel);
      let f = picture(source_f, clamp(gid + moves[lane].xw * to_f, vec2f(0.0), edge) + shift, texel);
      var result = b + f * 0.00001;
      if (ALGO == 2) { result = f + b * 0.00001; }
      if (ALGO == 11) { result = lerp(f, b, to_f / 256.0); }
      if (ALGO == 13) { result = median3(f, b, lerp(still_f[lane], still_b[lane], phase.sad_blend)); }
      if (ALGO == 23) {
        let at = field_position(x + lane, y);
        var mask: vec4f;
        if (split) {
          first = floor(at - vec2f(0.5, 0.5));
          fill_layer(first);
        }
        if (CUBIC) { mask = spline(at, first); } else { mask = layer_field_sample(stacked, at, UNORM8); }
        let bb = linear_source_sample(source_b, gid, others[lane].z, others[lane].y, 256 - phase.time);
        let ff = linear_source_sample(source_f, gid, others[lane].x, others[lane].w, phase.time);
        result = lerp(lerp(f, median3(b, bb, f), mask.y), lerp(b, median3(b, ff, f), mask.z), to_f / 256.0);
      }
      if (LINEAR_LUMA && p.linear_luma != 0) {
        result = result / 255.0;
        if (result < 0.018) { result *= 4.5; } else { result = 1.099 * pow(result, 0.45) - 0.099; }
        result *= 255.0;
      }
      if (MASK == 2) { result = lerp(kept[lane].pair.x, result, kept[lane].weight); }
      total[lane] += light(clamp(round_half_up(result), 0.0, 255.0) / 255.0) * phase.weight;
    }
  }
  return total;
}

@compute @workgroup_size(8, 8)
fn fused(@builtin(global_invocation_id) id: vec3u) {
  let x = i32(id.x) * 4;
  let y = i32(id.y);
  if (x >= p.width || y >= p.height) { return; }
  let word = (p.out_base >> 2u) + id.y * (u32(p.width) >> 2u) + id.x;
  var value = vec4f(0.0);
  if (blend.first == 0u) { value = sum[word]; }
  sum[word] = fused_pixels(x, y, value);
}

@compute @workgroup_size(8, 8)
fn hold(@builtin(global_invocation_id) id: vec3u) {
  let x = i32(id.x) * 4;
  let y = i32(id.y);
  if (x >= p.width || y >= p.height) { return; }
  let word = (p.out_base >> 2u) + id.y * (u32(p.width) >> 2u) + id.x;
  var value = vec4f(0.0);
  if (blend.first == 0u) { value = sum[word]; }
  for (var lane = 0; lane < 4; lane++) {
    value[lane] += light(textureLoad(source_f, vec2i(x + lane + p.offset_x, y + p.offset_y), 0).x) * blend.phases[0].weight;
  }
  sum[word] = value;
}

@compute @workgroup_size(8, 8)
fn patched(@builtin(global_invocation_id) id: vec3u) {
  let x = i32(id.x) * 4;
  let y = i32(id.y);
  if (x >= p.width || y >= p.height) { return; }
  let word = (p.out_base >> 2u) + id.y * (u32(p.width) >> 2u) + id.x;
  let made = unpack4x8unorm(output[word]) * 255.0;
  let phase = blend.phases[0];
  var value = vec4f(0.0);
  if (blend.first == 0u) { value = sum[word]; }
  for (var lane = 0; lane < 4; lane++) {
    let kept = kept_at(x + lane, y);
    var result = lerp(kept.pair.x, made[lane], kept.weight);
    if (kept.still) { result = lerp(kept.pair.x, kept.pair.y, f32(phase.time) / 256.0); }
    value[lane] += light(round_half_up(result) / 255.0) * phase.weight;
  }
  sum[word] = value;
}
