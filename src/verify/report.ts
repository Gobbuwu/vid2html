import type { SceneIR } from '../ir/schema.js';
import type { Stage4Report } from './stage4.js';

/** `report.json` of a bundle: what the page costs to read, and how well it agrees with the video. */
export interface BundleReport {
  version: 1;
  video: { input: string; seconds: number; width: number; height: number };
  /** An estimate; see src/synthesis/tokens.ts. */
  tokens: number;
  tokensPerMinute: number;
  /** Against reading one picture per second with a vision API. */
  compression: { frames: number; tokensPerFrame: number; ratio: number };
  /** `error` if the page could not be compared with the video. */
  stage4: Stage4Report | { error: string };
  /** The whole run. The first two stages take no time if an earlier run did them. */
  seconds: number;
}

/**
 * Tokens for one picture in a vision API: one for each 28x28 pixels, at most 1,568. This is the standard resolution
 * tier of the Claude API (platform.claude.com/docs/en/build-with-claude/vision, read 2026-12-23). Its high tier
 * takes 2,691 for 1080p, which would make the ratio better.
 */
export const frameTokens = (width: number, height: number): number => Math.min(1568, Math.ceil(width / 28) * Math.ceil(height / 28));

const round = (value: unknown): unknown => (typeof value === 'number' ? Number(value.toFixed(4)) : value);

export function bundleReport({ ir, tokens, stage4, seconds }: { ir: SceneIR; tokens: number; stage4: BundleReport['stage4']; seconds: number }): BundleReport {
  const { duration, width, height } = ir.video;
  const frames = Math.max(1, Math.ceil(duration));
  const tokensPerFrame = frameTokens(width, height);
  const report: BundleReport = {
    version: 1,
    video: { input: ir.source.input, seconds: duration, width, height },
    tokens,
    tokensPerMinute: tokens / Math.max(1, duration / 60),
    compression: { frames, tokensPerFrame, ratio: (frames * tokensPerFrame) / tokens },
    stage4, seconds
  };
  return JSON.parse(JSON.stringify(report, (_, v) => round(v))) as BundleReport;
}
