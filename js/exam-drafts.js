(function () {
  const prefix = attemptId => 'ai-pending:' + attemptId;
  const key = (attemptId, questionId) => prefix(attemptId) + ':' + questionId;

  function put(attemptId, questionId, draft) {
    localStorage.setItem(key(attemptId, questionId), JSON.stringify(draft));
  }

  function acknowledge(attemptId, questionId, draftId) {
    const name = key(attemptId, questionId);
    const current = JSON.parse(localStorage.getItem(name) || 'null');
    // 另一标签页可能已经选择了更新的答案。
    if (current?.id === draftId) localStorage.removeItem(name);
  }

  function read(attemptId) {
    const legacyKey = prefix(attemptId);
    let legacy;
    try { legacy = JSON.parse(localStorage.getItem(legacyKey) || sessionStorage.getItem(legacyKey) || 'null'); }
    catch { /* 损坏的旧格式保留，继续读取新存储。 */ }
    const oldItems = Array.isArray(legacy) ? legacy : Array.isArray(legacy?.items) ? legacy.items : [];
    for (const item of oldItems) {
      if (!Array.isArray(item)) continue;
      const [questionId, answer] = item;
      if (!Array.isArray(answer) || localStorage.getItem(key(attemptId, questionId))) continue;
      put(attemptId, questionId, { id: 'legacy-' + questionId, answer });
    }
    if (legacy) {
      localStorage.removeItem(legacyKey);
      sessionStorage.removeItem(legacyKey);
    }
    const start = legacyKey + ':';
    const drafts = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const name = localStorage.key(i);
      if (!name?.startsWith(start)) continue;
      try {
        const draft = JSON.parse(localStorage.getItem(name));
        if (draft?.id && Array.isArray(draft.answer)) drafts.push([name.slice(start.length), draft]);
      } catch { /* 单条浏览器旧记录损坏时保留，其他答案仍可继续。 */ }
    }
    return drafts;
  }

  window.ExamDrafts = { put, acknowledge, read };
})();
