#!/usr/bin/env node
/**
 * Local Runloop launcher for the scale benchmark.
 *
 * Creates N Runloop Devboxes as coordinator workers, copies a bundled
 * coordinator into each one, runs the same scale lifecycle with
 * CONCURRENCY_TARGET=total/devboxes, then copies per-shard artifacts back to
 * results/scale/<group_id>/ by default.
 */

import 'dotenv/config';
import { execSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { build } from 'esbuild';
import { createBenchmarkClient } from '@computesdk/bench';
import { runloop } from '@computesdk/runloop';

const BENCHMARK_SLUG = 'scale';
const BENCH_TIMEOUT_MS = 120_000;
const DEFAULT_DURATION = '1h';
const DEFAULT_RESOURCE_SIZE = 'LARGE';
const DEFAULT_KEEP_ALIVE_MS = 30 * 60_000;
const REMOTE_WORK_DIR = 'scale-run';
const REMOTE_ARTIFACT_DIR = 'artifacts';
const RUNLOOP_BUNDLE_PATH = path.join('dist', 'scale-runloop.cjs');

const PROVIDER_SECRET_VARS = [
  'E2B_API_KEY',
  'MODAL_TOKEN_ID',
  'MODAL_TOKEN_SECRET',
  'DAYTONA_API_KEY',
  'CSB_API_KEY',
  'RUNLOOP_API_KEY',
  'RUNLOOP_BASE_URL',
  'TENSORLAKE_API_KEY',
  'DECLAW_API_KEY',
  'VERCEL_TOKEN',
  'VERCEL_TEAM_ID',
  'VERCEL_PROJECT_ID',
  'NORTHFLANK_TOKEN',
  'NORTHFLANK_PROJECT_ID',
];

const OPTIONAL_FORWARD_VARS = [
  'TIGRIS_STORAGE_ENDPOINT',
  'TIGRIS_STORAGE_BUCKET',
  'TIGRIS_STORAGE_ACCESS_KEY_ID',
  'TIGRIS_STORAGE_SECRET_ACCESS_KEY',
  'SCALE_BARRIER_TIMEOUT_MS',
  'LIFECYCLE_PAUSE_MS',
];

type ResourceSize = 'X_SMALL' | 'SMALL' | 'MEDIUM' | 'LARGE' | 'X_LARGE' | 'XX_LARGE' | 'CUSTOM_SIZE';

interface Args {
  provider: string;
  total: number;
  devboxes: number;
  duration: string;
  durationMs: number;
  resourceSize: ResourceSize;
  blueprintId?: string;
  snapshotId?: string;
  keepAliveMs: number;
  runloopApiKey?: string;
  runloopApiKeySource?: string;
  runloopBaseUrl?: string;
  groupId?: string;
  label?: string;
  localOutputDir?: string;
  platform: boolean;
}

interface ShardResult {
  shard: number;
  runId: string;
  devboxId?: string;
  exitCode: number;
  durationMs: number;
  outputDir: string;
  error?: string;
  artifactErrors: string[];
}

type CommandResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
};

type RunloopSandbox = {
  sandboxId: string;
  filesystem: {
    readFile(filePath: string): Promise<string>;
    writeFile(filePath: string, contents: string): Promise<void>;
  };
  runCommand(command: string, options?: { cwd?: string; env?: Record<string, string>; timeout?: number }): Promise<CommandResult>;
  destroy(): Promise<void>;
  getInstance?(): any;
};

