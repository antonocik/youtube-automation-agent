'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { YouTubeAutomationAgent } = require('../index');

const agent = Object.create(YouTubeAutomationAgent.prototype);

test('Agent command rules map Indonesian requests to whitelisted actions', () => {
  assert.equal(agent.heuristicAgentPlan('buat video tentang candi borobudur').action, 'generate');
  assert.equal(agent.heuristicAgentPlan('buat video tentang candi borobudur').topic, 'candi borobudur');
  assert.equal(agent.heuristicAgentPlan('jalankan readiness sekarang').action, 'readiness');
  assert.equal(agent.heuristicAgentPlan('lihat jadwal tayang').action, 'schedule');
  assert.equal(agent.heuristicAgentPlan('status youtube saya').action, 'youtube_status');
  assert.equal(agent.heuristicAgentPlan('apa kabar pipeline').action, 'status');
});

test('Agent command summary reports the pipeline state it receives', () => {
  const summary = agent.agentContextSummary({
    stats: { productions: 5, published: 2 },
    jobs: [{ id: 'job_1', status: 'running', progress: 40 }],
    pipeline: [{ id: 'prod_1' }],
    schedule: [{ id: 'sched_1' }],
    readiness: { status: 'failed', blockingFailures: ['youtube_access'] }
  });
  assert.match(summary, /productions=5/);
  assert.match(summary, /readiness=failed/);
  assert.match(summary, /active_jobs=job_1:running:40%/);
});

test('Status action answers from live counts without touching the model', async () => {
  const reply = await agent.executeAgentCommand({ action: 'status' }, 'status', {
    stats: { productions: 3, published: 1 },
    jobs: [{ id: 'job_1', status: 'running', stage: 'render', progress: 70 }],
    pipeline: [{ id: 'prod_1', hasVideo: true }],
    schedule: [],
    readiness: { status: 'warning', blockingFailures: [] }
  });
  assert.equal(reply.action, 'status');
  assert.match(reply.reply, /3 produksi/);
  assert.match(reply.reply, /render 70%/);
});

test('Generate action queues a production and reports the job id', async () => {
  const calls = [];
  const stubbed = Object.create(YouTubeAutomationAgent.prototype);
  stubbed.startGenerationJob = async input => {
    calls.push(input);
    return { success: true, result: { id: 'job_42' } };
  };
  const outcome = await stubbed.executeAgentCommand({ action: 'generate', topic: 'sejarah candi', length: 'short' }, 'buat', {
    stats: {}, jobs: [], pipeline: [], schedule: [], readiness: {}
  });
  assert.deepEqual(calls[0], { topic: 'sejarah candi', length: 'short', source: 'agent' });
  assert.equal(outcome.jobId, 'job_42');
  assert.match(outcome.reply, /job_42/);
});

test('Generate action without a topic asks for one instead of failing', async () => {
  const stubbed = Object.create(YouTubeAutomationAgent.prototype);
  stubbed.planAgentCommand = async () => ({ action: 'answer', answer: 'no topic' });
  const outcome = await stubbed.executeAgentCommand({ action: 'generate' }, 'buat video', {
    stats: {}, jobs: [], pipeline: [], schedule: [], readiness: {}
  });
  assert.equal(outcome.action, 'generate');
  assert.match(outcome.reply, /topiknya/i);
});
