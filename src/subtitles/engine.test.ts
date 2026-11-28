import { describe, expect, it } from 'vitest';
import { SAMPLE_RATE, type TimelineDoc, type Clip } from '../audio/types';
import {
  type SubtitleDoc,
  type TranscriptWord,
} from './types';
import {
  buildSubtitlePlan,
  buildVtt,
  compareModes,
  deriveOccurrences,
  detectCutWords,
  mergeBlocks,
  moveBoundary,
  sampleToMs,
  sequentialGroupLengths,
  splitBlockAtWord,
  splitWord,
  updateWord,
} from './engine';

const SR = SAMPLE_RATE;

/**
 * 题给场景：连续四词「今天开场 / 我们聊聊 / 声音剪辑 / 实作方法」各 4 字、各 1 秒。
 * 源录音 4s，时间线一次出现从节目 0 开始完整引用。
 */
function demoDoc(): { doc: TimelineDoc; subtitles: SubtitleDoc; lineage: string } {
  const words: TranscriptWord[] = ['今天开场', '我们聊聊', '声音剪辑', '实作方法'].map((text, i) => ({
    id: `w${i + 1}`,
    materialId: 'rec1',
    text,
    sourceStart: i * SR,
    sourceEnd: (i + 1) * SR,
    review: 'confirmed',
  }));
  const lineage = 'app1';
  const clip: Clip = {
    id: 'clip1',
    lineage,
    trackId: 't1',
    materialId: 'rec1',
    sourceStart: 0,
    sourceEnd: 4 * SR,
    start: 0,
    gain: 1,
  };
  const doc: TimelineDoc = {
    programName: 'demo',
    tracks: [{ id: 't1', name: '主轨', locked: false, color: '#4f8cff' }],
    clips: [clip],
    materials: [{ id: 'rec1', name: '录音', kind: 'voice', sampleCount: 4 * SR, createdAt: 1 }],
    subtitles: undefined as never,
  };
  const subtitles: SubtitleDoc = {
    words,
    appearances: [{ lineage, materialId: 'rec1', enabled: true, mode: 'sequential', breaks: null }],
  };
  return { doc, subtitles, lineage };
}

function occurrencesOf(doc: TimelineDoc, subtitles: SubtitleDoc, lineage: string) {
  return deriveOccurrences(doc, subtitles.words, subtitles.appearances.find((a) => a.lineage === lineage)!);
}

describe('题给四词示例：顺装 3+1 与均衡 2+2', () => {
  it('顺装：12 字 3s + 4 字 1s，边界落在词的真实边界', () => {
    const { doc, subtitles, lineage } = demoDoc();
    const occ = occurrencesOf(doc, subtitles, lineage);
    expect(sequentialGroupLengths(occ)).toEqual([3, 1]);
    const plan = buildSubtitlePlan(doc, subtitles);
    const blocks = plan.appearances.find((a) => a.lineage === lineage)!.blocks;
    expect(blocks.map((b) => b.codepoints)).toEqual([12, 4]);
    expect(blocks[0].start).toBe(0);
    expect(blocks[0].end).toBe(3 * SR);
    expect(blocks[1].start).toBe(3 * SR);
    expect(blocks[1].end).toBe(4 * SR);
    expect(blocks[0].text).toBe('今天开场\n我们聊聊\n声音剪辑');
    expect(blocks[1].text).toBe('实作方法');
    expect(blocks.every((b) => b.conflicts.length === 0)).toBe(true);
  });

  it('均衡：2+2 各 8 字 2s，变化说明列出两块的边界时长', () => {
    const { doc, subtitles, lineage } = demoDoc();
    subtitles.appearances[0].mode = 'balanced';
    const plan = buildSubtitlePlan(doc, subtitles);
    const blocks = plan.appearances.find((a) => a.lineage === lineage)!.blocks;
    expect(blocks.map((b) => b.codepoints)).toEqual([8, 8]);
    expect(blocks.map((b) => [b.start, b.end])).toEqual([
      [0, 2 * SR],
      [2 * SR, 4 * SR],
    ]);

    const cmp = compareModes(doc, demoDoc().subtitles, lineage);
    expect(cmp.sequential.map((b) => b.codepoints)).toEqual([12, 4]);
    expect(cmp.balanced.map((b) => b.codepoints)).toEqual([8, 8]);
    expect(cmp.changes.length).toBe(2);
    expect(cmp.changes[0].before).toContain('12字/3.0s');
    expect(cmp.changes[0].after).toContain('8字/2.0s');
    expect(cmp.changes[1].before).toContain('4字/1.0s');
    expect(cmp.changes[1].after).toContain('8字/2.0s');
  });

  it('换行不计长度：组内用换行连接，码点统计忽略它们', () => {
    const { doc, subtitles, lineage } = demoDoc();
    const blocks = buildSubtitlePlan(doc, subtitles).appearances.find((a) => a.lineage === lineage)!.blocks;
    expect(blocks[0].text.split('\n')).toHaveLength(3);
    expect(blocks[0].codepoints).toBe(12);
  });
});

