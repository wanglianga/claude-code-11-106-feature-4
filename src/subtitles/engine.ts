/**
 * 字幕引擎：逐词稿 + 时间线引用 → 可播放字幕块 → WebVTT。
 *
 * 设计要点：
 * - **播放位置只从时间线派生**。每个「出现」以片段 lineage 标识；引擎查找该 lineage
 *   的全部片段（拆分/裁切会产生多个），把词的真实源区间映射到节目样本。移动、裁切、
 *   留白删除、联动收拢、撤销都不必改词，位置自动重算。
 * - **词同时挂源素材与某次出现**。同素材多次引用 → 多个 appearance，可只启用其中一个。
 * - **不猜字**。裁切截断词 → 引擎标出 truncated 并排除，界面显式列出；整段承载区被删
 *   → 词留在稿中、该出现退出播放；撤销时间线删除后自动回归。
 * - **分组只用已确认词**，只做「相邻合并」，绝不换序、删字、改字。
 * - **约束**：每块 ≤12 个文字码点（换行不计）、时长 ∈[1s,3s]、字幕轨无重叠、
 *   块起止必须落在组内词的真实边界（组首词起点、组尾词终点），不另添停留。
 * - **人工边界优先**。breaks 是完整的分块起点词 id 集合（null = 完全自动）。
 *   切换 sequential/balanced 只重排 breaks 之间的词，不覆盖人工边界。
 * - **导出量化**只发生在 buildVtt：毫秒四舍五入、中点进 1；同一节目样本只量化一次
 *   （共享边界只量化一次）；零长度或量化后重叠 → 阻止导出并列出原因。
 */

import { SAMPLE_RATE, TimelineDoc, clipLineage } from '../audio/types';
import {
  GroupMode,
  MAX_CODEPOINTS,
  SubtitleAppearance,
  SubtitleDoc,
  TranscriptWord,
  countCodepoints,
  maxCueSamples,
  minCueSamples,
} from './types';

/** 词在某次出现中的一个片段（被拆到多个片段时会产生多条） */
export interface Occurrence {
  word: TranscriptWord;
  pieceId: string;
  clipId: string;
  lineage: string;
  materialId: string;
  /** 与承载片段相交后的实际源区间 */
  sourceStart: number;
  sourceEnd: number;
  truncatedHead: boolean;
  truncatedTail: boolean;
  /** 节目位置；承载片段已被删除时为 null */
  programStart: number | null;
  programEnd: number | null;
  /** 完整露出：未截断且承载区存在 */
  full: boolean;
  /** 该次出现中因剪切转为待确认（影响分组，不影响其他出现） */
  cutPending: boolean;
}

export interface WordBound {
  wordId: string;
  start: number;
  end: number;
  text: string;
}

export interface SubtitleBlock {
  id: string;
  lineage: string;
  materialId: string;
  mode: GroupMode | 'manual';
  wordIds: string[];
  text: string;
  /** 节目区间 [start, end)，整数样本；起止为组内词的真实边界 */
  start: number;
  end: number;
  codepoints: number;
  /** 块级不合规原因（超码点、过短/过长、人工合并导致） */
  conflicts: string[];
  wordBounds: WordBound[];
}

export interface AppearancePlan {
  lineage: string;
  materialId: string;
  enabled: boolean;
  mode: GroupMode;
  /** 参与分组的已确认、完整词片段（按节目顺序） */
  grouped: Occurrence[];
  /** 待确认、被截断、被删词等原因而不参与分组的词片段 */
  excluded: Occurrence[];
  /** 承载区被删（节目位置缺失）的词片段，原词保留，撤销后可回归 */
  withdrawn: Occurrence[];
  blocks: SubtitleBlock[];
  conflicts: string[];
}

export interface SubtitlePlan {
  appearances: AppearancePlan[];
  /** 所有启用出现的块，按节目起点排序（导出与试听使用） */
  blocks: SubtitleBlock[];
}

const EPS = 0;

