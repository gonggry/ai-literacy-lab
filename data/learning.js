// Short reading prompts for the public demonstration.
(function(d){
  const notes = [
    '整理图片集时，先确定一行代表一张照片还是一次标注。两人标过同一张图，记录数和照片数就可能不同。',
    '比较两种工具时，给它们相同的输入，记录耗时与错误样例，再看哪种更符合任务要求。',
    '可以用留出的照片检验分类效果。模型没见过的照片更接近实际应用时的输入。',
    '分类模型给出标签后，还需要把预测和人工核对结果并排比较，观察错误集中在哪类图像。',
    '请模型从原始记录中抽取字段时，要求它附上对应的行号，便于你逐条复核。',
    '分享示例数据前，先检查照片里的姓名、位置和背景标识。尽量用自己制作的虚构材料。',
    '把项目交给另一组同学，请他们按说明独立跑一遍，记录说明文字里还缺少的条件。'
  ];
  d.pointEvidenceUnits=d.modules.flatMap((m,i)=>m.points.map((p,j)=>({
    id:'u-'+p.id,moduleId:m.id,pointId:p.id,title:p.title,kind:'基础讲解',status:'已上线',
    goal:'联系具体项目理解「'+p.title+'」',explanation:notes[i],
    caseText:'校园植物图像小组准备发布一份练习数据。请从「'+p.title+'」的角度给小组写一条建议。',
    misconception:'要区分原始观测与从观测推导的结论。',caseAnswer:notes[i],
    questionId:null
  })));
  d.units.push(...d.pointEvidenceUnits);
})(window.APP_DATA);
