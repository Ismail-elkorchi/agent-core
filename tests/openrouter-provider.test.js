import test from 'node:test';
import assert from 'node:assert/strict';
import { ModelProviderError } from '@agent-core/model';
import { OpenRouterProvider } from '@agent-core/provider-openrouter';

test('OpenRouterProvider describes selected models from the model catalog', async () => {
  const provider = new OpenRouterProvider({
    apiKey: 'test-key',
    fetch: fakeFetch([
      jsonResponse({
        data: [
          {
            id: 'openai/gpt-test',
            name: 'GPT Test',
            context_length: 131072,
            architecture: {
              input_modalities: ['text', 'image'],
              output_modalities: ['text']
            },
            pricing: {
              prompt: '0.000001',
              completion: '0.000004',
              input_cache_read: '0.0000001'
            },
            top_provider: {
              context_length: 65536,
              max_completion_tokens: 8192
            },
            supported_parameters: [
              'include_reasoning',
              'logprobs',
              'max_tokens',
              'reasoning',
              'response_format',
              'structured_outputs',
              'temperature',
              'tools',
              'top_logprobs',
              'top_p'
            ],
            reasoning: {
              supported_efforts: ['high', 'medium', 'low'],
              supports_max_tokens: true
            }
          }
        ]
      })
    ])
  });

  assert.deepEqual(provider.describe(), {
    id: 'openrouter',
    displayName: 'OpenRouter model provider',
    defaultModel: 'openrouter/auto'
  });

  const profile = await provider.describeModel('openai/gpt-test');
  assert.equal(profile.id, 'openai/gpt-test');
  assert.equal(profile.provider, 'openrouter');
  assert.equal(profile.displayName, 'GPT Test');
  assert.equal(profile.capabilities.streaming, true);
  assert.equal(profile.capabilities.toolCalling, true);
  assert.equal(profile.capabilities.jsonMode, true);
  assert.equal(profile.capabilities.jsonSchema, true);
  assert.equal(profile.capabilities.reasoning.separateOutput, true);
  assert.deepEqual(profile.capabilities.reasoning.strategies, ['toggle', 'effort', 'budget']);
  assert.deepEqual(profile.capabilities.reasoning.efforts, ['high', 'medium', 'low']);
  assert.deepEqual(profile.modalities.input, ['text', 'image']);
  assert.deepEqual(profile.limits, { contextTokens: 65536, maxInputTokens: 57344, outputTokens: 8192 });
  assert.equal(profile.pricing.rates.input, 1);
  assert.equal(profile.pricing.rates.output, 4);
  assert.equal(profile.pricing.rates.cacheRead, 0.09999999999999999);
  assert.equal(profile.supportedParameters.includes('maxOutputTokens'), true);
  assert.equal(profile.supportedParameters.includes('topP'), true);
  assert.deepEqual(profile.metadata.wireSupportedParameters, [
    'include_reasoning', 'logprobs', 'max_tokens', 'reasoning', 'response_format', 'structured_outputs',
    'temperature', 'tools', 'top_logprobs', 'top_p'
  ]);
});

