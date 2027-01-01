struct Phase { time: i32, sad_blend: f32, weight: f32, unused: f32 };
override MASK: i32 = 0;
struct Blend { count: u32, first: u32, gamma: f32, unused: f32, limits: vec4f, phases: array<Phase, 256> };
@group(0) @binding(7) var<uniform> blend: Blend;
@group(0) @binding(8) var<storage, read_write> sum: array<vec4f>;
@group(0) @binding(9) var raw_f: texture_2d<f32>;
@group(0) @binding(10) var raw_b: texture_2d<f32>;
@group(0) @binding(11) var image: texture_2d<f32>;
@group(0) @binding(12) var stacked: texture_2d_array<f32>;
var<private> layer: i32;

fn luma_pair(at: vec2i) -> vec2f {
  let inside = clamp(at, vec2i(0), vec2i(p.width * p.x_ratio, p.height * p.y_ratio) - 1);
  return 255.0 * vec2f(textureLoad(raw_f, inside, 0).x, textureLoad(raw_b, inside, 0).x);
}

fn same(position: vec2i) -> bool {
  let at = clamp(position, vec2i(0), vec2i(p.width * p.x_ratio, p.height * p.y_ratio) - 1);
  let here = luma_pair(at);
  if (abs(here.x - here.y) <= blend.limits.x + 0.001) { return true; }
  let detail = here - (here + luma_pair(at + vec2i(1, 0)) + luma_pair(at + vec2i(0, 1)) + luma_pair(at + vec2i(1, 1))) / 4.0;
  let strength = max(abs(detail.x), abs(detail.y));
  return strength > blend.limits.y + 0.001 && abs(detail.x - detail.y) <= blend.limits.z * strength + 0.001;
}

fn still(at: vec2i) -> bool {
  if (!same(at)) { return false; }
  let left = same(at + vec2i(-1, 0));
  let right = same(at + vec2i(1, 0));
  if (!left && !right) { return false; }
  for (var dy = -1; dy <= 1; dy += 2) {
    if (!same(at + vec2i(0, dy))) { continue; }
    if (left && same(at + vec2i(-1, dy))) { return true; }
    if (right && same(at + vec2i(1, dy))) { return true; }
  }
  return false;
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
      if (MASK == 1) { total += select(0.0, 1.0, still(at)); } else { total += textureLoad(image, at, 0).x; }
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

fn fused_pixel(x: i32, y: i32, start: f32) -> f32 {
  let gid = vec2f(f32(x), f32(y));
  let field_position = vec2f(f32(x * p.x_ratio - p.origin_x), f32(y * p.y_ratio - p.origin_y))
    / vec2f(f32(p.block_w), f32(p.block_h));
  let vector = field_sample(vectors, field_position, RAW16);
  var still_f = 0.0;
  var still_b = 0.0;
  if (ALGO == 13) {
    still_f = base_sample(source_f, gid);
    still_b = base_sample(source_b, gid);
  }
  var ext = vec4f(0.0);
  if (ALGO == 23) { ext = field_sample(vectors_ext, field_position, RAW16); }
  let kept = kept_at(x, y);
  var total = start;
  for (var i = 0u; i < blend.count; i++) {
    let phase = blend.phases[i];
    if (kept.still) {
      total += light(round_half_up(lerp(kept.pair.x, kept.pair.y, f32(phase.time) / 256.0)) / 255.0) * phase.weight;
      continue;
    }
    let b = source_sample(source_b, gid, vector.z, vector.y, 256 - phase.time);
    let f = source_sample(source_f, gid, vector.x, vector.w, phase.time);
    var result = b + f * 0.00001;
    if (ALGO == 2) { result = f + b * 0.00001; }
    if (ALGO == 11) { result = lerp(f, b, f32(phase.time) / 256.0); }
    if (ALGO == 13) { result = median3(f, b, lerp(still_f, still_b, phase.sad_blend)); }
    if (ALGO == 23) {
      layer = i32(i);
      let mask = layer_field_sample(stacked, field_position, UNORM8);
      let bb = linear_source_sample(source_b, gid, ext.z, ext.y, 256 - phase.time);
      let ff = linear_source_sample(source_f, gid, ext.x, ext.w, phase.time);
      result = lerp(lerp(f, median3(b, bb, f), mask.y), lerp(b, median3(b, ff, f), mask.z), f32(phase.time) / 256.0);
    }
    if (LINEAR_LUMA && p.linear_luma != 0) {
      result = result / 255.0;
      if (result < 0.018) { result *= 4.5; } else { result = 1.099 * pow(result, 0.45) - 0.099; }
      result *= 255.0;
    }
    if (MASK == 2) { result = lerp(kept.pair.x, result, kept.weight); }
    total += light(clamp(round_half_up(result), 0.0, 255.0) / 255.0) * phase.weight;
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
  for (var lane = 0; lane < 4; lane++) { value[lane] = fused_pixel(x + lane, y, value[lane]); }
  sum[word] = value;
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
