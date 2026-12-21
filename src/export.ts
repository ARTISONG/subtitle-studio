// Offline frame-by-frame export of a transparent WebM (VP9 + alpha) using WebCodecs via mediabunny.
import { Output, WebMOutputFormat, BufferTarget, CanvasSource, canEncodeVideo } from 'mediabunny';
import { Cue, W, H } from './state';
import { renderFrame } from './render';

export interface ExportOptions {
  width: number;
  fps: number;
  start: number;
  end: number;
  bitrate: number; // bits per second
  onProgress: (done: number, total: number, fps: number) => void;
  signal: { cancelled: boolean };
}

export async function checkSupport(width: number): Promise<{ codec: 'vp9' | 'vp8' | null }> {
  const height = Math.round((width * H) / W);
  for (const codec of ['vp9', 'vp8'] as const) {
    try {
      if (await canEncodeVideo(codec, { width, height, bitrate: 8e6, alpha: 'keep' } as any)) return { codec };
    } catch {
      /* try next */
    }
  }
  return { codec: null };
}

export async function exportWebM(cues: Cue[], o: ExportOptions): Promise<Blob> {
  const width = o.width;
  const height = Math.round((width * H) / W);
  const k = width / W;
  const { codec } = await checkSupport(width);
  if (!codec) throw new Error('เบราว์เซอร์นี้เข้ารหัส WebM แบบโปร่งใสไม่ได้ กรุณาใช้ Chrome หรือ Edge เวอร์ชันล่าสุด');

  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', { alpha: true })!;
  const output = new Output({ format: new WebMOutputFormat(), target: new BufferTarget() });
  const source = new CanvasSource(canvas, {
    codec,
    bitrate: o.bitrate,
    alpha: 'keep',
    keyFrameInterval: 2,
    latencyMode: 'quality',
  } as any);
  output.addVideoTrack(source, { frameRate: o.fps });
  await output.start();

  const total = Math.max(1, Math.round((o.end - o.start) * o.fps));
  const t0 = performance.now();
  for (let i = 0; i < total; i++) {
    if (o.signal.cancelled) {
      await output.cancel();
      throw new Error('cancelled');
    }
    const t = o.start + i / o.fps;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, width, height);
    renderFrame(ctx, k, t, cues);
    await source.add(i / o.fps, 1 / o.fps);
    if (i % 5 === 0 || i === total - 1) {
      const el = (performance.now() - t0) / 1000;
      o.onProgress(i + 1, total, (i + 1) / Math.max(0.001, el));
      await new Promise((r) => setTimeout(r, 0));
    }
  }
  await output.finalize();
  const buf = (output.target as BufferTarget).buffer!;
  return new Blob([buf], { type: 'video/webm' });
}
