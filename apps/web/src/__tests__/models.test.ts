import { describe, expect, it } from 'vitest';
import type { AgentModelOption, AgentModels, DeviceModels, EffortLevel, RemoteHost } from '@relay/shared';
import { deviceState } from '../components/DeviceChip';
import {
  effortSteps, getDefaultModelForAgent, getEffortLabel, getModelDisplayLabel, modelsOn, modelUnavailable, onDevice, type ModelEffortValue,
} from '../components/ModelEffortPicker';
import { chatPermissionFor, readChatModel, readChatPermission, writeChatModel, writeChatPermission } from '../store/useChatDefaults';

const model = (id: string, efforts: EffortLevel[]): AgentModelOption => ({ id, label: id, agent: 'codex', efforts });
const device = (codex: Partial<AgentModels>): DeviceModels => ({
  checked_at: 1, agents: [{ agent: 'codex', detected: true, models: [], current: null, current_effort: null, note: null, ...codex }],
});
const upTo = (last: EffortLevel) => (['low', 'medium', 'high', 'xhigh', 'max'] as EffortLevel[]).slice(0, ['low', 'medium', 'high', 'xhigh', 'max'].indexOf(last) + 1);
const mini = device({ models: ['ark/gpt-6-astra', 'ark/gpt-6.1-sol', 'ark/gpt-6.2-sol'].map((id) => model(id, upTo('max'))), current: 'ark/gpt-6.2-sol' });
const air = device({ models: ['gpt-6.3-astra', 'gpt-6.2-sol'].map((id) => model(id, upTo('xhigh'))), current: 'gpt-6.3-astra' });
const old = device({ detected: false, models: [{ id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra', agent: 'codex' }], note: 'why' });
const pick = (model: string, effort: EffortLevel = 'default'): ModelEffortValue => ({ agentCli: 'codex', model, effort, fastMode: false });

describe('models of a device', () => {
  it('starts with the model set on the device and follows it to the next one', () => {
    const fresh = pick(getDefaultModelForAgent('codex'));
    expect(onDevice(fresh, mini).model).toBe('ark/gpt-6.2-sol');
    expect(onDevice(fresh, air).model).toBe('gpt-6.3-astra');
    // Changing only the effort does not pin the model of this device.
    const kept = { ...fresh, effort: 'max' as const };
    expect(onDevice(kept, mini)).toMatchObject({ model: 'ark/gpt-6.2-sol', effort: 'max' });
    expect(onDevice(kept, air)).toMatchObject({ model: 'gpt-6.3-astra', effort: 'xhigh' });
  });

  it('retains and flags an unavailable model instead of silently using another one', () => {
    expect(onDevice(pick('gpt-6.3-astra'), mini).model).toBe('gpt-6.3-astra');
    expect(modelUnavailable(pick('gpt-6.3-astra'), mini)).toBe(true);
    expect(modelUnavailable(pick('gpt-6.1-sol'), mini)).toBe(false);
    expect(modelUnavailable(pick('my-model'), old)).toBe(false);
    expect(onDevice(pick('gpt-6.1-sol'), mini).model).toBe('ark/gpt-6.1-sol');
    expect(onDevice(pick('ark/gpt-6.2-sol'), air).model).toBe('gpt-6.2-sol');
    expect(onDevice(pick('', 'high'), device({ models: [model('a', ['low'])] }))).toMatchObject({ model: 'a', effort: 'low' });
  });

  it('names no model while the device is unknown, and leaves other agents alone', () => {
    for (const unknown of [null, old]) expect(onDevice(pick(''), unknown).model).toBe('');
    expect(onDevice(pick('my-model'), old).model).toBe('my-model');
    expect(getModelDisplayLabel('codex', '')).toBe('默认模型');
    const claude: ModelEffortValue = { agentCli: 'claude', model: getDefaultModelForAgent('claude'), effort: 'high', fastMode: false };
    expect(onDevice(claude, mini)).toBe(claude);
    expect(claude.model).toBe('opus');
    expect(modelsOn(null, 'codex')).toMatchObject({ detected: false });
    expect(modelsOn(null, 'claude').models.length).toBeGreaterThan(3);
  });

  it('offers the efforts of the model', () => {
    expect(effortSteps(upTo('max'), 'default').map((x) => x.value)).toEqual(['default', ...upTo('max')]);
    expect(effortSteps(['low', 'high'], 'default').map((x) => x.value)).toEqual(['default', 'low', 'high']);
    // Nothing is known: as before, and what the chat has already stays in view.
    expect(effortSteps(undefined, 'default').map((x) => x.value)).toEqual(['default', ...upTo('xhigh')]);
    expect(effortSteps(undefined, 'max').at(-1)?.value).toBe('max');
    expect(getEffortLabel('max')).toBe('最高');
  });

  it('shows names with a prefix as they are', () => {
    expect(getModelDisplayLabel('codex', 'ark/gpt-6.2-sol')).toBe('ark/gpt-6.2-sol');
    expect(getModelDisplayLabel('codex', 'gpt-5.6-luna')).toBe('GPT-5.6 Luna');
    expect(getModelDisplayLabel('codex', 'gpt-6.3-astra')).toBe('GPT-6.3 Astra');
  });
});

it('remembers an explicitly selected model even when it was the device default', () => {
  const memory = new Map<string, string>();
  const storage = { getItem: (key: string) => memory.get(key) ?? null, setItem: (key: string, value: string) => { memory.set(key, value); } };
  expect(readChatModel(storage)).toBeNull();
  const selected = onDevice(pick(''), mini);
  writeChatModel(selected, storage);
  const restored = readChatModel(storage)!;
  expect(restored).toEqual(selected);
  expect(onDevice(restored, air).model).toBe('gpt-6.2-sol');
  expect(modelUnavailable(restored, device({ models: [model('a', ['low'])] }))).toBe(true);
});

it('restores the selected permission after reload and never escalates an incompatible permission', () => {
  const memory = new Map<string, string>();
  const storage = { getItem: (key: string) => memory.get(key) ?? null, setItem: (key: string, value: string) => { memory.set(key, value); } };
  expect(readChatPermission(storage)).toBe('ask');
  writeChatPermission('accept_edits', storage);
  const restored = readChatPermission(storage);
  expect(restored).toBe('accept_edits');
  for (const agent of ['claude', 'codex', 'agy'] as const) expect(chatPermissionFor(agent, restored)).toBe('accept_edits');
  expect(chatPermissionFor('custom', restored)).toBe('ask');
  expect(chatPermissionFor('custom', 'auto')).toBe('ask');
  expect(readChatPermission(storage)).toBe('accept_edits');
  expect(readChatPermission({ ...storage, getItem: () => 'invalid-mode' })).toBe('ask');
  expect(readChatModel(storage)).toBeNull();
});

it('says how a device is, and warns only when it does not answer', () => {
  const host = (patch: Partial<RemoteHost>) => ({ name: 'box', status: 'unknown', last_seen_at: null, last_error: null, ...patch }) as RemoteHost;
  expect(deviceState(host({}))).toMatchObject({ away: false });
  expect(deviceState(host({ status: 'online', last_seen_at: Date.now() }))).toMatchObject({ away: false, text: expect.stringContaining('已连接') });
  const away = deviceState(host({ status: 'offline', last_seen_at: Date.now(), last_error: 'timed out' }));
  expect(away.away).toBe(true);
  expect(away.text).toMatch(/连不上，上次连上是 .*\ntimed out/);
  expect(deviceState(null).away).toBe(true);
});