test('OpenRouterProvider derives structured output and reasoning controls from explicit catalog capabilities', async () => {
  const records = [
    {
      ...catalogRecord('catalog/response-format-only'),
      supported_parameters: ['reasoning', 'response_format'],
      reasoning: { supported_efforts: ['low', 'provider-defined-effort'], mandatory: true }
    },
    {
      ...catalogRecord('catalog/all-efforts'),
      supported_parameters: ['reasoning', 'structured_outputs'],
      reasoning: { supported_efforts: null, supports_max_tokens: true }
    }
  ];
  const provider = new OpenRouterProvider({
    apiKey: 'test-key',
    fetch: async () => jsonResponse({ data: records })
  });

  const responseFormatOnly = await provider.describeModel('catalog/response-format-only');
  assert.equal(responseFormatOnly.capabilities.jsonMode, true);
  assert.equal(responseFormatOnly.capabilities.jsonSchema, false);
  assert.deepEqual(responseFormatOnly.capabilities.reasoning.strategies, ['toggle', 'effort']);
  assert.equal(responseFormatOnly.capabilities.reasoning.canDisable, false);
  assert.deepEqual(responseFormatOnly.capabilities.reasoning.efforts, ['low', 'provider-defined-effort']);

  const allEfforts = await provider.describeModel('catalog/all-efforts');
  assert.equal(allEfforts.capabilities.jsonMode, false);
  assert.equal(allEfforts.capabilities.jsonSchema, true);
  assert.deepEqual(allEfforts.capabilities.reasoning.strategies, ['toggle', 'effort', 'budget']);
  assert.deepEqual(allEfforts.capabilities.reasoning.efforts, ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
});

test('OpenRouterProvider uses reasoning.exclude and never emits the deprecated include_reasoning alias', async () => {
  const calls = [];
  const provider = new OpenRouterProvider({
    apiKey: 'test-key',
    fetch: withModelCatalog('openai/gpt-test', async (_input, init) => {
      calls.push(JSON.parse(init.body));
      return jsonResponse({
        id: 'gen-reasoning',
        model: 'openai/gpt-test',
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'done' } }]
      });
    })
  });

  await provider.complete({
    model: 'openai/gpt-test',
    messages: [{ role: 'user', content: 'solve' }],
    reasoning: { strategy: 'effort', effort: 'high' },
    providerOptions: { provider: 'openrouter', values: { reasoningOutput: 'include' } }
  });

  assert.deepEqual(calls[0].reasoning, { effort: 'high', exclude: false });
  assert.equal('include_reasoning' in calls[0], false);
});

test('OpenRouterProvider sends chat requests through the real OpenRouter surface', async () => {
  const calls = [];
  const provider = new OpenRouterProvider({
    apiKey: 'test-key',
    appUrl: 'https://agent-core.test',
    appTitle: 'Agent Core Test',
    fetch: withModelCatalog('openai/gpt-test', async (input, init) => {
      calls.push({ input: String(input), init });
      return jsonResponse({
        id: 'gen-1',
        model: 'openai/gpt-test',
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: '',
              reasoning: 'I need the file.',
              tool_calls: [
                {
                  id: 'call-1',
                  type: 'function',
                  function: {
                    name: 'read_files',
                    arguments: '{"files":[{"path":"package.json"}]}'
                  }
                }
              ]
            }
          }
        ],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 4,
          total_tokens: 14
        }
      });
    })
  });

  const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };
  const response = await provider.complete({
    model: 'openai/gpt-test',
    messages: [
      { role: 'system', content: 'Return JSON.' },
      {
        role: 'user',
        content: 'Describe this image.',
        images: [{ type: 'base64', data: 'aW1hZ2U=', mediaType: 'image/jpeg' }]
      },
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          {
            id: 'previous-call',
            type: 'function',
            name: 'read_files',
            input: { kind: 'json', value: { files: [{ path: 'README.md' }] } }
          }
        ]
      },
      {
        role: 'tool',
        toolCallId: 'previous-call',
        toolName: 'read_files',
        toolCallType: 'function',
        content: '{"ok":true}'
      }
    ],
    tools: [
      {
        type: 'function',
        function: {
          name: 'read_files',
          description: 'Read a file',
          parameters: {
            type: 'object',
            properties: { files: { type: 'array', items: { type: 'object' } } },
            required: ['files']
          }
        }
      }
    ],
    responseFormat: { type: 'json_schema', schema },
    temperature: 0.2,
    topP: 0.9,
    maxOutputTokens: 128,
    reasoning: { strategy: 'budget', maxTokens: 256 },
    logprobs: true,
    topLogprobs: 2,
    metadata: { runId: 'run-1' },
    providerOptions: { provider: 'openrouter', values: { provider: { order: ['openai'], require_parameters: true }, reasoningOutput: 'omit' } }
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].input, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer test-key');
  assert.equal(calls[0].init.headers['HTTP-Referer'], 'https://agent-core.test');
  assert.equal(calls[0].init.headers['X-OpenRouter-Title'], 'Agent Core Test');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.model, 'openai/gpt-test');
  assert.equal(body.stream, false);
  assert.equal(body.temperature, 0.2);
  assert.equal(body.top_p, 0.9);
  assert.equal(body.max_tokens, 128);
  assert.deepEqual(body.response_format, {
    type: 'json_schema',
    json_schema: {
      name: 'agent_core_response',
      strict: true,
      schema
    }
  });
  assert.equal(body.messages[1].content[0].type, 'text');
  assert.equal(body.messages[1].content[1].image_url.url, 'data:image/jpeg;base64,aW1hZ2U=');
  assert.equal(body.messages[2].content, null);
  assert.equal(body.messages[2].tool_calls[0].function.arguments, '{"files":[{"path":"README.md"}]}');
  assert.equal(body.messages[3].tool_call_id, 'previous-call');
  assert.equal(body.messages[3].name, 'read_files');
  assert.equal(body.tools[0].function.name, 'read_files');
  assert.deepEqual(body.reasoning, { max_tokens: 256, exclude: true });
  assert.deepEqual(body.metadata, { runId: 'run-1' });
  assert.deepEqual(body.provider, { order: ['openai'], require_parameters: true });

  assert.equal(response.content, '');
  assert.equal(response.reasoning, 'I need the file.');
  assert.deepEqual(response.toolCalls, [
    {
      id: 'call-1',
      type: 'function',
      name: 'read_files',
      input: { kind: 'json', value: { files: [{ path: 'package.json' }] } }
    }
  ]);
  assert.deepEqual(response.usage, { promptTokens: 10, completionTokens: 4, totalTokens: 14 });
  assert.equal(response.terminationReason, 'tool_calls');
});

