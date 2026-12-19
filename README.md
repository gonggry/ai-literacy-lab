# 人工智能素养学习平台 · AI Literacy Lab

学生可以从一个知识点开始练习，做完后回看错题，也可以在计时器下完成整卷。教师端把导题检查、场次管理和成绩分析串在一起。**原教学题库不公开。**

[下载源码 ZIP](https://github.com/gonggry/ai-literacy-lab/archive/refs/heads/main.zip)　·　[快速开始](#start)　·　[反馈问题](https://github.com/gonggry/ai-literacy-lab/issues)　·　[作者的其他作品](https://gonggry.github.io/#work)

![AI Literacy Lab 学生首页与课程结构](docs/preview.jpg)

<a id="start"></a>

## 在本机运行

安装 [Node.js](https://nodejs.org/) 24 或更新版本。下载 ZIP 并解压，在能看到 `package.json` 的文件夹里打开终端，依次运行下面的命令。

```sh
npm start
```

访问 [127.0.0.1:8080](http://127.0.0.1:8080/)，点 **自由练习**。从“专项练习”开始，再试“个人整卷模考”。打开 [演示说明](http://127.0.0.1:8080/sample.html) 可以了解数据范围。

| 你想做什么 | 入口 |
| --- | --- |
| 浏览 7 个模块、26 个考点 | [学习模块](http://127.0.0.1:8080/learn.html) |
| 体验浏览器内的练习与复盘 | [自由练习](http://127.0.0.1:8080/practice.html) |
| 使用本机 SQLite 服务 | [学生登录](http://127.0.0.1:8080/login.html?api=1) · [教师登录](http://127.0.0.1:8080/login.html?api=1&role=teacher) |

本机演示学生为 `S001`，口令 `demo-S001`。教师为 `T01`，口令 `demo-T01`。只在本机使用，勿用演示配置面向公网。登录后的数据保存在本机，请勿提交数据库和备份。

## 如何换成自己的内容

[演示生成器](data/demo.js) 用虚构的图片标注任务生成 135 道流程测试题，含 12 组案例。它们仅供验证组卷、计时与评分，不能代表课程考试难度。原题、原答案、样卷、学生名单及成绩均未随仓库发布。

教师可在本机从“题库与导题预检”导入有权使用的材料，先检查题型、选项、答案与主考点，再确认写入。静态演示与服务端数据独立，导入后请在服务端模式查看。

[评分和组卷](js/core.js) · [数据库初始化](lib/db.mjs) · [服务端接口](server.mjs)

## 参与开发

运行 `npm test` 检查本地修改，提交前请阅读[贡献指南](CONTRIBUTING.md)。原创代码采用 [MIT 许可](LICENSE)。
