import { recordInferenceEvents } from './inference-audit-helper.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { InMemoryArtifactRepository, InMemoryEventRepository } from '@agent-core/persistence';
import { ModelProviderError, createProviderContextState, compileModelRequest, requestAccountingInputTokens } from '@agent-core/model';
import {
  AgentRuntime,
  agentEventCodec,
  InferenceService,
  InMemoryInferenceRepository,
  InferenceOutcomeUnknownError,
  InferenceContextRejectedError,
  InferenceBudgetExceededError
} from '@agent-core/runtime';
import { JsonlInferenceRepository } from '@agent-core/runtime/node';

const profile = {
  id: 'classifier',
  provider: 'fixture',
  capabilities: {
    streaming: false,
    toolCalling: false,
    supportedToolInputs: [{ kind: 'json' }],
    jsonMode: true,
    jsonSchema: false,
    logprobs: false,
    temperature: false,
    topP: false
  },
  modalities: { input: ['text'], output: ['text'] },
  limits: { contextTokens: 20000, outputTokens: 1000 },
  supportedParameters: ['maxOutputTokens', 'responseFormat']
};
function fixture(complete) {
  return {
    id: 'fixture',
    implementationId: 'fixture@1',
    describe: () => ({ id: 'fixture', displayName: 'Fixture', defaultModel: 'classifier' }),
    describeModel: async () => profile,
    complete
  };
}
function response(request, content = '{"category":"inquiry"}') {
  return {
    provider: 'fixture',
    model: request.model,
    content,
    terminationReason: 'stop',
    usage: { promptTokens: 40, completionTokens: 10, totalTokens: 50 }
  };
}
function input(invocationId = 'one', ownerId = 'work') {
  return {
    invocationId,
    ownerId,
    purpose: 'classification',
    request: {
      model: 'classifier',
      messages: [
        { role: 'developer', content: 'Classify the text.' },
        { role: 'user', content: 'When does it open?' }
      ],
      responseFormat: 'json',
      maxOutputTokens: 100
    }
  };
}

for (const method of ['complete', 'stream', 'completeCompiled', 'streamCompiled']) {
  test(`direct provider ${method} retains its receiver and every transport option`, async () => {
    const streaming = method.startsWith('stream');
    const compiled = method.endsWith('Compiled');
    const modelProfile = { ...profile, capabilities: { ...profile.capabilities, streaming } };
    const calls = [];
    const provider = fixture(async () => { throw new Error('Wrong provider method selected.'); });
    provider.describeModel = async () => modelProfile;
    const receive = function(request, options) {
      assert.equal(this, provider);
      const logical = compiled ? request.logicalRequest : request;
      calls.push({ request, options });
      return response(logical);
    };
    provider[method] = streaming
      ? async function*(request, options) {
          yield { type: 'done', response: receive.call(this, request, options) };
        }
      : receive;
    const service = InferenceService.inMemory({ provider });
    const session = service.createSession();
    const request = input().request;
    const transport = { affinityKey: 'session-scope', signal: new AbortController().signal };
    const value = compiled
      ? await service.compile(request, modelProfile, { outputReservation: 100 })
      : request;
    if (streaming) {
      for await (const event of session[method](value, transport)) void event;
    } else await session[method](value, transport);
    assert.equal(calls[0].request, value);
    assert.equal(calls[0].options, transport);

    const result = await service.invoke({ ...input(), profile: modelProfile });
    assert.equal(result.response.content, '{"category":"inquiry"}');
    assert.equal(calls.length, 2);
    assert.equal(calls[1].options.affinityKey, 'work');
  });
}

test('local admission failure records not-sent without provider execution or unknown exposure', async () => {
  let calls = 0;
  const provider = fixture(async request => { calls++; return response(request); });
  const repository = new InMemoryInferenceRepository();
  const service = new InferenceService({ provider, repository, artifacts: new InMemoryArtifactRepository(),
    admitRequest() { throw new Error('Application admission denied'); }
  });
  await assert.rejects(service.invoke(input()), /Application admission denied/);
  const state = await repository.load('work', { invocationId: 'one' });
  assert.equal(state.invocation.notSent.type, 'inference.not_sent');
  assert.equal(state.invocation.uncertain, undefined);
  assert.equal(state.committed.usage.promptTokens, 0);
  assert.equal(calls, 0);
});

test('runtime admission failure ends before any provider effect starts', async () => {
  let calls = 0;
  const provider = fixture(async request => { calls++; return response(request); });
  const service = InferenceService.inMemory({ provider,
    admitRequest() { throw new Error('Application admission denied'); }
  });
  const events = new InMemoryEventRepository(agentEventCodec);
  const result = await new AgentRuntime({ provider, model: 'classifier', maxOutputTokens: 100,
    toolBoundary: { authorizationPolicyId: 'test', executionTargetId: 'test' },
    inferenceService: service, repositories: { events }, tools: []
  }).run({ task: 'Inspect a file' }).result;
  assert.equal(result.state, 'ended');
  assert.equal(result.terminal.executionStatus, 'failed');
  assert.equal(calls, 0);
});

