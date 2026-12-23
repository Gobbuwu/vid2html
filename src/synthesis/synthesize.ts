import type { SceneIR } from '../ir/schema.js';
import { defaultTemplate, fillTemplate, FragmentError } from './fragment.js';
import { pageHtml, sectionHtml, videoTitle } from './page.js';
import type { PagePart } from './repair.js';
import { projectScenes, type ShotContent } from './project.js';
import { buildPrompt, buildRetry, type PromptPictures } from './prompts.js';
import { estimateTokens } from './tokens.js';
import { HtmlValidationError } from './validator.js';
import type { Vlm } from './vlm.js';

export interface ShotReport {
  shot: number;
  /** Who chose the elements: the model, or the template of the compiler. */
  by: 'model' | 'template';
  /** Why answers of the model were refused. */
  refused: string[];
}

export interface SynthesizeOptions {
  /** Without a model, every shot gets the default template. */
  vlm?: Vlm;
  /** Ask the model about these shots only, for a test. The others get the default template. */
  only?: ReadonlySet<number>;
  /** What the model sees of a shot. */
  picture?: (shot: ShotContent) => Promise<PromptPictures>;
  /** CSS for the <section> of a 2D shot, such as its background; see screenStyle(). */
  style?: (shot: ShotContent) => string;
  signal?: AbortSignal;
  onShot?: (report: ShotReport, count: number) => void;
  /** Every answer as it came, for finding mistakes. */
  onAnswer?: (shot: number, attempt: number, answer: string) => void;
}

export interface Page {
  html: string;
  /** An estimate; see tokens.ts. */
  tokens: number;
  tokensPerMinute: number;
}

export interface Synthesis extends Page {
  shots: ShotReport[];
  /** What the page consists of, one part for each shot, for Stage 4. */
  parts: PagePart[];
}

export function assemblePage(ir: SceneIR, parts: PagePart[]): Page {
  const html = pageHtml(ir, parts.map((p) => sectionHtml(p.shot, p.content, p.style)));
  const tokens = estimateTokens(html);
  return { html, tokens, tokensPerMinute: Math.round(tokens / Math.max(1, ir.video.duration / 60)) };
}

const ATTEMPTS = 2;

/** Stage 3: `index.html` from the description of the scenes. */
export async function synthesize(ir: SceneIR, { vlm, only, picture, style, signal, onShot, onAnswer }: SynthesizeOptions = {}): Promise<Synthesis> {
  if (ir.partial) throw new Error('scene-ir.json is from a test that read only some keyframes; it cannot become a bundle');
  const shots = projectScenes(ir);
  const options = { referenced: new Set(shots.flatMap((s) => s.again)) };
  const reports: ShotReport[] = [];
  const parts: PagePart[] = [];
  for (const shot of shots) {
    signal?.throwIfAborted();
    const report: ShotReport = { shot: shot.index, by: 'template', refused: [] };
    let content: string | null = null;
    // With one text or none on the screen there is nothing to arrange.
    if (vlm && (only?.has(shot.index) ?? true) && (shot.class === 'live_action' ? shot.images.length > 0 : (shot.screen?.items.length ?? 0) > 1)) {
      const prompt = buildPrompt(shot, videoTitle(ir.source), await picture?.(shot));
      let messages = prompt;
      for (let attempt = 1; attempt <= ATTEMPTS && content === null; attempt++) {
        const answer = await vlm.chat(messages, signal ? { signal } : {});
        onAnswer?.(shot.index, attempt, answer.text);
        try {
          if (!answer.complete) throw new FragmentError('it is too long and was cut off');
          if (answer.text === '') throw new FragmentError('it is empty');
          content = fillTemplate(answer.text, shot, { ...options, ...(shot.screen ? { items: shot.screen.items } : {}) });
          report.by = 'model';
        } catch (error) {
          if (!(error instanceof FragmentError) && !(error instanceof HtmlValidationError)) throw error;
          report.refused.push(error.message);
          messages = buildRetry(prompt, answer.text, error.message);
        }
      }
    }
    parts.push({ shot, content: content ?? fillTemplate(defaultTemplate(shot), shot, options), style: shot.class === 'live_action' ? '' : style?.(shot) ?? '' });
    reports.push(report);
    onShot?.(report, shots.length);
  }
  return { ...assemblePage(ir, parts), shots: reports, parts };
}