/** 把词源区间与每个承载片段求交，生成出现内的词片段 */
export function deriveOccurrences(
  doc: TimelineDoc,
  words: TranscriptWord[],
  appearance: SubtitleAppearance,
  cutPending: Set<string> = new Set(),
  acceptedCuts: string[] = [],
): Occurrence[] {
  const byLineage = new Map<string, typeof doc.clips>();
  for (const c of doc.clips) {
    const key = clipLineage(c);
    const arr = byLineage.get(key);
    if (arr) arr.push(c);
    else byLineage.set(key, [c]);
  }
  const clips = byLineage.get(appearance.lineage) ?? [];
  const out: Occurrence[] = [];
  // 只用“该出现自己的素材”范围内的词；同一素材另一次出现不是本次的词源
  const materialWords = words.filter((w) => w.materialId === appearance.materialId && !w.removed);
  const accepted = new Set(acceptedCuts);
  for (const w of materialWords) {
    let anyPiece = false;
    for (const c of clips) {
      const s = Math.max(w.sourceStart, c.sourceStart);
      const e = Math.min(w.sourceEnd, c.sourceEnd);
      if (e <= s) continue; // 该片段不承载此词
      anyPiece = true;
      const offset = s - c.sourceStart;
      const truncatedHead = s > w.sourceStart;
      const truncatedTail = e < w.sourceEnd;
      const pending = cutPending.has(w.id);
      if (accepted.has(w.id)) {
        // 编辑已显式接受剪切残段：以可见残段的真实边界参与分组（不再猜测，已人工确认）
        out.push({
          word: w,
          pieceId: makePieceId(appearance.lineage, w.id, c.id),
          cutPending: false,
          clipId: c.id,
          lineage: appearance.lineage,
          materialId: appearance.materialId,
          sourceStart: s,
          sourceEnd: e,
          truncatedHead,
          truncatedTail,
          programStart: c.start + offset,
          programEnd: c.start + offset + (e - s),
          full: true,
        });
        continue;
      }
      if (pending || truncatedHead || truncatedTail) {
        // 被剪切穿或已标记待确认：该词片段不可用于自动分组，绝不猜测残段对应哪些字。
        // 片段仍记录真实几何，供界面展示与“剪回去后自动恢复”判定。
        out.push({
          word: w,
          pieceId: makePieceId(appearance.lineage, w.id, c.id),
          cutPending: true,
          clipId: c.id,
          lineage: appearance.lineage,
          materialId: appearance.materialId,
          sourceStart: s,
          sourceEnd: e,
          truncatedHead,
          truncatedTail,
          programStart: c.start + offset,
          programEnd: c.start + offset + (e - s),
          full: false,
        });
        continue;
      }
      out.push({
        word: w,
        pieceId: makePieceId(appearance.lineage, w.id, c.id),
        cutPending: false,
        clipId: c.id,
        lineage: appearance.lineage,
        materialId: appearance.materialId,
        sourceStart: s,
        sourceEnd: e,
        truncatedHead: false,
        truncatedTail: false,
        programStart: c.start + offset,
        programEnd: c.start + offset + (e - s),
        full: true,
      });
    }
    if (!anyPiece) {
      // 该出现仍存在，但没有片段覆盖此词：承载区已被删，词保留、退出播放
      out.push({
        word: w,
        pieceId: makePieceId(appearance.lineage, w.id, 'deleted'),
        cutPending: cutPending.has(w.id),
        clipId: '',
        lineage: appearance.lineage,
        materialId: appearance.materialId,
        sourceStart: w.sourceStart,
        sourceEnd: w.sourceEnd,
        truncatedHead: false,
        truncatedTail: false,
        programStart: null,
        programEnd: null,
        full: false,
      });
    }
  }
  out.sort((a, b) => {
    const sa = a.programStart ?? Number.POSITIVE_INFINITY;
    const sb = b.programStart ?? Number.POSITIVE_INFINITY;
    if (sa !== sb) return sa - sb;
    return a.sourceStart - b.sourceStart;
  });
  return mergeContiguousPieces(out);
}

export function cutSets(
  subtitles: SubtitleDoc,
  lineage: string,
): { pending: Set<string>; accepted: string[] } {
  return {
    pending: new Set(subtitles.cutPending?.[lineage] ?? []),
    accepted: subtitles.acceptedCuts?.[lineage] ?? [],
  };
}

/**
 * 同词相邻片段合并：拆分片段等操作会在源与节目中同时连续，声音并未中断，
 * 因此应视为一个完整词片段，而不是“被切穿”。只要源区间、节目区间都首尾相接就合并。
 */
function mergeContiguousPieces(occ: Occurrence[]): Occurrence[] {
  const out: Occurrence[] = [];
  for (const next of occ) {
    const prev = out[out.length - 1];
    const bothLocated = prev && prev.programStart !== null && prev.programEnd !== null && next.programStart !== null && next.programEnd !== null;
    if (
      prev &&
      prev.word.id === next.word.id &&
      prev.lineage === next.lineage &&
      bothLocated &&
      prev.sourceEnd === next.sourceStart &&
      prev.programEnd === next.programStart
    ) {
      out[out.length - 1] = {
        ...prev,
        sourceEnd: next.sourceEnd,
        programEnd: next.programEnd,
        truncatedTail: next.truncatedTail,
        full: !prev.truncatedHead && !next.truncatedTail,
      };
    } else {
      out.push(next);
    }
  }
  return out;
}

export function makePieceId(lineage: string, wordId: string, clipId: string): string {
  return `${lineage}|${wordId}|${clipId}`;
}

/** 块约束校验（字数 / 时长） */
export function checkBlockConstraints(
  codepoints: number,
  start: number,
  end: number,
  where: string,
): string[] {
  const problems: string[] = [];
  if (codepoints > MAX_CODEPOINTS) {
    problems.push(`${where}含 ${codepoints} 个文字码点，超过 ${MAX_CODEPOINTS}（换行不计）`);
  }
  const dur = end - start;
  if (dur < minCueSamples(SAMPLE_RATE) + EPS) {
    problems.push(
      `${where}时长 ${(dur / SAMPLE_RATE).toFixed(3)}s，短于 1s（若由词间间隔造成，请修正词的源时间或人工拆词）`,
    );
  }
  if (dur > maxCueSamples(SAMPLE_RATE) - EPS) {
    problems.push(
      `${where}时长 ${(dur / SAMPLE_RATE).toFixed(3)}s，超过 3s（若由词间停顿造成，请修正词的源时间或拆词）`,
    );
  }
  return problems;
}

/**
 * 顺装块长（候选数）：从前往后，下一秒再加入就超 12 码点或 3s 时封块。
 * 题给 4×4 字各 1s → [3,1]：12 字 3s 与 4 字 1s。
 */
