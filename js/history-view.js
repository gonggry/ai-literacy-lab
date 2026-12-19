/* 作答记录条目渲染：错题本与做题记录页共用，避免两处各写一份。 */
(function () {
  const esc = (value) => (window.AICore ? window.AICore.escapeHtml(value) : String(value == null ? '' : value));
  const typeLabel = (type) => (window.AICore ? window.AICore.questionTypeLabel(type) : type);
  const d = window.APP_DATA || {};

  function notes(q, ids) {
    const list = [...new Set(ids)].filter(id => Object.hasOwn(q.explanations || {}, id) && q.explanations[id]);
    return list.map(id => `<p class="review-note"><strong>${esc(id)} 项</strong>${esc(q.explanations[id])}</p>`).join('');
  }

  function item(q) {
    const point = d.pointById ? d.pointById(q.pointId) : null;
    const caseMaterial = q.caseMaterial || (q.caseId && d.caseById ? d.caseById(q.caseId) : null);
    const selected = q.selected || [];
    const correct = q.correctAnswer || [];
    const tone = q.state === '正确' ? 'published' : q.state === '错误' ? 'stopped' : 'draft';
    const options = (q.options || []).map(option => {
      const chosen = selected.includes(option.id);
      const right = correct.includes(option.id);
      return `<li class="wrong-option${right ? ' is-correct' : chosen ? ' is-incorrect' : ''}">
        <strong>${esc(option.id)}</strong><span>${esc(option.text)}</span>
        ${chosen || right ? `<span class="small wrong-option-state">${chosen && right ? '正确选项 · 已选' : right ? '正确选项' : '已选错误'}</span>` : ''}
      </li>`;
    }).join('');
    /* 答对时讲正确选项为什么对，答错时讲所选选项为什么错 */
    const noteIds = q.state === '正确' ? correct : selected;
    return `<li class="wrong-item">
      <details class="wrong-detail">
        <summary>
          <span>
            <span class="wrong-meta">
              <span class="status ${tone}">${esc(q.state)}</span>
              <span class="small muted">${esc(q.source || '')}</span>
              <time datetime="${esc(q.at || '')}">${esc(q.at ? new Date(q.at).toLocaleString('zh-CN') : '')}</time>
              ${point ? `<span class="wrong-point small muted">${esc(point.title)}</span>` : ''}
            </span>
            <span class="wrong-stem"><strong class="question-type">${esc(typeLabel(q.type))}</strong><span class="stem-text">${esc(window.AICore.cleanStem(q.stem))}</span></span>
          </span>
          <span class="wrong-expander small"><span class="wrong-expand">展开解析</span><span class="wrong-collapse">收起解析</span></span>
        </summary>
        <div class="wrong-body">
          ${caseMaterial ? `<div class="material"><strong>${esc(caseMaterial.title)}</strong>${window.AICore.materialHtml(caseMaterial.material)}</div>` : ''}
          <ul class="wrong-options" aria-label="选项">${options}</ul>
          <dl class="review-answers">
            <dt>我的答案</dt><dd>${esc(selected.join('、') || '未记录')}</dd>
            <dt>正确答案</dt><dd>${esc(correct.join('、') || '未记录')}</dd>
            <dt>解析</dt><dd>${esc(q.correctWhy || '该题暂无整体解析。')}${notes(q, noteIds)}</dd>
          </dl>
          ${point ? `<div class="row wrong-actions">
            <a class="btn sm" href="learn-detail.html?id=unit:u-${encodeURIComponent(q.pointId)}">回看讲解</a>
            <a class="btn sm" href="practice.html?point=${encodeURIComponent(q.pointId)}&amp;exclude=${encodeURIComponent(q.id)}">同考点再练</a>
          </div>` : ''}
        </div>
      </details>
    </li>`;
  }

  window.AnswerHistoryView = { item, notes };
})();
