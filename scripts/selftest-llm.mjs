/**
 * LLM 路由自检：确保插件固定官方 DeepSeek provider，不跟随 DSH 默认的第三方套餐。
 * 运行：node scripts/selftest-llm.mjs
 */
import { LlmHelper } from '../src/engine/llm.js';
import { resolveConfig } from '../src/config.js';

const calls = [];
const ctx = {
  get(name) {
    if (name === 'agentDefaultModel') {
      return { currentSelection: () => ({ provider: 'commandcode', model: 'third-party-plan' }) };
    }
    if (name === 'llm') {
      return {
        stream(options) {
          calls.push(options);
          return (async function* stream() {
            yield { type: 'text-delta', text: '[{"title":"官方任务","content":"通过官方 API 生成"}]' };
            yield { type: 'finish', reason: null };
          })();
        }
      };
    }
    return undefined;
  }
};
const logger = { info() {}, warn() {}, error() {} };
const config = resolveConfig({});
const helper = new LlmHelper(ctx, logger, {
  provider: config.llmProvider,
  model: config.llmModel,
  reasoningEffort: config.llmReasoningEffort
});

let failures = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures += 1;
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok ? '' : '  期望 ' + JSON.stringify(expected) + ' 实际 ' + JSON.stringify(actual)));
}

check('默认配置固定官方 provider', config.llmProvider, 'deepseek-account');
check('默认配置固定官方模型', config.llmModel, 'deepseek-flash');
check('路由不跟随 commandcode 默认选择', helper.selection().provider, 'deepseek-account');
check('路由标记为插件固定', helper.selection().pinned, true);
const parsed = await helper.completeJson({ system: '测试', prompt: '生成一条任务', maxTokens: 16000, reasoningEffort: 'none' });
check('官方路由调用成功', parsed[0].title, '官方任务');
check('调用携带固定 provider', calls[0].provider, 'deepseek-account');
check('调用携带固定模型', calls[0].model, 'deepseek-flash');
check('任务清单仍使用无推理档', calls[0].reasoningEffort, 'none');
check('调用携带输出预算', calls[0].maxTokens, 16000);

console.log(`\n共 ${failures} 项失败`);
process.exit(failures ? 1 : 0);
