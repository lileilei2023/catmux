import type {
  Artifact,
  HealthResponse,
  InsightsToday,
  NeedsYouItem,
  Project,
  Session,
  SessionDiffResponse,
  SessionEvent,
} from '@relay/shared';
import { CACHE_TTL_1H_SEC, CACHE_TTL_5M_SEC, DEFAULT_DAILY_BUDGET_USD } from '@relay/shared';

const now = Date.now();
const minsAgo = (m: number) => now - m * 60_000;

export function createInitialMockData() {
  const projects: Project[] = [
    {
      id: 'proj_orbit',
      name: 'orbit-shop',
      cwd: '/home/dev/projects/orbit-shop',
      workflow_template: 'train',
      default_base_branch: 'main',
      pr_target_branch: 'main',
      config: {
        lintCmd: 'pnpm lint',
        typecheckCmd: 'pnpm tsc --noEmit',
        testCmd: 'pnpm vitest run',
        dailyBudgetUsd: DEFAULT_DAILY_BUDGET_USD,
      },
      created_at: minsAgo(480),
    },
    {
      id: 'proj_relay',
      name: 'relay-workbench',
      cwd: '/home/agent/work/relay',
      workflow_template: 'direct_pr',
      default_base_branch: 'main',
      pr_target_branch: 'main',
      config: {
        typecheckCmd: 'npx tsc -b',
        testCmd: 'npm test',
        dailyBudgetUsd: 15,
      },
      created_at: minsAgo(1440),
    },
  ];

  const sessions: Session[] = [
    {
      id: 'sess_128',
      project_id: 'proj_orbit',
      task_id: null,
      runner_mode: 'native',
      claude_session_id: '8a9e4c10-7b2f-4d8e-9c12-41f8e70b128a',
      parent_session_id: null,
      title: '订单列表增加退款状态',
      cwd: '/home/dev/projects/orbit-shop',
      status: 'running',
      active_subagents: 1,
      context_pct: 28,
      cache_ttl_sec: CACHE_TTL_1H_SEC,
      last_active_at: minsAgo(2),
      last_cache_hit_rate: 0.78,
      total_input_tokens: 14200,
      total_cache_read: 42600,
      total_cache_create: 4800,
      total_output_tokens: 3420,
      total_cost_usd: 1.48,
      created_at: minsAgo(26),
      updated_at: minsAgo(1),
    },
    {
      id: 'sess_127',
      project_id: 'proj_orbit',
      task_id: null,
      runner_mode: 'api_sdk',
      claude_session_id: '6c31f92a-2e1a-498b-8a01-7f1e0c55127b',
      parent_session_id: null,
      title: '优化商品搜索性能',
      cwd: '/home/dev/projects/orbit-shop/.relay/worktrees/task-127',
      status: 'needs_you',
      active_subagents: 0,
      context_pct: 19,
      cache_ttl_sec: CACHE_TTL_5M_SEC,
      last_active_at: minsAgo(1),
      last_cache_hit_rate: 0.69,
      total_input_tokens: 8400,
      total_cache_read: 19500,
      total_cache_create: 2900,
      total_output_tokens: 1920,
      total_cost_usd: 0.94,
      created_at: minsAgo(45),
      updated_at: minsAgo(1),
    },
    {
      id: 'sess_126',
      project_id: 'proj_orbit',
      task_id: null,
      runner_mode: 'native',
      claude_session_id: '2d8a14be-9f1c-4321-a488-0a99321b126c',
      parent_session_id: null,
      title: '完善登录异常提示',
      cwd: '/home/dev/projects/orbit-shop',
      status: 'needs_you',
      active_subagents: 0,
      context_pct: 14,
      cache_ttl_sec: CACHE_TTL_1H_SEC,
      last_active_at: minsAgo(18),
      last_cache_hit_rate: 0.71,
      total_input_tokens: 5200,
      total_cache_read: 11800,
      total_cache_create: 1600,
      total_output_tokens: 1210,
      total_cost_usd: 0.52,
      created_at: minsAgo(75),
      updated_at: minsAgo(18),
    },
    {
      id: 'sess_125',
      project_id: 'proj_orbit',
      task_id: null,
      runner_mode: 'native',
      claude_session_id: '5f1b77cc-1a23-4110-bc04-91cd1132125d',
      parent_session_id: null,
      title: '重构购物车数量校验',
      cwd: '/home/dev/projects/orbit-shop',
      status: 'done',
      active_subagents: 0,
      context_pct: 34,
      cache_ttl_sec: CACHE_TTL_1H_SEC,
      last_active_at: minsAgo(85),
      last_cache_hit_rate: 0.65,
      total_input_tokens: 7100,
      total_cache_read: 13400,
      total_cache_create: 2200,
      total_output_tokens: 2100,
      total_cost_usd: 0.48,
      created_at: minsAgo(120),
      updated_at: minsAgo(85),
    },
    {
      id: 'sess_relay_1',
      project_id: 'proj_relay',
      task_id: null,
      runner_mode: 'native',
      claude_session_id: 'f012bc91-4d89-42ca-92a1-7a99bb014a01',
      parent_session_id: null,
      title: '验证 JSONL 只读解析器缓存统计',
      cwd: '/home/agent/work/relay',
      status: 'idle',
      active_subagents: 0,
      context_pct: 12,
      cache_ttl_sec: CACHE_TTL_1H_SEC,
      last_active_at: minsAgo(9),
      last_cache_hit_rate: 0.81,
      total_input_tokens: 4100,
      total_cache_read: 16200,
      total_cache_create: 1500,
      total_output_tokens: 890,
      total_cost_usd: 0.34,
      created_at: minsAgo(35),
      updated_at: minsAgo(9),
    },
  ];

  const eventsBySession: Record<string, SessionEvent[]> = {
    sess_128: [
      {
        id: 1001,
        session_id: 'sess_128',
        kind: 'user',
        parent_tool_use_id: null,
        payload: {
          text: '在订单列表里展示退款状态，区分「退款中」和「已退款」。老订单没有这个字段时保持原样，补上单元测试。',
        },
        created_at: minsAgo(25),
      },
      {
        id: 1002,
        session_id: 'sess_128',
        kind: 'thinking',
        parent_tool_use_id: null,
        payload: {
          summary: '先检查订单类型定义与组件引用，确认 refundStatus 兼容性边界',
          thinking:
            '1. 查阅 src/orders/types.ts 确认 Order.refundStatus 是否为可选字段。\n2. 派出只读子代理检查 OrderStatus 与 OrderList 的调用链。\n3. 编写 refundLabel 辅助函数：processing -> 退款中、refunded -> 已退款、缺失 -> null。\n4. 补充 vitest 单元测试验证兼容老订单场景。',
        },
        created_at: minsAgo(24),
      },
      {
        id: 1003,
        session_id: 'sess_128',
        kind: 'assistant',
        parent_tool_use_id: null,
        payload: {
          text: '我会先检查订单类型和列表组件，再补齐**退款状态映射**与**老订单兼容性测试**。',
          model: 'claude-sonnet-4-6',
        },
        created_at: minsAgo(24),
      },
      {
        id: 1004,
        session_id: 'sess_128',
        kind: 'tool_use',
        parent_tool_use_id: null,
        payload: {
          toolUseId: 'tu_read_1',
          name: 'Glob',
          input: { pattern: 'src/orders/**/*.{ts,tsx}' },
        },
        created_at: minsAgo(23),
      },
      {
        id: 1005,
        session_id: 'sess_128',
        kind: 'tool_result',
        parent_tool_use_id: null,
        payload: {
          toolUseId: 'tu_read_1',
          name: 'Glob',
          content:
            'src/orders/types.ts\nsrc/orders/labels.ts\nsrc/orders/OrderStatus.tsx\nsrc/orders/labels.test.ts\nsrc/orders/OrderList.tsx',
        },
        created_at: minsAgo(23),
      },
      {
        id: 1006,
        session_id: 'sess_128',
        kind: 'tool_use',
        parent_tool_use_id: null,
        payload: {
          toolUseId: 'tu_agent_refund',
          name: 'Agent',
          input: {
            description: '分析退款字段与组件引用',
            subagent_type: 'Explore',
            prompt: '检查 Order.refundStatus 类型和所有引用 orderLabel 的组件。',
          },
        },
        created_at: minsAgo(22),
      },
      {
        id: 1007,
        session_id: 'sess_128',
        kind: 'subagent',
        parent_tool_use_id: 'tu_agent_refund',
        payload: {
          agentId: 'sub_01',
          parentToolUseId: 'tu_agent_refund',
          agentType: 'Explore',
          description: '只读调研 src/orders 退款字段与组件调用',
          state: 'started',
        },
        created_at: minsAgo(22),
      },
      {
        id: 1008,
        session_id: 'sess_128',
        kind: 'tool_use',
        parent_tool_use_id: 'tu_agent_refund',
        payload: {
          toolUseId: 'tu_sub_read_1',
          name: 'Read',
          input: { file_path: 'src/orders/types.ts' },
        },
        created_at: minsAgo(21),
      },
      {
        id: 1009,
        session_id: 'sess_128',
        kind: 'tool_result',
        parent_tool_use_id: 'tu_agent_refund',
        payload: {
          toolUseId: 'tu_sub_read_1',
          name: 'Read',
          content:
            "export interface Order {\n  id: string;\n  status: string;\n  refundStatus?: 'processing' | 'refunded';\n}",
        },
        created_at: minsAgo(21),
      },
      {
        id: 1010,
        session_id: 'sess_128',
        kind: 'assistant',
        parent_tool_use_id: 'tu_agent_refund',
        payload: {
          text: '确认 `refundStatus` 为可选字段（`processing | refunded`），`OrderStatus.tsx` 是唯一展示入口。',
        },
        created_at: minsAgo(20),
      },
      {
        id: 1011,
        session_id: 'sess_128',
        kind: 'subagent',
        parent_tool_use_id: 'tu_agent_refund',
        payload: {
          agentId: 'sub_01',
          parentToolUseId: 'tu_agent_refund',
          agentType: 'Explore',
          description: '只读调研完成',
          state: 'completed',
          summary: '只读调研完成 · 3 次工具调用，确认缺失字段需回退 order.status',
        },
        created_at: minsAgo(20),
      },
      {
        id: 1012,
        session_id: 'sess_128',
        kind: 'tool_result',
        parent_tool_use_id: null,
        payload: {
          toolUseId: 'tu_agent_refund',
          name: 'Agent',
          content: 'refundStatus 为可选字段，缺失时需沿用 order.status。',
        },
        created_at: minsAgo(20),
      },
      {
        id: 1013,
        session_id: 'sess_128',
        kind: 'tool_use',
        parent_tool_use_id: null,
        payload: {
          toolUseId: 'tu_edit_labels',
          name: 'Edit',
          input: {
            file_path: 'src/orders/labels.ts',
            old_string: 'export function orderLabel(order: Order) {\n  return order.status\n}',
            new_string:
              "export function refundLabel(\n  status?: Order['refundStatus']\n): string | null {\n  switch (status) {\n    case 'processing':\n      return '退款中'\n    case 'refunded':\n      return '已退款'\n    default:\n      return null\n  }\n}\n\nexport function orderLabel(order: Order) {\n  return refundLabel(order.refundStatus)\n    ?? order.status\n}",
          },
        },
        created_at: minsAgo(15),
      },
      {
        id: 1014,
        session_id: 'sess_128',
        kind: 'tool_result',
        parent_tool_use_id: null,
        payload: {
          toolUseId: 'tu_edit_labels',
          name: 'Edit',
          content: 'Updated src/orders/labels.ts (+15 -1)',
        },
        created_at: minsAgo(15),
      },
      {
        id: 1015,
        session_id: 'sess_128',
        kind: 'assistant',
        parent_tool_use_id: null,
        payload: {
          text: '已完成 `refundLabel` 映射与 `OrderStatus.tsx` 标签接入，并补充了 `labels.test.ts` 的 3 条单元测试：\n\n- `processing` → 显示「退款中」\n- `refunded` → 显示「已退款」\n- 缺失 `refundStatus` → 返回 `null` 并无缝回退到原 `order.status`\n\n```ts\nconst text = refundLabel(order.refundStatus)\nif (!text) return <Badge>{order.status}</Badge>\nreturn <Badge tone="info">{text}</Badge>\n```\n\n正在复核边界用例并等待测试输出。',
        },
        created_at: minsAgo(2),
      },
      {
        id: 1016,
        session_id: 'sess_128',
        kind: 'gate',
        parent_tool_use_id: null,
        payload: {
          report: {
            passed: true,
            checkedAt: minsAgo(1),
            checks: [
              {
                checkId: 'scope',
                label: '变更范围',
                status: 'pass',
                durationMs: 112,
                summary: '3 个文件均在允许工作区内，无凭据或大文件误提交',
              },
              {
                checkId: 'static_anti_gaming',
                label: '静态与反作弊',
                status: 'pass',
                durationMs: 420,
                summary: '0 skip/xfail 注入，Lint 0 errors',
              },
              {
                checkId: 'typecheck',
                label: '类型检查',
                status: 'pass',
                durationMs: 1840,
                summary: 'pnpm tsc --noEmit · exit 0',
              },
              {
                checkId: 'test',
                label: '单元测试',
                status: 'pass',
                durationMs: 2310,
                summary: 'pnpm vitest run · 12 passed, 0 failed',
              },
            ],
          },
        },
        created_at: minsAgo(1),
      },
    ],
    sess_127: [
      {
        id: 2001,
        session_id: 'sess_127',
        kind: 'user',
        parent_tool_use_id: null,
        payload: { text: '优化商品搜索的请求防抖频率，并运行本地性能测试对比延迟。' },
        created_at: minsAgo(44),
      },
      {
        id: 2002,
        session_id: 'sess_127',
        kind: 'assistant',
        parent_tool_use_id: null,
        payload: {
          text: '已将搜索防抖阈值从 `300ms` 调整为 `180ms` 并添加请求取消（`AbortController`）。接下来需要运行性能测试命令来收集基准指标，请授权执行。',
        },
        created_at: minsAgo(2),
      },
    ],
    sess_126: [
      {
        id: 3001,
        session_id: 'sess_126',
        kind: 'user',
        parent_tool_use_id: null,
        payload: { text: '登录失败时给用户更清晰的提示，避免笼统地显示“请求失败”。' },
        created_at: minsAgo(74),
      },
      {
        id: 3002,
        session_id: 'sess_126',
        kind: 'assistant',
        parent_tool_use_id: null,
        payload: {
          text: '检查了 `src/auth/LoginForm.tsx` 的错误处理逻辑，有一处交互细节需要你确认后再继续修改。',
        },
        created_at: minsAgo(18),
      },
    ],
    sess_125: [
      {
        id: 4001,
        session_id: 'sess_125',
        kind: 'user',
        parent_tool_use_id: null,
        payload: { text: '统一处理购物车数量上限（99 件），补充边界用例。' },
        created_at: minsAgo(118),
      },
      {
        id: 4002,
        session_id: 'sess_125',
        kind: 'assistant',
        parent_tool_use_id: null,
        payload: {
          text: '已统一抽离 `clampCartQuantity(n, max = 99)` 并覆盖负数、小数与超上限场景，全部测试已通过，等待你的最终验收。',
        },
        created_at: minsAgo(85),
      },
    ],
    sess_relay_1: [
      {
        id: 5001,
        session_id: 'sess_relay_1',
        kind: 'user',
        parent_tool_use_id: null,
        payload: { text: '确认 JSONL 只读观察器能够正确解析 ephemeral_1h_input_tokens。' },
        created_at: minsAgo(34),
      },
      {
        id: 5002,
        session_id: 'sess_relay_1',
        kind: 'assistant',
        parent_tool_use_id: null,
        payload: {
          text: '已核对 `packages/shared/src/types.ts` 中的 `computeCacheWarmth`：`cache_ttl_sec >= 3600` 时判定为 `1h` 绿灯窗口，命中率按 `cacheRead / (input + cacheRead + cacheCreate)` 计算。',
        },
        created_at: minsAgo(9),
      },
    ],
  };

  const needsYou: NeedsYouItem[] = [
    {
      id: 'ny_127_perm',
      session_id: 'sess_127',
      task_id: null,
      kind: 'permission',
      title: '允许执行本地性能测试命令吗？',
      payload: {
        toolName: 'Bash',
        command: 'pnpm test:perf --filter search',
        cwd: '/home/dev/projects/orbit-shop/.relay/worktrees/task-127',
        reason: '需要在隔离工作区执行搜索防抖性能基准测试，该授权仅对本次命令有效。',
      },
      status: 'pending',
      resolution: null,
      created_at: minsAgo(2),
      resolved_at: null,
    },
    {
      id: 'ny_126_q',
      session_id: 'sess_126',
      task_id: null,
      kind: 'question',
      title: '登录失败时希望保留哪些表单字段？',
      payload: {
        question: '当后端返回 401 密码错误时，登录表单应如何处理已有输入？',
        options: ['保留账号，清空密码', '清空全部输入', '仅显示错误信息不清空'],
      },
      status: 'pending',
      resolution: null,
      created_at: minsAgo(18),
      resolved_at: null,
    },
    {
      id: 'ny_125_rev',
      session_id: 'sess_125',
      task_id: null,
      kind: 'review',
      title: '重构购物车数量校验 · 等待验收',
      payload: {
        summary: '已修改 2 个文件，4/4 必测项全部通过，候选提交保存在本地工作区。',
        branch: 'refactor/cart',
        filesChanged: 2,
      },
      status: 'pending',
      resolution: null,
      created_at: minsAgo(84),
      resolved_at: null,
    },
  ];

  const artifactsBySession: Record<string, Artifact[]> = {
    sess_128: [
      {
        id: 1,
        session_id: 'sess_128',
        task_id: null,
        kind: 'plan',
        path_or_ref: 'plan://sess_128',
        summary: '1. 添加 refundLabel 映射 · 2. 接入 OrderStatus 标签 · 3. 补齐老订单回归单测',
        meta: {},
        created_at: minsAgo(22),
      },
      {
        id: 2,
        session_id: 'sess_128',
        task_id: null,
        kind: 'file_edit',
        path_or_ref: 'src/orders/labels.ts',
        summary: '新增 refundLabel 与 orderLabel 回退逻辑 (+15 -1)',
        meta: { additions: 15, deletions: 1 },
        created_at: minsAgo(15),
      },
      {
        id: 3,
        session_id: 'sess_128',
        task_id: null,
        kind: 'file_edit',
        path_or_ref: 'src/orders/OrderStatus.tsx',
        summary: '订单状态徽章支持展示退款进度 (+6 -2)',
        meta: { additions: 6, deletions: 2 },
        created_at: minsAgo(10),
      },
      {
        id: 4,
        session_id: 'sess_128',
        task_id: null,
        kind: 'file_create',
        path_or_ref: 'src/orders/labels.test.ts',
        summary: '覆盖退款中、已退款、兼容老订单 3 项单元测试 (+13 -0)',
        meta: { additions: 13, deletions: 0 },
        created_at: minsAgo(6),
      },
      {
        id: 5,
        session_id: 'sess_128',
        task_id: null,
        kind: 'gate_report',
        path_or_ref: 'gate://sess_128/latest',
        summary: '4/4 项 0-Token 确定性验证全部通过',
        meta: { passed: true },
        created_at: minsAgo(1),
      },
    ],
    sess_127: [
      {
        id: 6,
        session_id: 'sess_127',
        task_id: null,
        kind: 'file_edit',
        path_or_ref: 'src/search/useSearch.ts',
        summary: '优化防抖间隔至 180ms 并接入 AbortController',
        meta: { additions: 9, deletions: 4 },
        created_at: minsAgo(5),
      },
    ],
  };

  const diffBySession: Record<string, SessionDiffResponse> = {
    sess_128: {
      sessionId: 'sess_128',
      branch: 'feat/refund-status',
      baseRef: 'main',
      totalAdditions: 34,
      totalDeletions: 3,
      files: [
        {
          path: 'src/orders/labels.ts',
          status: 'modified',
          additions: 15,
          deletions: 1,
          patch: `@@ -1,5 +1,19 @@
 import type { Order } from './types'
 
+export function refundLabel(
+  status?: Order['refundStatus']
+): string | null {
+  switch (status) {
+    case 'processing':
+      return '退款中'
+    case 'refunded':
+      return '已退款'
+    default:
+      return null
+  }
+}
+
 export function orderLabel(order: Order) {
-  return order.status
+  return refundLabel(order.refundStatus)
+    ?? order.status
 }`,
        },
        {
          path: 'src/orders/OrderStatus.tsx',
          status: 'modified',
          additions: 6,
          deletions: 2,
          patch: `@@ -1,7 +1,11 @@
 import { Badge } from '@/ui'
-import { orderLabel } from './labels'
+import { refundLabel } from './labels'
 
 export function OrderStatus({ order }) {
-  return <Badge>{orderLabel(order)}</Badge>
+  const text = refundLabel(order.refundStatus)
+  if (!text) {
+    return <Badge>{order.status}</Badge>
+  }
+  return <Badge tone="info">{text}</Badge>
 }`,
        },
        {
          path: 'src/orders/labels.test.ts',
          status: 'added',
          additions: 13,
          deletions: 0,
          patch: `@@ -0,0 +1,13 @@
+import { describe, it, expect } from 'vitest'
+import { refundLabel } from './labels'
+
+describe('refundLabel', () => {
+  it('显示退款进度', () => {
+    expect(refundLabel('processing')).toBe('退款中')
+    expect(refundLabel('refunded')).toBe('已退款')
+  })
+  it('兼容老订单', () => {
+    expect(refundLabel()).toBeNull()
+  })
+})`,
        },
      ],
    },
    sess_127: {
      sessionId: 'sess_127',
      branch: 'perf/search',
      baseRef: 'main',
      totalAdditions: 9,
      totalDeletions: 4,
      files: [
        {
          path: 'src/search/useSearch.ts',
          status: 'modified',
          additions: 9,
          deletions: 4,
          patch: `@@ -4,10 +4,15 @@
-export const SEARCH_DEBOUNCE_MS = 300
+export const SEARCH_DEBOUNCE_MS = 180
 
 export function fetchSearch(query: string, signal?: AbortSignal) {
-  return fetch(\`/api/search?q=\${encodeURIComponent(query)}\`)
+  return fetch(\`/api/search?q=\${encodeURIComponent(query)}\`, {
+    signal,
+  })
 }`,
        },
      ],
    },
  };

  const filesContent: Record<string, string> = {
    'src/orders/labels.ts': `import type { Order } from './types'

export function refundLabel(
  status?: Order['refundStatus']
): string | null {
  switch (status) {
    case 'processing':
      return '退款中'
    case 'refunded':
      return '已退款'
    default:
      return null
  }
}

export function orderLabel(order: Order) {
  return refundLabel(order.refundStatus)
    ?? order.status
}
`,
    'src/orders/OrderStatus.tsx': `import { Badge } from '@/ui'
import { refundLabel } from './labels'

export function OrderStatus({ order }: { order: { status: string; refundStatus?: 'processing' | 'refunded' } }) {
  const text = refundLabel(order.refundStatus)
  if (!text) {
    return <Badge>{order.status}</Badge>
  }
  return <Badge tone="info">{text}</Badge>
}
`,
    'src/orders/labels.test.ts': `import { describe, it, expect } from 'vitest'
import { refundLabel } from './labels'

describe('refundLabel', () => {
  it('显示退款进度', () => {
    expect(refundLabel('processing')).toBe('退款中')
    expect(refundLabel('refunded')).toBe('已退款')
  })
  it('兼容老订单', () => {
    expect(refundLabel()).toBeNull()
  })
})
`,
    'src/search/useSearch.ts': `export const SEARCH_DEBOUNCE_MS = 180

export function fetchSearch(query: string, signal?: AbortSignal) {
  return fetch(\`/api/search?q=\${encodeURIComponent(query)}\`, {
    signal,
  })
}
`,
  };

  const terminalBySession: Record<string, string> = {
    sess_128:
      '\x1b[36m[relay-pty]\x1b[0m Attached to native claude CLI (session \x1b[1m8a9e4c10-7b2f-4d8e-9c12-41f8e70b128a\x1b[0m)\n' +
      '\x1b[90m$ claude --session-id 8a9e4c10-7b2f-4d8e-9c12-41f8e70b128a\x1b[0m\n' +
      '\x1b[32m✓\x1b[0m Read src/orders/types.ts\n' +
      '\x1b[35m↳ Subagent (Explore)\x1b[0m analyzed 5 files in src/orders/\n' +
      '\x1b[32m✓\x1b[0m Edit src/orders/labels.ts (+15 -1)\n' +
      '\x1b[32m✓\x1b[0m Edit src/orders/OrderStatus.tsx (+6 -2)\n' +
      '\x1b[32m✓\x1b[0m Write src/orders/labels.test.ts (+13 -0)\n' +
      '\x1b[33m›\x1b[0m Waiting for next turn or interactive input...\n',
    sess_127:
      '\x1b[36m[api-sdk]\x1b[0m Engine B structured session (no PTY attached; approvals handled via Needs You card)\n',
  };

  const insights: InsightsToday = {
    date: new Date().toISOString().slice(0, 10),
    estimatedCostUsd: 3.42,
    dailyBudgetUsd: DEFAULT_DAILY_BUDGET_USD,
    totalTokens: 86400,
    inputTokens: 39000,
    outputTokens: 9540,
    cacheReadTokens: 103500,
    cacheCreateTokens: 13000,
    cacheHitRate: 0.72,
    sessionCount: 5,
    activeSubagents: 1,
    breakdown: {
      mainSessionTokens: 58600,
      subagentTokens: 17400,
      repairTokens: 10400,
      workbenchDispatchTokens: 0,
    },
  };

  const health: HealthResponse = {
    ok: true,
    version: '0.1.0-m1',
    pid: 48740,
    startedAt: minsAgo(180),
    hookEndpoint: 'http://127.0.0.1:48740/api/hooks/claude',
    runners: [
      {
        mode: 'native',
        name: '引擎 A · NativeCliObserverRunner',
        available: true,
        supportsUnattended: false,
        complianceLabel: '订阅安全 · 本机原生 claude CLI',
      },
      {
        mode: 'api_sdk',
        name: '引擎 B · ApiSdkRunner',
        available: false,
        supportsUnattended: true,
        complianceLabel: 'API Key / 云凭据专属（严禁 OAuth 回退）',
        reason: '未检测到 ANTHROPIC_API_KEY 环境变量（配置后解锁 M3 无人值守队列与定时自动化）',
      },
    ],
  };

  return {
    projects,
    sessions,
    eventsBySession,
    needsYou,
    artifactsBySession,
    diffBySession,
    filesContent,
    terminalBySession,
    insights,
    health,
  };
}
