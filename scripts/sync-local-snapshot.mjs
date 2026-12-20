import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_OUT_DIR = new URL("../data/", import.meta.url);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const FORBIDDEN_PATTERNS = [
  /\/Users\/[^\s"']+/i,
  /\/home\/[^\s"']+/i,
  /[A-Za-z]:\\Users\\[^\s"']+/i,
  /\.gemini\b/i,
  /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|password)\b/i,
  /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/,
  /\bsk-[A-Za-z0-9]{20,}\b/,
];

export function isV4State(state) {
  return (
    state?.schema_version === "v4.0" ||
    state?.params?.strategy_version === "v4_dual_track_fs"
  );
}

export function isV4Verification(record) {
  return (
    record?.verification_version === "v4_close_sell_net" ||
    (Array.isArray(record?.verification_details) &&
      typeof record?.portfolio_net_ret === "number" &&
      Number.isFinite(record.portfolio_net_ret))
  );
}

export function assertNoPrivateLeaks(payload, label = "snapshot") {
  const serialized = typeof payload === "string" ? payload : JSON.stringify(payload);
  for (const pattern of FORBIDDEN_PATTERNS) {
    const match = serialized.match(pattern);
    if (match) {
      throw new Error(`${label} contains forbidden private pattern: ${match[0].slice(0, 32)}`);
    }
  }
}

export function sanitizeState(rawState) {
  if (!rawState || typeof rawState !== "object" || Array.isArray(rawState)) {
    throw new Error("Invalid state.json: expected top-level object");
  }
  const rawHistory = rawState.history;
  if (!rawHistory || typeof rawHistory !== "object" || Array.isArray(rawHistory)) {
    throw new Error("Invalid state.json: missing history object");
  }

  const sortedHistory = {};
  const dates = Object.keys(rawHistory)
    .filter((date) => DATE_RE.test(date))
    .sort((a, b) => a.localeCompare(b));

  for (const date of dates) {
    const rec = rawHistory[date];
    if (!rec || typeof rec !== "object" || Array.isArray(rec)) continue;
    const cloned = structuredClone(rec);
    if (!Array.isArray(cloned.picks)) cloned.picks = [];
    if (!Array.isArray(cloned.avoid_buys)) cloned.avoid_buys = [];
    sortedHistory[date] = cloned;
  }

  const sanitized = {};
  if (typeof rawState.schema_version === "string" && rawState.schema_version.trim()) {
    sanitized.schema_version = rawState.schema_version.trim();
  }
  sanitized.params =
    rawState.params && typeof rawState.params === "object" && !Array.isArray(rawState.params)
      ? structuredClone(rawState.params)
      : {};
  sanitized.history = sortedHistory;

  assertNoPrivateLeaks(sanitized, "state.json");
  return sanitized;
}

export function buildMeta(state, { generatedAt = new Date().toISOString() } = {}) {
  const dates = Object.keys(state.history || {})
    .filter((d) => DATE_RE.test(d))
    .sort((a, b) => a.localeCompare(b));
  const targetDate = dates.at(-1) || null;
  const latest = targetDate ? state.history[targetDate] : null;
  const v4 = isV4State(state);

  const verifiedEntry = [...dates]
    .reverse()
    .map((date) => ({ date, record: state.history[date] }))
    .find(
      ({ record }) =>
        isV4Verification(record) ||
        (typeof record?.win_rate === "number" && Number.isFinite(record.win_rate)),
    );

  let verification;
  if (!verifiedEntry) {
    verification = {
      verified: false,
      previousDate: null,
      verifiedOn: null,
      message: "暂无历史验证记录。",
    };
  } else if (isV4Verification(verifiedEntry.record)) {
    const rec = verifiedEntry.record;
    const portPct = `${rec.portfolio_net_ret >= 0 ? "+" : ""}${(rec.portfolio_net_ret * 100).toFixed(2)}%`;
    const wrPct = `${((rec.win_rate_net ?? 0) * 100).toFixed(1)}%`;
    verification = {
      verified: true,
      verificationVersion: rec.verification_version || "v4_close_sell_net",
      previousDate: verifiedEntry.date,
      verifiedOn: rec.verified_on || null,
      costRate: rec.cost_rate ?? 0.0015,
      winRateNet: rec.win_rate_net ?? null,
      avgNetRet: rec.avg_net_ret ?? null,
      portfolioNetRet: rec.portfolio_net_ret ?? null,
      deployedWeight: rec.deployed_weight ?? null,
      ...(typeof rec.win_rate === "number" && Number.isFinite(rec.win_rate)
        ? { legacyWinRate: rec.win_rate }
        : {}),
      message: `${verifiedEntry.date} 已按 V4 T+1 收盘净收益口径核验：组合净贡献 ${portPct}，净盈利胜率 ${wrPct}。`,
    };
  } else {
    const rec = verifiedEntry.record;
    verification = {
      verified: true,
      verificationVersion: "legacy_high_2pct",
      previousDate: verifiedEntry.date,
      verifiedOn: rec.verified_on || null,
      winRate: rec.win_rate,
      message: `${verifiedEntry.date} 的验证汇总来自本地运行快照。`,
    };
  }

  const meta = {
    generatedAt,
    source: "local-snapshot",
    schemaVersion: state.schema_version || "v3",
    strategy: state.params?.strategy_version || "legacy-v3",
    targetDate,
    historyCount: dates.length,
    latestEngineVersion: latest?.engine_version || "v3",
    latestMode: latest?.mode || (latest?.circuit_breaker_triggered ? "CIRCUIT_BREAKER" : null),
    latestModeLabel: latest?.mode_label || null,
    verification,
    optimization: {
      modeSignal: v4 ? "V4 审计固定参数" : "本地快照",
      params: state.params || {},
      previousDate: null,
    },
    scan: {
      skipped: true,
      reason: v4 ? "同步本地 V4 skill 快照与历史记录" : "同步本地已生成的历史记录与最新快照",
      mode: latest?.mode || null,
      pickCount: Array.isArray(latest?.picks) ? latest.picks.length : 0,
      avoidCount: Array.isArray(latest?.avoid_buys) ? latest.avoid_buys.length : 0,
    },
  };

  assertNoPrivateLeaks(meta, "meta.json");
  return meta;
}

export async function syncLocalSnapshot({
  sourcePath,
  outDir = DEFAULT_OUT_DIR,
  generatedAt = new Date().toISOString(),
}) {
  if (!sourcePath) {
    throw new Error("Missing source path: pass --source <path> or set LOCAL_STATE_PATH");
  }
  const raw = JSON.parse(await readFile(sourcePath, "utf8"));
  const state = sanitizeState(raw);
  const meta = buildMeta(state, { generatedAt });

  const stateOut = outDir instanceof URL ? new URL("state.json", outDir) : resolve(outDir, "state.json");
  const metaOut = outDir instanceof URL ? new URL("meta.json", outDir) : resolve(outDir, "meta.json");
  if (!(outDir instanceof URL)) {
    await mkdir(outDir, { recursive: true });
  }

  await writeFile(stateOut, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  await writeFile(metaOut, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
  return { state, meta };
}

function parseCliArgs(argv) {
  let sourcePath = process.env.LOCAL_STATE_PATH || "";
  let outDir = DEFAULT_OUT_DIR;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if ((arg === "--source" || arg === "-s") && argv[i + 1]) {
      sourcePath = argv[++i];
    } else if ((arg === "--out-dir" || arg === "-o") && argv[i + 1]) {
      outDir = argv[++i];
    } else if (!arg.startsWith("-") && !sourcePath) {
      sourcePath = arg;
    }
  }
  return { sourcePath, outDir };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { sourcePath, outDir } = parseCliArgs(process.argv.slice(2));
  syncLocalSnapshot({ sourcePath, outDir })
    .then(({ meta }) => {
      console.log(JSON.stringify(meta, null, 2));
    })
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
}
