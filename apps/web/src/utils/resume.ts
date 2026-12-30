import type { RemoteHost, Session } from '@relay/shared';
import { buildResumeCommand } from '../components/ModelEffortPicker';

/** What to type in a terminal on this computer to go on with a chat; null before it has begun. */
export function resumeCommand(session: Session, hosts: RemoteHost[]): string | null {
  const cmd = buildResumeCommand(session.agent_cli, session.claude_session_id)?.cmd;
  if (!cmd) return null;
  const host = hosts.find(h => h.id === session.remote_host_id);
  return host ? `ssh -t${host.port && host.port !== 22 ? ` -p ${host.port}` : ''} ${host.username}@${host.host} 'cd ${session.cwd} && ${cmd}'` : cmd;
}
