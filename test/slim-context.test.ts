import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { installOrca } from '../src/adapters/orca.js';
import { runBenchmark } from '../src/bench/run-bench.js';
import { CandidateIndexer } from '../src/core/candidates.js';
import { getCheckpointTemplate, validateCheckpoint } from '../src/core/checkpoint.js';
import { MCP_TOOLS } from '../src/mcp/tools.js';
import { tokenize } from '../src/shared/bm25.js';
import { getAssetPath, getCliEntryPath } from '../src/shared/paths.js';
import { estimateJsonTokens, estimateTokens, MCP_SCHEMA_TOKEN_BUDGET, SKILL_TOKEN_BUDGET } from '../src/shared/tokens.js';

function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve(fn(dir)).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

test('budgets: SKILL.md < 800 tokens & 4 MCP tool schemas < 1500 tokens', () => {
  const skill = fs.readFileSync(getAssetPath('skills', 'slim-context', 'SKILL.md'), 'utf8');
  const skillTokens = estimateTokens(skill);
  assert.ok(skillTokens > 100 && skillTokens < SKILL_TOKEN_BUDGET, `SKILL.md tokens=${skillTokens}`);

  assert.equal(MCP_TOOLS.length, 4);
  assert.deepEqual(MCP_TOOLS.map((t) => t.name), ['ctx_candidates', 'ctx_run', 'ctx_search', 'ctx_checkpoint']);
  const schemaTokens = estimateJsonTokens(MCP_TOOLS);
  assert.ok(schemaTokens > 100 && schemaTokens < MCP_SCHEMA_TOKEN_BUDGET, `schema tokens=${schemaTokens}`);
});

test('BM25 tokenizer & CandidateIndexer: camelCase, digits, CJK bigrams, mtime cache', async () => {
  const tokens = tokenize('OrderSyncV2 订单幂等重试');
  assert.ok(tokens.includes('order') && tokens.includes('sync') && tokens.includes('2'));
  assert.ok(tokens.includes('订单') && tokens.includes('幂等') && tokens.includes('重试'));

  await withTempDir('slim-ctx-idx-', (dir) => {
    fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Guide\nAlways validate schemas.\n');
    fs.writeFileSync(path.join(dir, 'docs', 'payment-retry.md'), '# 支付重试\nOrderSyncV2 订单幂等重试逻辑。\n');
    fs.writeFileSync(path.join(dir, 'docs', 'theme.md'), '# UI Theme\nColors and fonts.\n');

    const indexer = new CandidateIndexer();
    const first = indexer.findCandidates(dir, 'OrderSyncV2 订单幂等', 2);
    assert.equal(first.candidates[0]?.path, 'docs/payment-retry.md');
    assert.equal(first.cache_hits, 0);

    const second = indexer.findCandidates(dir, 'OrderSyncV2 订单幂等', 2);
    assert.equal(second.cache_hits, 3);
  });
});

test('checkpoint validator detects missing/empty sections and secret leaks', () => {
  const tpl = getCheckpointTemplate();
  assert.equal(validateCheckpoint(tpl).valid, true);

  const missing = validateCheckpoint('## Goal\nShip MVP\n## Blockers\n   \n');
  assert.equal(missing.valid, false);
  assert.ok(missing.missing_sections.includes('## Key Decisions'));
  assert.ok(missing.empty_sections.includes('## Blockers'));

  const leaked = tpl + '\nAuthorization: Bearer eyJhbGciOiJIUzI1NiJ9.supersecrettoken123456\nAPI_KEY=sk-proj-1234567890abcdefghijklmnop\n';
  const leakRes = validateCheckpoint(leaked);
  assert.equal(leakRes.valid, false);
  assert.ok(leakRes.secret_warnings.some((w) => w.kind === 'bearer_token'));
  assert.ok(leakRes.secret_warnings.some((w) => w.kind === 'openai_or_anthropic_key'));

  const redacted = tpl + '\nAuthorization: Bearer <REDACTED>\nAPI_KEY=<REDACTED>\n';
  assert.equal(validateCheckpoint(redacted).secret_warnings.length, 0);
});

test('MCP stdio JSON-RPC live call across all 4 tools', async () => {
  await withTempDir('slim-ctx-mcp-', async (dir) => {
    fs.writeFileSync(path.join(dir, 'README.md'), '# Demo\nContains alpha-beta protocol.\n');
    const storageDir = path.join(dir, 'store');
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [getCliEntryPath(), 'serve'],
      env: { ...process.env, SLIM_CONTEXT_STORAGE_DIR: storageDir } as Record<string, string>,
      stderr: 'pipe',
    });
    const client = new Client({ name: 'test-client', version: '0.1.0' }, { capabilities: {} });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      assert.equal(tools.length, 4);

      const parse = (res: unknown) => JSON.parse(((res as { content: Array<{ text: string }> }).content[0]).text);
      const cand = parse(await client.callTool({ name: 'ctx_candidates', arguments: { project_path: dir, task: 'alpha-beta', limit: 2 } }));
      assert.equal(cand.candidates[0].path, 'README.md');

      const cmd = `"${process.execPath}" -e "for(let i=1;i<=120;i++)console.log(i===88?'ERROR: needle-777 exploded':'ok line '+i)"`;
      const run = parse(await client.callTool({ name: 'ctx_run', arguments: { command: cmd, max_inline_chars: 400 } }));
      assert.equal(run.spilled, true);
      assert.ok(run.output_id);

      const srch = parse(await client.callTool({ name: 'ctx_search', arguments: { output_id: run.output_id, query: 'needle-777' } }));
      assert.ok(srch.matches[0].snippet.includes('needle-777'));

      const win = parse(await client.callTool({ name: 'ctx_search', arguments: { output_id: run.output_id, start_line: 87, end_line: 89 } }));
      assert.ok(win.snippet.includes('L88: ERROR: needle-777'));

      const cpTpl = parse(await client.callTool({ name: 'ctx_checkpoint', arguments: { mode: 'template' } }));
      const cpVal = parse(await client.callTool({ name: 'ctx_checkpoint', arguments: { mode: 'validate', content: cpTpl.template } }));
      assert.equal(cpVal.valid, true);
    } finally {
      await client.close().catch(() => {});
    }
  });
});