function usage(): string {
  return [
    'Usage: tsx src/scale/scripts/start-runloop.ts [options]',
    '',
    'Required:',
    '  --provider <name>, -p        Provider to benchmark (runloop, e2b, modal, ...)',
    '  --total <n>, -t              Total sandboxes across all coordinator Devboxes',
    '',
    'Optional:',
    '  --devboxes <n>, -d           Number of Runloop coordinator Devboxes (default: 1)',
    `  --duration <dur>             Coordinator command timeout and Devbox lifetime (default: ${DEFAULT_DURATION})`,
    `  --resource-size <size>       Runloop coordinator Devbox size (default: ${DEFAULT_RESOURCE_SIZE})`,
    '  --blueprint-id <id>          Runloop Blueprint ID for coordinator Devboxes',
    '  --snapshot-id <id>           Runloop Snapshot ID for coordinator Devboxes',
    `  --keep-alive-ms <n>          Provider sandbox keep-alive override (default: ${DEFAULT_KEEP_ALIVE_MS})`,
    '  --runloop-api-key-env <var>  Read Runloop API key from another env var',
    '  --runloop-api-key <value>    Runloop API key value or $ENV reference',
    '  --runloop-base-url <url>     Runloop API base URL for coordinator and provider',
    '  --group-id <id>              Override generated group id',
    '  --label <name>               Benchmark label (default: scale.<provider>)',
    '  --local-output-dir <path>    Local result directory (default: results/scale/<group_id>)',
    '  --platform                   Also create/report to the ComputeSDK bench platform',
    '  --help, -h                   Print this help',
    '',
    'Examples:',
    '  npm run bench:scale:runloop -- --provider runloop --total 10 --devboxes 1',
    '  npm run bench:scale:runloop -- --provider runloop --total 100000 --devboxes 20 --resource-size LARGE',
  ].join('\n');
}

function parseArgs(): Args {
  const out: Partial<Args> = {
    devboxes: 1,
    duration: DEFAULT_DURATION,
    resourceSize: DEFAULT_RESOURCE_SIZE,
    keepAliveMs: DEFAULT_KEEP_ALIVE_MS,
    platform: false,
  };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = (): string => {
      const value = argv[++i];
      if (value === undefined) die(`missing value for ${a}`);
      return value;
    };
    if (a === '--provider' || a === '-p') out.provider = next();
    else if (a === '--total' || a === '-t') out.total = parseInteger(next(), '--total');
    else if (a === '--devboxes' || a === '-d') out.devboxes = parseInteger(next(), '--devboxes');
    else if (a === '--duration') out.duration = next();
    else if (a === '--resource-size') out.resourceSize = parseResourceSize(next());
    else if (a === '--blueprint-id') out.blueprintId = next();
    else if (a === '--snapshot-id') out.snapshotId = next();
    else if (a === '--keep-alive-ms') out.keepAliveMs = parseInteger(next(), '--keep-alive-ms');
    else if (a === '--runloop-api-key-env') {
      const envName = normalizeEnvVarName(next(), '--runloop-api-key-env');
      out.runloopApiKey = requiredEnvValue(envName, '--runloop-api-key-env');
      out.runloopApiKeySource = envName;
    }
    else if (a === '--runloop-api-key') {
      const resolved = resolveSecretArg(next(), '--runloop-api-key');
      out.runloopApiKey = resolved.value;
      out.runloopApiKeySource = resolved.source;
    }
    else if (a === '--runloop-base-url') out.runloopBaseUrl = normalizeBaseUrl(next(), '--runloop-base-url');
    else if (a === '--group-id') out.groupId = next();
    else if (a === '--label') out.label = next();
    else if (a === '--local-output-dir') out.localOutputDir = next();
    else if (a === '--platform') out.platform = true;
    else if (a === '--help' || a === '-h') {
      console.log(usage());
      process.exit(0);
    } else {
      die(`unknown arg: ${a}\n${usage()}`);
    }
  }

  if (!out.provider) die(`--provider is required\n${usage()}`);
  if (!Number.isFinite(out.total) || (out.total as number) <= 0) die(`--total must be a positive integer`);
  if (!Number.isFinite(out.devboxes) || (out.devboxes as number) <= 0) die(`--devboxes must be a positive integer`);
  if ((out.total as number) % (out.devboxes as number) !== 0) {
    die(`--total (${out.total}) must divide evenly by --devboxes (${out.devboxes})`);
  }
  if ((out.keepAliveMs as number) <= 0) die('--keep-alive-ms must be a positive integer');
  const durationMs = parseDurationMs(out.duration as string);
  if (durationMs == null) {
    die(`--duration must be like 30m, 2h, 1h30m, 45s, or a number of minutes (got: ${out.duration})`);
  }
  if (!out.runloopApiKey && process.env.RUNLOOP_API_KEY) {
    out.runloopApiKey = process.env.RUNLOOP_API_KEY;
    out.runloopApiKeySource = 'RUNLOOP_API_KEY';
  }
  if (!out.runloopApiKey) die('RUNLOOP_API_KEY is required, or pass --runloop-api-key-env <var>');
  if (!out.runloopBaseUrl && process.env.RUNLOOP_BASE_URL) {
    out.runloopBaseUrl = normalizeBaseUrl(process.env.RUNLOOP_BASE_URL, 'RUNLOOP_BASE_URL');
  }
  return { ...(out as Args), durationMs };
}