test('classification uses durable invocation without a session, workflow, checks, or final-text contract', async () => {
  let calls = 0;
  const repository = new InMemoryInferenceRepository();
  const artifacts = new InMemoryArtifactRepository();
  const provider = fixture(async (request) => {
    calls++;
    assert.equal(request.messages.length, 2);
    return response(request);
  });
  const service = new InferenceService({
    provider,
    repository,
    artifacts,
    budget: { maxInvocations: 1 }
  });
  const first = await service.invoke(input());
  assert.deepEqual(JSON.parse(first.response.content), { category: 'inquiry' });
  const replay = await new InferenceService({
    provider,
    repository,
    artifacts,
    budget: { maxInvocations: 1 }
  }).invoke(input());
  assert.equal(replay.replayed, true);
  assert.equal(calls, 1);
  await assert.rejects(
    service.invoke({
      ...input(),
      request: { ...input().request, messages: [{ role: 'user', content: 'Changed input' }] }
    }),
    /different input/
  );
  await assert.rejects(service.invoke(input('two')), InferenceBudgetExceededError);
  const state = await repository.load('work', { invocationId: 'one' });
  assert.equal(state.committed.invocations, 1);
  assert.equal(state.invocation.settlement.usage.promptTokens, 40);
});

test('concurrent auxiliary invocations reserve one shared owner budget transactionally', async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const provider = fixture(async (request) => {
    calls++;
    await gate;
    return response(request);
  });
  const repository = new InMemoryInferenceRepository();
  const artifacts = new InMemoryArtifactRepository();
  const services = [0, 1].map(
    () => new InferenceService({ provider, repository, artifacts, budget: { maxInvocations: 1 } })
  );
  const attempts = services.map((service, index) => service.invoke(input(`call${index}`)));
  const results = Promise.allSettled(attempts);
  try {
    // The admitted call remains at the gate until its competitor has been rejected.
    await Promise.race(attempts.map(attempt => attempt.catch(() => undefined)));
  } finally {
    release();
  }
  const settled = await results;
  assert.equal(calls, 1);
  assert.equal(settled.filter((item) => item.status === 'fulfilled').length, 1);
  const failure = settled.find(item => item.status === 'rejected').reason;
  assert.ok(failure instanceof InferenceBudgetExceededError);
  const diagnostic = failure.diagnostic;
  assert.equal(diagnostic.ownerId, 'work');
  assert.equal(diagnostic.resource, 'invocations');
  assert.equal(diagnostic.limit, 1);
  assert.equal(diagnostic.settled, 0);
  assert.equal(diagnostic.outstanding, 1);
  assert.equal(diagnostic.candidate, 1);
  assert.equal(diagnostic.replacing, 0);
  assert.equal(diagnostic.projected, 2);
  assert.ok(['call0', 'call1'].includes(diagnostic.invocationId));
  assert.ok(Object.isFrozen(diagnostic));
  assert.ok(Object.isFrozen(diagnostic.ledgerTail));
  assert.ok(Object.isFrozen(diagnostic.inputAccounting));
  assert.ok(Object.isFrozen(diagnostic.inputAccounting.unknownKinds));
  const owner = await repository.load('work');
  assert.equal(owner.settledUsage.invocations, 1);
  assert.ok(owner.tail.sequence > diagnostic.ledgerTail.sequence);
  assert.equal(diagnostic.settled, 0, 'Later settlement cannot rewrite the admission snapshot.');
});

test('prompt allowance diagnostics separate settled usage, uncertain exposure and the rejected candidate', async () => {
  let calls = 0;
  const provider = fixture(async request => {
    if (++calls === 2) throw new Error('Connection lost after dispatch');
    return response(request);
  });
  const repository = new InMemoryInferenceRepository();
  const service = new InferenceService({ provider, repository, artifacts: new InMemoryArtifactRepository(),
    budget: { maxPromptTokens: 1000 } });
  await service.invoke(input('settled'));
  await assert.rejects(service.invoke(input('uncertain')), InferenceOutcomeUnknownError);
  const before = await repository.load('work', { invocationId: 'uncertain' });
  const candidate = { ...input('candidate'), request: { ...input().request,
    messages: [{ role: 'user', content: 'Additional evidence. '.repeat(1000) }] } };
  const compiled = await service.compile(candidate.request, profile, { outputReservation: 100 });
  assert.ok(requestAccountingInputTokens(compiled.accounting) > 1000);
  await assert.rejects(service.invoke({ ...candidate, compiled }), error => {
    assert.ok(error instanceof InferenceBudgetExceededError);
    const diagnostic = error.diagnostic;
    assert.equal(diagnostic.resource, 'prompt_tokens');
    assert.equal(diagnostic.invocationId, 'candidate');
    assert.equal(diagnostic.inputIdentity, compiled.inputIdentity);
    assert.deepEqual(diagnostic.ledgerTail, before.tail);
    assert.equal(diagnostic.limit, 1000);
    assert.equal(diagnostic.settled, 40);
    assert.equal(diagnostic.outstanding, before.invocation.start.reservation.promptTokens);
    assert.equal(diagnostic.candidate, requestAccountingInputTokens(compiled.accounting));
    assert.equal(diagnostic.projected, diagnostic.settled + diagnostic.outstanding + diagnostic.candidate);
    assert.equal(diagnostic.inputAccounting.basis, 'compiled_accounting');
    assert.match(error.message, /40 settled.*outstanding reservations.*candidate.*limit 1000/);
    return true;
  });
  assert.deepEqual((await repository.load('work')).tail, before.tail);
  assert.equal(calls, 2, 'Rejection neither dispatches nor releases uncertain exposure.');
});

