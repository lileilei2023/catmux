import { useMemo } from 'react';
import { fileReference } from '@relay/shared';
import { useRelay } from '../store/RelayContext';
import type { MarkdownFiles } from './MarkdownBlock';

export function useChatFiles(sessionId?: string | null): MarkdownFiles | undefined {
  const { openFilePreview, artifactsBySession, sessions } = useRelay();
  const artifacts = sessionId ? artifactsBySession?.[sessionId] : undefined;
  const cwd = sessions?.find(s => s.id === sessionId)?.cwd;
  return useMemo(() => sessionId ? {
    autoLink: true,
    image: () => null,
    link: target => {
      const file = fileReference(target);
      if (!file) return null;
      const ref = file.startsWith((cwd ?? '') + '/') ? file.slice((cwd ?? '').length + 1) : file.replace(/^\.\//, '');
      const artifact = artifacts?.find(a => a.path_or_ref === file || a.path_or_ref === ref);
      return () => void openFilePreview(sessionId, file, 'sessions', undefined,
        artifact && artifact.meta.preview_ref === artifact.path_or_ref ? artifact.id : undefined);
    },
  } : undefined, [sessionId, artifacts, cwd, openFilePreview]);
}
