import { appendFile } from 'node:fs/promises';

/** @typedef {{name:string,started_at:string|null,completed_at:string|null,conclusion:string|null}} Span */
/** @typedef {Span & {id:number,steps:(Span & {number:number})[]}} Job */
/** @typedef {{id:number,run_number:number,run_attempt:number}} Run */
const env = process.env;
const dependencies = /** @type {Record<string,{result:string,outputs:{cache?:string}}>} */ (JSON.parse(env.CI_JOBS ?? '{}'));
const entries = Object.entries(dependencies);
if (!entries.length || !env.GITHUB_STEP_SUMMARY) throw Error('Missing CI dependencies or summary output');

// Only the runner's dependency results determine the gate. Timings can lag or be unavailable to a fork.
for (const [name, { result }] of entries)
  if (result !== 'success') {
    console.error('::error::' + name + ' finished with ' + result);
    process.exitCode = 1;
  }

const base = env.GITHUB_SERVER_URL + '/' + env.GITHUB_REPOSITORY + '/actions/runs/';
const warnings = [];
/** @param {string} path */
async function api(path) {
  const response = await fetch(env.GITHUB_API_URL + '/repos/' + env.GITHUB_REPOSITORY + '/actions/' + path, {
    headers: { Authorization: 'Bearer ' + env.GITHUB_TOKEN, Accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw Error('GitHub Actions HTTP ' + response.status);
  return response.json();
}

/** @param {string|number} run @param {string|number} attempt @returns {Promise<Map<string,Job>>} */
async function jobs(run, attempt) {
  const { jobs } = /** @type {{jobs:Job[]}} */ (await api('runs/' + run + '/attempts/' + attempt + '/jobs?per_page=100'));
  return new Map(jobs.filter((job) => Object.hasOwn(dependencies, job.name)).map((job) => [job.name, job]));
}

async function previousRun() {
  const query = new URLSearchParams({
    status: 'success',
    branch: env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME || '',
    event: env.GITHUB_EVENT_NAME ?? '',
    per_page: '30',
  });
  const result = /** @type {{workflow_runs:Run[]}} */ (await api('workflows/ci.yml/runs?' + query));
  // Reruns may contain only the previously failing jobs.
  const run = result.workflow_runs.find((item) => item.run_attempt === 1 && item.run_number < Number(env.GITHUB_RUN_NUMBER));
  return run ? { run, jobs: await jobs(run.id, 1) } : undefined;
}

/** @param {Span|undefined} span */
function seconds(span) {
  if (!span?.started_at || !span.completed_at) return;
  return Math.round((Date.parse(span.completed_at) - Date.parse(span.started_at)) / 1000);
}
/** @param {number} value */
function elapsed(value) {
  const seconds = Math.abs(value);
  return (value < 0 ? '-' : '') + (seconds < 60 ? '' : Math.floor(seconds / 60) + ' 分 ') + (seconds % 60) + ' 秒';
}
/** @param {Span|undefined} span */
function duration(span) {
  const value = seconds(span);
  return value === undefined ? '—' : elapsed(value);
}
/** @param {Span|undefined} span @param {Span|undefined} previous */
function difference(span, previous) {
  const now = seconds(span),
    before = seconds(previous);
  if (now === undefined || before === undefined || span?.conclusion !== 'success' || previous?.conclusion !== 'success') return '—';
  return (now > before ? '+' : '') + elapsed(now - before);
}
/** @param {string} value */
function cell(value) {
  return value.replaceAll('|', '\\|').replace(/[\r\n]/g, ' ');
}

let current = /** @type {Map<string, Job>} */ (new Map());
let previous;
try {
  current = await jobs(env.GITHUB_RUN_ID ?? '', env.GITHUB_RUN_ATTEMPT ?? '1');
  previous = await previousRun();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error('::warning::CI timings incomplete: ' + message);
  warnings.push('部分计时数据不可用（' + cell(message) + '）。');
}

const lines = ['## CI #' + env.GITHUB_RUN_NUMBER, ''];
const finished = [...current.values()].filter((job) => job.started_at && job.completed_at && job.conclusion !== 'skipped');
if (finished.length) {
  const start = Math.min(...finished.map((job) => Date.parse(String(job.started_at))));
  const end = Math.max(...finished.map((job) => Date.parse(String(job.completed_at))));
  const total = finished.reduce((sum, job) => sum + (seconds(job) ?? 0), 0);
  lines.push(
    '从第一项开始到最后一项结束共 **' +
      elapsed(Math.round((end - start) / 1000)) +
      '**，' +
      finished.length +
      ' 个作业累计运行 **' +
      elapsed(total) +
      '**。汇总作业另计。',
    '',
  );
}
if (previous)
  lines.push(
    '与同分支、同触发方式的成功运行 [#' + previous.run.run_number + '](' + base + previous.run.id + ') 比较。仅计算两次都成功的同名项目。',
    '',
  );
for (const message of warnings) lines.push(message, '');
lines.push('| 作业 | 结果 | 用时 | 变化 | 缓存精确命中情况 | 失败或最耗时的步骤 |', '| --- | --- | ---: | ---: | --- | --- |');
const details = [];
for (const [name, { result, outputs }] of entries) {
  const job = current.get(name);
  const before = previous?.jobs.get(name);
  const url = base + env.GITHUB_RUN_ID + '/job/' + job?.id;
  const label = job ? '[' + name + '](' + url + ')' : name;
  const steps = (job?.steps ?? []).filter((step) => step.conclusion !== 'skipped');
  const highlight =
    steps.find((step) => step.conclusion === 'failure') ?? steps.toSorted((a, b) => (seconds(b) ?? 0) - (seconds(a) ?? 0))[0];
  let focus = '—';
  for (const step of steps) {
    const title = cell(step.name.replace(/@[a-f0-9]{40}$/, ''));
    const link = '[' + title + '](' + url + '#step:' + step.number + ':1)';
    if (step === highlight) focus = link + ' · ' + duration(step);
    const prior = before?.steps.filter((s) => s.name === step.name);
    const delta = prior?.length === 1 ? difference(step, prior[0]) : '—';
    details.push('| ' + [name, link, step.conclusion ?? '—', duration(step), delta].join(' | ') + ' |');
  }
  const cache = outputs.cache?.replaceAll('=True', ' 命中').replaceAll('=False', ' 未命中').replaceAll(', ', '，');
  lines.push('| ' + [label, result, duration(job), difference(job, before), cache || '—', focus].join(' | ') + ' |');
}
if (details.length)
  lines.push(
    '',
    '<details>',
    '<summary>查看全部 ' + details.length + ' 个步骤</summary>',
    '',
    '| 作业 | 步骤 | 结果 | 用时 | 变化 |',
    '| --- | --- | --- | ---: | ---: |',
    ...details,
    '',
    '</details>',
  );
await appendFile(env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n', 'utf8');