test('runtime termination retains the completion allowance explanation without dispatch', async () => {
  let calls = 0;
  const provider = fixture(async request => { calls++; return response(request); });
  const service = InferenceService.inMemory({ provider, budget: { maxCompletionTokens: 50 } });
  const events = new InMemoryEventRepository(agentEventCodec);
  const result = await new AgentRuntime({ provider, model: 'classifier', maxOutputTokens: 100,
    inferenceService: service, repositories: { events },
    toolBoundary: { authorizationPolicyId: 'test', executionTargetId: 'test' }
  }).run({ task: 'Answer.' }).result;
  assert.equal(result.terminal?.executionStatus, 'failed', JSON.stringify(result));
  assert.match(result.terminal.errorMessage, /completion_tokens.*0 settled.*0 outstanding reservations.*100 candidate.*limit 50/);
  assert.equal(calls, 0);
  const ended = await events.latestOfType(result.terminal.runId, 'run.ended');
  assert.equal(ended.event.terminal.errorMessage, result.terminal.errorMessage);
});

test('aborted dispatch remains uncertain, does not replay spend, and a late result settles its original identity', async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const provider = fixture(async (request) => {
    calls++;
    await gate;
    return response(request, 'late');
  });
  const repository = new InMemoryInferenceRepository();
  const artifacts = new InMemoryArtifactRepository();
  const service = new InferenceService({ provider, repository, artifacts });
  const controller = new AbortController();
  const active = service.invoke({ ...input(), signal: controller.signal });
  while (calls === 0) await new Promise((resolve) => setTimeout(resolve, 1));
  controller.abort(new Error('stop'));
  await assert.rejects(active, InferenceOutcomeUnknownError);
  await assert.rejects(service.invoke(input()), InferenceOutcomeUnknownError);
  assert.equal(calls, 1);
  release();
  while (!(await repository.load('work', { invocationId: 'one' })).invocation.settlement)
    await new Promise((resolve) => setTimeout(resolve, 1));
  const replay = await service.invoke(input());
  assert.equal(replay.response.content, 'late');
  assert.equal(replay.replayed, true);
  assert.equal(calls, 1);
});

