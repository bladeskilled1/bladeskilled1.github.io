struct Params { size: vec2f, grid: vec2u, coarse: vec2u, step: vec2f, coarse_step: vec2f, origin: f32, centre: f32, n: u32, skip: u32, input: u32, output: u32, refine: u32, reach: i32, side: u32, count: u32, lambda: f32, scale: f32, area: f32 }
@group(0) @binding(0) var<uniform> p: Params;
@group(0) @binding(1) var<storage, read_write> field: array<vec4f>;
@group(0) @binding(2) var src: texture_2d<f32>;
@group(0) @binding(3) var dst: texture_2d<f32>;
@group(0) @binding(4) var near: sampler;
@group(0) @binding(5) var<storage, read_write> packed: array<vec2u>;
var<private> best: vec4f;
var<private> start: vec2f;
var<private> aim: vec2f;
var<private> back: bool;
var<private> base: u32;
var<private> tried: array<vec2f, 4>;
var<private> turn: u32;

fn sad(mv: vec2f) -> f32 {
  var sum = vec4f();
  let inverse = 1.0 / p.size;
  let a = start + 1.0 + select(vec2f(), mv, back);
  let b = start + 1.0 + select(mv, vec2f(), back);
  for (var y = 0u; y < p.n; y += p.skip) {
    for (var x = (y / p.skip) % p.skip; x < p.n; x += p.skip) {
      let at = vec2f(f32(x), f32(y)) * 2.0;
      sum += abs(textureGather(0, src, near, (a + at) * inverse) - textureGather(0, dst, near, (b + at) * inverse));
    }
  }
  return dot(sum, vec4f(1.0)) * f32(p.skip * p.skip) / f32(p.n * p.n * 4u);
}

fn attempt(v: vec2f) {
  let mv = round(v);
  if (all(mv == tried[0]) || all(mv == tried[1]) || all(mv == tried[2]) || all(mv == tried[3])) { return; }
  tried[turn % 4u] = mv;
  turn++;
  let centre = start + f32(p.n) + mv;
  if (any(centre < vec2f()) || any(centre > p.size)) { return; }
  let bend = p.lambda * min(dot(abs(mv - aim), vec2f(1.0)), 24.0);
  if (bend >= best.z) { return; }
  let found = sad(mv);
  if (found + bend < best.z) { best = vec4f(mv, found + bend, found); }
}

fn old(at: vec2i) -> vec2f {
  let q = vec2u(clamp(at, vec2i(), vec2i(p.coarse) - 1));
  return field[base + p.input + q.y * p.coarse.x + q.x].xy;
}

fn middle(a: vec2f, b: vec2f, c: vec2f, d: vec2f) -> vec2f {
  return (a + b + c + d - min(min(a, b), min(c, d)) - max(max(a, b), max(c, d))) * 0.5;
}

@compute @workgroup_size(8, 8) fn search(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= p.grid)) { return; }
  back = id.z == 1u;
  base = id.z * p.side;
  for (var k = 0; k < 4; k++) { tried[k] = vec2f(1e6); }
  start = vec2f(id.xy) * p.step + p.origin;
  best = vec4f(0.0, 0.0, 1e9, 1e9);
  if (p.refine == 0u) {
    let at = vec2i(floor(((start + f32(p.n)) * 0.5 - p.centre) / p.coarse_step));
    let a = old(at) * 2.0;
    let b = old(at + vec2i(1, 0)) * 2.0;
    let c = old(at + vec2i(0, 1)) * 2.0;
    let d = old(at + 1) * 2.0;
    aim = middle(a, b, c, d);
    attempt(a); attempt(b); attempt(c); attempt(d); attempt(aim); attempt(vec2f());
    for (var r = p.reach; r > 0; r--) {
      let found = best.xy;
      for (var k = 0; k < 9; k++) {
        if (k != 4 && (r == 1 || (k & 1) == 1)) { attempt(found + vec2f(f32(k % 3 - 1), f32(k / 3 - 1)) * f32(r)); }
      }
    }
  } else {
    let here = vec2i(id.xy);
    let l = old(here - vec2i(1, 0));
    let r = old(here + vec2i(1, 0));
    let u = old(here - vec2i(0, 1));
    let d = old(here + vec2i(0, 1));
    aim = middle(l, r, u, d);
    attempt(old(here)); attempt(l); attempt(r); attempt(u); attempt(d); attempt(aim);
    attempt(old(here - 1)); attempt(old(here + vec2i(1, -1))); attempt(old(here + vec2i(-1, 1))); attempt(old(here + 1));
    let found = best.xy;
    attempt(found + vec2f(1.0, 0.0)); attempt(found - vec2f(1.0, 0.0)); attempt(found + vec2f(0.0, 1.0)); attempt(found - vec2f(0.0, 1.0));
  }
  field[base + p.output + id.y * p.grid.x + id.x] = best;
}

@compute @workgroup_size(8, 8) fn pack(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= p.grid)) { return; }
  let i = id.y * p.grid.x + id.x;
  let v = field[id.z * p.side + p.output + i];
  let mv = vec2i(clamp(v.xy * p.scale, vec2f(-32767.0), vec2f(32767.0)));
  start = vec2f(id.xy) * p.step + 1.0;
  var sum = vec4f();
  for (var y = 0u; y < p.n; y += 2u) {
    for (var x = 0u; x < p.n; x += 2u) {
      let at = (start + vec2f(f32(x), f32(y)) * 2.0) / p.size;
      if (id.z == 0u) { sum += textureGather(0, src, near, at); } else { sum += textureGather(0, dst, near, at); }
    }
  }
  let luma = u32(dot(sum, vec4f(1.0)) * 255.0 / f32(p.n * p.n));
  packed[(1u - id.z) * p.count + i] = vec2u(bitcast<u32>(mv.x * 65536 + mv.y), (min(luma, 255u) << 24u) | min(u32(v.w * p.area), 0xffffffu));
}