function parseInteger(value: string, name: string): number {
  if (!/^\d+$/.test(value)) die(`${name} must be a positive integer`);
  return Number.parseInt(value, 10);
}

function parseResourceSize(value: string): ResourceSize {
  const allowed: ResourceSize[] = ['X_SMALL', 'SMALL', 'MEDIUM', 'LARGE', 'X_LARGE', 'XX_LARGE', 'CUSTOM_SIZE'];
  if (!allowed.includes(value as ResourceSize)) {
    die(`--resource-size must be one of ${allowed.join(', ')}`);
  }
  return value as ResourceSize;
}

function normalizeEnvVarName(value: string, name: string): string {
  const trimmed = value.trim();
  const braced = /^\$\{(.+)\}$/.exec(trimmed);
  const withoutSigil = (braced?.[1] ?? trimmed.replace(/^\$/, '')).trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(withoutSigil)) {
    die(`${name} must be an environment variable name`);
  }
  return withoutSigil;
}

function requiredEnvValue(envName: string, name: string): string {
  const value = process.env[envName];
  if (!value) die(`${name} referenced ${envName}, but that variable is not set`);
  return value;
}

function resolveSecretArg(value: string, name: string): { value: string; source: string } {
  const trimmed = value.trim();
  if (!trimmed) die(`${name} must not be empty`);
  if (trimmed.startsWith('$')) {
    const envName = normalizeEnvVarName(trimmed, name);
    return { value: requiredEnvValue(envName, name), source: envName };
  }
  return { value: trimmed, source: 'literal' };
}

function normalizeBaseUrl(value: string, name: string): string {
  const trimmed = value.trim();
  if (!trimmed) die(`${name} must not be empty`);
  const withProtocol = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    return new URL(withProtocol).toString().replace(/\/$/, '');
  } catch {
    die(`${name} must be a valid URL or host`);
  }
}

function parseDurationMs(value: string): number | null {
  const input = value.trim();
  if (/^\d+$/.test(input)) return Number.parseInt(input, 10) * 60_000;
  const match = /^(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:(\d+)\s*s)?$/i.exec(input);
  if (!match || (!match[1] && !match[2] && !match[3])) return null;
  return (
    (match[1] ? Number.parseInt(match[1], 10) * 60 * 60_000 : 0) +
    (match[2] ? Number.parseInt(match[2], 10) * 60_000 : 0) +
    (match[3] ? Number.parseInt(match[3], 10) * 1000 : 0)
  );
}

function die(message: string): never {
  console.error(message);
  process.exit(2);
}