test('OpenRouterProvider streams content, reasoning, tool calls, and final usage', async () => {
  const provider = new OpenRouterProvider({
    apiKey: 'test-key',
    fetch: withModelCatalog('openai/gpt-test', async () => sseResponse([
      {
        id: 'gen-2',
        model: 'openai/gpt-test',
        choices: [
          {
            delta: {
              reasoning: 'plan ',
              content: 'hel'
            }
          }
        ]
      },
      {
        id: 'gen-2',
        model: 'openai/gpt-test',
        choices: [
          {
            delta: {
              content: 'lo',
              tool_calls: [
                { index: 0, id: 'call-2', type: 'function', function: { name: 'list_directory', arguments: '{"path":' } }
              ]
            }
          }
        ]
      },
      {
        id: 'gen-2',
        model: 'openai/gpt-test',
        choices: [
          {
            finish_reason: 'tool_calls',
            delta: {
              tool_calls: [
                { index: 0, function: { arguments: '"."}' } }
              ]
            }
          }
        ],
        usage: {
          prompt_tokens: 3,
          completion_tokens: 2,
          total_tokens: 5
        }
      }
    ]))
  });

  const events = [];
  for await (const event of provider.stream({ model: 'openai/gpt-test', messages: [{ role: 'user', content: 'hi' }] })) {
    events.push(event);
  }

  assert.deepEqual(events.filter((event) => event.type === 'content').map((event) => event.content), ['hel', 'lo']);
  assert.deepEqual(events.filter((event) => event.type === 'reasoning').map((event) => event.reasoning), ['plan ']);
  assert.equal(events.some((event) => event.type === 'status' && /OPENROUTER PROCESSING/.test(event.message)), true);
  assert.deepEqual(events.filter((event) => event.type === 'tool_call').map((event) => event.toolCall.name), ['list_directory']);
  const done = events.at(-1);
  assert.equal(done.type, 'done');
  assert.equal(done.response.content, 'hello');
  assert.equal(done.response.reasoning, 'plan ');
  assert.deepEqual(done.response.toolCalls, [
    {
      id: 'call-2',
      type: 'function',
      name: 'list_directory',
      input: { kind: 'json', value: { path: '.' } }
    }
  ]);
  assert.deepEqual(done.response.usage, { promptTokens: 3, completionTokens: 2, totalTokens: 5 });
  assert.equal(done.response.terminationReason, 'tool_calls');
});

test('OpenRouterProvider emits status events while waiting for response headers', async () => {
  const provider = new OpenRouterProvider({
    apiKey: 'test-key',
    statusIntervalMs: 1,
    fetch: withModelCatalog('openai/gpt-test', async () => {
      await new Promise((resolve) => setTimeout(resolve, 8));
      return sseResponse([
        {
          id: 'gen-wait',
          model: 'openai/gpt-test',
          choices: [
            {
              finish_reason: 'stop',
              delta: {
                content: 'ok'
              }
            }
          ]
        }
      ]);
    })
  });

  const events = [];
  for await (const event of provider.stream({ model: 'openai/gpt-test', messages: [{ role: 'user', content: 'hi' }] })) {
    events.push(event);
  }

  assert.equal(events.some((event) => event.type === 'status' && /Waiting for OpenRouter stream response/.test(event.message)), true);
  assert.equal(events.at(-1).response.content, 'ok');
});

