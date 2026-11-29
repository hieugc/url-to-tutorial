import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import {
  createGoalGuide,
  selectWithOpenAI,
  verifySelection,
  verifyGoalRelevance,
  unsafeCandidateLabel,
} from '../src/goal-planner.mjs';
import { HttpUrl, Plan } from '../src/plan.mjs';

export async function runAiAcceptance({
  url,
  goal,
  model,
  apiKey,
  outDir,
  language = 'vi',
  signal,
  planner = createGoalGuide,
  selector = selectWithOpenAI,
}) {
  await mkdir(outDir, { recursive: true });

  const report = {
    startedAt: new Date().toISOString(),
    requestedModel: model,
    status: 'RUNNING',
    selectionAttempts: 0,
    checks: [],
    humanReview: 'PENDING',
    allTasksComplete: false,
  };

  try {
    HttpUrl.parse(url);

    assert.ok(
      typeof goal === 'string'
      && goal.trim().length >= 4
      && goal.length <= 400,
      'Goal must contain 4–400 characters',
    );

    assert.ok(
      !unsafeCandidateLabel(goal),
      'Goal contains sensitive or instruction-like text',
    );

    assert.ok(
      ['vi', 'en'].includes(language),
      'Language must be vi or en',
    );

    assert.ok(
      typeof apiKey === 'string' && apiKey.trim(),
      'OPENAI_API_KEY is required',
    );

    assert.ok(
      typeof model === 'string'
      && /^[a-z0-9._-]{3,80}$/i.test(model),
      'Set OPENAI_MODEL to a model available to your API account',
    );

    signal?.throwIfAborted();

    const result = await planner(url, {
      goal,
      language,
      ai: true,
      outDir,
      signal,

      selectImpl: async (
        requestedGoal,
        candidates,
        options = {},
      ) => {
        assert.equal(
          ++report.selectionAttempts,
          1,
          'Unexpected repeated model selection',
        );

        const signals = [
          signal,
          options.signal,
          AbortSignal.timeout(30_000),
        ].filter(Boolean);

        return selector(requestedGoal, candidates, {
          apiKey,
          model,
          signal: AbortSignal.any(signals),
        });
      },
    });

    signal?.throwIfAborted();

    assert.equal(
      report.selectionAttempts,
      1,
      'Hosted selector was not called',
    );

    assert.equal(result.report.status, 'completed');
    assert.equal(result.report.provider, 'openai');

    const plan = Plan.parse(result.plan);
    const { candidates, selectedIds } = result.evidence;

    assert.ok(
      candidates.every(c => !unsafeCandidateLabel(c.text)),
      'Unsafe label in planner evidence',
    );

    const selected = verifyGoalRelevance(
      goal,
      verifySelection(selectedIds, candidates),
    );

    assert.equal(plan.steps.length, selected.length + 1);
    assert.equal(plan.steps.at(-1).action, 'stop');

    selected.forEach((candidate, index) => {
      const step = plan.steps[index];

      assert.equal(step.action, 'highlight');
      assert.deepEqual(step.target, {
        css: candidate.css,
      });
      assert.equal(
        step.title,
        candidate.text.slice(0, 160),
      );
    });

    assert.ok(
      plan.steps.every(s =>
        !s.reviewed
        && s.url === undefined
        && s.value === undefined),
    );

    report.checks = [
      'Hosted selector invoked once; no runner retry',
      'Plan passes the existing runtime Zod schema',
      'Selected IDs exist in observed candidates and have lexical goal support',
      'Highlight selectors and titles match the selected DOM evidence',
      'Only unapproved highlight steps and a terminal stop are present',
    ];

    report.selectedIds = selectedIds;
    report.status = 'PASS';

    await writeFile(
      path.join(outDir, 'review.json'),
      JSON.stringify({
        goal,
        url: result.evidence.url,
        requestedModel: model,
        selected: selected.map(c => ({
          id: c.id,
          label: c.text,
          selector: c.css,
        })),
        humanReview: {
          status: 'PENDING',
          relevantToGoal: null,
          sufficientCoverage: null,
          labelsMatchScreenshot: null,
          privacyAcceptable: null,
          notes: '',
        },
      }, null, 2),
    );
  } catch (error) {
    report.status = signal?.aborted ? 'ABORTED' : 'FAIL';

    const message = String(error?.message || error);

    report.error = apiKey
      ? message.replaceAll(apiKey, '[REDACTED]')
      : message;
  } finally {
    report.finishedAt = new Date().toISOString();

    await writeFile(
      path.join(outDir, 'ai-acceptance.json'),
      JSON.stringify(report, null, 2),
    );
  }

  return report;
}

async function main() {
  const { values } = parseArgs({
    options: {
      url: { type: 'string' },
      goal: { type: 'string' },
      language: { type: 'string', default: 'vi' },
      model: { type: 'string' },
    },
  });

  if (!values.url || !values.goal) {
    throw new Error(
      'Usage: npm run acceptance:ai -- --url URL '
      + '--goal "Specific goal" [--model MODEL]',
    );
  }

  const root = fileURLToPath(new URL('../', import.meta.url));
  const outDir = path.join(
    root,
    'output',
    'acceptance-ai-' + randomUUID(),
  );

  const controller = new AbortController();
  let interrupted = false;

  const stop = () => {
    interrupted = true;
    controller.abort();
  };

  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  try {
    const report = await runAiAcceptance({
      ...values,
      model: values.model || process.env.OPENAI_MODEL,
      apiKey: process.env.OPENAI_API_KEY,
      outDir,
      signal: AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(180_000),
      ]),
    });

    console.log(`${report.status}\nEvidence: ${outDir}`);

    if (report.error) console.error(report.error);

    process.exitCode = interrupted
      ? 130
      : report.status === 'PASS' ? 0 : 1;
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}

if (
  process.argv[1]
  && pathToFileURL(path.resolve(process.argv[1])).href
    === import.meta.url
) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}