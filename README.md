# 每日 AI 雷达 · 开源好项目自动扫描看板

一个**零密钥、不绑卡、只读公开数据**的定时采集器：在 GitHub Actions 云端定时调用
GitHub Search API（公开仓库元数据），去重、打分、分级、脱敏后，产出静态快照
（JSON + 单文件网页 + 运行报告），并可选择自动发布到 GitHub Pages。

- 不访问任何私有仓库、不使用登录态、不绕过速率限制；
- 不监听任何端口、不连接任何内网或本机服务；
- 只使用 Actions 内置的 `GITHUB_TOKEN`（平台自动注入、作业结束失效），**不需要你配置任何自定义密钥**；
- 不绑信用卡、不产生费用（免费额度内）。

## 目录结构

```
.
├── .github/workflows/radar-fetch.yml   # 定时 + 手动触发工作流
├── scripts/fetch-radar.mjs             # 采集/清洗/打分/脱敏/出页面（零第三方依赖，Node 18+）
└── snapshot/                           # 最近一次运行产物（随包附带一份离线 fixture 样例）
    ├── radar-snapshot.json
    ├── index.html
    └── run-report.json
```

## 一、最快启用（约 3 分钟，需要你本人登录 GitHub 点几下）

1. 登录 GitHub，新建一个 **Public** 仓库（例如 `daily-ai-radar`）。
2. 把本目录**全部内容**上传到仓库根目录：**Add file → Upload files**，
   拖入 `.github`、`scripts`、`snapshot` 三个文件夹与本 README，Commit。
3. 打开仓库 **Actions** 页：首次会出现绿色提示 **“I understand my workflows, go ahead and enable them”**，点它启用工作流。
4. 左侧选择 **Radar fetch (read-only public API)** → 右侧 **Run workflow** → 再点 **Run workflow**。
5. 约 1～3 分钟后运行变绿，在仓库 `snapshot/` 目录即可看到最新的
   `radar-snapshot.json`、`index.html`、`run-report.json`。

> 定时计划：**每天北京时间 07:20**（UTC `23:20`）自动跑一次。GitHub 的定时任务在高负载时
> 可能延迟数分钟到数十分钟，高峰期偶尔会被丢弃；错过时用第 4 步手动补跑即可。

## 二、（可选）发布成公网网页

1. 仓库 **Settings → Pages → Build and deployment → Source** 选择 **GitHub Actions**。
2. 仓库 **Settings → Secrets and variables → Actions → Variables → New repository variable**，
   名称填 `ENABLE_PAGES`，值填 `true`，保存。
3. 再手动 Run workflow 一次；完成后在 **Settings → Pages** 顶部得到
   `https://<用户名>.github.io/<仓库名>/` 网址，手机/电脑可直接打开。

不想开网页也完全不影响：`snapshot/index.html` 下载到本地双击即可查看（数据内嵌、可离线）。

## 三、免费额度与分钟数（以 GitHub 官方计费页为准）

| 仓库类型 | Actions 分钟数 | 本作业预估消耗 |
|---|---|---|
| **Public 公开仓** | 标准 runner 分钟**免费**（合规使用前提下） | 每次约 1～3 分钟，每天 1 次 |
| **Private 私有仓** | 免费账户每月 **2000 分钟**（ubuntu 为 1 倍倍率） | 每天 1 次约 **30～90 分钟/月**，远低于 2000 |

- API 限额：Actions 内置 `GITHUB_TOKEN` 调用 Search API 为 **30 次/分钟**，
  本作业固定 10 组查询、组间间隔 2.5 秒，余量充足；未认证的本地直连为 10 次/分钟，脚本仍可运行但可能触发限流（会如实记录并跳过该组，不影响其他组）。
- 存储：每次快照约数百 KB，提交到 Git 历史增长很慢，免费存储额度充足；如长期运行可后续改为只保留最近 N 份（本期不做）。
- 公开仓合规：仅采集公开元数据、低频访问、带 User-Agent、遵守 GitHub API 条款，不做任何绕过/爬取私有数据的行为。

## 四、它怎么打分（可解释规则，v0.1-draft，仅用于排序）

- **S/A/B 等级**：Star 量级（对数计分）+ 最近活跃（45/180 天内有推送）+ 许可宽松度
  + 雷达关键词命中（agent/llm/mcp/automation/voice/rag 等）+ 社区健康度（Fork/Star、Issue 比例），满分 100，
  `≥75` 为 S、`≥55` 为 A、其余 B。
- **许可灯**：宽松协议（MIT/Apache-2.0/BSD/ISC 等）为绿；Copyleft（GPL/AGPL/LGPL/MPL 等）或其他为黄；无许可为红。
- 同一仓库被多组查询命中会**去重合并**并记录命中的查询口径。
- 评分只用于线索排序，**不构成投资、采购或法律建议**；许可以仓库 LICENSE 原文为准。

## 五、本地测试（不依赖 GitHub 网络）

```bash
# 1) 离线 fixture：用任意一份同结构 radar.json 跑完整“清洗→打分→出 JSON/网页/报告”链路
node scripts/fetch-radar.mjs --fixture=./radar.json

# 2) 在线冒烟：只抓 1 组查询、每组 5 条，不写文件（验证网络与鉴权）
node scripts/fetch-radar.mjs --dry-run
```

> 说明：在部分受限网络环境下本机直连 `api.github.com` 可能超时（2026-12-28 实测本机出口超时，
> 脚本按设计记录 `GitHub API 超时` 并以非零码退出，**不会伪造抓取成功**）。
> GitHub Actions 的云端 runner 位于海外网络，通常可直接访问；首次以 Actions 实际运行为准。

## 六、边界

- 本包是**独立只读采集器**，不调用、不修改、不重启任何本机正在运行的雷达或看板服务；
- 不读取任何本机密钥/登录态文件，不做公网入站监听，不连接内网；
- 采集结果仅含公开信息，仍会对邮箱、手机号、常见密钥形态、私钥块做脱敏兜底。
