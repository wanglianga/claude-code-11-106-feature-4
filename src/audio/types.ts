/**
 * 核心领域模型。
 *
 * 所有内部位置一律使用“整数样本”，区间一律左闭右开 [start, end)。
 * 秒数只出现在界面展示层（见 formatSeconds），引擎不接受浮点秒作为位置。
 */

export const SAMPLE_RATE = 48000;

/** 素材种类：三类代码生成素材 + 用户导入的 WAV */
export type MaterialKind = 'voice' | 'marker' | 'music' | 'imported';

export interface MaterialMeta {
  id: string;
  name: string;
  kind: MaterialKind;
  /** PCM 样本总数；素材本身永不被剪辑修改 */
  sampleCount: number;
  createdAt: number;
}

/** 素材 = 元数据 + 不可变单声道浮点 PCM（-1..1，48kHz） */
export interface Material extends MaterialMeta {
  pcm: Float32Array;
}

/**
 * 片段：对素材的“引用”，不复制任何 PCM。
 * - materialId 指向素材
 * - [sourceStart, sourceEnd) 为源样本区间（左闭右开，整数）
 * - start 为该片段第一个输出样本在节目中的位置（整数）
 * - gain 为线性增益，混音时逐样本相乘
 * 同一素材可被任意多个片段引用。
 */
export interface Clip {
  id: string;
  trackId: string;
  materialId: string;
  sourceStart: number;
  sourceEnd: number;
  start: number;
  gain: number;
  /**
   * 稳定“出现身份”：拆分/裁切/删除切口产生的新片段都继承同一 lineage，
   * 字幕据此判断自己挂在时间线上的哪一次出现；不同次插入同一素材则 lineage 不同。
   * 旧数据缺省时回退为片段自身 id（见 clipLineage）。
   */
  lineage?: string;
}

/** 片段所属的稳定出现身份（兼容旧数据：没有 lineage 时以 id 代替） */
export function clipLineage(clip: Clip): string {
  return clip.lineage ?? clip.id;
}

export interface Track {
  id: string;
  name: string;
  /** 锁轨：任何会改动该轨片段的操作都必须整次拒绝 */
  locked: boolean;
  /** 界面用颜色 */
  color: string;
}

/** 时间线文档：可序列化、可整体持久化的编辑状态 */
export interface TimelineDoc {
  tracks: Track[];
  clips: Clip[];
  materials: MaterialMeta[];
  programName: string;
  /** 字幕稿与出现配置；与时间线同文档持久化，撤销/冲突随工程走 */
  subtitles?: import('../subtitles/types').SubtitleDoc;
}

/** 整数样本转秒，仅用于界面阅读 */
export function samplesToSeconds(samples: number): number {
  return samples / SAMPLE_RATE;
}

/** 界面输入的秒转整数样本（四舍五入到最近样本） */
export function secondsToSamples(seconds: number): number {
  return Math.round(seconds * SAMPLE_RATE);
}

export function formatSeconds(samples: number): string {
  return (samples / SAMPLE_RATE).toFixed(3) + ' s';
}

export function clipLength(clip: Clip): number {
  return clip.sourceEnd - clip.sourceStart;
}

/** 片段在节目中占用的输出区间（左闭右开） */
export function clipProgramRange(clip: Clip): [number, number] {
  return [clip.start, clip.start + clipLength(clip)];
}

let idCounter = 0;
/** 生成稳定标识；同一浏览器会话内唯一，持久化后也稳定不变 */
export function makeId(prefix: string): string {
  idCounter += 1;
  return `${prefix}_${Date.now().toString(36)}_${idCounter.toString(36)}`;
}

export function isIntSample(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}
