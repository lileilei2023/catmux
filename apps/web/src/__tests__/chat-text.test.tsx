import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { SessionEvent } from '@relay/shared';
import { MarkdownBlock, MarkdownLine } from '../components/MarkdownBlock';
import { splitRow } from '../utils/markdown';
import { describeTool, groupSteps, summarizeSteps } from '../utils/steps';

const html = (text: string) => renderToStaticMarkup(<MarkdownBlock text={text} />).replace(/<\/?span>/g, '');

describe('rich text of a reply', () => {
  it('shows a table as a table, with alignment and marks in its cells', () => {
    const out = html('前文\n| 项目 | 状态 |\n|---|:-:|\n| #156 | **没用过** |\n| `a|b` | x \\| y |\n\n后文');
    expect(out).toContain('<p>前文</p>');
    expect(out).toContain('<th>项目</th><th style="text-align:center">状态</th>');
    expect(out).toContain('<strong>没用过</strong>');
    expect(out).toContain('<code>a|b</code>');
    expect(out).toContain('x | y');
    expect(out).toContain('<p>后文</p>');
  });
  it('fills a short row, cuts a long one, and leaves a line with a pipe alone', () => {
    expect(html('| a | b |\n|---|---|\n| 1 |\n| 1 | 2 | 3 |').match(/<td/g)).toHaveLength(4);
    expect(html('cat x | grep y')).toBe('<div class="md"><p>cat x | grep y</p></div>');
    expect(splitRow('| a | |')).toEqual(['a', '']);
  });
  it('keeps numbers going over gaps and nested content', () => {
    const out = html('1. 一\n\n   ```sh\n   ls\n   ```\n\n2. 二\n   - 里\n     - 更里\n3. 三');
    expect(out.match(/<ol/g)).toHaveLength(1);
    expect(out.match(/<ul/g)).toHaveLength(2);
    expect(out).toContain('ls');
    expect(html('3. 从三开始')).toContain('<ol start="3">');
  });
  it('knows rules, tasks, quotes with lists, and longer fences', () => {
    expect(html('a\n\n---\n\nb')).toContain('<hr/>');
    expect(html('- [x] 做完\n- [ ] 没做').match(/type="checkbox"/g)).toHaveLength(2);
    expect(html('> 引用\n> - 一\n> - 二')).toMatch(/<blockquote><p>引用<\/p><ul>/);
    expect(html('````md\n```\nx\n```\n````').match(/md-codeblock/g)).toHaveLength(1);
  });
  it('marks inside marks, and what only looks like a mark', () => {
    expect(html('**装 `npm ci` 再跑**')).toContain('<strong>装 <code>npm ci</code> 再跑</strong>');
    expect(html('**完成**，~~旧~~')).toContain('<strong>完成</strong>，<del>旧</del>');
    expect(html('2*3*4 snake__case__x a_b_c **没有结尾')).toBe('<div class="md"><p>2*3*4 snake__case__x a_b_c **没有结尾</p></div>');
  });
  it('links http(s) only and never lets HTML through', () => {
    expect(html('见 https://a.example/x。')).toContain('<a href="https://a.example/x" target="_blank" rel="noopener noreferrer">https://a.example/x</a>。');
    expect(html('[点](javascript:alert(1))')).not.toContain('href');
    expect(html('<img src=x onerror=alert(1)>')).not.toContain('<img');
  });
  it('puts one line into a button, marks kept and links as text', () => {
    expect(renderToStaticMarkup(<MarkdownLine text="## **好** `a` [文档](https://a.example)" />)).toBe('<strong>好</strong> <code>a</code> <span>文档</span>');
  });
  it('is quick with text made to be slow', () => {
    const t = performance.now();
    html('**'.repeat(4000)); html('*a '.repeat(4000)); html('|'.repeat(8000) + '\n' + '|-'.repeat(4000)); html('[' .repeat(4000)); html('`a'.repeat(4000));
    expect(performance.now() - t).toBeLessThan(3000);
  });
});

let id = 0;
const ev = (kind: string, payload: Record<string, unknown> = {}) => ({ id: ++id, session_id: 's', kind, payload, created_at: 0 }) as unknown as SessionEvent;
const tool = (name: string, input: Record<string, unknown> = {}, toolUseId = `t${id + 1}`) => ev('tool_use', { name, input, toolUseId });

describe('steps between two pieces of text', () => {
  it('puts a run together and leaves text, sub-agents and questions apart', () => {
    const list = [ev('user'), ev('thinking'), tool('Bash'), ev('usage'), tool('Read'), ev('assistant'), tool('Bash'), tool('Agent'), tool('Bash')];
    const kinds = groupSteps(list, e => (e.payload as { name?: string }).name === 'Agent').map(b => b.length);
    expect(kinds).toEqual([1, 3, 1, 1, 1, 1]);
  });
  it('keeps a run whole over the note of a finished background task, not over one that failed', () => {
    const note = (level: string) => ev('system', { code: 'claude_task_notification', level });
    expect(groupSteps([tool('Bash'), note('info'), tool('Bash')], () => false)).toHaveLength(1);
    expect(groupSteps([tool('Bash'), note('warn'), tool('Bash')], () => false)).toHaveLength(3);
    expect(summarizeSteps([note('info'), note('info')], new Map()).text).toBe('后台任务已完成');
  });
  it('says what was done, counts a file once, and names the step under way', () => {
    const steps = [ev('thinking'), tool('Bash', {}, 'a'), tool('Bash', {}, 'b'), tool('Edit', { file_path: 'x' }, 'c'), tool('Edit', { file_path: 'x' }, 'd'), tool('Mystery', {}, 'e')];
    const done = new Map([['a', { isError: false }], ['b', { isError: true }], ['c', { isError: false }], ['d', { isError: false }]]);
    const sum = summarizeSteps(steps, done);
    expect(sum.text).toBe('运行 2 条命令，编辑 1 个文件，调用 1 次工具');
    expect(sum.failed).toBe(1);
    expect(sum.current).toBe(steps[5]);
  });
  it('prefers what a command is for over the command', () => {
    expect(describeTool('Bash', { command: 'ls\n -la', description: '列出文件' })).toBe('列出文件');
    expect(describeTool('Bash', { command: 'ls\n -la' })).toBe('ls -la');
  });
});