describe('随剪辑走：裁切、移动、删除、重复引用', () => {
  it('移动片段后字幕位置整体换算', () => {
    const { doc, subtitles, lineage } = demoDoc();
    doc.clips[0].start = 2 * SR;
    const blocks = buildSubtitlePlan(doc, subtitles).appearances.find((a) => a.lineage === lineage)!.blocks;
    expect(blocks[0].start).toBe(2 * SR);
    expect(blocks[1].end).toBe(6 * SR);
  });

  it('裁切截断词：该词转待确认、不猜字，计划里排除并说明', () => {
    const { doc, subtitles, lineage } = demoDoc();
    // 头部裁到 0.4s：第一个词「今天开场」[0,1s) 只剩 [0.4s,1s)
    doc.clips[0].sourceStart = Math.round(0.4 * SR);
    const plan = buildSubtitlePlan(doc, subtitles);
    const ap = plan.appearances.find((a) => a.lineage === lineage)!;
    const truncated = ap.excluded.find((o) => o.word.id === 'w1')!;
    expect(truncated.truncatedHead).toBe(true);
    expect(truncated.sourceStart).toBe(Math.round(0.4 * SR));
    // 该块 / 相关块被排除后，冲突提示明确要求人工确认
    expect(ap.conflicts.join('')).toContain('待确认');
    expect(ap.conflicts.join('')).toContain('不猜');
    // 待确认的词不进入任何块
    for (const b of ap.blocks) expect(b.wordIds).not.toContain('w1');
    const cuts = detectCutWords(doc, subtitles);
    expect(cuts.map((c) => c.wordId)).toContain('w1');
    expect(cuts.find((c) => c.wordId === 'w1')!.reason).toContain('剪切开头穿过该词');
  });

  it('整段承载区被删：字幕退出播放，原词与 occurrence 保留，撤销后回归', () => {
    const { doc, subtitles, lineage } = demoDoc();
    doc.clips = []; // 时间线删除整段
    const plan = buildSubtitlePlan(doc, subtitles);
    const ap = plan.appearances.find((a) => a.lineage === lineage)!;
    expect(ap.blocks).toHaveLength(0); // 不进入播放/导出
    expect(ap.withdrawn).toHaveLength(4); // 4 条 occurrence 保留
    expect(subtitles.words).toHaveLength(4); // 原词保留
    expect(buildVtt(plan).ok).toBe(false);
    // 撤销 = 把片段加回来：字幕自动回归
    doc.clips = [
      {
        id: 'clip1',
        lineage,
        trackId: 't1',
        materialId: 'rec1',
        sourceStart: 0,
        sourceEnd: 4 * SR,
        start: 0,
        gain: 1,
      },
    ];
    const restored = buildSubtitlePlan(doc, subtitles).appearances.find((a) => a.lineage === lineage)!;
    expect(restored.blocks).toHaveLength(2);
    expect(restored.withdrawn).toHaveLength(0);
  });

  it('同一录音重复引用：只给其中一次加字幕', () => {
    const { doc, subtitles, lineage } = demoDoc();
    // 第二次引用同一素材，lineage 不同，位于 5s
    doc.clips.push({
      id: 'clip2',
      lineage: 'app2',
      trackId: 't1',
      materialId: 'rec1',
      sourceStart: 0,
      sourceEnd: 4 * SR,
      start: 5 * SR,
      gain: 1,
    });
    const subs: SubtitleDoc = {
      words: subtitles.words,
      appearances: [
        { lineage, materialId: 'rec1', enabled: true, mode: 'sequential', breaks: null },
        { lineage: 'app2', materialId: 'rec1', enabled: false, mode: 'sequential', breaks: null },
      ],
    };
    const plan = buildSubtitlePlan(doc, subs);
    const first = plan.appearances.find((a) => a.lineage === lineage)!;
    const second = plan.appearances.find((a) => a.lineage === 'app2')!;
    expect(first.blocks).toHaveLength(2);
    expect(first.blocks.every((b) => b.start < 5 * SR)).toBe(true);
    expect(second.blocks).toHaveLength(0); // 未启用
    // 启用第二次后，位置换算到 5s 起，与第一次互不影响
    subs.appearances[1].enabled = true;
    const plan2 = buildSubtitlePlan(doc, subs);
    const b2 = plan2.appearances.find((a) => a.lineage === 'app2')!.blocks;
    expect(b2[0].start).toBe(5 * SR);
    expect(b2[1].end).toBe(9 * SR);
    expect(plan2.blocks).toHaveLength(4);
  });
});

