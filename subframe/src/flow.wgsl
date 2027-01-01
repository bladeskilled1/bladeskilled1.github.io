@group(1) @binding(0) var luma_out: texture_storage_2d<rgba8unorm, write>;
@group(1) @binding(1) var chroma_out: texture_storage_2d<rgba8unorm, write>;
@group(1) @binding(2) var luma_in: texture_2d<f32>;
@group(1) @binding(3) var chroma_in: texture_2d<f32>;
@group(1) @binding(4) var smooth_edge: sampler;

@compute @workgroup_size(8, 8)
fn unpack(@builtin(global_invocation_id) id: vec3u) {
  let row = u32(p.width) / 4;
  let rows = u32(p.height);
  if (id.x >= row || id.y >= rows) { return; }
  let word = unpack4x8unorm(output[id.y * row + id.x]);
  for (var i = 0u; i < 4; i++) { textureStore(luma_out, vec2u(id.x * 4 + i, id.y), vec4f(word[i])); }
  if (id.x >= row / 2 || id.y >= rows / 2) { return; }
  let at = row * rows + id.y * row / 2 + id.x;
  let u = unpack4x8unorm(output[at]);
  let v = unpack4x8unorm(output[at + row * rows / 4]);
  for (var i = 0u; i < 4; i++) { textureStore(chroma_out, vec2u(id.x * 4 + i, id.y), vec4f(u[i], v[i], 0.0, 0.0)); }
}

fn finished(at: vec2f) -> f32 {
  let uv = (at + 0.5) / vec2f(f32(p.width), f32(p.height));
  if (p.out_base == 0u) { return textureSampleLevel(luma_in, smooth_edge, uv, 0.0).x; }
  let pair = textureSampleLevel(chroma_in, smooth_edge, uv, 0.0);
  return select(pair.x, pair.y, p.offset_x > 0);
}

fn travel(x: f32, y: f32) -> vec2f {
  return vec2f(x * 65535.0 - 1024.0, y * 65535.0 - 1024.0) / vec2f(f32(p.x_ratio * p.pel), f32(p.y_ratio * p.pel)) * blend.phases[0].weight;
}

fn flow_pixel(x: i32, y: i32) -> f32 {
  let at = vec2f(f32(x), f32(y));
  let here = finished(at);
  let kept = kept_at(x, y);
  if (kept.still) { return here; }
  let field_position = vec2f(f32(x * p.x_ratio - p.origin_x), f32(y * p.y_ratio - p.origin_y)) / vec2f(f32(p.block_w), f32(p.block_h));
  let vector = field_sample(vectors, field_position, RAW16);
  let back = travel(vector.x, vector.w);
  let ahead = travel(vector.z, vector.y);
  let count = i32(clamp(ceil(max(length(back), length(ahead))), 1.0, 64.0));
  var total = here;
  for (var i = 1; i <= count; i++) {
    let t = f32(i) / f32(count);
    total += finished(at + back * t) + finished(at + ahead * t);
  }
  return mix(here, total / f32(count * 2 + 1), kept.weight);
}

@compute @workgroup_size(8, 8)
fn flow(@builtin(global_invocation_id) id: vec3u) {
  let x = i32(id.x) * 4;
  let y = i32(id.y);
  if (x >= p.width || y >= p.height) { return; }
  var value = vec4f(0.0);
  for (var lane = 0; lane < 4; lane++) { value[lane] = flow_pixel(x + lane, y); }
  output[(p.out_base >> 2u) + id.y * (u32(p.width) >> 2u) + id.x] = pack4x8unorm(value);
}