function shortSha(): string {
  try {
    return execSync('git rev-parse HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return 'local';
  }
}

function utcStamp(): string {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

async function bundleCoordinator(): Promise<string> {
  await fs.mkdir(path.dirname(RUNLOOP_BUNDLE_PATH), { recursive: true });
  await build({
    entryPoints: ['src/scale/coordinator.ts'],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    outfile: RUNLOOP_BUNDLE_PATH,
    logLevel: 'silent',
  });
  return fs.readFile(RUNLOOP_BUNDLE_PATH, 'utf8');
}

async function createPlatformRun(args: Args, perDevbox: number): Promise<string | null> {
  if (!args.platform) return null;
  const apiKey = process.env.COMPUTESDK_ADMIN_API_KEY ?? process.env.COMPUTESDK_API_KEY;
  if (!apiKey) {
    console.warn('platform requested but no COMPUTESDK_API_KEY or COMPUTESDK_ADMIN_API_KEY is set; continuing local-only');
    return null;
  }
  try {
    const client = createBenchmarkClient({ apiKey });
    await client.upsertBenchmark(BENCHMARK_SLUG, {
      name: 'Scale',
      kind: 'scale',
      config: { timeoutMs: BENCH_TIMEOUT_MS },
    });
    const { run } = await client.createRun(BENCHMARK_SLUG, {
      name: args.label ?? `scale.${args.provider}`,
      totalTasks: args.total,
      workerCount: args.devboxes,
      participants: [args.provider],
      config: { timeoutMs: BENCH_TIMEOUT_MS },
    });
    await client.planWorkers(BENCHMARK_SLUG, run.id, args.provider, {
      workerCount: args.devboxes,
      targetConcurrency: perDevbox,
    });
    return run.id;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`platform run creation failed (${message}); continuing local-only`);
    return null;
  }
}

function buildShardEnv(input: {
  args: Args;
  runId: string;
  groupId: string;
  shard: number;
  shardCount: number;
  perDevbox: number;
  githubSha: string;
  devboxId: string;
  benchmarkRunId: string | null;
}): Record<string, string> {
  const env: Record<string, string> = {
    RUN_ID: input.runId,
    PROVIDER: input.args.provider,
    GITHUB_SHA: input.githubSha,
    INSTANCE_ID: input.devboxId,
    CONCURRENCY_TARGET: String(input.perDevbox),
    SCALE_KEEP_ALIVE_MS: String(input.args.keepAliveMs),
    LOCAL_OUTPUT_DIR: REMOTE_ARTIFACT_DIR,
    GROUP_ID: input.groupId,
    SHARD_INDEX: String(input.shard),
    SHARD_COUNT: String(input.shardCount),
  };
  if (input.args.label) env.LABEL = input.args.label;
  if (input.benchmarkRunId) {
    env.BENCHMARK_SLUG = BENCHMARK_SLUG;
    env.BENCHMARK_RUN_ID = input.benchmarkRunId;
    env.PARTICIPANT_SLUG = input.args.provider;
    if (process.env.COMPUTESDK_API_KEY) env.COMPUTESDK_API_KEY = process.env.COMPUTESDK_API_KEY;
    if (process.env.COMPUTESDK_ADMIN_API_KEY) env.COMPUTESDK_ADMIN_API_KEY = process.env.COMPUTESDK_ADMIN_API_KEY;
  }
  if (input.args.runloopBaseUrl) env.RUNLOOP_BASE_URL = input.args.runloopBaseUrl;
  for (const key of [...PROVIDER_SECRET_VARS, ...OPTIONAL_FORWARD_VARS]) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return env;
}

async function writeRemoteFile(sandbox: RunloopSandbox, filePath: string, contents: string): Promise<void> {
  const instance = sandbox.getInstance?.();
  const client = instance?.client;
  const devboxId = String(instance?.id ?? sandbox.sandboxId);
  if (client?.api?.devboxes?.writeFileContents) {
    await client.api.devboxes.writeFileContents(devboxId, { file_path: filePath, contents });
    return;
  }
  await sandbox.filesystem.writeFile(filePath, contents);
}

async function readRemoteFile(sandbox: RunloopSandbox, filePath: string): Promise<string> {
  const instance = sandbox.getInstance?.();
  const client = instance?.client;
  const devboxId = String(instance?.id ?? sandbox.sandboxId);
  if (client?.api?.devboxes?.readFileContents) {
    return client.api.devboxes.readFileContents(devboxId, { file_path: filePath });
  }
  return sandbox.filesystem.readFile(filePath);
}

async function runShard(input: {
  args: Args;
  bundle: string;
  outputRoot: string;
  groupId: string;
  runId: string;
  shard: number;
  shardCount: number;
  perDevbox: number;
  githubSha: string;
  benchmarkRunId: string | null;
  pad: (n: number) => string;
}): Promise<ShardResult> {
  const shardLabel = input.pad(input.shard);
  const shardOutputDir = path.join(input.outputRoot, `shard-${shardLabel}-of-${input.shardCount}`);
  const artifactErrors: string[] = [];
  let sandbox: RunloopSandbox | null = null;
  let devboxId: string | undefined;
  const startedAt = Date.now();
  let commandResult: CommandResult | null = null;
  let caughtError: string | undefined;

  await fs.mkdir(shardOutputDir, { recursive: true });

  try {
    console.log(`[s${shardLabel}] creating coordinator Devbox`);
    const provider = runloop({ apiKey: process.env.RUNLOOP_API_KEY!, timeout: input.args.durationMs });
    const createOptions: Record<string, unknown> = {
      name: `scale-${input.groupId}-s${shardLabel}`,
      metadata: {
        group_id: input.groupId,
        shard_index: String(input.shard),
        benchmark: BENCHMARK_SLUG,
      },
      launch_parameters: {
        keep_alive_time_seconds: Math.ceil(input.args.durationMs / 1000),
        resource_size_request: input.args.resourceSize,
      },
    };
    if (input.args.blueprintId) createOptions.blueprint_id = input.args.blueprintId;
    if (input.args.snapshotId) createOptions.snapshot_id = input.args.snapshotId;

    sandbox = await provider.sandbox.create(createOptions);
    devboxId = sandbox.sandboxId;
    console.log(`[s${shardLabel}] devbox ${devboxId} ready`);

    await sandbox.runCommand(`mkdir -p ${REMOTE_WORK_DIR}/${REMOTE_ARTIFACT_DIR}`, { timeout: 30_000 });
    await writeRemoteFile(sandbox, `${REMOTE_WORK_DIR}/coordinator.cjs`, input.bundle);
    await writeRemoteFile(sandbox, `${REMOTE_WORK_DIR}/run.sh`, [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'cd "$(dirname "$0")"',
      'node coordinator.cjs',
      '',
    ].join('\n'));
    await sandbox.runCommand(`chmod +x ${REMOTE_WORK_DIR}/run.sh`, { timeout: 30_000 });

    const env = buildShardEnv({
      args: input.args,
      runId: input.runId,
      groupId: input.groupId,
      shard: input.shard,
      shardCount: input.shardCount,
      perDevbox: input.perDevbox,
      githubSha: input.githubSha,
      devboxId,
      benchmarkRunId: input.benchmarkRunId,
    });

    console.log(`[s${shardLabel}] starting coordinator run_id=${input.runId} target=${input.perDevbox}`);
    commandResult = await sandbox.runCommand('./run.sh', {
      cwd: REMOTE_WORK_DIR,
      env,
      timeout: input.args.durationMs,
    });
    console.log(`[s${shardLabel}] coordinator exited rc=${commandResult.exitCode}`);
  } catch (err) {
    caughtError = err instanceof Error ? err.message : String(err);
    console.error(`[s${shardLabel}] ERROR: ${caughtError}`);
  } finally {
    if (sandbox) {
      await copyArtifacts(sandbox, shardOutputDir, artifactErrors, commandResult, caughtError);
      try {
        await sandbox.destroy();
        console.log(`[s${shardLabel}] devbox ${devboxId ?? sandbox.sandboxId} shut down`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        artifactErrors.push(`shutdown failed: ${msg}`);
        console.warn(`[s${shardLabel}] shutdown failed: ${msg}`);
      }
    } else if (caughtError) {
      await writeFallbackArtifacts(shardOutputDir, commandResult, caughtError);
    }
  }

  const exitCode = caughtError ? 1 : commandResult?.exitCode ?? 1;
  const result: ShardResult = {
    shard: input.shard,
    runId: input.runId,
    devboxId,
    exitCode,
    durationMs: Date.now() - startedAt,
    outputDir: shardOutputDir,
    artifactErrors,
    ...(caughtError ? { error: caughtError } : {}),
  };
  await fs.writeFile(path.join(shardOutputDir, 'launcher.json'), JSON.stringify(result, null, 2) + '\n');
  return result;
}

async function copyArtifacts(
  sandbox: RunloopSandbox,
  outputDir: string,
  artifactErrors: string[],
  commandResult: CommandResult | null,
  caughtError: string | undefined,
): Promise<void> {
  const artifacts = ['raw.jsonl', 'metrics.jsonl', 'coordinator.log', 'summary.json'];
  const copied = new Set<string>();
  for (const artifact of artifacts) {
    try {
      const contents = await readRemoteFile(sandbox, `${REMOTE_WORK_DIR}/${REMOTE_ARTIFACT_DIR}/${artifact}`);
      await fs.writeFile(path.join(outputDir, artifact), contents);
      copied.add(artifact);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      artifactErrors.push(`${artifact}: ${msg}`);
    }
  }
  if (!copied.has('coordinator.log')) {
    await writeCommandLog(outputDir, commandResult, caughtError);
  }
  if (!copied.has('summary.json')) {
    await writeFallbackSummary(outputDir, commandResult, caughtError);
  }
}

async function writeFallbackArtifacts(
  outputDir: string,
  commandResult: CommandResult | null,
  caughtError: string,
): Promise<void> {
  await fs.mkdir(outputDir, { recursive: true });
  await Promise.all([
    fs.writeFile(path.join(outputDir, 'raw.jsonl'), ''),
    fs.writeFile(path.join(outputDir, 'metrics.jsonl'), ''),
    writeCommandLog(outputDir, commandResult, caughtError),
    writeFallbackSummary(outputDir, commandResult, caughtError),
  ]);
}

async function writeCommandLog(
  outputDir: string,
  commandResult: CommandResult | null,
  caughtError: string | undefined,
): Promise<void> {
  const chunks = [
    caughtError ? `launcher_error=${caughtError}\n` : '',
    commandResult?.stdout ? `--- stdout ---\n${commandResult.stdout}\n` : '',
    commandResult?.stderr ? `--- stderr ---\n${commandResult.stderr}\n` : '',
  ];
  await fs.writeFile(path.join(outputDir, 'coordinator.log'), chunks.join(''));
}

async function writeFallbackSummary(
  outputDir: string,
  commandResult: CommandResult | null,
  caughtError: string | undefined,
): Promise<void> {
  await fs.writeFile(path.join(outputDir, 'summary.json'), JSON.stringify({
    status: 'launcher_incomplete',
    exit_code: commandResult?.exitCode ?? null,
    error: caughtError ?? null,
    ended_at: new Date().toISOString(),
  }, null, 2) + '\n');
}

async function main(): Promise<void> {
  const args = parseArgs();
  process.env.RUNLOOP_API_KEY = args.runloopApiKey;
  if (args.runloopBaseUrl) process.env.RUNLOOP_BASE_URL = args.runloopBaseUrl;
  const perDevbox = args.total / args.devboxes;
  const githubSha = process.env.GITHUB_SHA ?? shortSha();
  const stamp = utcStamp();
  const sha8 = githubSha.slice(0, 8);
  const groupId = args.groupId ?? `${stamp}-${sha8}-${args.provider}-g${args.devboxes}x${perDevbox}`;
  const outputRoot = path.resolve(args.localOutputDir ?? path.join('results', 'scale', groupId));
  const padWidth = String(args.devboxes - 1).length;
  const pad = (n: number): string => String(n).padStart(padWidth, '0');
  const runIds = Array.from({ length: args.devboxes }, (_, i) =>
    `${stamp}-${sha8}-${args.provider}-s${pad(i)}of${args.devboxes}`);

  console.log('='.repeat(72));
  console.log(' scale :: runloop local launch');
  console.log('='.repeat(72));
  console.log(`  provider:   ${args.provider}`);
  console.log(`  total:      ${args.total.toLocaleString()} sandboxes`);
  console.log(`  devboxes:   ${args.devboxes}`);
  console.log(`  per-box:    ${perDevbox.toLocaleString()} sandboxes`);
  console.log(`  duration:   ${args.duration}`);
  console.log(`  resource:   ${args.resourceSize}`);
  console.log(`  keepalive:  ${args.keepAliveMs}ms`);
  console.log(`  key source: ${args.runloopApiKeySource ?? 'RUNLOOP_API_KEY'}`);
  console.log(`  runloop api:${args.runloopBaseUrl ? ` ${args.runloopBaseUrl}` : ' default'}`);
  console.log(`  group_id:   ${groupId}`);
  console.log(`  output:     ${outputRoot}`);
  console.log(`  platform:   ${args.platform ? 'requested' : 'disabled'}`);
  console.log('');

  await fs.mkdir(outputRoot, { recursive: true });
  console.log('bundling coordinator...');
  const bundle = await bundleCoordinator();
  console.log(`bundle ready: ${RUNLOOP_BUNDLE_PATH} (${Buffer.byteLength(bundle).toLocaleString()} bytes)`);

  const benchmarkRunId = await createPlatformRun(args, perDevbox);
  if (benchmarkRunId) console.log(`platform run: ${benchmarkRunId}`);

  const startedAt = new Date().toISOString();
  const initialMetadata = {
    group_id: groupId,
    started_at: startedAt,
    provider: args.provider,
    total: args.total,
    devboxes: args.devboxes,
    per_devbox: perDevbox,
    resource_size: args.resourceSize,
    duration: args.duration,
    keep_alive_ms: args.keepAliveMs,
    runloop_api_key_source: args.runloopApiKeySource ?? 'RUNLOOP_API_KEY',
    runloop_base_url: args.runloopBaseUrl ?? null,
    label: args.label ?? `scale.${args.provider}`,
    github_sha: githubSha,
    platform_run_id: benchmarkRunId,
    output_dir: outputRoot,
  };
  await fs.writeFile(path.join(outputRoot, 'run.json'), JSON.stringify(initialMetadata, null, 2) + '\n');

  const results = await Promise.all(runIds.map((runId, shard) => runShard({
    args,
    bundle,
    outputRoot,
    groupId,
    runId,
    shard,
    shardCount: args.devboxes,
    perDevbox,
    githubSha,
    benchmarkRunId,
    pad,
  })));

  const failed = results.filter(result => result.exitCode !== 0).length;
  const finalMetadata = {
    ...initialMetadata,
    ended_at: new Date().toISOString(),
    failed_shards: failed,
    shards: results,
  };
  await fs.writeFile(path.join(outputRoot, 'run.json'), JSON.stringify(finalMetadata, null, 2) + '\n');

  console.log('');
  console.log('='.repeat(72));
  console.log(' summary');
  console.log('='.repeat(72));
  for (const result of results) {
    const tag = result.exitCode === 0 ? 'OK  ' : 'FAIL';
    console.log(`  shard ${pad(result.shard)}/${args.devboxes} ${tag} rc=${result.exitCode} ${result.runId}`);
    console.log(`    ${result.outputDir}`);
  }
  console.log(`  run metadata: ${path.join(outputRoot, 'run.json')}`);

  if (failed > 0) {
    console.error(`${failed}/${results.length} shard(s) failed`);
    process.exit(1);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