describe('人工边界：不被后台重分组覆盖', () => {
  it('钉住 2+2 后切到顺装，人工边界仍在', () => {
    const { doc, subtitles } = demoDoc();
    // 在均衡模式下把 2+2 作为人工边界
    subtitles.appearances[0].mode = 'balanced';
    const blocks = buildSubtitlePlan(doc, subtitles).appearances[0].blocks;
    const starts = blocks.map((b) => b.wordIds[0]);
    subtitles.appearances[0].breaks = starts.slice(1); // ["w3"]
    // 后台切回顺装
    subtitles.appearances[0].mode = 'sequential';
    const plan = buildSubtitlePlan(doc, subtitles);
    const blocks2 = plan.appearances[0].blocks;
    expect(blocks2.map((b) => b.codepoints)).toEqual([8, 8]); // 边界没被顺装覆盖
    expect(blocks2.find((b) => b.wordIds[0] === 'w3')!.mode).toBe('manual');
  });

  it('合并两块后，其余人工边界保持', () => {
    const { doc, subtitles } = demoDoc();
    subtitles.appearances[0].mode = 'balanced';
    // 先按顺装得到 3+1，再钉住，然后合并？直接构造 3 块场景更直接：
    // 把每个词各自钉住 => 4 块，再合并第 2 块到第 1 块
    subtitles.appearances[0].breaks = ['w2', 'w3', 'w4'];
    let plan = buildSubtitlePlan(doc, subtitles);
    expect(plan.appearances[0].blocks).toHaveLength(4);
    const merged = mergeBlocks(doc, subtitles, 'app1', 2);
    expect(merged.ok).toBe(true);
    if (!merged.ok) return;
    plan = buildSubtitlePlan(doc, merged.subtitles);
    const blocks = plan.appearances[0].blocks;
    expect(blocks.map((b) => b.text.replace(/\n/g, '|'))).toEqual([
      '今天开场',
      '我们聊聊|声音剪辑',
      '实作方法',
    ]);
  });

  it('拖边界只能吸附到相邻块内词的真实起点', () => {
    const { doc, subtitles } = demoDoc();
    subtitles.appearances[0].mode = 'balanced'; // 2+2
    const moved = moveBoundary(doc, subtitles, 'app1', 1, 'w2'); // 边界从 w3 拖到 w2
    expect(moved.ok).toBe(true);
    if (!moved.ok) return;
    const blocks = buildSubtitlePlan(doc, moved.subtitles).appearances[0].blocks;
    expect(blocks.map((b) => b.codepoints)).toEqual([4, 12]);
    // 拖到上一块首会删空上一块 → 拒绝
    const bad = moveBoundary(doc, moved.subtitles, 'app1', 1, 'w1');
    expect(bad.ok).toBe(false);
  });

  it('拆块：在块内词处拆出新的块首', () => {
    const { doc, subtitles } = demoDoc();
    const split = splitBlockAtWord(doc, subtitles, 'app1', 0, 'w2');
    expect(split.ok).toBe(true);
    if (!split.ok) return;
    const blocks = buildSubtitlePlan(doc, split.subtitles).appearances[0].blocks;
    expect(blocks.map((b) => b.wordIds)).toEqual([['w1'], ['w2', 'w3'], ['w4']]);
  });
});

