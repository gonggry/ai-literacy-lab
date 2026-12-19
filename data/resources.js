/* 课程与资料只收录一次。points 为考点编号与该考点的选学建议。 */
window.APP_DATA = window.APP_DATA || {};

window.APP_DATA.resourceFormats = {
  course: '在线课程',
  video: '视频教程',
  reading: '图文资料',
  interactive: '动手实验'
};

window.APP_DATA.courseResources = [
  {
    title: '计算思维与人工智能：问题求解视角', source: '浙江大学 · 中国大学MOOC', format: 'course',
    url: 'https://www.icourse163.org/course/ZJU-1472836187',
    guide: '从计算机系统、信息表示和算法三篇入手，练习把日常任务拆成可执行步骤。', access: '中文 · 部分学习功能需登录',
    points: { 'p1-1': '看「计算机系统与程序设计基础」，区分处理器、存储器与操作系统。', 'p1-2': '看「信息表示与数据组织」「算法与问题求解策略」，重点是二进制表示和问题分解。' }
  },
  {
    title: '生成式人工智能导论', source: '李宏毅（课程）· 哔哩哔哩', format: 'video',
    url: 'https://www.bilibili.com/video/BV1aH4y1L7o9/',
    guide: '看第 1 讲「生成式 AI 是什么」和第 2 讲，比较聊天模型与使用工具的系统。', access: '中文',
    points: { 'p3-4': '看第 1、2 讲，对比生成内容、调用工具和执行任务这三种能力。', 'p4-3': '从第 1 讲的例子理解文本如何生成，再区分模型的训练和使用。' }
  },
  {
    title: '人工智能通识基础（大模型篇）', source: '浙江大学 · 智慧高教／智慧树', format: 'course',
    url: 'https://higher.smartedu.cn/course/agc3/69b2809bf74ce762ce35218e?type=training',
    guide: '选看第 7–12 章，覆盖智能体、提示词、信息辨别和人机协同。', access: '中文 · 学习需平台账号',
    points: { 'p3-4': '看第 4、7 章，分别说明大模型的能力边界和智能体的基本特点。', 'p5-1': '看第 8 章，把同一任务的提示词补全为目标、背景、约束和输出要求。', 'p5-2': '看第 9 章，练习把生成内容中的事实主张逐条对应到可核验的来源。', 'p5-3': '看第 7 章，弄清角色设定、任务拆解和工具调用各自的作用。', 'p5-4': '看第 11、12 章，区分模型可承担的环节与需要由人确认的决定。', 'p6-2': '看第 10 章，重点是学习和科研中的 AI 使用规范。', 'p7-2': '选看第 9.2 和第 11.1 节，练习先独立判断，再用工具查证。' }
  },
  {
    title: '知识库和检索增强生成（RAG）', source: '阿里云百炼文档', format: 'reading',
    url: 'https://help.aliyun.com/zh/model-studio/rag/concepts',
    guide: '先读知识库与检索的基本概念，再顺着文档、片段、查询和生成梳理流程。', access: '简体中文 · 文档可直接读',
    points: { 'p4-4': '把检索到的文档、模型收到的上下文和生成的答案画成三个环节，标出哪些地方需要核对。' }
  },
  {
    title: 'AI 通识课与实训', source: '浙江大学 · 智海 Mo', format: 'interactive',
    url: 'https://mo.zju.edu.cn/?home=1',
    guide: '在通识实训中选一个入门案例，记录输入、训练条件、输出与验证。', access: '中文 · 实训需登录',
    points: { 'p4-1': '选一个分类或神经网络的入门实验，记录训练时用了什么数据、怎样检查结果。', 'p7-1': '选一个应用实训，按需求、数据、模型和评价结果整理记录。' }
  },
  {
    title: '精品课程作品展示', source: '大学生 AI+信息素养大赛网站', format: 'course',
    url: 'https://csc.xxsuyang.com/study?type=2',
    guide: '可在目录中找 AIGC 入门、数据清洗、智能体和科研诚信主题。', access: '中文 · 目录公开，观看需单独登录',
    points: { 'p1-4': '在目录中找「用DeepSeek做数据清洗」，观察示例如何检查缺失、重复和格式问题。', 'p3-4': '在目录中找「零基础入门AIGC，先搞懂这5个问题」，了解生成内容的常见形式。', 'p5-3': '在目录中找「用智谱清言做智能体，界面可以定制」，观察任务设定与工具选择。', 'p6-2': '在目录中找科研诚信课程，并对照本站权威文件中的中科院原文。' }
  },
  {
    title: '计算机网络体系结构概述', source: '湖科大教书匠 · 哔哩哔哩', format: 'video',
    url: 'https://www.bilibili.com/video/BV1et411f7aa/',
    guide: '通过分层示意图认识网络各层解决的问题，对照理解 TCP/IP 的分工。', access: '中文',
    points: { 'p1-1': '重点看体系结构的层次对照图，试着用一次网页访问解释各层分工。' }
  },
  {
    title: '物联网工程导论', source: '哈尔滨工程大学 · 中国大学MOOC', format: 'course',
    url: 'https://www.icourse163.org/course/HRBEU-1002014002',
    guide: '先学物联网体系结构，再用智能交通场景区分感知、传输和应用。', access: '中文 · 部分学习功能需登录',
    points: { 'p2-1': '选学物联网概述与体系结构，判断传感器、通信网关和业务系统分别在哪一层。' }
  },
  {
    title: '人工智能：模型与算法', source: '浙江大学 · 中国大学MOOC', format: 'course',
    url: 'https://www.icourse163.org/course/ZJU-1003377027',
    guide: '先看人工智能概述，再沿统计机器学习、神经网络和强化学习了解各种方法。', access: '中文 · 部分学习功能需登录',
    points: { 'p3-1': '看人工智能概述，比较符号主义、连接主义和行为主义各自关注的问题。', 'p3-2': '比较统计机器学习与神经网络相关章节，梳理人工智能、机器学习、深度学习的层级。', 'p4-1': '选看统计机器学习、神经网络和强化学习，比较训练信号和典型应用。' }
  },
  {
    title: '但什么是神经网络？', source: '3Blue1Brown（原作）· 哔哩哔哩中配', format: 'video',
    url: 'https://www.bilibili.com/video/BV1Mz8G6FEdf/',
    guide: '用手写数字识别的动画理解输入、隐藏层、输出与权重。', access: '中文配音',
    points: { 'p4-1': '先看手写数字如何表示为输入，再观察隐藏层和输出层各做了什么。' }
  },
  {
    title: '人工智能高质量数据集建设指南', source: '中国信息通信研究院', format: 'reading',
    url: 'https://www.caict.ac.cn/english/research/whitepapers/202509/P020250924572568826648.pdf',
    guide: '跳读数据采集、数据清洗和标注部分，理解质量检查在训练前的作用。', access: '中文 · PDF',
    points: { 'p1-3': '浏览数据采集和质量要求，列出检查来源、覆盖范围和授权时需要记录的内容。', 'p1-4': '比较清洗、标注和质量评估分别处理的是什么问题。' }
  },
  {
    title: '知识图谱导论', source: '浙江大学 · 中国大学MOOC', format: 'course',
    url: 'https://www.icourse163.org/course/ZJU-1464119172',
    guide: '选择知识表示与知识图谱概述，读懂实体、关系和三元组。', access: '中文 · 部分学习功能需登录',
    points: { 'p1-4': '看知识图谱的基本概念，把一条人物与事件之间的事实改写成实体—关系—实体。' }
  },
  {
    title: '什么是大数据？', source: 'IBM Think', format: 'reading',
    url: 'https://www.ibm.com/cn-zh/think/topics/big-data',
    guide: '读大数据的 5V 小节，把每个 V 和一个具体的数据问题对应起来。', access: '简体中文',
    points: { 'p2-1': '看「大数据的五个 V」，区分规模、速度、多样性、真实性和价值。' }
  },
  {
    title: '云计算基础：云服务类型', source: 'Microsoft Learn', format: 'reading',
    url: 'https://learn.microsoft.com/zh-cn/training/modules/describe-cloud-service-types/',
    guide: '比较 IaaS、PaaS、SaaS 中服务商与使用者各自管理的部分。', access: '简体中文',
    points: { 'p2-2': '完成 IaaS、PaaS、SaaS 三节，用虚拟机、托管开发环境、在线软件做对照。' }
  },
  {
    title: '区块链技术与应用', source: '西南交通大学 · 中国大学MOOC', format: 'course',
    url: 'https://www.icourse163.org/course/SWJTU-1207109825',
    guide: '选学分布式账本、共识和智能合约，思考上链记录能支持什么判断。', access: '中文 · 部分学习功能需登录',
    points: { 'p2-2': '看基础概念中账本、共识和智能合约的分工，比较记录一致性和原始数据真实性。' }
  },
  {
    title: '信息安全的三个基本目标', source: 'IBM Think', format: 'reading',
    url: 'https://www.ibm.com/cn-zh/think/topics/information-security',
    guide: '辨认保密性、完整性和可用性，分别分析哪些风险会破坏它们。', access: '简体中文',
    points: { 'p2-3': '先读 CIA 三要素定义，再判断文件泄露、内容被改和服务中断分别影响哪一项。' }
  },
  {
    title: '通义千问模型卡示例', source: '魔搭社区 · Qwen', format: 'reading',
    url: 'https://modelscope.cn/models/Qwen/Qwen2.5-0.5B-Instruct',
    guide: '查看模型说明、许可证和使用示例，练习读懂一个实际的模型卡。', access: '部分说明为英文 · 运行需账号或本地环境',
    points: { 'p2-3': '找出模型是什么、由谁发布、有什么用途，以及运行时用到哪些开发工具。', 'p6-3': '核对模型卡里的许可证，再区分模型文件、代码和训练数据各自的授权。' }
  },
  {
    title: '机器学习与人工智能', source: '浙江大学 · 中国大学MOOC', format: 'course',
    url: 'https://www.icourse163.org/course/-1206689820?tid=1464082448',
    guide: '从机器学习基础与典型案例入手，认识训练、预测及不同学习方式。', access: '中文 · 部分学习功能需登录',
    points: { 'p3-2': '看机器学习与人工智能、深度学习的关系，各举一个例子。', 'p3-3': '区分数据准备、模型训练和用模型提供预测。', 'p4-1': '选看不同学习方式，比较分类、聚类和基于反馈作决策。' }
  },
  {
    title: '神经网络交互实验', source: 'TensorFlow Playground', format: 'interactive',
    url: 'https://playground.tensorflow.org/',
    guide: '尝试切换数据分布和隐藏层，观察训练误差与测试结果如何改变。', access: '英文界面 · 可直接操作',
    points: { 'p3-3': '点击运行观察训练，再用测试损失理解已有模型在新数据上的表现。', 'p4-1': '只改变一项设置并观察分类边界，比较简单网络和多一层的网络。' }
  },
  {
    title: '计算机视觉概念简介', source: 'Microsoft Learn', format: 'reading',
    url: 'https://learn.microsoft.com/zh-cn/training/modules/introduction-computer-vision/',
    guide: '用同一张照片对照图像分类和目标检测各自要输出什么。', access: '简体中文',
    points: { 'p4-2': '看图像分类与对象检测，比较整图标签和位置框两种输出。' }
  },
  {
    title: '注意力机制：从例子读懂 Transformer 的核心思路', source: '跟李沐学 AI · 哔哩哔哩', format: 'video',
    url: 'https://www.bilibili.com/video/BV1264y1i7R1/',
    guide: '先看注意力机制的直觉和示例，理解模型怎样从输入中挑出更相关的信息。', access: '中文 · 进阶可选',
    points: { 'p4-2': '先看注意力的直觉部分，再到同系列选看 Transformer 相关章节。' }
  },
  {
    title: '大语言模型的基本原理与训练', source: '北京理工大学 · 国家高等教育智慧教育平台', format: 'course',
    url: 'https://higher.smartedu.cn/course/lmc/6800543858a122fb4a97e084',
    guide: '按讲次了解大语言模型与训练，结合课堂讲解区分预训练、微调和生成。', access: '中文 · 学习功能可能需登录',
    points: { 'p4-3': '选学大模型原理与训练部分，比较预训练、微调和使用模型作答的区别。' }
  },
  {
    title: '分类评估：混淆矩阵、精确率与召回率', source: '阿里云 PAI 文档', format: 'reading',
    url: 'https://help.aliyun.com/zh/pai/multiclass-classification-evaluation',
    guide: '从指标准确代表的含义入手，再对照混淆矩阵理解漏报与误报。', access: '简体中文 · 文档可直接读',
    points: { 'p4-5': '读混淆矩阵、精确率和召回率的说明，写出漏查和误报各自影响哪个指标。' }
  },
  {
    title: '负责任地使用生成式 AI', source: 'Microsoft Learn', format: 'course',
    url: 'https://learn.microsoft.com/zh-cn/training/educator-center/instructor-materials/classroom-toolkit-unlock-generative-ai-safely-responsibly',
    guide: '用教学场景理解生成内容的核验、个人信息保护和人的最终责任。', access: '简体中文',
    points: { 'p5-2': '选读辨别和评价生成结果的材料，练习追踪一个具体主张的原始出处。', 'p5-4': '阅读场景示例，列出工具可协助的部分和需要人工判断的部分。', 'p7-2': '先自己形成判断，再对照工具建议找遗漏，最后写出自己的依据。' }
  },
  {
    title: '人工智能伦理与安全', source: '浙江大学 · 中国大学MOOC', format: 'course',
    url: 'https://www.icourse163.org/course/ZJU-1472843185',
    guide: '从公平、隐私和责任案例入手，分析技术结果之外的影响与补救措施。', access: '中文 · 部分学习功能需登录',
    points: { 'p6-1': '选学公平、隐私和人工智能伦理相关内容，列出受影响者与需要解释的决定。', 'p6-2': '阅读伦理治理案例，比较能自动处理的任务和应由人复核的任务。' }
  },
  {
    title: 'AI 系统的标识、访问和最低权限', source: 'Microsoft Learn', format: 'reading',
    url: 'https://learn.microsoft.com/zh-cn/security/zero-trust/catalog-ai-defense-capabilities/identity-access-least-privilege',
    guide: '了解为何给系统分配权限时要考虑任务、身份和数据访问范围。', access: '简体中文',
    points: { 'p6-3': '看「最低权限」和访问管理部分，判断一个资料查询工具为什么只需要读取授权资料。' }
  },
  {
    title: '人工智能通识课与「人工智能 + X」', source: '国家高等教育智慧教育平台', format: 'course',
    url: 'https://higher.smartedu.cn/ai2026',
    guide: '在「人工智能 + X」选择一个专业方向，比较数据、评价指标和人的责任。', access: '中文 · 学习需平台账号',
    points: { 'p7-1': '挑选与本专业有关的课程，记录它解决的问题、使用的数据和验证结果的方法。' }
  },
  {
    title: '人工智能导论', source: '浙江大学 · 国家高等教育智慧教育平台', format: 'course',
    url: 'https://higher.smartedu.cn/course/agc3/69c4aba10976b58e126c75b8',
    guide: '选看人工智能历史、AI＋科学工程与人文社科，观察同一技术在不同场景中的分工。', access: '中文 · 学习需平台账号',
    points: { 'p3-1': '选看人工智能历史与发展脉络。', 'p4-1': '选看传统机器学习、深度学习或强化学习。', 'p7-1': '选看人工智能赋能科学工程与人文社科，记录每个案例的目标和验证方法。' }
  },
  {
    title: 'AI 预测蛋白质结构：2024 年诺贝尔化学奖报道', source: '中国科学院网站 · 新闻', format: 'reading',
    url: 'https://www.cas.cn/kj/202410/t20241010_5035530.shtml',
    guide: '阅读 2024 年诺贝尔化学奖的中文解读，理解计算预测与实验验证的关系。', access: '中文',
    points: { 'p7-1': '关注蛋白质结构预测部分，写出模型输出和科学验证分别负责什么。' }
  },
  {
    title: '具身智能及其对人工智能未来发展的影响', source: '孙富春（主讲）· 哔哩哔哩', format: 'video',
    url: 'https://www.bilibili.com/video/BV1mpfFYPEME/',
    guide: '把具身智能拆成感知、决策、行动和环境反馈，比较演示与实际能力。', access: '中文',
    points: { 'p7-3': '结合演讲中的机器人场景，说明身体和环境反馈为何影响智能表现。' }
  },
  {
    title: '具身智能发展报告', source: '中国信息通信研究院', format: 'reading',
    url: 'https://www.caict.ac.cn/kxyj/qwfb/bps/202408/P020240830312499650772.pdf',
    guide: '选读概念、应用和发展展望，区分实际应用案例与仍在研究的方向。', access: '中文 · PDF',
    points: { 'p7-3': '先找具身智能的能力和应用，再用案例指出哪些能力已经展示、哪些有待更广泛验证。' }
  }
];