export function sequentialGroupLengths(occ: Occurrence[]): number[] {
  const counts: number[] = [];
  let i = 0;
  while (i < occ.length) {
    const start = occ[i].programStart!;
    let j = i;
    let cp = 0;
    while (j < occ.length) {
      const nextCp = cp + countCodepoints(occ[j].word.text);
      const end = occ[j].programEnd!;
      if (nextCp > MAX_CODEPOINTS || end - start > maxCueSamples(SAMPLE_RATE)) break;
      cp = nextCp;
      j += 1;
    }
    if (j === i) j = i + 1; // 单词即超限：单独成块，冲突由校验列出
    counts.push(j - i);
    i = j;
  }
  return counts;
}

/**
 * 均衡块长：动态规划，在可行窗口内最小化 Σ(本块字数 − 目标字数)²。
 * 目标字数 = 已确认总字数 / 理想块数；理想块数取顺装块数与 ceil(总时长/3s) 的较大者。
 * 题给 4×4 字各 1s → [2,2]：各 8 字 2s，比顺装更均衡。
 */
export function balancedGroupLengths(occ: Occurrence[]): number[] {
  const n = occ.length;
  if (n === 0) return [];
  const totalCp = occ.reduce((s, o) => s + countCodepoints(o.word.text), 0);
  const totalDuration = occ[n - 1].programEnd! - occ[0].programStart!;
  const seq = sequentialGroupLengths(occ);
  const idealBlocks = Math.max(seq.length, Math.ceil(totalDuration / maxCueSamples(SAMPLE_RATE)));
  const target = totalCp / Math.max(1, idealBlocks);

  const INF = Number.POSITIVE_INFINITY;
  const dp = new Array<number>(n + 1).fill(INF);
  const choice = new Array<number>(n + 1).fill(1);
  dp[n] = 0;
  for (let i = n - 1; i >= 0; i -= 1) {
    const start = occ[i].programStart!;
    let cp = 0;
    for (let j = i; j < n; j += 1) {
      cp += countCodepoints(occ[j].word.text);
      const end = occ[j].programEnd!;
      if (cp > MAX_CODEPOINTS || end - start > maxCueSamples(SAMPLE_RATE)) break;
      // 不足 1s 的块不能作为合法终点，继续并入
      if (end - start < minCueSamples(SAMPLE_RATE)) continue;
      const cost = dp[j + 1] + (cp - target) ** 2;
      if (cost < dp[i]) {
        dp[i] = cost;
        choice[i] = j - i + 1;
      }
    }
    if (dp[i] === INF) {
      // 任何分组都不合规（单词超限 / 间隔导致无可行块）：退化为单词块，冲突由校验列出
      dp[i] = (dp[i + 1] === INF ? 0 : dp[i + 1]) + (countCodepoints(occ[i].word.text) - target) ** 2;
      choice[i] = 1;
    }
  }
  const counts: number[] = [];
  for (let i = 0; i < n; ) {
    const len = Math.max(1, Math.min(choice[i], n - i));
    counts.push(len);
    i += len;
  }
  return counts;
}

function makeBlock(
  lineage: string,
  materialId: string,
  occ: Occurrence[],
  mode: GroupMode | 'manual',
  index: number,
  lineNo: number,
  where?: string,
): SubtitleBlock {
  const first = occ[0];
  const last = occ[occ.length - 1];
  const text = occ.map((o) => o.word.text).join('\n');
  const codepoints = occ.reduce((s, o) => s + countCodepoints(o.word.text), 0);
  const start = first.programStart!;
  const end = last.programEnd!;
  return {
    id: `${lineage}#${lineNo}#${index}#${first.word.id}`,
    lineage,
    materialId,
    mode,
    wordIds: occ.map((o) => o.word.id),
    text,
    start,
    end,
    codepoints,
    conflicts: checkBlockConstraints(codepoints, start, end, where ?? `第 ${index + 1} 块`),
    wordBounds: occ.map((o) => ({
      wordId: o.word.id,
      start: o.programStart!,
      end: o.programEnd!,
      text: o.word.text,
    })),
  };
}

/**
 * 切段：人工边界的词必为段首；另外，词与词之间若存在没有字幕的声音空隙
 * （被删/待确认词占着的时间，或词间静默），也另起一段，避免字幕块跨过
 * 未配字幕的声音而不留空白（不猜、不添停留）。
 */
function splitAtBreaks(occ: Occurrence[], breaks: string[] | null): Occurrence[][] {
  const starts = breaks && breaks.length > 0 ? new Set(breaks) : null;
  const segs: Occurrence[][] = [];
  let cur: Occurrence[] = [];
  for (const o of occ) {
    const forced =
      starts?.has(o.word.id) ||
      (cur.length > 0 && (cur[cur.length - 1].programEnd ?? 0) !== o.programStart);
    if (forced && cur.length > 0) {
      segs.push(cur);
      cur = [];
    }
    cur.push(o);
  }
  if (cur.length > 0) segs.push(cur);
  return segs;
}

