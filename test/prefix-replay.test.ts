import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { ToolRegistry } from '../src/tools/registry.js';
import { makeToolSearch } from '../src/tools/toolSearch.js';
import {
  replayPrefix,
  firstPrefixDifference,
  type PrefixProvider,
} from '../src/provider/prefixReplay.js';
import type { CompletionRequest } from '../src/provider/provider.js';
import { ok, type Tool } from '../src/tools/types.js';

function deferred(
  name: string,
  description: string,
  aliases: string[] = [],
  pathDescription = 'Input file path',
): Tool {
  return {
    name,
    description,
    searchAliases: aliases,
    risk: 'read',
    deferred: true,
    inputSchema: z.object({ path: z.string().describe(pathDescription) }),
    async run() {
      return ok(name, 'read', 0, 'ok');
    },
  };
}

test('broad search reveals only schemas returned to the model', async () => {
  const registry = new ToolRegistry();
  for (let i = 0; i < 8; i++)
    registry.register(deferred(`shared_tool_${i}`, 'shared utility', ['shared']));
  const search = makeToolSearch(registry);
  registry.register(search);
  const result = await search.run({ query: 'shared' }, {} as never);
  assert.equal(result.data!.schemas.length, 4);
  assert.deepEqual(registry.listRevealed(), result.data!.schemas.map((tool) => tool.name).sort());
  assert.equal(result.data!.tools.length, 8);
  assert.match(String(result.summary), /4 more match/);
  assert.equal(
    registry.schemasWithRevision().schemas.filter((tool) => tool.name.startsWith('shared_')).length,
    4,
  );
});

test('multilingual corpus matches exact names, descriptions, parameters and Unicode aliases', () => {
  const registry = new ToolRegistry();
  registry.register(
    deferred('patch_bytes', '修改二进制文件并验证字节', ['补丁', '二进制修改'], '原始文件路径'),
  );
  registry.register(
    deferred('bin_recon', 'Inspect binary headers and symbols', ['逆汇编'], 'Binary file path'),
  );
  registry.register(
    deferred('audit_log', 'Inspect the audit trail', ['审计'], 'Journal file path'),
  );
  assert.deepEqual(
    registry.searchDeferredRanked('补丁').map((tool) => tool.name),
    ['patch_bytes'],
  );
  assert.deepEqual(
    registry.searchDeferredRanked('二进制修改').map((tool) => tool.name),
    ['patch_bytes'],
  );
  assert.deepEqual(
    registry.searchDeferredRanked('修改二进制文件').map((tool) => tool.name),
    ['patch_bytes'],
  );
  assert.deepEqual(
    registry.searchDeferredRanked('原始文件路径').map((tool) => tool.name),
    ['patch_bytes'],
  );
  assert.deepEqual(
    registry.searchDeferredRanked('patch_bytes').map((tool) => tool.name),
    ['patch_bytes'],
  );
  assert.deepEqual(
    registry.searchDeferredRanked('missing').map((tool) => tool.name),
    [],
  );
  assert.deepEqual(
    registry.searchDeferredRanked('audit_log 审计').map((tool) => tool.name),
    ['audit_log'],
  );
});

test('denied Unicode tools remain hidden and uncallable', async () => {
  const registry = new ToolRegistry();
  registry.register(deferred('patch_bytes', '修改二进制文件', ['补丁']));
  registry.setDenied(['patch_bytes']);
  const search = makeToolSearch(registry);
  registry.register(search);
  const result = await search.run({ query: '补丁' }, {} as never);
  assert.deepEqual(result.data!.schemas, []);
  assert.equal(registry.get('patch_bytes'), undefined);
  assert.equal(
    registry.schemasWithRevision().schemas.some((tool) => tool.name === 'patch_bytes'),
    false,
  );
});

test('every effective registry mutation carries a monotonic revision and reason', () => {
  const registry = new ToolRegistry();
  const changes: unknown[] = [];
  registry.onChange((change) => changes.push(change));
  registry.register(deferred('one', 'One'));
  registry.reveal(['one']);
  registry.setDenied(['one']);
  registry.setDenied(['one']);
  registry.unregister('one', { reason: 'mcp-disable', server: 'local' });
  assert.deepEqual(changes, [
    { revision: 1, reason: 'register', tool: 'one' },
    { revision: 2, reason: 'reveal', tool: 'one' },
    { revision: 3, reason: 'set-denied' },
    { revision: 4, reason: 'mcp-disable', tool: 'one', server: 'local' },
  ]);
  assert.equal(registry.schemasWithRevision().revision, 4);
});

const baseRequest: CompletionRequest = {
  model: 'test-model',
  system: 'Stable instructions',
  systemVolatileSuffix: 'Turn 1',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
  tools: [{ name: 'read_file', description: 'Read', parameters: { type: 'object' } }],
  maxOutputTokens: 1024,
  registryRevision: 1,
};
for (const provider of ['anthropic', 'openai', 'responses'] as PrefixProvider[]) {
  test(`${provider} replay identifies each stable prefix mutation without exposing bodies`, () => {
    const baseline = replayPrefix(baseRequest, provider);
    assert.deepEqual(replayPrefix(baseRequest, provider), baseline);
    assert.equal(JSON.stringify(baseline).includes('Stable instructions'), false);
    assert.equal(
      firstPrefixDifference(
        baseline,
        replayPrefix({ ...baseRequest, system: 'Changed instructions' }, provider),
      ),
      'stableSystemProjection',
    );
    assert.equal(
      firstPrefixDifference(baseline, replayPrefix({ ...baseRequest, tools: [] }, provider)),
      'toolSchemaProjection',
    );
    assert.equal(
      firstPrefixDifference(
        baseline,
        replayPrefix(
          {
            ...baseRequest,
            messages: [{ role: 'user', content: [{ type: 'text', text: 'Changed history' }] }],
          },
          provider,
        ),
      ),
      'conversationHistory',
    );
    const suffixReceipt = replayPrefix(
      { ...baseRequest, systemVolatileSuffix: 'Turn 2' },
      provider,
    );
    assert.equal(firstPrefixDifference(baseline, suffixReceipt), undefined);
    assert.notEqual(
      suffixReceipt.components.find((part) => part.component === 'volatileRequestSuffix')?.sha256,
      baseline.components.find((part) => part.component === 'volatileRequestSuffix')?.sha256,
    );
    assert.equal(baseline.runtimeSecurityState, 'live');
  });
}

test('replay preserves provider builder options', () => {
  const normal = replayPrefix(baseRequest, 'anthropic', {
    builderOptions: { capabilities: { promptCache: true } },
  });
  const uncached = replayPrefix(baseRequest, 'anthropic', {
    builderOptions: { capabilities: { promptCache: false } },
  });
  assert.notEqual(normal.bodySha256, uncached.bodySha256);
});
