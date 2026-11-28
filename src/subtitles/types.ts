/**
 * 字幕领域模型（纯数据，不 import 音频模块，避免运行时环）。
 *
 * - 逐词稿：每个词同时记录「源素材 + 源区间 + 人工确认状态」，不做语音识别；
 * - 出现配置：同一素材可被时间线引用多次，每次出现（以片段 lineage 标识）单独决定
 *   是否出字幕、采用哪种分组策略、以及人工分块边界。
 *
 * 字幕的播放位置永远由时间线派生（见 engine.ts），因此裁切、移动、删除、撤销后
 * 自动重新换算；词的节目位置不写死在词上。
 */

/** 人工确认状态。pending 的词不进入自动分组，必须先人工确认。 */
export type WordReview = 'confirmed' | 'pending';

export interface TranscriptWord {
  id: string;
  /** 关联的源素材（录音） */
  materialId: string;
  /** 人工校对后的文字；允许含换行，换行不计入长度 */
  text: string;
  /** 源素材区间 [sourceStart, sourceEnd)，整数样本，左闭右开 */
  sourceStart: number;
  sourceEnd: number;
  /** 人工确认状态 */
  review: WordReview;
  /** 人工备注（例如「剪切截断，待确认」） */
  note?: string;
  /** 被编辑删除；保留在稿中以便撤销删词 */
  removed?: boolean;
}

export type GroupMode = 'sequential' | 'balanced';

/** 某个素材在时间线上的一次「出现」 */
export interface SubtitleAppearance {
  /** 片段 lineage；同一素材的不同插入有不同 lineage */
  lineage: string;
  materialId: string;
  /** 是否给这次出现挂字幕（同一录音再用一次时，可只给其中一次加） */
  enabled: boolean;
  /** 自动分组策略（仅在 breaks 为 null 时生效） */
  mode: GroupMode;
  /**
   * 人工分块边界：完整的分块起点词 id 集合（null = 完全自动）。
   * 非 null 时后台切换/重分组都不得覆盖这些边界；编辑可通过拖边界、
   * 合并/拆分来增删其中的词。
   */
  breaks: string[] | null;
}

export interface SubtitleDoc {
  words: TranscriptWord[];
  appearances: SubtitleAppearance[];
  /**
   * 被时间线剪切“切穿”的词，按出现（lineage）转待确认：
   * 只影响被剪的那次出现，不影响同一录音的其他出现。
   * 每次时间线编辑后由 store 依据真实几何自动重算；剪回去后自动清除。
   */
  cutPending?: Record<string, string[]>;
  /**
   * 编辑对“剪切残段”的显式接受（lineage → wordId[]）：
   * 剪切把词转为待确认后，编辑可核对残段并接受，此后该词以可见残段的真实边界参与分组；
   * 时间线再次改动时会重算待确认，但已接受的条目保留，直到残段被重新完整露出。
   */
  acceptedCuts?: Record<string, string[]>;
}

export function emptySubtitles(): SubtitleDoc {
  return { words: [], appearances: [] };
}

/**
 * 每块最多 12 个 Unicode 文字码点；换行（\n、\r）不计入长度。
 * 用 Array.from 按码点计数，避免把 emoji / 增补平面字符算成两个。
 */
export const MAX_CODEPOINTS = 12;

export function countCodepoints(text: string): number {
  let count = 0;
  for (const ch of text) {
    if (ch === '\n' || ch === '\r') continue;
    count += 1;
  }
  return count;
}

/** 单块时长范围（样本）：1s 至 3s（含端点） */
export function minCueSamples(sampleRate: number): number {
  return sampleRate;
}

export function maxCueSamples(sampleRate: number): number {
  return 3 * sampleRate;
}

/** 浅拷贝逐词稿，数组字段全部新建，便于不可变更新 */
export function cloneSubtitles(s: SubtitleDoc): SubtitleDoc {
  return {
    words: s.words.map((w) => ({ ...w })),
    appearances: s.appearances.map((a) => ({
      ...a,
      breaks: a.breaks ? [...a.breaks] : null,
    })),
  };
}