/** 一段内的自动分组（段首若来自 breaks 则标记为 manual） */
function groupRun(
  occ: Occurrence[],
  mode: GroupMode,
  lineage: string,
  materialId: string,
  lineNo: number,
  segmentStartsWithBreak: boolean,
): SubtitleBlock[] {
  const lengths = mode === 'balanced' ? balancedGroupLengths(occ) : sequentialGroupLengths(occ);
  const blocks: SubtitleBlock[] = [];
  let off = 0;
  for (let k = 0; k < lengths.length; k += 1) {
    const slice = occ.slice(off, off + lengths[k]);
    off += lengths[k];
    if (slice.length === 0) continue;
    blocks.push(
      makeBlock(
        lineage,
        materialId,
        slice,
        segmentStartsWithBreak && k === 0 ? 'manual' : mode,
        blocks.length,
        lineNo,
      ),
    );
  }
  return blocks;
}

/**
 * 构造完整计划：逐出现计算自动分组 + 人工边界。
 * 缺失/删除的词不猜、不补，全部列在 excluded/withdrawn 供界面查看。
 */
export function buildSubtitlePlan(doc: TimelineDoc, subtitles: SubtitleDoc): SubtitlePlan {
  const appearances: AppearancePlan[] = [];
  const wordsByMaterial = new Map<string, TranscriptWord[]>();
  for (const w of subtitles.words) {
    const arr = wordsByMaterial.get(w.materialId);
    if (arr) arr.push(w);
    else wordsByMaterial.set(w.materialId, [w]);
  }

  for (const appearance of subtitles.appearances) {
    const words = wordsByMaterial.get(appearance.materialId) ?? [];
    const sets = cutSets(subtitles, appearance.lineage);
    const occ = deriveOccurrences(doc, words, appearance, sets.pending, sets.accepted);
    const excluded: Occurrence[] = [];
    const withdrawn: Occurrence[] = [];
    const conflicts: string[] = [];
    const grouped: Occurrence[] = [];

    for (const o of occ) {
      if (o.programStart === null || o.programEnd === null) {
        withdrawn.push(o);
        continue;
      }
      if (o.word.review !== 'confirmed' && !o.cutPending) {
        excluded.push(o);
        continue;
      }
      if (!o.full || o.cutPending) {
        excluded.push(o);
        const side = o.truncatedHead ? (o.truncatedTail ? '首尾' : '开头') : '结尾';
        const why = o.truncatedHead || o.truncatedTail
          ? `的${side}被剪切穿（可见源 [${o.sourceStart},${o.sourceEnd})）`
          : '在该次出现中被标记待确认';
        conflicts.push(`词「${o.word.text}」${why}，已转待确认，不猜剩余声音对应哪些字`);
        continue;
      }
      grouped.push(o);
    }

    let blocks: SubtitleBlock[] = [];
    if (appearance.enabled) {
      if (grouped.length === 0 && occ.length > 0) {
        conflicts.push('该出现没有可用的已确认词，字幕不进入播放');
      }
      const segments = splitAtBreaks(grouped, appearance.breaks);
      let lineNo = 0;
      for (const seg of segments) {
        if (seg.length === 0) continue;
        const startsWithBreak = appearance.breaks?.includes(seg[0].word.id) ?? false;
        blocks.push(
          ...groupRun(seg, appearance.mode, appearance.lineage, appearance.materialId, lineNo, startsWithBreak),
        );
        lineNo += 1;
      }
      // 同轨（字幕轨）无重叠
      const ordered = [...blocks].sort((a, b) => a.start - b.start);
      for (let i = 1; i < ordered.length; i += 1) {
        if (ordered[i].start < ordered[i - 1].end) {
          const msg = `第 ${i} 块与第 ${i + 1} 块节目区间重叠（同轨不可重叠）`;
          conflicts.push(msg);
          if (!ordered[i - 1].conflicts.includes(msg)) ordered[i - 1].conflicts.push(msg);
          if (!ordered[i].conflicts.includes(msg)) ordered[i].conflicts.push(msg);
        }
      }
      for (const b of blocks) for (const c of b.conflicts) if (!conflicts.includes(c)) conflicts.push(c);
      // 单词超限 / 间隔导致任何分组都不合规：列出人工拆词或修时原因
      for (const o of grouped) {
        const cp = countCodepoints(o.word.text);
        const dur = o.programEnd! - o.programStart!;
        if (cp > MAX_CODEPOINTS || dur > maxCueSamples(SAMPLE_RATE)) {
          const msg =
            `词「${o.word.text}」自身 ${cp} 码点 / ${(dur / SAMPLE_RATE).toFixed(3)}s，任何分组都不合规：` +
            '请人工拆词（拆成两段并各自校准）或修正源时间';
          if (!conflicts.includes(msg)) conflicts.push(msg);
          const blk = blocks.find((b) => b.wordIds.includes(o.word.id));
          if (blk && !blk.conflicts.includes(msg)) blk.conflicts.push(msg);
        }
      }
    }

    appearances.push({
      lineage: appearance.lineage,
      materialId: appearance.materialId,
      enabled: appearance.enabled,
      mode: appearance.mode,
      grouped,
      excluded,
      withdrawn,
      blocks,
      conflicts,
    });
  }
  const blocks = appearances.flatMap((a) => a.blocks).sort((a, b) => a.start - b.start || a.end - b.end);
  return { appearances, blocks };
}

/** 顺装与均衡的对照（在相同人工边界下比较；无人工边界时即题给示例） */
export interface ModeComparison {
  sequential: SubtitleBlock[];
  balanced: SubtitleBlock[];
  changes: Array<{ before: string; after: string; note: string }>;
}