test('OpenRouterProvider requires an API key for chat requests', async () => {
  const provider = new OpenRouterProvider({ apiKey: '', fetch: fakeFetch([]) });

  await assert.rejects(
    () => provider.complete({ model: 'openrouter/auto', messages: [{ role: 'user', content: 'hi' }] }),
    (error) => error instanceof ModelProviderError && error.code === 'invalid_request' && /API key is required/.test(error.message)
  );
});

test('OpenRouterProvider rejects catalog capability contradictions before chat I/O', async () => {
  let chatRequests = 0;
  const provider = new OpenRouterProvider({
    apiKey: 'test-key',
    fetch: async (input) => {
      if (String(input).endsWith('/models')) {
        return jsonResponse({ data: [{
          id: 'openai/text-only',
          context_length: 16_000,
          architecture: { input_modalities: ['text'], output_modalities: ['text'] },
          top_provider: { context_length: 16_000, max_completion_tokens: 2_000 },
          supported_parameters: ['max_tokens']
        }] });
      }
      chatRequests += 1;
      return jsonResponse({ choices: [{ finish_reason: 'stop', message: { content: 'unexpected' } }] });
    }
  });
  await assert.rejects(
    () => provider.complete({
      model: 'openai/text-only',
      messages: [{ role: 'user', content: 'use a tool' }],
      tools: [{ type: 'function', function: { name: 'read_files' } }]
    }),
    error => error instanceof ModelProviderError && error.code === 'invalid_request' && /tools|tool calling/.test(error.message)
  );
  assert.equal(chatRequests, 0);
});

test('OpenRouterProvider classifies HTTP errors', async () => {
  const provider = new OpenRouterProvider({
    apiKey: 'test-key',
    fetch: withModelCatalog('missing/model', fakeFetch([
      jsonResponse({ error: { message: 'model does not exist' } }, { status: 404 })
    ]))
  });

  await assert.rejects(
    () => provider.complete({ model: 'missing/model', messages: [{ role: 'user', content: 'hi' }] }),
    (error) => error instanceof ModelProviderError && error.code === 'model_unavailable' && error.retryable === false
  );
});

test('OpenRouterProvider classifies malformed stream events', async () => {
  const provider = new OpenRouterProvider({
    apiKey: 'test-key',
    fetch: withModelCatalog('openrouter/auto', async () => new Response('data: {bad json}\r\n\r\n', {
      headers: { 'content-type': 'text/event-stream' }
    }))
  });

  await assert.rejects(
    async () => {
      for await (const _event of provider.stream({ model: 'openrouter/auto', messages: [{ role: 'user', content: 'hi' }] })) {
        // Exhaust the stream.
      }
    },
    (error) => error instanceof ModelProviderError && error.code === 'malformed_response'
  );
});

test('OpenRouterProvider rejects malformed nested wire fields and bounds stream idleness', async () => {
  const malformed = new OpenRouterProvider({
    apiKey: 'test-key',
    fetch: withModelCatalog('openrouter/auto', async () => jsonResponse({ model: 'openrouter/auto', choices: [{ message: { content: 'ok', tool_calls: 'not-an-array' } }] }))
  });
  await assert.rejects(
    () => malformed.complete({ model: 'openrouter/auto', messages: [{ role: 'user', content: 'hi' }] }),
    error => error instanceof ModelProviderError && error.code === 'malformed_response' && /tool_calls/u.test(error.message)
  );

  const stalled = new OpenRouterProvider({
    apiKey: 'test-key', statusIntervalMs: 2, streamIdleTimeoutMs: 12,
    fetch: withModelCatalog('openrouter/auto', async () => stalledSseResponse())
  });
  await assert.rejects(
    async () => { for await (const _event of stalled.stream({ model: 'openrouter/auto', messages: [{ role: 'user', content: 'hi' }] })) { /* consume */ } },
    error => error instanceof ModelProviderError && error.code === 'provider_unavailable' && /idle/iu.test(error.message)
  );
});

