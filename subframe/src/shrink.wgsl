override SHARE: f32 = 1.0;
@group(0) @binding(0) var larger: texture_2d<f32>;
@group(0) @binding(1) var linear: sampler;
struct Corner { @builtin(position) at: vec4f, @location(0) uv: vec2f }

@vertex fn corner(@builtin(vertex_index) i: u32) -> Corner {
  let uv = vec2f(f32(i & 1u), f32(i >> 1u)) * 2.0;
  return Corner(vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, 0.0, 1.0), uv);
}

@fragment fn shrink(in: Corner) -> @location(0) vec4f { return textureSampleLevel(larger, linear, in.uv * vec2f(1.0, SHARE), 0.0); }