export function compareModes(
  doc: TimelineDoc,
  subtitles: SubtitleDoc,
  lineage: string,
): ModeComparison {
  const withMode = (mode: GroupMode): SubtitleDoc => ({
    words: subtitles.words,
    appearances: subtitles.appearances.map((a) => (a.lineage === lineage ? { ...a, mode, enabled: true } : a)),
  });
  const seq = buildSubtitlePlan(doc, withMode('sequential')).appearances.find((a) => a.lineage === lineage)?.blocks ?? [];
  const bal = buildSubtitlePlan(doc, withMode('balanced')).appearances.find((a) => a.lineage === lineage)?.blocks ?? [];

  const fmt = (b?: SubtitleBlock): string =>
    b ? `${b.text.replace(/\n/g, '|')}（${b.codepoints}字/${((b.end - b.start) / SAMPLE_RATE).toFixed(1)}s）` : '（无）';
  const spreadOf = (blocks: SubtitleBlock[]): number =>
    blocks.length === 0 ? 0 : Math.max(...blocks.map((b) => b.codepoints)) - Math.min(...blocks.map((b) => b.codepoints));

  const changes: ModeComparison['changes'] = [];
  const max = Math.max(seq.length, bal.length);
  for (let i = 0; i < max; i += 1) {
    const before = fmt(seq[i]);
    const after = fmt(bal[i]);
    let note = before === after ? '不变' : '边界与时长重新分配（上下文整体重排）';
    if (before !== after && spreadOf(bal) < spreadOf(seq)) note += '，块间字数更均衡';
    changes.push({ before, after, note });
  }
  return { sequential: seq, balanced: bal, changes };
}

// ---------- 人工边界操作（均为纯函数，返回新字幕稿或原因） ----------

export type SubtitleMutation =
  | { ok: true; subtitles: SubtitleDoc; message?: string }
  | { ok: false; reason: string };

function withBreaks(subtitles: SubtitleDoc, lineage: string, breaks: string[] | null): SubtitleDoc {
  return {
    words: subtitles.words,
    appearances: subtitles.appearances.map((a) => (a.lineage === lineage ? { ...a, breaks } : a)),
  };
}

/** 合并第 index 块到第 index-1 块：钉住其余边界，再删除该块起点 */
export function mergeBlocks(doc: TimelineDoc, subtitles: SubtitleDoc, lineage: string, index: number): SubtitleMutation {
  const ap = buildSubtitlePlan(doc, subtitles).appearances.find((a) => a.lineage === lineage);
  if (!ap || index <= 0 || index >= ap.blocks.length) return { ok: false, reason: '合并目标块不存在' };
  const starts = ap.blocks.map((b) => b.wordIds[0]);
  const breaks = starts.filter((_, i) => i !== index);
  // 确保其他边界也钉住（含 0 起点，作为“分段起点”无副作用）
  const next = withBreaks(subtitles, lineage, breaks.length > 0 ? breaks : null);
  return { ok: true, subtitles: next, message: `已合并第 ${index + 1} 块到上一块，人工边界已钉住` };
}

/** 在第 index 块内、wordId 处拆出新的块首（wordId 不得为当前块首） */
export function splitBlockAtWord(
  doc: TimelineDoc,
  subtitles: SubtitleDoc,
  lineage: string,
  index: number,
  wordId: string,
): SubtitleMutation {
  const ap = buildSubtitlePlan(doc, subtitles).appearances.find((a) => a.lineage === lineage);
  if (!ap || index < 0 || index >= ap.blocks.length) return { ok: false, reason: '目标块不存在' };
  const blk = ap.blocks[index];
  if (!blk.wordIds.includes(wordId)) return { ok: false, reason: '拆点必须落在该块的词内' };
  if (blk.wordIds[0] === wordId) return { ok: false, reason: '该词已是块首' };
  const starts = ap.blocks.map((b) => b.wordIds[0]);
  const breaks = [...starts, wordId];
  return { ok: true, subtitles: withBreaks(subtitles, lineage, breaks), message: '已拆出新的块边界' };
}

/**
 * 把第 index 块的起点拖到 wordId（必须是真实词边界）；吸附失败给出原因。
 * wordId 应位于相邻两块（index-1 或 index）内。
 */
export function moveBoundary(
  doc: TimelineDoc,
  subtitles: SubtitleDoc,
  lineage: string,
  index: number,
  wordId: string,
): SubtitleMutation {
  const ap = buildSubtitlePlan(doc, subtitles).appearances.find((a) => a.lineage === lineage);
  if (!ap || index <= 0 || index >= ap.blocks.length) return { ok: false, reason: '只能移动块与块之间的边界' };
  const prev = ap.blocks[index - 1];
  const cur = ap.blocks[index];
  if (!prev.wordIds.includes(wordId) && !cur.wordIds.includes(wordId)) {
    return { ok: false, reason: '边界只能吸附到相邻块内词的真实起点' };
  }
  if (wordId === cur.wordIds[0]) return { ok: true, subtitles, message: '边界未改变' };
  if (wordId === prev.wordIds[0]) return { ok: false, reason: '不能把边界拖到上一块起点（会删空上一块）' };
  const starts = ap.blocks.map((b) => b.wordIds[0]);
  const breaks = [...starts.slice(0, index), wordId, ...starts.slice(index + 1)];
  return { ok: true, subtitles: withBreaks(subtitles, lineage, breaks), message: '边界已吸附到词的真实起点' };
}

