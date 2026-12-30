// Treat Claude background notifications as status records. Never forward paths,
// tool IDs or the XML envelope to chat, the composer or fork prompts.
export function taskNotice(text: string) {
  const status = text.match(/<status>([^<]+)<\/status>/)?.[1];
  const message = status === 'completed' ? '后台任务已完成' : status === 'failed' ? '后台任务失败'
    : status === 'killed' || status === 'stopped' ? '后台任务已停止' : '后台任务更新';
  const summary = text.match(/<summary>([\s\S]*?)<\/summary>/)?.[1]?.trim().slice(0, 500);
  return { code: 'claude_task_notification', level: status === 'failed' ? 'warn' : 'info', message, summary };
}