test('OpenRouterProvider does not retry a stream error after visible content', async () => {
  const provider = new OpenRouterProvider({
    apiKey: 'test-key',
    fetch: withModelCatalog('openai/test', async () => sseResponse([
      { id: 'gen', model: 'openai/test', choices: [{ finish_reason: null, delta: { content: 'partial' } }] },
      { error: { code: 503, message: 'upstream interrupted' }, choices: [{ finish_reason: 'error', delta: {} }] }
    ]))
  });
  await assert.rejects(
    async () => { for await (const _event of provider.stream({ model: 'openai/test', messages: [{ role: 'user', content: 'hi' }] })) { /* consume */ } },
    error => error instanceof ModelProviderError && error.code === 'provider_unavailable' && error.retryable === false && error.diagnostic.causeSummary.partialContent === true
  );
});

function fakeFetch(responses) {
  let index = 0;
  return async () => {
    const response = responses[index];
    index += 1;
    if (!response) {
      throw new Error('No fake response left');
    }
    return response;
  };
}

function withModelCatalog(model, chatFetch) {
  return async (input, init) => String(input).endsWith('/models')
    ? jsonResponse({ data: [catalogRecord(model)] })
    : chatFetch(input, init);
}

function catalogRecord(id) {
  return {
    id,
    context_length: 131072,
    architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
    top_provider: { context_length: 131072, max_completion_tokens: 16384 },
    supported_parameters: [
      'include_reasoning', 'logprobs', 'max_tokens', 'metadata', 'reasoning', 'response_format',
      'structured_outputs', 'temperature', 'tools', 'top_logprobs', 'top_p'
    ],
    reasoning: { supported_efforts: ['low', 'medium', 'high'], supports_max_tokens: true }
  };
}

function jsonResponse(body, options = {}) {
  return new Response(JSON.stringify(body), {
    status: options.status ?? 200,
    headers: { 'content-type': 'application/json' }
  });
}

function sseResponse(chunks) {
  const body = [
    ': OPENROUTER PROCESSING',
    ...chunks.map((chunk) => `data: ${JSON.stringify(chunk)}`),
    'data: [DONE]'
  ].join('\n\n');
  return new Response(body, {
    headers: { 'content-type': 'text/event-stream' }
  });
}

function stalledSseResponse() {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({ start(controller) { controller.enqueue(encoder.encode(': CONNECTED\n\n')); } }), { headers: { 'content-type': 'text/event-stream' } });
}

test('reasoning-only length stops replay as a distinct assistant before the next user message', async () => {
  const model = 'fixture/low';
  const bodies = [];
  const provider = new OpenRouterProvider({ apiKey: 'fixture', fetch: withModelCatalog(model, async (_, init) => {
    bodies.push(JSON.parse(init.body));
    return jsonResponse({ model, choices: [{ finish_reason: 'length', message: {
      role: 'assistant', content: null, reasoning: 'opaque',
      tool_calls: [{ id: 'truncated', type: 'function', function: { name: 'patch', arguments: '{"patch":' } }]
    } }] });
  }) });
  const { modelOutputToInput } = await import('@agent-core/model');
  const messages = [{ role: 'user', content: 'build' }];
  const first = await provider.complete({ model, messages });
  assert.equal(first.terminationReason, 'output_limit');
  assert.equal(first.toolCalls, undefined);
  await provider.complete({ model, messages: [...messages, ...modelOutputToInput(first.output), { role: 'user', content: 'retry' }] });
  assert.deepEqual(bodies[1].messages[1], { role: 'assistant', content: null, reasoning: 'opaque' });
  assert.equal(bodies[1].messages[2].role, 'user');
});

test('streamed tool calls are validated as a complete batch before delivery', async () => {
  const model = 'fixture/stream';
  for (const reason of ['tool_calls', 'length']) {
    const provider = new OpenRouterProvider({ apiKey: 'fixture', fetch: withModelCatalog(model, async () => sseResponse([
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'ok', type: 'function', function: { name: 'read', arguments: '{}' } }] } }] },
      { choices: [{ finish_reason: reason, delta: { tool_calls: [{ index: 1, id: 'bad', type: 'function', function: { name: 'write', arguments: '{"text":"' } }] } }] }
    ])) });
    const events = [];
    const collect = async () => {
      for await (const event of provider.stream({ model, messages: [{ role: 'user', content: 'test' }] })) events.push(event);
    };
    if (reason === 'length') {
      await collect();
      assert.equal(events.at(-1).response.terminationReason, 'output_limit');
    } else await assert.rejects(collect, error => error.retryable && error.diagnostic.eventType === 'invalid_tool_arguments');
    assert.equal(events.some(event => event.type === 'tool_call'), false);
  }
});

