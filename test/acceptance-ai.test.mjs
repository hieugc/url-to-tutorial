import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runAiAcceptance } from '../scripts/acceptance-ai.mjs';
import { createGoalGuide } from '../src/goal-planner.mjs';

async function fixture(t) {
  const outDir = await mkdtemp(
    path.join(tmpdir(), 'utv-ai-test-'),
  );

  t.after(() => rm(outDir, {
    recursive: true,
    force: true,
  }));

  return {
    url: 'https://example.com',
    goal: 'Premium hosting',
    language: 'en',
    model: 'fixture-model',
    apiKey: 'fixture-secret',
    outDir,

    planner: (url, options) => createGoalGuide(url, {
      ...options,
      exploreImpl: async () => ({
        report: {
          pages: [{
            finalUrl: url,
            title: 'Fixture',
            candidates: [
              { text: 'Premium hosting', css: '#premium' },
              { text: 'Create account', css: '#signup' },
            ],
          }],
        },
      }),
    }),

    selector: async () => ({
      selectedIds: ['candidate-1'],
      reason: 'Fixture match',
    }),
  };
}

test('AI acceptance preserves evidence and leaves human review pending', async t => {
  const options = await fixture(t);
  const result = await runAiAcceptance(options);

  assert.equal(result.status, 'PASS');
  assert.equal(result.selectionAttempts, 1);
  assert.equal(result.allTasksComplete, false);

  const review = JSON.parse(
    await readFile(path.join(options.outDir, 'review.json')),
  );

  assert.equal(review.humanReview.status, 'PENDING');
  assert.equal(review.selected[0].selector, '#premium');
});

test('AI acceptance rejects invented IDs without retry', async t => {
  const options = await fixture(t);
  let calls = 0;

  options.selector = async () => {
    calls++;

    return {
      selectedIds: ['invented'],
      reason: 'Invalid',
    };
  };

  const result = await runAiAcceptance(options);

  assert.equal(result.status, 'FAIL');
  assert.equal(calls, 1);
});

test('AI acceptance forwards cancellation and persists an aborted result', async t => {
  const options = await fixture(t);
  const controller = new AbortController();

  options.signal = controller.signal;

  options.selector = async (_goal, _candidates, { signal }) => {
    controller.abort();
    signal.throwIfAborted();
  };

  const result = await runAiAcceptance(options);
  assert.equal(result.status, 'ABORTED');

  const stored = JSON.parse(
    await readFile(
      path.join(options.outDir, 'ai-acceptance.json'),
    ),
  );

  assert.equal(stored.status, 'ABORTED');
});

test('Missing key prevents discovery and API calls', async t => {
  const options = await fixture(t);
  options.apiKey = '';

  let calls = 0;

  options.planner = async () => {
    calls++;
    throw new Error('Unexpected call');
  };

  const result = await runAiAcceptance(options);

  assert.equal(result.status, 'FAIL');
  assert.equal(calls, 0);
});