/** 取消人工边界，回到自动分组 */
export function clearManualBreaks(subtitles: SubtitleDoc, lineage: string): SubtitleDoc {
  return withBreaks(subtitles, lineage, null);
}

/** 列出可供拖拽吸附的词起点（相邻两块） */
export function boundarySnapCandidates(
  doc: TimelineDoc,
  subtitles: SubtitleDoc,
  lineage: string,
  index: number,
): WordBound[] {
  const ap = buildSubtitlePlan(doc, subtitles).appearances.find((a) => a.lineage === lineage);
  if (!ap || index <= 0 || index >= ap.blocks.length) return [];
  const prev = ap.blocks[index - 1].wordBounds;
  const cur = ap.blocks[index].wordBounds;
  return [...prev.slice(1), ...cur]; // 上一块首不可拖到（会删空该块）
}

// ---------- 逐词编辑 ----------

export function updateWord(
  subtitles: SubtitleDoc,
  wordId: string,
  patch: Partial<Pick<TranscriptWord, 'text' | 'review' | 'sourceStart' | 'sourceEnd' | 'note'>>,
): SubtitleMutation {
  const w = subtitles.words.find((x) => x.id === wordId);
  if (!w) return { ok: false, reason: '词不存在' };
  if (patch.sourceStart !== undefined && patch.sourceEnd !== undefined) {
    if (patch.sourceEnd <= patch.sourceStart) return { ok: false, reason: '词的源区间必须非空（左闭右开）' };
  }
  return {
    ok: true,
    subtitles: {
      ...subtitles,
      words: subtitles.words.map((x) => (x.id === wordId ? { ...x, ...patch } : x)),
    },
  };
}

export function deleteWord(subtitles: SubtitleDoc, wordId: string): SubtitleMutation {
  const w = subtitles.words.find((x) => x.id === wordId);
  if (!w) return { ok: false, reason: '词不存在' };
  return {
    ok: true,
    subtitles: {
      ...subtitles,
      words: subtitles.words.map((x) => (x.id === wordId ? { ...x, removed: true } : x)),
    },
    message: '已删词（原词保留，可点“恢复”撤销）',
  };
}

export function restoreWord(subtitles: SubtitleDoc, wordId: string): SubtitleMutation {
  return {
    ok: true,
    subtitles: {
      ...subtitles,
      words: subtitles.words.map((x) => (x.id === wordId ? { ...x, removed: false } : x)),
    },
    message: '已恢复该词',
  };
}

/**
 * 人工拆词：在源样本 at 处把一个词拆成两段，文字由编辑提供（默认按码点折半）。
 * 拆出的两个词都转待确认，避免引擎“猜”哪段声音对应哪些字。
 */
export function splitWord(
  subtitles: SubtitleDoc,
  wordId: string,
  atSource: number,
  leftText: string,
  rightText: string,
  newIds: [string, string],
): SubtitleMutation {
  const w = subtitles.words.find((x) => x.id === wordId);
  if (!w) return { ok: false, reason: '词不存在' };
  if (!Number.isInteger(atSource) || atSource <= w.sourceStart || atSource >= w.sourceEnd) {
    return { ok: false, reason: '拆点必须落在词自身源区间内部' };
  }
  if (leftText.trim() === '' || rightText.trim() === '') return { ok: false, reason: '拆出的两段都必须有文字' };
  const left: TranscriptWord = {
    ...w,
    id: newIds[0],
    text: leftText,
    sourceEnd: atSource,
    review: 'pending',
    note: '人工拆词，待确认',
  };
  const right: TranscriptWord = {
    ...w,
    id: newIds[1],
    text: rightText,
    sourceStart: atSource,
    review: 'pending',
    note: '人工拆词，待确认',
  };
  return {
    ok: true,
    subtitles: {
      ...subtitles,
      words: subtitles.words.filter((x) => x.id !== wordId).concat([left, right]),
      // 人工分块起点若引用了原词 id，替换为新词缺省不保留（边界交给重新确认后的自动分组）
    },
    message: '已人工拆词，两段均转为待确认',
  };
}

// ---------- 导出 ----------

/**
 * 毫秒量化：非负样本 → 毫秒，四舍五入、中点进 1。
 * 整数式 ms = floor((sample×1000 + 24000) / 48000)，避免浮点误差。
 */
export function sampleToMs(sample: number): number {
  if (!Number.isFinite(sample) || sample < 0) return 0;
  return Math.floor((sample * 1000 + SAMPLE_RATE / 2) / SAMPLE_RATE);
}

export function formatVttTimestamp(ms: number): string {
  const total = Math.max(0, Math.round(ms));
  const h = Math.floor(total / 3_600_000);
  const m = Math.floor((total % 3_600_000) / 60_000);
  const s = Math.floor((total % 60_000) / 1000);
  const pad = (n: number, w: number) => String(n).padStart(w, '0');
  return `${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)}.${pad(total % 1000, 3)}`;
}

export interface VttCue {
  startMs: number;
  endMs: number;
  text: string;
  blockId: string;
}

export interface VttResult {
  ok: boolean;
  vtt: string;
  cues: VttCue[];
  errors: string[];
}

/**
 * 导出 WebVTT。共享边界只量化一次（以节目样本为键缓存）。
 * 任何块级不合规、量化后零长度、量化后重叠，均阻止导出并列出原因。
 */
