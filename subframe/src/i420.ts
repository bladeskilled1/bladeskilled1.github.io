import type { VideoSample } from "mediabunny";

export type Colour = VideoColorSpaceInit;
export const BT709: Colour = { matrix: "bt709", primaries: "bt709", transfer: "bt709", fullRange: false };

let canvas: OffscreenCanvas | null = null;

/** Tightly packed I420 at the requested size, and the colours it is in. */
export async function toI420(sample: VideoSample, width: number, height: number): Promise<{ data: Uint8Array<ArrayBuffer>; colour: Colour }> {
  const luma = width * height, chroma = luma / 4;
  const { visibleRect: rect, format } = sample;
  const direct = (format === "I420" || format === "NV12") && sample.rotation === 0 && !sample.flip
    && rect.left % 2 === 0 && rect.top % 2 === 0
    // odd sizes lose their last row or column
    && rect.width - (rect.width % 2) === width && rect.height - (rect.height % 2) === height
    && sample.squarePixelWidth === rect.width;
  const data = new Uint8Array(luma + chroma * 2);
  if (direct) {
    const crop = { x: rect.left, y: rect.top, width, height };
    const colour = sample.colorSpace.toJSON();
    if (format === "I420") {
      await sample.copyTo(data, { rect: crop, layout: [
        { offset: 0, stride: width }, { offset: luma, stride: width / 2 }, { offset: luma + chroma, stride: width / 2 }] });
      return { data, colour };
    }
    const packed = new Uint8Array(luma + chroma * 2);
    await sample.copyTo(packed, { rect: crop, layout: [{ offset: 0, stride: width }, { offset: luma, stride: width }] });
    data.set(packed.subarray(0, luma));
    if (luma % 8 === 0) {
      const pairs = new Uint32Array(packed.buffer, luma, chroma / 2);
      const u = new Uint16Array(data.buffer, luma, chroma / 2), v = new Uint16Array(data.buffer, luma + chroma, chroma / 2);
      for (let i = 0; i < pairs.length; i++) {
        const pair = pairs[i];
        u[i] = (pair & 0xff) | ((pair >>> 8) & 0xff00);
        v[i] = ((pair >>> 8) & 0xff) | ((pair >>> 16) & 0xff00);
      }
      return { data, colour };
    }
    for (let i = 0, from = luma; i < chroma; i++, from += 2) {
      data[luma + i] = packed[from];
      data[luma + chroma + i] = packed[from + 1];
    }
    return { data, colour };
  }

  // scaled, rotated, 10-bit and RGB frames go through a canvas
  if (canvas?.width !== width || canvas.height !== height) canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext("2d", { willReadFrequently: true, alpha: false })!;
  context.imageSmoothingQuality = "high";
  sample.draw(context, 0, 0, width, height);
  const rgba = context.getImageData(0, 0, width, height).data;
  for (let i = 0, p = 0; i < luma; i++, p += 4) {
    data[i] = 16.5 + 0.18259 * rgba[p] + 0.61423 * rgba[p + 1] + 0.06201 * rgba[p + 2];
  }
  const row = width * 4;
  for (let y = 0, i = luma; y < height; y += 2) {
    for (let x = 0, p = y * row; x < width; x += 2, p += 8, i++) {
      const r = (rgba[p] + rgba[p + 4] + rgba[p + row] + rgba[p + row + 4]) / 4;
      const g = (rgba[p + 1] + rgba[p + 5] + rgba[p + row + 1] + rgba[p + row + 5]) / 4;
      const b = (rgba[p + 2] + rgba[p + 6] + rgba[p + row + 2] + rgba[p + row + 6]) / 4;
      data[i] = 128.5 - 0.10064 * r - 0.33857 * g + 0.43922 * b;
      data[i + chroma] = 128.5 + 0.43922 * r - 0.39894 * g - 0.04027 * b;
    }
  }
  return { data, colour: BT709 };
}
