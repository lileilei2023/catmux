import { expect, it } from 'vitest';
import { readAgentModel, readChatModel, writeChatModel } from '../store/useChatDefaults';

it('remembers the last model of each agent, not only of the last agent', () => {
  const data = new Map<string, string>();
  const storage = { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); } };
  const codex = { agentCli: 'codex' as const, model: 'one', effort: 'high' as const, fastMode: true };
  const claude = { agentCli: 'claude' as const, model: 'sonnet', effort: 'low' as const, fastMode: false };
  // Chosen before each agent had its own.
  data.set('relay:new-chat-model', JSON.stringify(codex));
  expect(readAgentModel('codex', storage)).toEqual(codex);
  expect(readAgentModel('agy', storage)).toMatchObject({ agentCli: 'agy', effort: 'default' });
  writeChatModel(codex, storage);
  writeChatModel(claude, storage);
  expect(readChatModel(storage)).toEqual(claude);
  expect(readAgentModel('codex', storage)).toEqual(codex);
  data.set('relay:new-chat-models', '{oops');
  expect(readAgentModel('codex', storage)).toMatchObject({ agentCli: 'codex', effort: 'default' });
});
