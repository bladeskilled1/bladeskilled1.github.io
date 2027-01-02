@group(0) @binding(0) var video: texture_external;

@vertex fn corner(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(vec2f(f32(i & 1u), f32(i >> 1u)) * vec2f(4.0, -4.0) + vec2f(-1.0, 1.0), 0.0, 1.0);
}

@fragment fn planes(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let size = vec2i(textureDimensions(video)) / 2 * 2;
  var q = vec2i(at.xy);
  let chroma = q.y >= size.y;
  let red = chroma && q.x >= size.x / 2;
  if (chroma) { q = (q - vec2i(select(0, size.x / 2, red), size.y)) * 2; }
  let c = textureLoad(video, q).rgb;
  let y = dot(c, vec3f(0.2126, 0.7152, 0.0722));
  if (!chroma) { return vec4f((16.0 + 219.0 * y) / 255.0); }
  return vec4f((128.0 + 224.0 * select((c.b - y) / 1.8556, (c.r - y) / 1.5748, red)) / 255.0);
}
