import { describe, expect, it } from 'vitest';
import { EditorHistory } from './history';
import { addTrack, createClip, emptyDoc, trimClipSource } from './timeline';
import { SAMPLE_RATE as SR, type TimelineDoc } from './types';
import { buildSubtitlePlan } from '../subtitles/engine';
import type { SubtitleDoc } from '../subtitles/types';

function setup(): TimelineDoc {
  let doc = emptyDoc('t');
  const t = addTrack(doc, '轨', '#000');
  if (!t.ok) throw new Error(t.reason);
  doc = t.doc;
  const trackId = doc.tracks[0].id;
  doc = { ...doc, materials: [{ id: 'm', name: 'm', kind: 'voice', sampleCount: 4 * SR, createdAt: 1 }] };
  const c = createClip(doc, { trackId, materialId: 'm', sourceStart: 0, sourceEnd: 4 * SR, start: 0, gain: 1 });
  if (!c.ok) throw new Error(c.reason);
  doc = c.doc;
  const lineage = doc.clips[0].lineage!;
  const words = ['今天开场', '我们聊聊', '声音剪辑', '实作方法'].map((text, i) => ({
    id: `w${i + 1}`, materialId: 'm', text, sourceStart: i * SR, sourceEnd: (i + 1) * SR, review: 'confirmed' as const,
  }));
  const subs: SubtitleDoc = { words, appearances: [{ lineage, materialId: 'm', enabled: true, mode: 'sequential', breaks: null }] };
  return { ...doc, subtitles: subs };
}

describe('字幕命令与时间线命令共用撤销栈', () => {
  it('字幕编辑可撤销重做；时间线裁切后待确认标记随历史差值恢复', () => {
    const doc = setup();
    const h = new EditorHistory(doc);
    const lineage = doc.clips[0].lineage!;
    // 字幕命令：把第 2 块边界钉到 w2
    const subs = doc.subtitles!;
    h.executeSubtitles('钉边界', subs, { ...subs, appearances: [{ ...subs.appearances[0], breaks: ['w2'] }] });
    expect(h.doc.subtitles!.appearances[0].breaks).toEqual(['w2']);
    h.undo();
    expect(h.doc.subtitles!.appearances[0].breaks).toBeNull();
    h.redo();
    expect(h.doc.subtitles!.appearances[0].breaks).toEqual(['w2']);

    // 时间线裁切：切穿 w1
    const clipId = h.doc.clips[0].id;
    const r = h.execute('裁切', { type: 'trim', clipId, sourceStart: Math.round(0.4 * SR), sourceEnd: 4 * SR });
    expect(r.ok).toBe(true);
    expect(h.doc.subtitles!.cutPending?.[lineage]).toEqual(['w1']);
    expect(buildSubtitlePlan(h.doc, h.doc.subtitles!).appearances[0].excluded.some((o) => o.word.id === 'w1')).toBe(true);

    // 撤销裁切：待确认清除、词回归
    h.undo();
    expect(h.doc.subtitles!.cutPending ?? {}).toEqual({});
    expect(buildSubtitlePlan(h.doc, h.doc.subtitles!).appearances[0].excluded).toHaveLength(0);
    // 重做裁切：又回到待确认
    h.redo();
    expect(h.doc.subtitles!.cutPending?.[lineage]).toEqual(['w1']);

    // 持久化/恢复：严格重放与差值一致仍成立
    const log = h.toLog();
    const h2 = EditorHistory.fromLog(JSON.parse(JSON.stringify(log)));
    expect(h2.doc.subtitles!.cutPending?.[lineage]).toEqual(['w1']);
    expect(JSON.stringify(h2.doc)).toBe(JSON.stringify(h.doc));
    void trimClipSource;
  });

  it('载入检查点后严格重放（含字幕命令）与差值套用逐字节一致', () => {
    const doc = setup();
    const h = new EditorHistory(doc);
    const subs0 = doc.subtitles!;
    for (let i = 1; i <= 13; i += 1) {
      if (i % 3 === 0) {
        const cur = h.doc.subtitles!;
        h.executeSubtitles(`字幕${i}`, cur, {
          ...cur,
          words: cur.words.map((w, k) => (k === 0 ? { ...w, review: (i % 2 === 0 ? 'pending' : 'confirmed') as 'pending' | 'confirmed' } : w)),
        });
      } else {
        const clipId = h.doc.clips[0].id;
        h.execute(`移动${i}`, { type: 'move', clipId, newStart: 100 + i });
      }
    }
    const target = 11;
    const expected = h.snapshotAt(target);
    const detail = h.seekTo(target);
    expect(JSON.stringify(detail.doc)).toBe(JSON.stringify(expected));
    expect(detail.checkpointStep).toBe(10);
    expect(detail.replayed.length).toBe(1);
    void subs0;
  });
});