test('an interrupted tool stream cannot dispatch valid argument prefixes', async () => {
  const model = 'fixture/stream';
  const chunk = { choices: [{ delta: { tool_calls: [{ index: 0, id: 'one', type: 'function', function: { name: 'write', arguments: '{}' } }] } }] };
  const provider = new OpenRouterProvider({ apiKey: 'fixture', fetch: withModelCatalog(model, async () =>
    new Response(`data: ${JSON.stringify(chunk)}\n\n`, { headers: { 'content-type': 'text/event-stream' } })) });
  await assert.rejects(async () => {
    for await (const event of provider.stream({ model, messages: [{ role: 'user', content: 'test' }] }))
      assert.notEqual(event.type, 'tool_call');
  }, error => !error.retryable && error.code === 'malformed_response');
});

test('plain reasoning mirrors use one replay field and a single uncalibrated token estimate', async () => {
  const model = 'fixture/plain';
  const details = [{ type: 'reasoning.text', index: 0, format: 'unknown', text: 'one thought' }];
  const message = { role: 'assistant', content: 'done', reasoning: 'one thought', reasoning_details: details };
  const usage = { prompt_tokens: 80, completion_tokens: 18, completion_tokens_details: { reasoning_tokens: 16 } };
  const provider = new OpenRouterProvider({ apiKey: 'fixture', fetch: withModelCatalog(model, async (_, init) =>
    JSON.parse(init.body).stream
      ? sseResponse([{ model, usage, choices: [{ delta: message, finish_reason: 'stop' }] }])
      : jsonResponse({ model, usage, choices: [{ message, finish_reason: 'stop' }] })) });
  const { modelOutputToInput, observeModelRequest } = await import('@agent-core/model');
  const request = { model, messages: [{ role: 'user', content: 'task' }], maxOutputTokens: 100 };
  const responses = [await provider.complete(request)];
  for await (const event of provider.stream(request)) if (event.type === 'done') responses.push(event.response);
  assert.equal(responses.length, 2);
  for (const answer of responses) {
    assert.equal(answer.reasoning, message.reasoning);
    assert.deepEqual(answer.output[0].state.data.fields, { reasoning_details: details });
    const next = { ...request, messages: [...request.messages, ...modelOutputToInput(answer.output), { role: 'user', content: 'more' }] };
    const compiled = await provider.compileRequest(next);
    assert.deepEqual(compiled.body.messages[1], { role: 'assistant', content: 'done', reasoning_details: details });
    const estimates = compiled.accounting.components.filter(item => item.kind === 'reasoning');
    assert.deepEqual(estimates.map(item => item.tokens), [16]);
    const tokenObservation = observeModelRequest(await provider.compileRequest(request), answer);
    const calibrated = await provider.compileRequest(next, { tokenObservation });
    assert.equal(calibrated.accounting.method.name, 'provider-usage-prefix');
    assert.equal(calibrated.accounting.components.some(item => item.kind === 'reasoning'), false);
  }
});

test('signed, differing, multipart and prefix-bound reasoning fields remain intact', async () => {
  const detail = { type: 'reasoning.text', text: 'same', index: 0 };
  for (const [model, blocks] of [
    ['fixture/plain', [{ ...detail, signature: 'signed' }]],
    ['fixture/plain', [{ ...detail, text: 'different' }]],
    ['fixture/plain', [detail, { ...detail, index: 1 }]],
    ['anthropic/claude-fable-5.1', [detail]]
  ]) {
    const fields = { reasoning: 'same', reasoning_details: blocks };
    const provider = new OpenRouterProvider({ apiKey: 'fixture', fetch: withModelCatalog(model, async () =>
      jsonResponse({ model, choices: [{ finish_reason: 'stop', message: { content: 'answer', ...fields } }] })) });
    const result = await provider.complete({ model, messages: [{ role: 'user', content: 'task' }] });
    assert.deepEqual(result.output[0].state.data.fields, fields);
  }
});
