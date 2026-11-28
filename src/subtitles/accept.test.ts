import { describe, expect, it } from 'vitest';
import { SAMPLE_RATE as SR, type TimelineDoc, type Clip } from '../audio/types';
import { buildSubtitlePlan, computeCutWords, acceptCut, recomputeCutPending } from './engine';
import type { SubtitleDoc, TranscriptWord } from './types';

const words: TranscriptWord[] = ['今天开场', '我们聊聊', '声音剪辑', '实作方法'].map((text, i) => ({
  id: `w${i + 1}`,
  materialId: 'rec',
  text,
  sourceStart: i * SR,
  sourceEnd: (i + 1) * SR,
  review: 'confirmed',
}));
const clip: Clip = {
  id: 'c1', lineage: 'app1', trackId: 't1', materialId: 'rec',
  sourceStart: 0, sourceEnd: 4 * SR, start: 0, gain: 1,
};
function doc(c: Clip[] = [clip]): TimelineDoc {
  return {
    programName: 'x',
    tracks: [{ id: 't1', name: 't', locked: false, color: '#000' }],
    clips: c,
    materials: [{ id: 'rec', name: 'r', kind: 'voice', sampleCount: 4 * SR, createdAt: 1 }],
  };
}
const subs: SubtitleDoc = {
  words,
  appearances: [{ lineage: 'app1', materialId: 'rec', enabled: true, mode: 'sequential', breaks: null }],
};

describe('人工接受剪切残段', () => {
  it('接受后以可见残段边界参与分组；完整露出后接受标记自动清除', () => {
    const trimmed = doc([{ ...clip, sourceStart: Math.round(0.4 * SR) }]);
    // 未接受：词被排除
    const before = buildSubtitlePlan(trimmed, subs).appearances[0];
    expect(before.excluded.some((o) => o.word.id === 'w1')).toBe(true);
    const cutEvidence = computeCutWords(trimmed, subs);
    expect(cutEvidence.app1).toContain('w1');

    const accepted = acceptCut(trimmed, { ...subs, cutPending: cutEvidence }, 'app1', 'w1');
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    const plan = buildSubtitlePlan(trimmed, accepted.subtitles).appearances[0];
    expect(plan.excluded.some((o) => o.word.id === 'w1')).toBe(false);
    const firstBlock = plan.blocks.find((b) => b.wordIds.includes('w1'))!;
    // 残段真实边界：从可见起点（裁切点）开始
    const w1bound = firstBlock.wordBounds.find((wb) => wb.wordId === 'w1')!;
    expect(w1bound.start).toBe(0); // 节目 0 = 源 0.4s（片段被裁到 0.4s 起）
    expect(w1bound.end).toBe(SR - Math.round(0.4 * SR));

    // 剪回去（完整覆盖）=> 接受标记自动移除、待确认清空（恢复为原始完整片段）
    const restored = recomputeCutPending({ ...doc(), subtitles: accepted.subtitles });
    expect(restored.subtitles!.acceptedCuts).toBeUndefined();
    expect(restored.subtitles!.cutPending).toBeUndefined();
    // 再次剪穿 => 重新待确认（不会误以为已接受）
    const cutAgain = computeCutWords(trimmed, restored.subtitles!);
    expect(cutAgain.app1).toContain('w1');
  });

  it('对非残段词调用接受会被拒绝', () => {
    const full = doc();
    const r = acceptCut(full, subs, 'app1', 'w2');
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toContain('不是剪切残段');
  });
});