test('isolated CLI lifecycle: install -> doctor -> uninstall across Codex, ZCode, Orca', async () => {
  await withTempDir('slim-ctx-home-', (tmpHome) => {
    const cli = getCliEntryPath();
    const codexCfg = path.join(tmpHome, '.codex', 'config.toml');
    const zcodeCfg = path.join(tmpHome, '.zcode', 'cli', 'config.json');
    const orcaBot = path.join(tmpHome, 'orca-bot');
    fs.mkdirSync(path.dirname(codexCfg), { recursive: true });
    fs.mkdirSync(path.dirname(zcodeCfg), { recursive: true });
    fs.mkdirSync(orcaBot, { recursive: true });

    const origCodex = '# User header comment\nmodel = "gpt-5"\nexperimental_compact_prompt_file = "C:/custom/compact.md"\n\n[mcp_servers.other]\ncommand = "other-cmd"\n';
    const origZcode = JSON.stringify({ theme: 'dark', toolSearchMode: 'auto', mcp: { servers: { other: { command: 'x' } } } }, null, 2) + '\n';
    fs.writeFileSync(codexCfg, origCodex, 'utf8');
    fs.writeFileSync(zcodeCfg, origZcode, 'utf8');

    const runCli = (args: string[]) => execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8' });

    // Install twice (verify idempotency preserves original manifest baseline for clean uninstall)
    runCli(['install', '--home', tmpHome, '--orca-bot-dir', orcaBot, '--no-orca-cli']);
    runCli(['install', '--home', tmpHome, '--orca-bot-dir', orcaBot, '--no-orca-cli']);
    const afterCodex = fs.readFileSync(codexCfg, 'utf8');
    assert.ok(afterCodex.includes('# User header comment'));
    assert.ok(afterCodex.includes('experimental_compact_prompt_file = "C:/custom/compact.md"'));
    assert.ok(afterCodex.includes('[mcp_servers.slim-context]'));
    assert.ok(afterCodex.includes('[[skills.config]]'));

    const afterZcode = JSON.parse(fs.readFileSync(zcodeCfg, 'utf8'));
    assert.equal(afterZcode.toolSearchMode, 'auto');
    assert.ok(afterZcode.mcp.servers['slim-context']);
    assert.ok(afterZcode.mcp.servers.other);

    assert.ok(fs.existsSync(path.join(orcaBot, 'skills', 'slim-context', 'SKILL.md')));
    assert.equal(fs.existsSync(path.join(orcaBot, '.claude', 'skills')), false);
    assert.equal(fs.existsSync(path.join(orcaBot, '.agents', 'skills')), false);

    // Doctor passes
    const doctorOut = JSON.parse(runCli(['doctor', '--home', tmpHome, '--orca-bot-dir', orcaBot, '--no-orca-cli', '--json']));
    assert.equal(doctorOut.ok, true);
    assert.equal(doctorOut.mcp.toolCount, 4);

    // Simulate user edit after install, then uninstall surgically
    fs.appendFileSync(codexCfg, '\n[user_added]\nflag = true\n', 'utf8');
    runCli(['uninstall', '--home', tmpHome, '--orca-bot-dir', orcaBot]);

    const cleanedCodex = fs.readFileSync(codexCfg, 'utf8');
    assert.ok(!cleanedCodex.includes('[mcp_servers.slim-context]'));
    assert.ok(cleanedCodex.includes('# User header comment'));
    assert.ok(cleanedCodex.includes('[user_added]'));
    assert.ok(cleanedCodex.includes('experimental_compact_prompt_file = "C:/custom/compact.md"'));

    const cleanedZcode = JSON.parse(fs.readFileSync(zcodeCfg, 'utf8'));
    assert.equal(cleanedZcode.mcp.servers['slim-context'], undefined);
    assert.deepEqual(cleanedZcode, JSON.parse(origZcode));
    assert.equal(fs.existsSync(path.join(orcaBot, 'skills', 'slim-context', 'SKILL.md')), false);
  });
});

test('orca adapter quotes Windows paths with spaces in orca bot tools add', async () => {
  await withTempDir('slim-ctx-orca-quote-', (dir) => {
    const { record } = installOrca(
      {
        homeDir: dir,
        orcaBotDir: path.join(dir, 'bot'),
        nodePath: 'C:\\Program Files\\nodejs\\node.exe',
        cliPath: 'D:\\My Projects\\slim-context\\dist\\cli.js',
        dryRun: true,
      },
      path.join(dir, 'backup'),
    );
    assert.ok(
      record.orcaCommand.includes('"C:/Program Files/nodejs/node.exe" "D:/My Projects/slim-context/dist/cli.js" serve'),
      `Unexpected orcaCommand: ${record.orcaCommand}`,
    );
  });
});

test('benchmark achieves high token savings with 100% recall', async () => {
  const m = await runBenchmark();
  assert.equal(m.recall.recall_pct, 100);
  assert.ok(m.token_savings_pct > 50, `Expected >50% token savings, got ${m.token_savings_pct}%`);
});
