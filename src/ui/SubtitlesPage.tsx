/**
 * 字幕编排与校准页面。
 *
 * 分区：
 * 1. 逐词稿（人工校对文字 + 源区间 + 确认状态）——不接语音识别，词由人工录入/校对；
 * 2. 出现（每条录音在时间线上的每次引用）——单独启用/停用、选择顺装或均衡；
 * 3. 分组预览（两种边界与节奏并排）——顺装 3+1 与均衡 2+2、变化说明；
 * 4. 字幕块列表——逐块试听、拖边界吸附到词的真实起点、合并/拆分、冲突高亮；
 * 5. 导出 WebVTT——量化与阻止规则在 store 层生效，这里只做结果展示；
 * 6. 演示区——题给虚构词、前移、重复引用、删词、合并、保存冲突等核对入口。
 */
import { useState } from 'react';
import type { WorkbenchStore } from '../state/store';
import { SAMPLE_RATE, formatSeconds } from '../audio/types';
import type { GroupMode } from '../subtitles/types';
import type { SubtitleBlock } from '../subtitles/engine';
import { activeBlockAt, wordOccurrences } from '../subtitles/engine';

const SR = SAMPLE_RATE;

function formatVtt(ms: number): string {
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const sec = Math.floor((ms % 60_000) / 1000);
  const pad = (n: number, w: number) => String(n).padStart(w, '0');
  return `${pad(h, 2)}:${pad(m, 2)}:${pad(sec, 2)}.${pad(ms % 1000, 3)}`;
}

function timeLabel(sample: number): string {
  const s = sample / SR;
  const mm = Math.floor(s / 60);
  const ss = (s - mm * 60).toFixed(3).padStart(6, '0');
  return `${mm}:${ss}`;
}

function blockBadge(block: SubtitleBlock): string {
  return `${block.codepoints}字 / ${((block.end - block.start) / SR).toFixed(1)}s`;
}

