#!/usr/bin/env node
/**
 * Comparison Report Generator (JSON + Markdown) for Z506 First-Paint Observation.
 *
 * Rules (SPEC 194-205 / Z506):
 * - Reports min / median / max distributions over >=5 rounds per label.
 * - Separately lists explicit lazy-loaded features (never counted as missing auto-ready).
 * - Records per-round environment consistency (same host, same Chromium version, plugin set).
 * - NEVER outputs "提速 X%" or single-run speedup claims.
 * - If the official side has not booted, explicitly declares "官版未启动，对照未完成"
 *   and publishes the verified aiapp-core single-side baseline.
 *
 * Usage:
 *   node tools/first-paint-observe/compare-report.mjs \
 *     --aiapp-core /tmp/z506-compare/aiapp-core.json \
 *     [--official /tmp/z506-compare/official.json] \
 *     [--official-not-ready-reason "..."] \
 *     --out-dir /tmp/z506-compare
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  EXPLICIT_LAZY_PLUGINS,
  METRIC_DEFINITIONS,
  PINNED_UPSTREAM,
  WEB_PROFILE_DENOMINATOR,
} from './metrics-definition.mjs';

function parseArgs(argv) {
  const opts = {
    aiappCorePath: null,
    officialPath: null,
    officialNotReadyReason: null,
    outDir: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--aiapp-core') {
      opts.aiappCorePath = argv[++i] ?? null;
    } else if (arg === '--official') {
      opts.officialPath = argv[++i] ?? null;
    } else if (arg === '--official-not-ready-reason') {
      opts.officialNotReadyReason = argv[++i] ?? null;
    } else if (arg === '--out-dir') {
      opts.outDir = argv[++i] ?? null;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!opts.aiappCorePath) {
    throw new Error('Missing required option: --aiapp-core <path>');
  }
  if (!opts.outDir) {
    throw new Error('Missing required option: --out-dir <dir>');
  }
  return opts;
}

function fmtDist(dist) {
  if (!dist || dist.validCount === 0) {
    return 'N/A';
  }
  return `${dist.min} / ${dist.median} / ${dist.max} (${dist.validCount}/${dist.totalRounds})`;
}

function checkEnvironmentConsistency(aiappReport, officialReport) {
  const aiHost = aiappReport.environment.host;
  const aiBrowser = aiappReport.environment.browser;

  const base = {
    pinnedUpstream: PINNED_UPSTREAM,
    sharedDenominator: WEB_PROFILE_DENOMINATOR,
    sameMachine: officialReport ? aiHost.hostname === officialReport.environment.host.hostname && aiHost.platform === officialReport.environment.host.platform && aiHost.arch === officialReport.environment.host.arch : null,
    sameBrowserVersion: officialReport ? aiBrowser.product === officialReport.environment.browser.product && aiBrowser.revision === officialReport.environment.browser.revision : null,
    sameViewportAndCachePolicy: officialReport
      ? aiappReport.environment.viewport.width === officialReport.environment.viewport.width &&
        aiappReport.environment.viewport.height === officialReport.environment.viewport.height &&
        aiappReport.environment.cacheDisabled === officialReport.environment.cacheDisabled
      : null,
    pluginSetAlignment: {
      sharedSixLayerDenominator: true,
      runtimeLoadedSetIdentical: false,
      explanation:
        'Both sides reference the pinned dsh-v0.2.2-rc.4 (3f321d32bfe382212a8ed8785c1d47a5a300aa23) 6-layer Web profile denominator (202 rows: 10 active, 163 deferred, 29 disabled, 36 offline-excluded). However, aiapp-core standard-consumer currently mounts the official-web-profile-adapter reference harness (static shell + inventory-summary + official DraftEditor/ui-renderer/Cordis view + on-demand workerd composer host; officialCompatibilityClaim=false), whereas the official side boots the full upstream dsh --profile web browser roster under offline-safety patch. Runtime plugin sets are explicitly declared per round without claiming equivalence.',
    },
    aiappCoreEnv: aiappReport.environment,
    officialEnv: officialReport ? officialReport.environment : null,
  };

  return base;
}

function buildMarkdown(comparison) {
  const lines = [];
  const ai = comparison.sides['aiapp-core'];
  const off = comparison.sides.official;

  lines.push('# Z506 首屏对照报告（aiapp-core vs 官版 dsh-v0.2.2-rc.4）');
  lines.push('');
  lines.push(`- **生成时间**：${comparison.generatedAt}`);
  lines.push(`- **锁定上游基线**：\`${PINNED_UPSTREAM.tag}\` / \`${PINNED_UPSTREAM.commit}\``);
  lines.push(`- **对照状态**：${comparison.statusHeadline}`);
  if (comparison.officialNotReadyReason) {
    lines.push(`- **官版侧状态说明**：${comparison.officialNotReadyReason}`);
  }
  lines.push(`- **结论纪律**：按 SPEC 194-205，本报告仅给多轮分布（min / median / max）与可观察证据，不做单次耗时结论，不写「提速 X%」类表述。`);
  lines.push('');

  lines.push('## 1. 指标定义（与观测脚本一致）');
  lines.push('');
  lines.push(`- **T_meaningful_content**：${METRIC_DEFINITIONS.T_meaningful_content.aiappCoreCriteria}（aiapp-core）；${METRIC_DEFINITIONS.T_meaningful_content.officialCriteria}（official）。`);
  lines.push(`- **T_first_edit**：${METRIC_DEFINITIONS.T_first_edit.criteria}`);
  lines.push(`- **T_auto_ready**：${METRIC_DEFINITIONS.T_auto_ready.criteria}`);
  lines.push('');

  lines.push('## 2. 三项核心指标分布（单位：ms，格式：`min / median / max (有效轮数/总轮数)`）');
  lines.push('');
  lines.push('| Label | 轮数 | T_meaningful_content (ms) | T_interactive_view_visible (ms) | T_first_edit (ms) | T_auto_ready (ms) | T_auto_settled_with_failures (ms) | Auto-Ready / First-Edit 状态 | 安全约束 |');
  lines.push('| --- | ---: | --- | --- | --- | --- | --- | --- | --- |');

  const formatSideRow = (label, side) => {
    if (!side || !side.available) {
      return `| \`${label}\` | 0 | 未运行（官版未启动） | 未运行 | 未运行 | 未运行 | 未运行 | 未运行 | N/A |`;
    }
    const s = side.summary;
    const ar = s.statusCounts.autoReady;
    const fe = s.statusCounts.firstEdit;
    const statusText = `auto(ok=${ar.ready},fail=${ar.explicit_failure},to=${ar.timeout}); edit(ok=${fe.ready},fail=${fe.explicit_failure},to=${fe.timeout})`;
    const safety = `${s.allRoundsZeroExternalRequests ? '0外联' : '存在外联'} / ${s.allRoundsZeroPostTypeMutationRequests !== false ? '0输入触发写请求' : '存在输入写请求'} / ${fe.ready > 0 ? (s.allRoundsUndoReverted ? 'Undo还原' : 'Undo异常') : '无输入(编辑器未可编辑)'}`;
    return `| \`${label}\` | ${side.roundsRequested} | ${fmtDist(s.T_meaningful_content_ms)} | ${fmtDist(s.T_interactive_view_visible_ms)} | ${fmtDist(s.T_first_edit_ms)} | ${fmtDist(s.T_auto_ready_ms)} | ${fmtDist(s.T_auto_settled_with_failures_ms)} | ${statusText} | ${safety} |`;
  };

  lines.push(formatSideRow('aiapp-core', ai));
  lines.push(formatSideRow('official', off));
  lines.push('');

  lines.push('### 辅助 CDP / Performance API 分布（零点击子轮，单位：ms，`min / median / max`）');
  lines.push('');
  lines.push('| Label | First Paint | First Contentful Paint | DOMContentLoaded | Load |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const [label, side] of [
    ['aiapp-core', ai],
    ['official', off],
  ]) {
    if (!side || !side.available) {
      lines.push(`| \`${label}\` | N/A | N/A | N/A | N/A |`);
    } else {
      const cdp = side.summary.auxiliaryCdp;
      lines.push(
        `| \`${label}\` | ${fmtDist(cdp.firstPaintMs)} | ${fmtDist(cdp.firstContentfulPaintMs)} | ${fmtDist(cdp.domContentLoadedMs)} | ${fmtDist(cdp.loadEventEndMs)} |`,
      );
    }
  }
  lines.push('');

  lines.push('## 3. 显式懒加载清单（单独记录，不计入 T_auto_ready 漏加载）');
  lines.push('');
  lines.push('| 归属侧 | 插件 / 功能 ID | 类别 | 触发条件 | 观测核验规则 |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const item of EXPLICIT_LAZY_PLUGINS['aiapp-core']) {
    lines.push(`| \`aiapp-core\` | \`${item.id}\` | \`${item.kind}\` | ${item.trigger} | ${item.verificationRule} |`);
  }
  for (const item of EXPLICIT_LAZY_PLUGINS.official) {
    lines.push(`| \`official\` | \`${item.id}\` | \`${item.kind}\` | ${item.trigger} | ${item.verificationRule} |`);
  }
  lines.push('');

  lines.push('## 4. 环境与插件集合一致性声明');
  lines.push('');
  const ec = comparison.environmentConsistency;
  lines.push(`- **主机**：\`${ec.aiappCoreEnv.host.hostname}\`（${ec.aiappCoreEnv.host.platform}/${ec.aiappCoreEnv.host.arch}，Linux ${ec.aiappCoreEnv.host.osRelease}，${ec.aiappCoreEnv.host.cpuCount} vCPU，Node ${ec.aiappCoreEnv.host.nodeVersion}）`);
  lines.push(`- **浏览器**：\`${ec.aiappCoreEnv.browser.product}\`（revision \`${ec.aiappCoreEnv.browser.revision}\`，viewport ${ec.aiappCoreEnv.viewport.width}x${ec.aiappCoreEnv.viewport.height}，cacheDisabled=${ec.aiappCoreEnv.cacheDisabled}）`);
  lines.push(`- **同机核验**：${ec.sameMachine === null ? '仅 aiapp-core 单侧运行（官版未启动）' : String(ec.sameMachine)}`);
  lines.push(`- **同浏览器版本核验**：${ec.sameBrowserVersion === null ? '仅 aiapp-core 单侧运行（官版未启动）' : String(ec.sameBrowserVersion)}`);
  lines.push(`- **共享 6 层 Web Profile 分母**：\`${WEB_PROFILE_DENOMINATOR.layers.join(' + ')}\`（effective=${WEB_PROFILE_DENOMINATOR.totalEffectiveRows}，active=${WEB_PROFILE_DENOMINATOR.counts.active}，deferred=${WEB_PROFILE_DENOMINATOR.counts.deferred}，disabled=${WEB_PROFILE_DENOMINATOR.counts.disabled}，offlineExcluded=${WEB_PROFILE_DENOMINATOR.counts.offlineExcluded}，\`session-query-sqlite=${WEB_PROFILE_DENOMINATOR.sessionQuerySqliteTag}\`）`);
  lines.push(`- **运行期插件集合诚实声明**：${ec.pluginSetAlignment.explanation}`);
  lines.push('');

  lines.push('## 5. 每轮明细');
  lines.push('');
  for (const [label, side] of [
    ['aiapp-core', ai],
    ['official', off],
  ]) {
    lines.push(`### ${label}`);
    lines.push('');
    if (!side || !side.available) {
      lines.push(`官版未启动，对照未完成（${comparison.officialNotReadyReason ?? '无官版输入'}）。`);
      lines.push('');
      continue;
    }
    lines.push('| Round | T_meaningful_content (ms) | T_interactive_view_visible (ms) | T_first_edit (ms) | T_auto_ready (ms) | T_auto_settled_with_failures (ms) | Auto-Ready Status | First-Edit Status | JS Modules (HTTP 200) | Explicit Failures | Host / Browser |');
    lines.push('| ---: | ---: | ---: | ---: | ---: | ---: | --- | --- | ---: | ---: | --- |');
    for (const r of side.rounds) {
      const failCount = Array.isArray(r.zeroInputPass.explicitFailures)
        ? r.zeroInputPass.explicitFailures.length
        : 0;
      lines.push(
        `| ${r.round} | ${r.metrics.T_meaningful_content_ms ?? 'N/A'} | ${r.metrics.T_interactive_view_visible_ms ?? 'N/A'} | ${r.metrics.T_first_edit_ms ?? 'N/A'} | ${r.metrics.T_auto_ready_ms ?? 'N/A'} | ${r.metrics.T_auto_settled_with_failures_ms ?? 'N/A'} | \`${r.statuses.autoReadyStatus}\` | \`${r.statuses.firstEditStatus}\` | ${r.zeroInputPass.networkEvidence.completedJsRequestCount} | ${failCount} | ${r.environmentConsistency.hostname} / ${r.environmentConsistency.browserProduct} |`,
      );
    }
    const sampleFailures = side.rounds[0]?.zeroInputPass?.explicitFailures ?? [];
    if (sampleFailures.length > 0) {
      lines.push('');
      lines.push(`> **${label} 显式失败证据（Round 1 样本，按 SPEC 205 不计入完整就绪）**：`);
      for (const f of sampleFailures) {
        lines.push(`> - ${String(f).replace(/\s+/g, ' ').trim()}`);
      }
    }
    const sampleEditReason = side.rounds[0]?.firstEditPass?.firstEditReason ?? null;
    if (side.rounds[0]?.statuses?.firstEditStatus !== 'ready' && sampleEditReason) {
      lines.push('');
      lines.push(`> **${label} 首次编辑状态说明**：${String(sampleEditReason).replace(/\s+/g, ' ').trim()}`);
    }
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const aiappRaw = JSON.parse(await readFile(resolve(opts.aiappCorePath), 'utf8'));
  let officialRaw = null;
  if (opts.officialPath) {
    officialRaw = JSON.parse(await readFile(resolve(opts.officialPath), 'utf8'));
  }

  const comparisonComplete = Boolean(officialRaw);
  const statusHeadline = comparisonComplete
    ? '双侧实测完成（aiapp-core + official 同机背靠背对照）'
    : '官版未启动，对照未完成（仅交付 aiapp-core 单侧基线）';

  const comparison = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    pinnedUpstream: PINNED_UPSTREAM,
    comparisonComplete,
    statusHeadline,
    officialNotReadyReason: comparisonComplete
      ? null
      : (opts.officialNotReadyReason ?? 'Z501/Z502 官版材料或启动器在轮询窗口内未就绪，官版未启动，对照未完成。'),
    metricDefinitions: METRIC_DEFINITIONS,
    environmentConsistency: checkEnvironmentConsistency(aiappRaw, officialRaw),
    explicitLazyPlugins: EXPLICIT_LAZY_PLUGINS,
    sides: {
      'aiapp-core': {
        available: true,
        sourceFile: resolve(opts.aiappCorePath),
        targetUrl: aiappRaw.targetUrl,
        bootCommand: aiappRaw.bootCommand,
        roundsRequested: aiappRaw.roundsRequested,
        pluginSetDeclaration: aiappRaw.pluginSetDeclaration,
        summary: aiappRaw.summary,
        rounds: aiappRaw.rounds,
      },
      official: officialRaw
        ? {
            available: true,
            sourceFile: resolve(opts.officialPath),
            targetUrl: officialRaw.targetUrl,
            bootCommand: officialRaw.bootCommand,
            roundsRequested: officialRaw.roundsRequested,
            pluginSetDeclaration: officialRaw.pluginSetDeclaration,
            summary: officialRaw.summary,
            rounds: officialRaw.rounds,
          }
        : {
            available: false,
            reason:
              opts.officialNotReadyReason ??
              '官版未启动，对照未完成',
          },
    },
  };

  const outDir = resolve(opts.outDir);
  await mkdir(outDir, { recursive: true });
  const jsonPath = join(outDir, 'comparison-report.json');
  const mdPath = join(outDir, 'comparison-report.md');

  await writeFile(jsonPath, `${JSON.stringify(comparison, null, 2)}\n`, 'utf8');
  await writeFile(mdPath, buildMarkdown(comparison), 'utf8');

  console.error(`[compare-report] wrote ${jsonPath}`);
  console.error(`[compare-report] wrote ${mdPath}`);
}

const isEntrypoint =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main().catch((err) => {
    console.error(`[compare-report] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
