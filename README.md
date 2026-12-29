# US Options Desk（零费用无人值守美股期权研究与归档工作台）

基于 **GitHub Actions + GitHub Releases (ZSTD Parquet) + DuckDB + GitHub Pages** 构建的 **\$0/月、免绑卡、无人值守** 美股 ETF 期权采集、归档与看板系统。

## 核心能力

- **盘中每 5 分钟自动刷新**：`.github/workflows/intraday.yml` 在美股交易时段自动拉取 27 只主流/行业 ETF 的 Alpaca 指示报价（自动适配美东夏令时/冬令时、节假日与半日市）。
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
