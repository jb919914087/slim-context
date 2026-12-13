import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CandidateIndexer } from '../core/candidates.js';
import { validateCheckpoint } from '../core/checkpoint.js';
import { OutputStore, runCommand } from '../core/runner.js';
import { searchStoredOutputs } from '../core/search.js';
import { estimateTokens } from '../shared/tokens.js';

export interface BenchMetrics {
  baseline_bytes: number;
  slim_bytes: number;
  byte_savings_pct: number;
  baseline_tokens: number;
  slim_tokens: number;
  token_savings_pct: number;
  recall: {
    constraint_found: boolean;
    defect_found: boolean;
    checkpoint_valid: boolean;
    recall_pct: number;
  };
  breakdown: {
    docs_baseline_tokens: number;
    docs_slim_tokens: number;
    logs_baseline_tokens: number;
    logs_slim_tokens: number;
  };
}

function buildFixture(root: string): { scriptPath: string; allDocContents: string[] } {
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  const filler = (topic: string, n: number) =>
    Array.from({ length: n }, (_, i) => `- ${topic} detail #${i + 1}: standard operational procedure and telemetry schema field ${i + 1}.`).join('\n');

  const docs: Record<string, string> = {
    'AGENTS.md': `# Repo Guide\n\n## Hard Constraints\n- INVARIANT-42: Never call external LLM APIs in the payment settlement worker.\n- Always run deterministic unit tests before merge.\n\n${filler('governance', 18)}\n`,
    'README.md': `# Acme Ledger\n\nDeterministic settlement engine.\n\n${filler('overview', 25)}\n`,
    'docs/settlement-retry.md': `# Settlement Retry Architecture\n\n## Idempotency Key Rule\nAll retries must reuse \`idempotencyKey\` and obey INVARIANT-42.\n\n## Dead-Letter Queue\nFailed batches move to DLQ after 3 attempts.\n\n${filler('settlement', 20)}\n`,
    'docs/billing-export.md': `# Billing CSV Export\n\n${filler('billing', 35)}\n`,
    'docs/onboarding.md': `# Developer Onboarding\n\n${filler('onboarding', 35)}\n`,
    'docs/ui-theme.md': `# Dashboard Theme Tokens\n\n${filler('theme', 35)}\n`,
    'docs/mobile-push.md': `# Mobile Push Notifications\n\n${filler('push', 35)}\n`,
    'docs/analytics-warehouse.md': `# Analytics Warehouse ETL\n\n${filler('warehouse', 35)}\n`,
  };

  const allDocContents: string[] = [];
  for (const [rel, body] of Object.entries(docs)) {
    const abs = path.join(root, rel);
    fs.writeFileSync(abs, body, 'utf8');
    allDocContents.push(body);
  }

  const scriptPath = path.join(root, 'emit-test-log.mjs');
  const script = [
    `for (let i = 1; i <= 260; i++) {`,
    `  if (i === 173) {`,
    `    console.log('FAIL test/settlement.test.ts:173 AssertionError: DEFECT-909 duplicate charge when idempotencyKey missing on retry');`,
    `  } else {`,
    `    console.log('PASS test/suite_' + String(i).padStart(3, '0') + '.test.ts (' + (i % 17 + 3) + 'ms) ok - deterministic check verified');`,
    `  }`,
    `}`,
    `process.exitCode = 1;`,
  ].join('\n');
  fs.writeFileSync(scriptPath, script, 'utf8');
  return { scriptPath, allDocContents };
}

