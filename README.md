# US Options Desk（零费用无人值守美股期权研究与归档工作台）

基于 **GitHub Actions + GitHub Releases (ZSTD Parquet) + DuckDB + GitHub Pages** 构建的 **\$0/月、免绑卡、无人值守** 美股 ETF 期权采集、归档与看板系统。

## 核心能力

- **盘中目标每 5 分钟刷新**：`session.yml` 调用 `intraday.yml`， 在美股交易时段自动拉取 27 只主流/行业 ETF 的 Alpaca 指示报价（自动适配美东夏令时/冬令时、节假日与半日市）。
- **每 30 分钟不可变 Parquet 归档**：自动按月创建 GitHub Release（如 `archive-2026-12`），以 ZSTD 压缩 Parquet 永久保存每 30 分钟完整期权链快照（不膨胀 Git 历史）。
- **收盘后增量补采与回测日更**：`.github/workflows/post-close.yml` 每个交易日收盘后自动增量补采 Put/Call/正股日线与分红拆股，并重建 `sector.json` 与 `wheel.json`。
- **失败重试与异常通知**：指数退避重试 + 连续失败/鉴权异常飞书告警 + 故障恢复通知，异常时严格保留上次可用快照。
- **采集与 Web 完全解耦**：静态前端与最新 JSON 通过 GitHub Pages 发布，支持手机/电脑随时远程访问。

## 快速启用（仅需配置 Secrets）

在仓库 **Settings → Secrets and variables → Actions** 中添加以下 Secrets：

| Secret 名称 | 必填 | 用途 |
| :--- | :---: | :--- |
| `APCA_API_KEY_ID` | 必填 | Alpaca Paper API Key ID（免费模拟盘账户即可） |
| `APCA_API_SECRET_KEY` | 必填 | Alpaca Paper API Secret Key |
| `FEISHU_WEBHOOK_URL` | 可选 | 飞书自定义机器人 Webhook（异常告警 + 每日收盘汇总） |
| `FEISHU_WEBHOOK_SECRET` | 可选 | 飞书机器人签名密钥 |

配置完成后，可在 **Actions** 页面手动触发：
1. `Intraday 5m Refresh & 30m Parquet Archive`（勾选 `force=true` 立即拉取首次快照）；
2. `Manual Backfill, Public History & DuckDB Verify`（一键构建 SPY/QQQ/IWM 2019–2025 历史回放与 Alpaca 历史回测）。

## 本地使用 DuckDB 分析云端 Parquet 归档

```bash
pip install -r requirements.txt
export US_OPTIONS_GH_REPO=Nixon-io-dev/us-options-desk
export GITHUB_TOKEN=$(gh auth token)

# 查看归档统计与健康状态
python3 collector/collector.py verify

# 用 DuckDB SQL 直接查询所有 30 分钟历史期权链快照
python3 collector/collector.py query \
  "SELECT date, symbol, count(*) AS contracts, round(avg(iv), 4) AS avg_iv
   FROM read_parquet('{glob}', hive_partitioning=true)
   GROUP BY 1, 2 ORDER BY 1 DESC, 3 DESC LIMIT 20"
```


## 盘中运行与验收

- GitHub Actions 在工作日 UTC 11–20 时的第 17、47 分尝试启动 Session clock and Pages watchdog。按 Alpaca 日历，最早开盘前 3.5 小时进入等待，休市日跳过。按美东 11:30 分为两段，调度与巡检分别运行，每段最多 345 分钟。主分支上的调度用临时令牌的 actions:write 触发工作流，无需常开个人电脑。
- 每个五分钟时段开始 30 秒后请求采集，第 4 分钟巡检 Pages 的状态、快照版本、交易日和最新指示报价。开盘后尚无当日数据、版本不匹配、快照或全市场最新报价超过 10 分钟、读取异常均请求补抓。Actions 中 missed-publication 标红，另看 collect-and-publish 和随后巡检确认恢复。相同时段已成功时重新发布，保留原始归档。原单次采集另在工作日 UTC 13–20 时的第 23 分提供备用触发。
- 定时事件可能延迟或丢失。需要预排某天时，先将独立环境 desk-opening-delay 的等待分钟数设至目标盘前时刻（美东 06:00–09:30 内），再手动运行 Pre-arm session clock。检查等待截止时间和随后的 Session clock 运行。这个预约只生效一次。所有执行均依赖 GitHub，平台整体故障时无法从平台内告警。
- 静态页按已发布的交易日历和设备时间切换开休市，超出日历显示待确认。每 30 秒核对版本，盘中报价或快照超过 10 分钟标红。按美东最近已开盘交易日统计成功的五分钟时段和实际半小时归档，分母为全天计划（正常 78、13，半日 42、7），旧版无采集计数显示破折号。盘后补采不补齐缺失的盘中快照。
- 离线回归可运行 `python3 -m unittest discover -s collector -v` 和 `node --experimental-strip-types web/tests/market.test.mjs`（Node 22.17+）。