export function buildVtt(plan: SubtitlePlan): VttResult {
  const errors: string[] = [];
  if (plan.blocks.length === 0) {
    errors.push('当前没有可导出的字幕块（检查出现的启用开关与词的确认状态）');
  }
  const cache = new Map<number, number>();
  const quant = (sample: number): number => {
    const hit = cache.get(sample);
    if (hit !== undefined) return hit;
    const ms = sampleToMs(sample);
    cache.set(sample, ms);
    return ms;
  };
  const cues: VttCue[] = [];
  const sorted = [...plan.blocks].sort((a, b) => a.start - b.start || a.end - b.end);
  for (const b of sorted) {
    if (b.conflicts.length > 0) {
      errors.push(`「${b.text.replace(/\n/g, ' / ')}」不合规：${b.conflicts.join('；')}`);
    }
    const startMs = quant(b.start);
    const endMs = quant(b.end);
    if (endMs <= startMs) {
      errors.push(`「${b.text.replace(/\n/g, ' / ')}」量化后为零长度（${startMs}ms → ${endMs}ms）`);
      continue;
    }
    if (cues.length > 0 && startMs < cues[cues.length - 1].endMs) {
      errors.push(
        `「${b.text.replace(/\n/g, ' / ')}」量化后与上一块重叠：${formatVttTimestamp(startMs)} < 上一块终点 ${formatVttTimestamp(cues[cues.length - 1].endMs)}`,
      );
    }
    cues.push({ startMs, endMs, text: b.text, blockId: b.id });
  }
  if (errors.length > 0) return { ok: false, vtt: '', cues: [], errors };
  const lines = ['WEBVTT', ''];
  cues.forEach((c, i) => {
    if (i > 0) lines.push('');
    lines.push(`${formatVttTimestamp(c.startMs)} --> ${formatVttTimestamp(c.endMs)}`);
    lines.push(c.text);
  });
  return { ok: true, vtt: lines.join('\n') + '\n', cues, errors: [] };
}

/**
 * 依据真实几何重算「被剪穿」的词（只标记，不改字、不删词）：
 * - 某词在启用出现里仍有承载片段，但没有片段组合完整覆盖其源区间 → 该出现的该词转入待确认；
 * - 完整覆盖（例如把片段拆开但仍连续）或剪回去 → 自动移出待确认。
 * 结果写入 subtitles.cutPending（lineage → wordId[]），随文档持久化与撤销走。
 */
export function computeCutWords(
  doc: TimelineDoc,
  subtitles: SubtitleDoc,
): Record<string, string[]> {
  const byLineage = new Map<string, typeof doc.clips>();
  for (const c of doc.clips) {
    const key = clipLineage(c);
    const arr = byLineage.get(key);
    if (arr) arr.push(c);
    else byLineage.set(key, [c]);
  }
  const out: Record<string, string[]> = {};
  const acceptedMap = subtitles.acceptedCuts ?? {};
  const acceptedFor = (lineage: string, wordId: string) =>
    (acceptedMap[lineage] ?? []).includes(wordId);
  for (const appearance of subtitles.appearances) {
    if (!appearance.enabled) continue;
    const clips = byLineage.get(appearance.lineage) ?? [];
    const words = subtitles.words.filter(
      (w) => w.materialId === appearance.materialId && !w.removed,
    );
    const pending: string[] = [];
    for (const w of words) {
      // 求该词源区间在所有承载片段中的覆盖并集
      const covered: Array<[number, number]> = [];
      for (const c of clips) {
        const s = Math.max(w.sourceStart, c.sourceStart);
        const e = Math.min(w.sourceEnd, c.sourceEnd);
        if (e > s) covered.push([s, e]);
      }
      if (covered.length === 0) continue; // 承载区整段被删：退出播放，不算“剪穿”
      covered.sort((a, b) => a[0] - b[0]);
      let cursor = w.sourceStart;
      for (const [s, e] of covered) {
        if (s > cursor) break;
        if (e > cursor) cursor = e;
      }
      const accepted = acceptedFor(appearance.lineage, w.id);
      // 编辑显式接受过的残段不再自动转为待确认（重新完整露出后自动取消接受）
      if (cursor < w.sourceEnd && !accepted) pending.push(w.id);
    }
    if (pending.length > 0) out[appearance.lineage] = pending;
  }
  return out;
}

/** 把 cutPending 写回字幕稿（无变化时返回原引用，避免多余的撤销步） */
export function recomputeCutPending(doc: TimelineDoc): TimelineDoc {
  if (!doc.subtitles) return doc;
  const next = computeCutWords(doc, doc.subtitles);
  const prev = doc.subtitles.cutPending ?? {};
  const nextAccepted = pruneAcceptedCuts(doc, doc.subtitles);
  const changedPending = JSON.stringify(prev) !== JSON.stringify(next);
  const changedAccepted = JSON.stringify(doc.subtitles.acceptedCuts ?? {}) !== JSON.stringify(nextAccepted);
  if (!changedPending && !changedAccepted) return doc;
  const subtitles = { ...doc.subtitles };
  if (changedPending) subtitles.cutPending = Object.keys(next).length ? next : undefined;
  if (changedAccepted) subtitles.acceptedCuts = Object.keys(nextAccepted).length ? nextAccepted : undefined;
  return { ...doc, subtitles };
}