test('unavailable provider outcome survives repository reopen and preserves reserved budget', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'inference-reopen-'));
  try {
    const repository = new JsonlInferenceRepository({ rootDir: path.join(root, 'events') });
    const artifacts = new InMemoryArtifactRepository();
    let calls = 0;
    const provider = fixture(async () => {
      calls++;
      throw new Error('disconnect');
    });
    await assert.rejects(
      new InferenceService({
        provider,
        repository,
        artifacts,
        budget: { maxInvocations: 1 }
      }).invoke(input()),
      InferenceOutcomeUnknownError
    );
    const reopened = new InferenceService({
      provider,
      repository: new JsonlInferenceRepository({ rootDir: path.join(root, 'events') }),
      artifacts,
      budget: { maxInvocations: 1 }
    });
    await assert.rejects(reopened.invoke(input()), InferenceOutcomeUnknownError);
    await assert.rejects(reopened.invoke(input('different')), InferenceBudgetExceededError);
    assert.equal(calls, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('aborting before admission consumes no invocation and auxiliary inference rejects missing durability', async () => {
  const repository = new InMemoryInferenceRepository();
  let calls = 0;
  const provider = fixture(async (request) => {
    calls++;
    return response(request);
  });
  const service = new InferenceService({
    provider,
    repository,
    artifacts: new InMemoryArtifactRepository()
  });
  await assert.rejects(
    service.invoke({ ...input(), signal: AbortSignal.abort(new Error('before')) }),
    /before/
  );
  assert.equal((await repository.load('work')).committed.invocations, 0);
  assert.equal(calls, 0);
  assert.throws(
    () => new InferenceService({ provider }),
    /explicit invocation and artifact repositories/
  );
});

test('primary runtime requests and auxiliary verification consume the same durable owner allowance', async () => {
  let calls = 0;
  const provider = fixture(async (request) => {
    calls++;
    return response(request, 'Primary result.');
  });
  const repository = new InMemoryInferenceRepository();
  const artifacts = new InMemoryArtifactRepository();
  const service = new InferenceService({
    provider,
    repository,
    artifacts,
    budget: { maxInvocations: 1 }
  });
  const events = new InMemoryEventRepository(agentEventCodec);
  const runtime = new AgentRuntime({
    provider,
    model: 'classifier',
    inferenceService: service,
    maxOutputTokens: 100,
    repositories: { events, artifacts },
    toolBoundary: { authorizationPolicyId: 'none', executionTargetId: 'none' }
  });
  const result = await runtime.run({ runId: 'shared-owner', task: 'Produce the primary result.' })
    .result;
  assert.equal(result.state, 'ended');
  assert.equal(result.terminal.executionStatus, 'completed');
  await assert.rejects(
    service.invoke({ ...input('verification', 'shared-owner'), purpose: 'semantic_verification' }),
    InferenceBudgetExceededError
  );
  assert.equal(calls, 1);
  assert.equal((await repository.load('shared-owner')).committed.invocations, 1);
});

test('durable output replay preserves binary media and provider protocol ownership', async () => {
  const repository = new InMemoryInferenceRepository();
  const artifacts = new InMemoryArtifactRepository();
  let calls = 0;
  const provider = fixture(async (request) => {
    calls++;
    return {
      ...response(request),
      output: [
        {
          type: 'media',
          part: {
            type: 'image',
            image: { type: 'bytes', data: new Uint8Array([0, 127, 255]), mediaType: 'image/png' }
          }
        }
      ]
    };
  });
  const service = new InferenceService({ provider, repository, artifacts });
  const first = await service.invoke(input());
  const replay = await new InferenceService({ provider, repository, artifacts }).invoke(input());
  assert.equal(calls, 1);
  assert.deepEqual(replay.response.output, first.response.output);
  assert.deepEqual(
    [...Buffer.from(replay.response.output[0].part.image.data, 'base64')],
    [0, 127, 255]
  );
});

test('known monetary spend persists before later admission rejects and unknown prices remain explicit', async () => {
  const repository = new InMemoryInferenceRepository();
  const artifacts = new InMemoryArtifactRepository();
  const priced = { ...profile, pricing: { currency: 'USD', rates: { input: 1, output: 1 } } };
  let calls = 0;
  const provider = {
    ...fixture(async (request) => {
      calls++;
      return {
        ...response(request),
        usage: { promptTokens: 300, completionTokens: 100, totalTokens: 400 }
      };
    }),
    describeModel: async () => priced
  };
  const service = new InferenceService({
    provider,
    repository,
    artifacts,
    budget: { maxKnownCost: { amount: 0.0003, currency: 'USD' } }
  });
  const settled = await service.invoke(input());
  assert.equal(settled.cost.status, 'known');
  assert.ok(Math.abs(settled.cost.amount - 0.0004) < 1e-12);
  assert.ok(
    Math.abs(
      (await repository.load('work', { invocationId: 'one' })).invocation.settlement.cost.amount - 0.0004
    ) < 1e-12
  );
  await assert.rejects(
    service.invoke(input('after')),
    (error) => {
      assert.ok(error instanceof InferenceBudgetExceededError);
      assert.equal(error.resource, 'known_cost');
      assert.equal(error.diagnostic.currency, 'USD');
      assert.equal(error.diagnostic.settled, settled.cost.amount);
      assert.equal(error.diagnostic.outstanding, 0);
      assert.equal(error.diagnostic.limit, 0.0003);
      assert.match(error.message, /limit 0.0003 USD/);
      return true;
    }
  );
  assert.equal(calls, 1);
  const unknown = await new InferenceService({
    provider: fixture(async (request) => response(request)),
    repository: new InMemoryInferenceRepository(),
    artifacts
  }).invoke(input());
  assert.equal(unknown.cost.status, 'unknown');
  assert.equal(unknown.cost.unknownTokens, 50);
  assert.equal(unknown.cost.amount, undefined);
});

test('fencing rejection before dispatch durably releases the owning reservation', async () => {
  const repository = new InMemoryInferenceRepository();
  const artifacts = new InMemoryArtifactRepository();
  let calls = 0;
  const provider = fixture(async (request) => {
    calls++;
    return response(request);
  });
  const service = new InferenceService({
    provider,
    repository,
    artifacts,
    budget: { maxInvocations: 1 }
  });
  await assert.rejects(
    service.invokeWithLifecycle(
      { request: input().request, profile, session: { complete: provider.complete }, turnIndex: 0 },
      {
        notSent: async cause => { throw cause; },
        start: async () => {
          throw new Error('fencing denied');
        },
        settle: async () => {
          throw new Error('must not settle');
        },
        uncertain: async () => {
          throw new Error('must not invent uncertainty');
        }
      },
      input()
    ),
    /fencing denied/
  );
  const rejected = (await repository.load('work', { invocationId: 'one' })).invocation;
  assert.equal(rejected.notSent.type, 'inference.not_sent');
  assert.equal(rejected.uncertain, undefined);
  assert.equal(calls, 0);
  await service.invoke(input('allowed'));
  assert.equal(calls, 1);
});

test('cancellation during durable reservation releases only a request that never dispatched', async () => {
  const repository = new InMemoryInferenceRepository();
  const append = repository.append.bind(repository);
  const abort = new AbortController();
  repository.append = async (owner, event, tail) => {
    const result = await append(owner, event, tail);
    if (event.type === 'inference.started') abort.abort(new Error('before dispatch'));
    return result;
  };
  let calls = 0;
  const service = new InferenceService({
    provider: fixture(async (request) => {
      calls++;
      return response(request);
    }),
    repository,
    artifacts: new InMemoryArtifactRepository()
  });
  await assert.rejects(service.invoke({ ...input(), signal: abort.signal }), /before dispatch/);
  assert.equal(calls, 0);
  const record = (await repository.load('work', { invocationId: 'one' })).invocation;
  assert.ok(record.notSent);
  assert.equal(record.uncertain, undefined);
});

test('inference budget configuration is owned at construction and rejects unknown limits', async () => {
  const budget = { maxInvocations: 1 };
  let calls = 0;
  const provider = fixture(async (request) => {
    calls++;
    return response(request);
  });
  const service = new InferenceService({
    provider,
    repository: new InMemoryInferenceRepository(),
    artifacts: new InMemoryArtifactRepository(),
    budget
  });
  budget.maxInvocations = 0;
  await service.invoke(input());
  await assert.rejects(service.invoke(input('second')), InferenceBudgetExceededError);
  assert.equal(calls, 1);
  assert.throws(
    () => InferenceService.inMemory({ provider, budget: { maxInvocations: 1, invented: 2 } }),
    /Unsupported/
  );
});

test('runtime binds cancellation before compilation and dispatches the exact immutable admitted request', async () => {
  const { compileModelRequest } = await import('@agent-core/model');
  let compiled;
  let sends = 0;
  const provider = {
    ...fixture(async () => {
      throw new Error('compiled dispatch required');
    }),
    compileRequest: async (request) => {
      compiled = await compileModelRequest({
        request,
        profile,
        body: {
          model: request.model,
          messages: request.messages,
          max_output_tokens: request.maxOutputTokens
        },
        endpoint: 'fixture'
      });
      return compiled;
    },
    completeCompiled: async (value) => {
      assert.equal(value, compiled);
      assert.ok(Object.isFrozen(value));
      assert.ok(value.logicalRequest.signal);
      sends++;
      return response(value.logicalRequest, 'Done.');
    }
  };
  const runtime = new AgentRuntime({
    provider,
    model: 'classifier',
    maxOutputTokens: 100,
    repositories: { events: new InMemoryEventRepository(agentEventCodec) },
    toolBoundary: { authorizationPolicyId: 'none', executionTargetId: 'none' }
  });
  const ended = await runtime.run({ task: 'Use the admitted body.' }).result;
  assert.equal(ended.terminal.executionStatus, 'completed');
  assert.equal(sends, 1);
});

test('precompiled input is admitted before any invocation or external effect is started', async () => {
  const { compileModelRequest } = await import('@agent-core/model');
  let calls = 0;
  let starts = 0;
  const provider = fixture(async (request) => {
    calls++;
    return response(request);
  });
  const repository = new InMemoryInferenceRepository();
  const service = new InferenceService({
    provider,
    repository,
    artifacts: new InMemoryArtifactRepository()
  });
  const request = { model: profile.id, messages: [{ role: 'user', content: 'Hello' }] };
  for (const policy of [{}, { outputReservation: 100_000 }]) {
    const compiled = await compileModelRequest({
      request,
      profile,
      body: request,
      endpoint: 'fixture',
      ...policy
    });
    await assert.rejects(
      service.invokeWithLifecycle(
        { request, compiled, profile, session: service.createSession(), turnIndex: 1 },
        {
          async notSent(cause) { throw cause; },
          async start() {
            starts++;
          },
          async settle() {
            assert.fail('Rejected input cannot settle');
          },
          async uncertain() {
            assert.fail('Admission failure is not an unknown provider outcome');
          }
        },
        input()
      ),
      /admission limits/
    );
  }
  assert.equal(starts, 0);
  assert.equal(calls, 0);
  assert.equal((await repository.load('work')).committed.invocations, 0);
  await service.invoke(input());
  assert.equal(calls, 1);
});

test('runtime reserves Codex output without sending an unsupported generation control', async () => {
  const { OpenAICodexProvider } = await import('@agent-core/provider-openai-codex');
  const token = `test.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'offline-test' } })).toString('base64url')}.test`;
  const requests = [];
  const provider = new OpenAICodexProvider({
    auth: {
      type: 'bearer',
      tokenProvider: {
        describe: () => ({ type: 'oauth', label: 'offline test', provider: 'openai-codex' }),
        async getBearerToken() {
          return { token };
        }
      }
    },
    async fetch(_url, init) {
      const body = JSON.parse(init.body);
      requests.push(body);
      assert.equal('max_output_tokens' in body, false);
      return new Response(
        `data: ${JSON.stringify({ type: 'response.completed', response: { id: 'first-response', model: body.model, status: 'completed', output_text: 'Hello.', output: [] } })}\n\n`,
        { headers: { 'Content-Type': 'text/event-stream' } }
      );
    }
  });
  const repository = new InMemoryInferenceRepository();
  const service = new InferenceService({
    provider,
    repository,
    artifacts: new InMemoryArtifactRepository()
  });
  const audit = recordInferenceEvents(repository);
  for (const maxOutputTokens of [64, 777]) {
    const runtime = new AgentRuntime({
      maxOutputTokens,
      provider,
      model: 'gpt-5.6-luna',
      inferenceService: service,
      repositories: { events: new InMemoryEventRepository(agentEventCodec) },
      toolBoundary: { authorizationPolicyId: 'none', executionTargetId: 'none' }
    });
    const run = runtime.run({ task: 'Say hello.' });
    const result = await run.result;
    assert.equal(result.state, 'ended');
    assert.equal(result.terminal.executionStatus, 'completed', JSON.stringify(result));
    const started = audit.filter(({ ownerId, event }) => ownerId === result.terminal.runId && event.type === 'inference.started');
    assert.equal(started.length, 1);
    const invocation = (await repository.load(result.terminal.runId, { invocationId: started[0].event.invocationId })).invocation;
    assert.equal(invocation.start.reservation.completionTokens, maxOutputTokens);
    assert.ok(invocation.settlement);
    assert.equal(invocation.uncertain, undefined);
  }
  assert.equal(requests.length, 2);
});

test('interrupted provider output preserves the cause and partial text without redispatch', async () => {
  const events = [];
  const repository = new InMemoryEventRepository(agentEventCodec);
  let calls = 0;
  const provider = {
    ...fixture(async () => assert.fail('stream required')),
    describeModel: async () => ({
      ...profile,
      capabilities: { ...profile.capabilities, streaming: true }
    }),
    async *stream() {
      calls++;
      yield { type: 'content', content: 'Partial answer', accumulated: 'Partial answer' };
      throw new Error('Connection closed while reading the response');
    }
  };
  const runtime = new AgentRuntime({ maxOutputTokens: 64,
    provider,
    model: profile.id,
    onProgress: (event) => {
      events.push(event);
    },
    repositories: { events: repository },
    toolBoundary: { authorizationPolicyId: 'none', executionTargetId: 'none' }
  });
  const run = runtime.run({ task: 'Explain.' });
  const result = await run.result;
  assert.equal(result.state, 'suspended');
  assert.equal(result.reason, 'provider_outcome_unknown');
  assert.equal(calls, 1);
  const interrupted = events.find((event) => event.type === 'assistant.interrupted');
  assert.equal(interrupted.content, 'Partial answer');
  assert.equal(interrupted.modelOutput.status, 'partial');
  assert.equal(
    interrupted.diagnostic.causeSummary.message,
    'Connection closed while reading the response'
  );
});

test('durable replay binds the output reservation policy independently of the wire request', async () => {
  let calls = 0;
  const provider = fixture(async (request) => {
    calls++;
    return response(request);
  });
  const service = InferenceService.inMemory({ provider });
  const request = { model: profile.id, messages: [{ role: 'user', content: 'Hello' }] };
  const invocation = { ...input(), request, outputReservation: 100 };
  await service.invoke(invocation);
  assert.equal((await service.invoke(invocation)).replayed, true);
  await assert.rejects(
    service.invoke({ ...invocation, outputReservation: 200 }),
    /different input or configuration/
  );
  assert.equal(calls, 1);
});

test('definitive context rejection is recorded and replay cannot dispatch the rejected request', async () => {
  const repository = new InMemoryInferenceRepository();
  const artifacts = new InMemoryArtifactRepository();
  let calls = 0;
  const provider = fixture(async () => {
    calls++;
    throw new ModelProviderError({
      provider: 'fixture',
      code: 'context_overflow',
      message: 'Input exceeds the provider context limit.'
    });
  });
  const open = () =>
    new InferenceService({ provider, repository, artifacts, budget: { maxInvocations: 1 } });
  await assert.rejects(open().invoke(input()), InferenceContextRejectedError);
  const recorded = (await repository.load('work', { invocationId: 'one' })).invocation;
  assert.equal(recorded.rejected.code, 'context_overflow');
  assert.equal(recorded.notSent, undefined, 'A rejected network request was still sent.');
  assert.equal(recorded.uncertain, undefined);
  assert.equal(recorded.settlement, undefined, 'No model response or usage was invented.');
  assert.match(recorded.rejected.inputIdentity, /^sha256:/u);
  await assert.rejects(open().invoke(input()), InferenceContextRejectedError);
  await assert.rejects(open().invoke(input('another')), InferenceBudgetExceededError);
  assert.equal(calls, 1, 'Neither replay nor an exhausted attempt budget can dispatch.');
});

test('context error after partial streamed output remains uncertain', async () => {
  for (const update of [
    { type: 'content', content: 'Original answer', accumulated: 'Original answer' },
    {
      type: 'reasoning',
      reasoning: 'Original reasoning',
      accumulatedReasoning: 'Original reasoning'
    }
  ]) {
    const repository = new InMemoryInferenceRepository();
    const provider = {
      ...fixture(async () => assert.fail('Expected streaming')),
      describeModel: async () => ({
        ...profile,
        capabilities: { ...profile.capabilities, streaming: true }
      }),
      async *stream() {
        yield update;
        throw new ModelProviderError({
          provider: 'fixture',
          code: 'context_overflow',
          message: 'Capacity error after output.'
        });
      }
    };
    const service = new InferenceService({
      provider,
      repository,
      artifacts: new InMemoryArtifactRepository()
    });
    await assert.rejects(service.invoke(input()), InferenceOutcomeUnknownError);
    const recorded = (await repository.load('work', { invocationId: 'one' })).invocation;
    assert.ok(recorded.uncertain);
    assert.equal(recorded.rejected, undefined);
  }
});

test('accounting catches up once and reads only new records across invocations and runs', async () => {
  const { EventInferenceRepository, inferenceEventCodec } = await import('@agent-core/runtime');
  const events = new InMemoryEventRepository(inferenceEventCodec);
  let recordsRead = 0;
  const observedEvents = {
    tail: events.tail.bind(events), appendConditional: events.appendConditional.bind(events),
    async readRange(...args) {
      const page = await events.readRange(...args);
      recordsRead += page.records.length;
      return page;
    }
  };
  let repository = new EventInferenceRepository(observedEvents);
  const artifacts = new InMemoryArtifactRepository();
  const provider = fixture(async (request) => response(request));
  for (let index = 0; index < 40; index++) {
    if (index === 20) {
      repository = new EventInferenceRepository(observedEvents);
      await repository.load('work'); // Explicit cold rebuild, outside the hot-path measurement.
    }
    const before = recordsRead;
    const service = new InferenceService({ provider, repository, artifacts });
    await service.invoke({ ...input(`invocation-${index}`), runId: `run-${index}` });
    const run = await service.settledRunUsage('work', `run-${index}`);
    const owner = await repository.load('work');
    assert.equal(run.invocations, 1);
    assert.equal(owner.settledUsage.invocations, index + 1);
    assert.equal(owner.settledUsage.usage.promptTokens, (index + 1) * 40);
    assert.ok(recordsRead - before <= 2, `Invocation ${index} reread ${recordsRead - before} records.`);
  }
});

test('generation allowance is required even when provider output capacity is unknown', async () => {
  const provider = fixture(async (request) => response(request));
  const service = InferenceService.inMemory({ provider });
  const { maxOutputTokens, ...request } = input().request;
  await assert.rejects(service.invoke({ ...input(), request }), /explicit.*allowance|explicit.*reservation/i);
  await assert.rejects(service.invoke({ ...input(), request: { ...request, maxOutputTokens: 1001 } }), /capacity/i);
  const unknown = { ...profile, limits: { contextTokens: 20000 } };
  const result = await service.invoke({ ...input(), profile: unknown, request: { ...request, maxOutputTokens } });
  assert.equal(result.status, 'settled');
});


test('unquantified input stays usable without a budget and reserves its input bound under explicit budgets', async () => {
  const initial = input().request;
  const state = await createProviderContextState({ provider: 'fixture', endpoint: 'fixture',
    protocolRevision: 'test', request: initial, requestId: 'previous', kind: 'opaque',
    requiresExactPrefix: false,
    data: { encrypted: 'original-state' } });
  const request = { ...initial, messages: [...initial.messages, { role: 'protocol', content: '', state }] };
  let calls = 0;
  const provider = fixture(async request => { calls++; return response(request); });
  const service = InferenceService.inMemory({ provider });
  await service.invoke({ ...input(), request });
  assert.equal(calls, 1);
  const repository = new InMemoryInferenceRepository();
  const bounded = new InferenceService({ provider, repository, artifacts: new InMemoryArtifactRepository(),
    budget: { maxPromptTokens: 20000 } });
  await bounded.invoke({ ...input(), request });
  assert.equal((await repository.load('work', { invocationId: 'one' })).invocation.start.reservation.promptTokens, 19900);
  const tooSmall = InferenceService.inMemory({ provider, budget: { maxPromptTokens: 100 } });
  await assert.rejects(tooSmall.invoke({ ...input(), request }), error => {
    assert.ok(error instanceof InferenceBudgetExceededError);
    assert.equal(error.diagnostic.resource, 'prompt_tokens');
    assert.equal(error.diagnostic.candidate, 19900);
    assert.equal(error.diagnostic.inputAccounting.reservation, 19900);
    assert.equal(error.diagnostic.inputAccounting.basis, 'model_input_bound');
    assert.ok(error.diagnostic.inputAccounting.tokens < error.diagnostic.candidate);
    assert.deepEqual(error.diagnostic.inputAccounting.unknownKinds, ['reasoning']);
    assert.match(error.message, /finite model input bound.*uncounted.*compiled accounting/);
    return true;
  });
  assert.equal(calls, 2, 'budget rejection grants no dispatch');
  const noBound = { ...provider, describeModel: async () => ({ ...profile, limits: { outputTokens: 1000 } }) };
  const unboundedProfile = await noBound.describeModel();
  const compiled = await compileModelRequest({ request, profile: unboundedProfile, endpoint: 'fixture',
    body: { messages: request.messages }, payloadPaths: [['messages', 2, 'state']] });
  await assert.rejects(InferenceService.inMemory({ provider: noBound, budget: { maxPromptTokens: 100 } })
    .invoke({ ...input(), request, compiled, profile: unboundedProfile }), /finite model input bound/);
  assert.equal(calls, 2);
});


test('durable replay binds the exact session state revision', async () => {
  let calls = 0;
  const service = InferenceService.inMemory({ provider: fixture(async request => {
    calls++;
    return response(request);
  }) });
  const request = { ...input('state-revision'), stateSelectionId: 'state-1' };
  await service.invoke(request);
  assert.equal((await service.invoke(request)).replayed, true);
  await assert.rejects(service.invoke({ ...request, stateSelectionId: 'state-2' }),
    /different input or configuration/);
  assert.equal(calls, 1);
});

test('session-state origin retains the inference history boundary despite later corrections or branch changes', async () => {
  const service = InferenceService.inMemory({ provider: fixture(async request => response(request)) });
  const cut = { format: 'agent-core.history/1', sessionId: 'session', branchId: 'main',
    throughEntryId: 'before-correction', sourceRevision: 1, ledgerCoverage: 'session' };
  const request = { ...input('history-origin'), capturedHistoryCut: cut, stateSelectionId: null };
  await service.invoke(request);
  const original = { ...cut };
  cut.throughEntryId = 'later-correction';
  cut.sourceRevision = 2;
  const origin = await service.sessionStateOrigin('work', 'history-origin');
  assert.deepEqual(origin.capturedHistoryCut, original);
  await assert.rejects(service.invoke(request), /different input or configuration/);
  await assert.rejects(service.invoke({ ...request, capturedHistoryCut: { ...original, branchId: 'fork' } }),
    /different input or configuration/);
  assert.deepEqual((await service.sessionStateOrigin('work', 'history-origin')).capturedHistoryCut, original);
});

test('a session-state update cannot attribute itself to an inference without a captured history boundary', async () => {
  const service = InferenceService.inMemory({ provider: fixture(async request => response(request)) });
  await service.invoke(input('no-history-origin'));
  await assert.rejects(service.sessionStateOrigin('work', 'no-history-origin'), /capturedHistoryCut/);
});

test('native admission awaits history capture for initial, successor and extended input', async () => {
  const nativeProfile = { ...profile, capabilities: { ...profile.capabilities, streaming: true } };
  const service = InferenceService.inMemory({ provider: {
    ...fixture(async request => response(request)), describeModel: async () => nativeProfile
  } });
  const request = input('native-history').request;
  const compiled = await service.compile(request, nativeProfile);
  let revision = 0;
  const started = [];
  let extensionOrigin;
  const boundary = (responseId, deliveryIds = [], previousResponseId) => ({
    responseId, deliveryIds, ...(previousResponseId ? { previousResponseId } : {}),
    requiredToolCallIds: [], pendingToolCalls: [], continuation: 'client',
    inputIdentity: compiled.inputIdentity, catalogIdentity: 'catalog', request
  });
  const results = await service.invokeNative({
    invocationId: 'native-history', ownerId: 'work', purpose: 'test',
    request, compiled, profile: nativeProfile,
    capturedHistoryCut: async () => {
      await Promise.resolve();
      return { format: 'agent-core.history/1', sessionId: 'session', branchId: 'main',
        throughEntryId: `input-${++revision}`, sourceRevision: revision, ledgerCoverage: 'session' };
    },
    session: {
      complete: async () => { throw new Error('Expected streaming'); },
      async *streamCompiled(_compiled, transport) {
        yield { type: 'response_boundary', response: { ...response(request), content: '', requestId: 'r1', terminationReason: 'tool_calls',
          toolCalls: [{ id: 'context-call', name: 'context_transition', type: 'function', input: { kind: 'json', value: {} } }] }, native: boundary('r1') };
        const dispatch = { kind: 'steering', responseId: 'r1', compiled, sourceCalls: [], generationDeliveryId: 'next' };
        await transport.native.admit({ ...dispatch, deliveryId: 'first-input' });
        await transport.native.admit({ ...dispatch, kind: 'tool_results', deliveryId: 'corrected-input',
          sourceCalls: [{ responseId: 'r1', catalogIdentity: 'catalog', toolCallId: 'context-call' }] });
        yield { type: 'response_boundary', response: { ...response(request), requestId: 'r2' },
          native: boundary('r2', ['first-input', 'corrected-input'], 'r1') };
        yield { type: 'done', response: response(request) };
      }
    },
    start: async context => {
      started.push((await service.sessionStateOrigin('work', context.invocationId)).capturedHistoryCut.sourceRevision);
    },
    extended: async context => {
      extensionOrigin = await service.sessionStateOrigin('work', context.invocationId);
    },
    settled: async () => {}, uncertain: async () => {}
  });
  assert.deepEqual(started, [1, 2]);
  assert.equal(extensionOrigin.capturedHistoryCut.sourceRevision, 3);
  assert.equal(results.length, 2);
  const successorId = results[1].context.invocationId;
  assert.equal(await service.isNativeAcknowledgement('work', successorId, 'native-history', 'context-call'), true);
  assert.equal(await service.isNativeAcknowledgement('work', successorId, 'native-history', 'unrelated-call'), false);
  assert.equal(await service.isNativeAcknowledgement('work', successorId, successorId, 'context-call'), false);
});

for (const mode of ['skip', 'deferred', 'duplicate']) {
  test(`held inference authority ${mode} cannot produce an unowned or duplicate launch`, async () => {
    let calls = 0, fences = 0, late;
    const repository = new InMemoryInferenceRepository();
    const provider = fixture(async request => { calls++; return response(request); });
    const service = new InferenceService({ provider, repository, artifacts: new InMemoryArtifactRepository() });
    const run = service.invoke({ ...input(`fence-${mode}`), withDispatchAuthority: async operation => {
      fences++;
      if (mode === 'skip') return;
      if (mode === 'deferred') { late = operation; return; }
      await operation();
      if (fences === 2) await operation();
    } });
    await assert.rejects(run, /authority|exactly once/);
    if (late) await assert.rejects(late(), /outlived/);
    const persisted = (await repository.load('work', { invocationId: `fence-${mode}` })).invocation;
    assert.equal(calls, mode === 'duplicate' ? 1 : 0);
    assert.ok(mode === 'duplicate' ? persisted.uncertain : persisted.notSent);
    if (mode !== 'duplicate') assert.equal(persisted.uncertain, undefined);
  });
}

test('request artifacts store a separate source only when compilation changes it', async () => {
  const repository = new InMemoryInferenceRepository();
  const artifacts = new InMemoryArtifactRepository();
  const service = new InferenceService({ provider: fixture(request => response(request)), repository, artifacts });
  for (const transformed of [false, true]) {
    const original = input(String(transformed));
    const logical = { ...original.request, ...(transformed ? { maxOutputTokens: 90 } : {}) };
    const compiled = await service.compile(logical, profile);
    await service.invoke({ ...original, compiled, profile });
    const { invocation } = await repository.load('work', { invocationId: original.invocationId });
    const record = JSON.parse(new TextDecoder().decode(await artifacts.readVerified(invocation.start.requestRef)));
    assert.deepEqual(record.logical, logical);
    assert.equal(Object.hasOwn(record, 'sourceRequest'), transformed);
    assert.deepEqual(record.sourceRequest ?? record.logical, original.request);
    assert.equal((await service.invoke(original)).replayed, true);
  }
});