export function SubtitlesPage({ store, onBack }: { store: WorkbenchStore; onBack: () => void }): JSX.Element {
  const snap = store.getSnapshot();
  const plan = snap.subtitlePlan;
  const subs = snap.doc.subtitles;
  const [vttInfo, setVttInfo] = useState<string | null>(null);
  const [vttError, setVttError] = useState<string[] | null>(null);
  const [drag, setDrag] = useState<{ lineage: string; index: number } | null>(null);
  const [splitWord, setSplitWord] = useState<{ id: string; at: string; left: string; right: string } | null>(null);

  const active = activeBlockAt(plan, snap.headSample);

  if (!snap.projectId) {
    return (
      <main className="subs-page">
        <p className="hint">请先打开一个工程。</p>
        <button onClick={onBack}>返回时间线</button>
      </main>
    );
  }

  const doExport = () => {
    const result = store.exportSubtitleVtt();
    if (result.ok) {
      const url = URL.createObjectURL(new Blob([result.vtt], { type: 'text/vtt;charset=utf-8' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `${snap.projectName || 'program'}.vtt`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      setVttError(null);
      setVttInfo(`导出成功：${result.cueCount} 条 cue，共享边界只量化一次。\n\n${result.vtt}`);
    } else {
      setVttInfo(null);
      setVttError(result.errors);
    }
  };

  return (
    <main className="subs-page">
      <header className="subs-header">
        <div>
          <h1>字幕编排与校准</h1>
          <p className="hint">
            逐词稿来自人工校对（不接语音识别）。每个词同时挂源录音与时间线上的某次出现；
            裁切、移动、删除后播放位置自动换算。节目画面：<strong>{active ? active.text.replace(/\n/g, ' / ') : '（无字幕）'}</strong>
          </p>
        </div>
        <div className="row">
          <button onClick={onBack}>← 返回时间线</button>
          <button className="primary" onClick={doExport}>
            导出 WebVTT
          </button>
        </div>
      </header>

      {(vttError || vttInfo) && (
        <section className={`subs-export ${vttError ? 'bad' : 'good'}`}>
          {vttError ? (
            <>
              <h3>导出被阻止</h3>
              <ul>
                {vttError.map((e, i) => (
                  <li key={i}>{e}</li>
                ))}
              </ul>
            </>
          ) : (
            <>
              <h3>WebVTT 预览</h3>
              <pre>{vttInfo}</pre>
            </>
          )}
          <button onClick={() => { setVttError(null); setVttInfo(null); }}>关闭</button>
        </section>
      )}

      {/* ---------- 演示区 ---------- */}
      <section className="subs-section">
        <h2>随题演示（虚构词，不接语音识别）</h2>
        <div className="row">
          <button onClick={() => void store.createSubtitleDemo()}>布置演示（4 词各 4 字 1 秒）</button>
          <button onClick={() => void store.moveDemoSegmentForward()}>演示片段前移 1s</button>
          <button onClick={() => void store.duplicateDemoReference()}>同录音再插一次</button>
          <button onClick={() => void store.saveNow()}>立即保存</button>
          <button onClick={onBack}>去时间线核对/裁剪</button>
          <button
            onClick={() => {
              const w = subs?.words.find((x) => !x.removed);
              if (w) store.deleteSubtitleWord(w.id);
            }}
          >
            删第一个词
          </button>
        </div>
        <p className="hint">
          重复引用会生成新的“出现”，默认不启用字幕——这正是“同一录音再用一次时，编辑可以只给其中一次加”。
        </p>
      </section>

      {/* ---------- 逐词稿 ---------- */}
      <section className="subs-section">
        <h2>逐词稿（人工校对）</h2>
        {!subs && <p className="hint">还没有字幕稿，先布置演示或在下方新增词。</p>}
        <table className="subs-table">
          <thead>
            <tr>
              <th>词</th>
              <th>文字（可换行，换行不计长度）</th>
              <th>源区间</th>
              <th>确认状态</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {subs?.words.map((w) => (
              <tr key={w.id} className={w.removed ? 'word-removed' : ''}>
                <td>
                  <span className="mono">{w.id.slice(-6)}</span>
                  {w.note && <div className="hint">{w.note}</div>}
                  {subs &&
                    wordOccurrences(snap.doc, subs, w.id).map((vo) => (
                      <div key={vo.lineage} className="hint">
                        出现 {vo.lineage.slice(-6)}：{' '}
                        {vo.occurrence?.programStart == null
                          ? vo.enabled
                            ? '承载区已删，退出播放'
                            : '未启用字幕'
                          : `${timeLabel(vo.occurrence.programStart)}→${timeLabel(vo.occurrence.programEnd ?? 0)}${
                              vo.occurrence.full ? '' : '（被剪穿）'
                            }`}
                      </div>
                    ))}
                </td>
                <td>
                  <input
                    value={w.text}
                    disabled={w.removed}
                    onChange={(e) => store.updateSubtitleWord(w.id, { text: e.target.value })}
                  />
                </td>
                <td>
                  <div className="mono">
                    源素材 {snap.doc.materials.find((m) => m.id === w.materialId)?.name ?? w.materialId.slice(-6)}
                  </div>
                  <div className="subs-source-fields">
                    <input
                      type="number"
                      step={0.001}
                      min={0}
                      defaultValue={(w.sourceStart / SR).toFixed(3)}
                      disabled={w.removed}
                      onBlur={(e) => {
                        const v = Math.round(Number(e.target.value) * SR);
                        if (!Number.isFinite(v) || v < 0) return;
                        const r = store.updateSubtitleWord(w.id, { sourceStart: v });
                        if (!r.ok) alert(r.reason);
                      }}
                    />
                    <span>→</span>
                    <input
                      type="number"
                      step={0.001}
                      min={0}
                      defaultValue={(w.sourceEnd / SR).toFixed(3)}
                      disabled={w.removed}
                      onBlur={(e) => {
                        const v = Math.round(Number(e.target.value) * SR);
                        if (!Number.isFinite(v) || v < 0) return;
                        const r = store.updateSubtitleWord(w.id, { sourceEnd: v });
                        if (!r.ok) alert(r.reason);
                      }}
                    />
                    <span className="hint">秒</span>
                  </div>
                </td>
                <td>
                  <label>
                    <input
                      type="checkbox"
                      checked={w.review === 'confirmed'}
                      onChange={(e) =>
                        store.updateSubtitleWord(w.id, { review: e.target.checked ? 'confirmed' : 'pending' })
                      }
                    />
                    已确认
                  </label>
                </td>
                <td>
                  {w.removed ? (
                    <button onClick={() => store.restoreSubtitleWord(w.id)}>恢复</button>
                  ) : (
                    <>
                      <button onClick={() => store.deleteSubtitleWord(w.id)}>删词</button>
                      <button
                        onClick={() =>
                          setSplitWord({
                            id: w.id,
                            at: String(Math.round((w.sourceStart + w.sourceEnd) / 2)),
                            left: w.text.slice(0, Math.ceil(w.text.length / 2)),
                            right: w.text.slice(Math.ceil(w.text.length / 2)),
                          })
                        }
                      >
                        人工拆词
                      </button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        {splitWord && (
          <div className="subs-inline-dialog">
            <h3>人工拆词（拆出的两段都转待确认，不猜哪段声音对应哪些字）</h3>
            <div className="subs-split-fields">
              <label>
                拆点（源样本）
                <input value={splitWord.at} onChange={(e) => setSplitWord({ ...splitWord, at: e.target.value })} />
              </label>
              <label>
                左段文字
                <input value={splitWord.left} onChange={(e) => setSplitWord({ ...splitWord, left: e.target.value })} />
              </label>
              <label>
                右段文字
                <input value={splitWord.right} onChange={(e) => setSplitWord({ ...splitWord, right: e.target.value })} />
              </label>
            </div>
            <div className="row">
              <button
                className="primary"
                onClick={() => {
                  const r = store.splitSubtitleWord(splitWord.id, Number(splitWord.at), splitWord.left, splitWord.right);
                  if (!r.ok) alert(r.reason);
                  else setSplitWord(null);
                }}
              >
                执行拆词
              </button>
              <button onClick={() => setSplitWord(null)}>取消</button>
            </div>
            <p className="hint">拆点须落在词源区间内部；拆出的两段都转待确认，避免猜字。</p>
          </div>
        )}
      </section>

      {/* ---------- 出现与预览 ---------- */}
      {plan.appearances.map((ap) => {
        const materialName = snap.doc.materials.find((m) => m.id === ap.materialId)?.name ?? ap.materialId.slice(-6);
        const cmp = store.compareModes(ap.lineage);
        return (
          <section key={ap.lineage} className={`subs-section appearance ${ap.enabled ? '' : 'disabled'}`}>
            <div className="subs-appearance-head">
              <h2>
                出现：{materialName} <span className="mono">{ap.lineage.slice(-8)}</span>
              </h2>
              <div className="row">
                <label>
                  <input
                    type="checkbox"
                    checked={ap.enabled}
                    onChange={(e) => store.setAppearanceEnabled(ap.lineage, e.target.checked)}
                  />
                  这次出现出字幕
                </label>
                <label>
                  分组策略
                  <select
                    value={ap.mode}
                    onChange={(e) => store.setAppearanceMode(ap.lineage, e.target.value as GroupMode)}
                  >
                    <option value="sequential">顺装（尽量装相邻词，直接但可能长短悬殊）</option>
                    <option value="balanced">均衡（平衡相邻块的字数与时长，整体重排）</option>
                  </select>
                </label>
                <button onClick={() => store.clearSubtitleBreaks(ap.lineage)}>清除人工边界，交回自动</button>
              </div>
            </div>
            <p className="hint">
              已确认可用词片段 {ap.grouped.length} · 待确认/被剪穿 {ap.excluded.length} · 因承载区被删退出播放{' '}
              {ap.withdrawn.length}
            </p>

            {ap.conflicts.length > 0 && (
              <ul className="subs-conflicts">
                {ap.conflicts.map((c, i) => (
                  <li key={i}>⚠ {c}</li>
                ))}
              </ul>
            )}

            {ap.excluded.length > 0 && (
              <div className="subs-excluded">
                <h3>不参与自动分组（待确认 / 被剪穿 / 未确认）</h3>
                <ul>
                  {ap.excluded.map((o) => (
                    <li key={o.pieceId}>
                      「{o.word.text}」源 [{timeLabel(o.word.sourceStart)} → {timeLabel(o.word.sourceEnd)}]，可见 [{timeLabel(o.sourceStart)} → {timeLabel(o.sourceEnd)}]
                      {o.truncatedHead || o.truncatedTail
                        ? `（${o.truncatedHead ? '开头' : '结尾'}被剪穿）`
                        : o.word.review !== 'confirmed'
                          ? '（词待确认）'
                          : '（出现内待确认）'}
                      {(o.truncatedHead || o.truncatedTail) && (
                        <button
                          onClick={() => {
                            const r = store.acceptCutSegment(ap.lineage, o.word.id);
                            if (!r.ok) alert(r.reason);
                          }}
                        >
                          人工接受这段残段并核对边界
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {ap.withdrawn.length > 0 && (
              <div className="subs-withdrawn">
                <h3>承载区被删：字幕已退出当前播放（原词与决定保留，撤销删除后自动回归）</h3>
                <ul>
                  {ap.withdrawn.map((o) => (
                    <li key={o.pieceId}>
                      「{o.word.text}」源 [{o.word.sourceStart},{o.word.sourceEnd}) — {o.word.review === 'confirmed' ? '已确认' : '待确认'}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {ap.enabled && cmp && (
              <div className="subs-compare">
                <h3>两种边界与节奏（同一人工边界下对照）</h3>
                <div className="subs-compare-grid">
                  <div>
                    <h4>顺装</h4>
                    {cmp.sequential.map((b) => (
                      <div key={b.id} className="subs-cue">
                        <span className="mono">
                          {timeLabel(b.start)} → {timeLabel(b.end)}
                        </span>
                        <span className="badge">{blockBadge(b)}</span>
                        <div>{b.text.replace(/\n/g, ' / ')}</div>
                      </div>
                    ))}
                  </div>
                  <div>
                    <h4>均衡</h4>
                    {cmp.balanced.map((b) => (
                      <div key={b.id} className="subs-cue">
                        <span className="mono">
                          {timeLabel(b.start)} → {timeLabel(b.end)}
                        </span>
                        <span className="badge">{blockBadge(b)}</span>
                        <div>{b.text.replace(/\n/g, ' / ')}</div>
                      </div>
                    ))}
                  </div>
                </div>
                <ul className="subs-changes">
                  {cmp.changes.map((c, i) => (
                    <li key={i}>
                      块 {i + 1}：{c.before} → {c.after}（{c.note}）
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {ap.enabled && (
              <div className="subs-blocks">
                <h3>当前分组（块 {ap.blocks.length} 个）</h3>
                {ap.blocks.map((b, i) => (
                  <div
                    key={b.id}
                    className={`subs-block ${b.conflicts.length ? 'has-conflict' : ''} ${
                      snap.subtitleSelectedBlockId === b.id ? 'selected' : ''
                    } ${active?.id === b.id ? 'playing' : ''}`}
                    onMouseEnter={() => setDrag({ lineage: ap.lineage, index: i })}
                    onMouseLeave={() => setDrag(null)}
                  >
                    <div className="subs-block-head">
                      <span className="badge">#{i + 1}</span>
                      <span className="mono">
                        {timeLabel(b.start)} → {timeLabel(b.end)}
                      </span>
                      <span className="badge">{blockBadge(b)}</span>
                      <span className="badge" title="导出时该块的量化时间戳（共享边界只量化一次）">
                        VTT {formatVtt(Math.floor((b.start * 1000 + SR / 2) / SR))} →{' '}
                        {formatVtt(Math.floor((b.end * 1000 + SR / 2) / SR))}
                      </span>
                      <span className="badge">{b.mode === 'manual' ? '人工边界' : b.mode === 'balanced' ? '均衡' : '顺装'}</span>
                      <button onClick={() => store.auditionSubtitleBlock(b.id)}>▶ 试听此块</button>
                      <button onClick={() => store.selectSubtitleBlock(b.id)}>选中</button>
                      {i > 0 && (
                        <button
                          onClick={() => {
                            const r = store.mergeSubtitleBlocks(ap.lineage, i);
                            if (!r.ok) alert(r.reason);
                            else if (r.message) alert(r.message);
                          }}
                        >
                          并入上一块
                        </button>
                      )}
                      {b.wordIds.length > 1 && (
                        <button
                          onClick={() => {
                            const word = b.wordIds[1];
                            const r = store.splitSubtitleBlock(ap.lineage, i, word);
                            if (!r.ok) alert(r.reason);
                          }}
                        >
                          在此块的第二个词前拆块
                        </button>
                      )}
                    </div>
                    <div className="subs-block-text">{b.text}</div>
                    {b.conflicts.length > 0 && (
                      <ul className="subs-conflicts">
                        {b.conflicts.map((c, j) => (
                          <li key={j}>⚠ {c}</li>
                        ))}
                      </ul>
                    )}
                    {i > 0 && (
                      <div className="subs-boundary">
                        拖边界（吸附到真实词起点）：
                        {store.boundaryCandidates(ap.lineage, i).map((wb) => (
                          <button
                            key={wb.wordId}
                            className={drag?.index === i ? 'snap-target' : ''}
                            onClick={() => {
                              const r = store.moveSubtitleBoundary(ap.lineage, i, wb.wordId);
                              if (!r.ok) alert(r.reason);
                            }}
                          >
                            {wb.text} @ {timeLabel(wb.start)}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
                {ap.blocks.length === 0 && <p className="hint">没有可显示的块。</p>}
              </div>
            )}
          </section>
        );
      })}

      <section className="subs-section">
        <h2>字幕轨</h2>
        <div className="subs-lane">
          {plan.blocks.map((b) => {
            const total = Math.max(store.programLengthSamples, 1);
            return (
              <div
                key={b.id}
                className={`subs-lane-block ${b.conflicts.length ? 'has-conflict' : ''}`}
                style={{
                  left: `${(b.start / total) * 100}%`,
                  width: `${((b.end - b.start) / total) * 100}%`,
                }}
                title={b.text}
                onClick={() => {
                  store.selectSubtitleBlock(b.id);
                  store.setHead(b.start);
                }}
              >
                {b.text.replace(/\n/g, ' / ')}
              </div>
            );
          })}
          {plan.blocks.length === 0 && <p className="hint">（当前没有进入播放的字幕块）</p>}
        </div>
        <p className="hint">
          节目总长 {formatSeconds(store.programLengthSamples)} · 字幕轨与音频同以节目样本对齐；块的起止取组内词的真实边界，不另添停留。
        </p>
      </section>
    </main>
  );
}