/**
 * 清理已不再需要的人工接受：残段已重新被完整覆盖（或词被删/出现停用）时，
 * 接受标记自动移除，避免下次剪切时误判为已接受。
 */
function pruneAcceptedCuts(doc: TimelineDoc, subtitles: SubtitleDoc): Record<string, string[]> {
  const byLineage = new Map<string, typeof doc.clips>();
  for (const c of doc.clips) {
    const key = clipLineage(c);
    const arr = byLineage.get(key);
    if (arr) arr.push(c);
    else byLineage.set(key, [c]);
  }
  const out: Record<string, string[]> = {};
  for (const [lineage, wordIds] of Object.entries(subtitles.acceptedCuts ?? {})) {
    const appearance = subtitles.appearances.find((a) => a.lineage === lineage);
    if (!appearance) continue;
    const clips = byLineage.get(lineage) ?? [];
    const keep: string[] = [];
    for (const wordId of wordIds) {
      const w = subtitles.words.find((x) => x.id === wordId);
      if (!w || w.removed) continue;
      const covered: Array<[number, number]> = [];
      for (const c of clips) {
        const s = Math.max(w.sourceStart, c.sourceStart);
        const e = Math.min(w.sourceEnd, c.sourceEnd);
        if (e > s) covered.push([s, e]);
      }
      covered.sort((a, b) => a[0] - b[0]);
      let cursor = w.sourceStart;
      for (const [s, e] of covered) {
        if (s > cursor) break;
        if (e > cursor) cursor = e;
      }
      if (cursor < w.sourceEnd) keep.push(wordId); // 仍是残段：保留接受
    }
    if (keep.length > 0) out[lineage] = keep;
  }
  return out;
}

/** 编辑显式接受剪切残段：加入 acceptedCuts 并从 cutPending 移除（仅对本次出现） */
export function acceptCut(doc: TimelineDoc, subtitles: SubtitleDoc, lineage: string, wordId: string): SubtitleMutation {
  const ap = buildSubtitlePlan(doc, subtitles).appearances.find((a) => a.lineage === lineage);
  if (!ap) return { ok: false, reason: '该出现不存在' };
  const occ = ap.excluded.find((o) => o.word.id === wordId && (o.truncatedHead || o.truncatedTail || o.cutPending));
  if (!occ) return { ok: false, reason: '该词在此出现中不是剪切残段' };
  const accepted = subtitles.acceptedCuts?.[lineage] ?? [];
  if (accepted.includes(wordId)) return { ok: true, subtitles };
  const pending = subtitles.cutPending?.[lineage] ?? [];
  return {
    ok: true,
    subtitles: {
      ...subtitles,
      cutPending: {
        ...(subtitles.cutPending ?? {}),
        [lineage]: pending.filter((id) => id !== wordId),
      },
      acceptedCuts: {
        ...(subtitles.acceptedCuts ?? {}),
        [lineage]: [...accepted, wordId],
      },
    },
    message: `已接受该出现中「${occ.word.text}」的剪切残段，将以可见残段的真实边界参与分组`,
  };
}

/**
 * 单个词的跨出现视图：同一录音的每次出现都给出该词的节目位置与完整性，
 * 用来展示「一个词同时关联源素材与它在时间线上的某次出现」。
 */
export function wordOccurrences(
  doc: TimelineDoc,
  subtitles: SubtitleDoc,
  wordId: string,
): Array<{ lineage: string; enabled: boolean; occurrence: Occurrence | null }> {
  const word = subtitles.words.find((w) => w.id === wordId);
  if (!word) return [];
  return subtitles.appearances
    .filter((a) => a.materialId === word.materialId)
    .map((a) => ({
      lineage: a.lineage,
      enabled: a.enabled,
      occurrence:
         deriveOccurrences(doc, subtitles.words, a, cutSets(subtitles, a.lineage).pending, cutSets(subtitles, a.lineage).accepted).find(
          (o) => o.word.id === wordId,
        ) ?? null,
    }));
}

/** 播放头所在的字幕块（界面随播放高亮） */
export function activeBlockAt(plan: SubtitlePlan, sample: number): SubtitleBlock | null {
  for (const b of plan.blocks) {
    if (sample >= b.start && sample < b.end) return b;
  }
  return null;
}

/**
 * 检测被时间线编辑“切穿”的已确认词：在某启用出现里，词不再被单个片段完整覆盖，
 * 或承载区被删。返回需要转待确认的词 id 与原因（供 store 持久化）。
 */
export function detectCutWords(
  doc: TimelineDoc,
  subtitles: SubtitleDoc,
): Array<{ wordId: string; lineage: string; reason: string }> {
  const out: Array<{ wordId: string; lineage: string; reason: string }> = [];
  for (const appearance of subtitles.appearances) {
    if (!appearance.enabled) continue;
    const sets = cutSets(subtitles, appearance.lineage);
    const occ = deriveOccurrences(doc, subtitles.words, appearance, sets.pending, sets.accepted);
    for (const o of occ) {
      if (o.word.review !== 'confirmed') continue;
      if (o.programStart === null) continue;
      if (o.truncatedHead || o.truncatedTail) {
        const side = o.truncatedHead ? (o.truncatedTail ? '首尾' : '开头') : '结尾';
        out.push({ wordId: o.word.id, lineage: o.lineage, reason: `剪切${side}穿过该词` });
      }
    }
  }
  return out;
}