describe('分组不合规：超限、间隔与待确认', () => {
  it('单词超过 12 码点：任何分组都不合规，列出人工拆词原因', () => {
    const { doc, subtitles } = demoDoc();
    const upd = updateWord(subtitles, 'w2', { text: '我们聊聊声音剪辑实作方法今天开场' }); // 16 字
    if (!upd.ok) throw new Error(upd.reason);
    const plan = buildSubtitlePlan(doc, upd.subtitles);
    expect(plan.appearances[0].conflicts.join('')).toContain('人工拆词');
    expect(buildVtt(plan).ok).toBe(false);
  });

  it('待确认词不参与分组；确认后自动进入', () => {
    const { doc, subtitles } = demoDoc();
    const upd = updateWord(subtitles, 'w2', { review: 'pending' });
    if (!upd.ok) throw new Error(upd.reason);
    let plan = buildSubtitlePlan(doc, upd.subtitles);
    const ap = plan.appearances[0];
    expect(ap.excluded.map((o) => o.word.id)).toEqual(['w2']);
    for (const b of ap.blocks) expect(b.wordIds).not.toContain('w2');
    const back = updateWord(upd.subtitles, 'w2', { review: 'confirmed' });
    if (!back.ok) throw new Error(back.reason);
    plan = buildSubtitlePlan(doc, back.subtitles);
    expect(plan.appearances[0].excluded).toHaveLength(0);
  });

  it('人工拆词：两段转待确认，源区间衔接', () => {
    const { subtitles } = demoDoc();
    const r = splitWord(subtitles, 'w2', Math.round(1.5 * SR), '我们', '聊聊', ['w2a', 'w2b']);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const [a, b] = r.subtitles.words.filter((w) => w.id === 'w2a' || w.id === 'w2b');
    expect(a.sourceEnd).toBe(Math.round(1.5 * SR));
    expect(b.sourceStart).toBe(Math.round(1.5 * SR));
    expect(a.review).toBe('pending');
    expect(b.review).toBe('pending');
  });
});

describe('WebVTT：量化、共享边界与阻止导出', () => {
  it('毫秒四舍五入、中点进 1', () => {
    expect(sampleToMs(0)).toBe(0);
    expect(sampleToMs(24)).toBe(1); // 0.5ms → 1（中点进 1）
    expect(sampleToMs(23)).toBe(0);
    expect(sampleToMs(48)).toBe(1);
    expect(sampleToMs(48000)).toBe(1000);
    expect(sampleToMs(-5)).toBe(0); // 负数钳为 0
  });

  it('共享边界只量化一次：相邻块终点/起点毫秒一致，无重叠', () => {
    const { doc, subtitles } = demoDoc();
    subtitles.appearances[0].mode = 'balanced';
    // 把词边界放到非整毫秒处，检验共享边界不被重复量化
    const shifted = {
      ...subtitles,
      words: subtitles.words.map((w, i) => ({
        ...w,
        sourceStart: w.sourceStart + (i === 0 ? 7 : 0),
        sourceEnd: w.sourceEnd,
      })),
    };
    const result = buildVtt(buildSubtitlePlan(doc, shifted));
    expect(result.ok).toBe(true);
    expect(result.cues).toHaveLength(2);
    expect(result.cues[0].endMs).toBe(result.cues[1].startMs);
    expect(result.vtt.startsWith('WEBVTT\n')).toBe(true);
    expect(result.vtt).toContain('00:00:00.000 --> 00:00:02.000');
    expect(result.vtt).toContain('00:00:02.000 --> 00:00:04.000');
  });

  it('零长度或量化后重叠阻止导出', () => {
    const { doc, subtitles } = demoDoc();
    // 情形一：词短于 0.5ms，量化后零长度
    const tiny = {
      ...subtitles,
      words: subtitles.words.map((w, i) =>
        i === 3 ? { ...w, sourceStart: 3 * SR + 1000, sourceEnd: 3 * SR + 1010 } : w,
      ),
    };
    const zero = buildVtt(buildSubtitlePlan(doc, tiny));
    expect(zero.ok).toBe(false);
    expect(zero.errors.some((e) => e.includes('零长度'))).toBe(true);

    // 情形二：同一素材两次出现节目区间重叠，量化后重叠
    const overlapping: TimelineDoc = {
      ...doc,
      clips: [
        ...doc.clips,
        {
          id: 'clip2',
          lineage: 'app2',
          trackId: 't1',
          materialId: 'rec1',
          sourceStart: 0,
          sourceEnd: 4 * SR,
          start: 2 * SR, // 与第一次出现 [0,4s) 重叠
          gain: 1,
        },
      ],
    };
    const twoApps: SubtitleDoc = {
      words: subtitles.words,
      appearances: [
        subtitles.appearances[0],
        { lineage: 'app2', materialId: 'rec1', enabled: true, mode: 'balanced', breaks: null },
      ],
    };
    const overlap = buildVtt(buildSubtitlePlan(overlapping, twoApps));
    expect(overlap.ok).toBe(false);
    expect(overlap.errors.join('')).toContain('重叠');
  });
});
