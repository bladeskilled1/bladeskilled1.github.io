import { VideoSample } from "mediabunny";
import { toI420 } from "./i420.ts";

self.onmessage = async ({ data: { id, frame, width, height } }) => {
  const sample = new VideoSample(frame as VideoFrame);
  try {
    const { data, colour } = await toI420(sample, width, height);
    self.postMessage({ id, data, colour }, { transfer: [data.buffer] });
  } catch (error) {
    self.postMessage({ id, error: String(error) });
  } finally {
    sample.close();
  }
};
