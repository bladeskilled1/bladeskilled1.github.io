import { VideoSample } from "mediabunny";
import { halve } from "./half.ts";
import { toI420 } from "./i420.ts";

self.onmessage = async ({ data: { id, frame, width, height, scale, gpu, into } }) => {
  const sample = new VideoSample(frame as VideoFrame);
  try {
    const { data, colour } = await toI420(sample, width, height, gpu, into);
    self.postMessage({ id, data, colour, small: scale > 1 ? halve(data, width, height, scale) : null }, { transfer: [data.buffer] });
  } catch (error) {
    self.postMessage({ id, error: String(error) });
  } finally {
    sample.close();
  }
};
