/* 学习目录示例数据。依据《人工智能素养测试平台搭建规划》第 02 节七个模块表。 */
window.APP_DATA = window.APP_DATA || {};

window.APP_DATA.modules = [
  {
    id: 'm1', name: '数字素养及计算思维', short: '数字素养', score: 20, pdfPage: 4,
    points: [
      { id: 'p1-1', title: '计算机组成、操作系统与 TCP/IP' },
      { id: 'p1-2', title: '算法、二进制与数据格式' },
      { id: 'p1-3', title: '数据来源、质量与授权' },
      { id: 'p1-4', title: '数据预处理、标注与知识图谱' }
    ]
  },
  {
    id: 'm2', name: '新兴技术与人工智能生态', short: '新兴技术', score: 10, pdfPage: 5,
    points: [
      { id: 'p2-1', title: '物联网三层架构与大数据 5V' },
      { id: 'p2-2', title: '云服务、区块链与 MaaS' },
      { id: 'p2-3', title: '信息安全三要素与模型工具生态' }
    ]
  },
  {
    id: 'm3', name: '人工智能核心概念与认知', short: '核心概念', score: 25, pdfPage: 6,
    points: [
      { id: 'p3-1', title: '发展历程、学派与强弱人工智能' },
      { id: 'p3-2', title: 'AI、机器学习与深度学习的关系' },
      { id: 'p3-3', title: '模型、算法、训练与推理' },
      { id: 'p3-4', title: '生成式 AI、智能体与人的责任' }
    ]
  },
  {
    id: 'm4', name: '人工智能技术原理与核心应用', short: '技术原理', score: 40, pdfPage: 8,
    points: [
      { id: 'p4-1', title: '三类学习范式与神经网络' },
      { id: 'p4-2', title: '视觉任务、语言任务与 Transformer' },
      { id: 'p4-3', title: '预训练、微调与生成' },
      { id: 'p4-4', title: '检索增强生成的作用与局限' },
      { id: 'p4-5', title: '误报、漏报、幻觉与技术选型' }
    ]
  },
  {
    id: 'm5', name: '人工智能工具与人机协作', short: '工具协作', score: 30, pdfPage: 10,
    points: [
      { id: 'p5-1', title: '提示词设计与生成工具选择' },
      { id: 'p5-2', title: '事实核查、偏见识别与引用核验' },
      { id: 'p5-3', title: '智能体任务分解、规划与工具调用' },
      { id: 'p5-4', title: '人机分工、质量评价与最终修订' }
    ]
  },
  {
    id: 'm6', name: '人工智能伦理、安全与治理', short: '伦理治理', score: 15, pdfPage: 11,
    points: [
      { id: 'p6-1', title: '公平、透明、隐私与知识产权' },
      { id: 'p6-2', title: '学术规范、风险与责任' },
      { id: 'p6-3', title: '授权许可、最小权限、日志与申诉' }
    ]
  },
  {
    id: 'm7', name: '人工智能驱动的创新与未来展望', short: '创新未来', score: 10, pdfPage: 12,
    points: [
      { id: 'p7-1', title: '行业应用、方案评价与方法迁移' },
      { id: 'p7-2', title: '认知外包与独立判断' },
      { id: 'p7-3', title: '具身智能、AGI 趋势与证据' }
    ]
  }
];

/* 同义词搜索：输入 RAG 可定位“检索增强生成”。 */
window.APP_DATA.synonyms = {
  rag: 'p4-4', '检索增强': 'p4-4', '引用核验': 'p5-2', '事实核查': 'p5-2',
  '大模型': 'p4-3', '神经网络': 'p4-1', '五五': 'p2-1', '5v': 'p2-1',
  '权限': 'p6-3', '幻觉': 'p4-5', '提示词': 'p5-1', '智能体': 'p5-3'
};

/* 每个模块生成概览、基础讲解、案例任务、随堂练习四类单元，满足规划第 03 节要求。 */
const unitKinds = [
  { key: 'overview', label: '模块概览', suffix: '概览' },
  { key: 'basic', label: '基础讲解', suffix: '基础讲解' },
  { key: 'case', label: '案例任务', suffix: '案例任务' },
  { key: 'exercise', label: '随堂练习', suffix: '随堂练习' }
];

window.APP_DATA.units = [];
window.APP_DATA.modules.forEach((m) => {
  const first = m.points[0];
  const last = m.points[m.points.length - 1];
  unitKinds.forEach((kind, idx) => {
    const point = idx === 3 ? last : first;
    window.APP_DATA.units.push({
      id: `u-${m.id}-${kind.key}`,
      moduleId: m.id,
      pointId: point.id,
      title: `${m.name} · ${point.title}${kind.suffix}`,
      kind: kind.label,
      status: '已上线',
      goal: `能结合大纲第 ${m.pdfPage} 页的要求，辨认「${point.title}」在真实情境中的作用与边界。`,
      explanation: `本单元围绕「${point.title}」展开。学习时先确认概念定义，再对照材料判断结论是否有证据支持，最后用随堂题检查是否能够在新情境中独立应用。`,
      caseText: m.id === 'm4' && kind.key === 'basic'
        ? '虚构的图书馆通知写明「工作日 8:00 开馆」，模型回答「每天 8:00 开馆」。请比较结论中的时间范围与原文证据是否一致。'
        : `阅读一段关于「${point.title}」的虚构材料，标出其中可以被材料直接支持、需要补充证据、以及超出材料范围的三类表述。`,
      misconception: '常见误解：只要回答中给出了引用或来源，结论就一定可靠。引用存在不等于证据充分。',
      questionId: null
    });
  });
});

window.APP_DATA.unitById = (id) => window.APP_DATA.units.find((u) => u.id === id);
window.APP_DATA.moduleById = (id) => window.APP_DATA.modules.find((m) => m.id === id);
window.APP_DATA.pointById = (id) => {
  for (const m of window.APP_DATA.modules) {
    const p = m.points.find((x) => x.id === id);
    if (p) return { ...p, moduleId: m.id, moduleName: m.name };
  }
  return null;
};