export async function runBenchmark(): Promise<BenchMetrics> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slim-context-bench-'));
  try {
    const { scriptPath, allDocContents } = buildFixture(tmpDir);
    const task = 'Fix duplicate charge on settlement retry idempotencyKey';

    // 1. Docs: baseline reads every project doc; slim reads ctx_candidates + top 2 relevant docs
    const baselineDocsText = allDocContents.join('\n');
    const indexer = new CandidateIndexer();
    const candidatesRes = indexer.findCandidates(tmpDir, task, 2);
    const topPaths = candidatesRes.candidates.map((c) => c.path);
    const selectedDocsText = topPaths
      .map((p) => fs.readFileSync(path.join(tmpDir, p), 'utf8'))
      .join('\n');
    const slimDocsPayload = JSON.stringify(candidatesRes) + '\n' + selectedDocsText;

    // 2. Logs: baseline consumes raw stdout; slim spills via ctx_run + retrieves via ctx_search
    const store = new OutputStore(path.join(tmpDir, 'store'));
    const cmd = `"${process.execPath}" "${scriptPath}"`;
    const runRes = await runCommand(store, { command: cmd, cwd: tmpDir, max_inline_chars: 1200 });
    const rawLog = runRes.output_id ? store.readLines(runRes.output_id).join('\n') : (runRes.output ?? '');
    const searchRes = searchStoredOutputs(store, {
      output_id: runRes.output_id,
      query: 'DEFECT-909 idempotencyKey AssertionError',
      limit: 2,
    });
    const slimLogsPayload = JSON.stringify(runRes) + '\n' + JSON.stringify(searchRes);

    // 3. Checkpoint validation
    const checkpointDraft = [
      '## Goal\nFix DEFECT-909 duplicate charge in settlement retry.',
      '## Constraints & Preferences\nINVARIANT-42: Never call external LLM APIs in settlement worker.',
      '## Completed Work\nLocated docs/settlement-retry.md and failure at line 173.',
      '## Current State\nReproduced AssertionError DEFECT-909 on missing idempotencyKey.',
      '## Blockers\nNone.',
      '## Key Decisions\nReuse existing idempotencyKey; ruled out blind retry without key.',
      '## Pending User Asks\nNone.',
      '## Critical Context & Relevant Files\ndocs/settlement-retry.md\n```sh\nnpm test\n```',
    ].join('\n\n');
    const cpRes = validateCheckpoint(checkpointDraft);

    const constraintFound =
      selectedDocsText.includes('INVARIANT-42') ||
      candidatesRes.candidates.some((c) => c.summary.includes('INVARIANT-42'));
    const defectFound =
      (runRes.highlights ?? []).some((h) => h.includes('DEFECT-909')) &&
      (searchRes.matches ?? []).some((m) => m.snippet.includes('DEFECT-909'));
    const recallChecks = [constraintFound, defectFound, cpRes.valid];
    const recallPct = Math.round((recallChecks.filter(Boolean).length / recallChecks.length) * 100);

    const baselineBytes = Buffer.byteLength(baselineDocsText + rawLog, 'utf8');
    const slimBytes = Buffer.byteLength(slimDocsPayload + slimLogsPayload, 'utf8');
    const docsBaselineTokens = estimateTokens(baselineDocsText);
    const docsSlimTokens = estimateTokens(slimDocsPayload);
    const logsBaselineTokens = estimateTokens(rawLog);
    const logsSlimTokens = estimateTokens(slimLogsPayload);
    const baselineTokens = docsBaselineTokens + logsBaselineTokens;
    const slimTokens = docsSlimTokens + logsSlimTokens;

    return {
      baseline_bytes: baselineBytes,
      slim_bytes: slimBytes,
      byte_savings_pct: Number((((baselineBytes - slimBytes) / baselineBytes) * 100).toFixed(1)),
      baseline_tokens: baselineTokens,
      slim_tokens: slimTokens,
      token_savings_pct: Number((((baselineTokens - slimTokens) / baselineTokens) * 100).toFixed(1)),
      recall: {
        constraint_found: constraintFound,
        defect_found: defectFound,
        checkpoint_valid: cpRes.valid,
        recall_pct: recallPct,
      },
      breakdown: {
        docs_baseline_tokens: docsBaselineTokens,
        docs_slim_tokens: docsSlimTokens,
        logs_baseline_tokens: logsBaselineTokens,
        logs_slim_tokens: logsSlimTokens,
      },
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function formatBenchReport(m: BenchMetrics): string {
  return [
    'slim-context benchmark (multi-doc + noisy test log)',
    `  Baseline : ${m.baseline_bytes} bytes (~${m.baseline_tokens} tokens)`,
    `  Slim     : ${m.slim_bytes} bytes (~${m.slim_tokens} tokens)`,
    `  Savings  : ${m.byte_savings_pct}% bytes | ${m.token_savings_pct}% est. tokens`,
    `  Breakdown: docs ${m.breakdown.docs_baseline_tokens} -> ${m.breakdown.docs_slim_tokens} tokens | logs ${m.breakdown.logs_baseline_tokens} -> ${m.breakdown.logs_slim_tokens} tokens`,
    `  Recall   : ${m.recall.recall_pct}% (constraint=${m.recall.constraint_found}, defect=${m.recall.defect_found}, checkpoint=${m.recall.checkpoint_valid})`,
  ].join('\n');
}