/* 政策、伦理框架和校外规范统一从这里链接。 */
window.APP_DATA.authorities = [
  { name: '《中华人民共和国个人信息保护法》', url: 'https://www.cac.gov.cn/2021-08/20/c_1631050028355286.htm' },
  { name: '《生成式人工智能服务管理暂行办法》', url: 'https://www.gov.cn/zhengce/zhengceku/202307/content_6891752.htm' },
  { name: '《人工智能拟人化互动服务管理暂行办法》', url: 'https://www.cac.gov.cn/2026-04/10/c_1777558395078289.htm' },
  { name: '《关于在科研活动中规范使用人工智能技术的诚信提醒》', url: 'https://www.cas.cn/sygz/202409/t20240910_5031186.shtml' },
  { name: '《上海交通大学关于在教育教学中使用 AI 的规范》（试行）', url: 'https://plan.sjtu.edu.cn/info/1025/4295.htm' },
  { name: '《学术出版中 AIGC 使用边界指南 3.0》', url: 'https://research.bjmu.edu.cn/kycx/0a2253cf83e34201b07578de02cb743a.htm' },
  { name: '《新一代人工智能伦理规范》', url: 'https://www.most.gov.cn/kjbgz/202109/t20210926_177063.html' },
  { name: '《人工智能生成合成内容标识办法》', url: 'https://www.cac.gov.cn/2025-03/14/c_1743654684782215.htm' },
  { name: '《人工智能应用伦理安全指引 1.0》', url: 'https://www.cac.gov.cn/rootimages/uploadimg/1781191242772713/1781191242772713.pdf' }
];
