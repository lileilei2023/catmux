import { useMemo } from 'react';
import { fileReference, mediaKind } from '@relay/shared';
import { useRelay } from '../store/RelayContext';
import type { MarkdownFiles } from './MarkdownBlock';
import { MediaCard } from './MediaCard';

export function useChatFiles(sessionId?: string | null): MarkdownFiles | undefined {
  const { openFilePreview, artifactsBySession, sessions } = useRelay();
  const artifacts = sessionId ? artifactsBySession?.[sessionId] : undefined;
  const cwd = sessions?.find(s => s.id === sessionId)?.cwd;
  return useMemo(() => {
    if (!sessionId) return;
    const find = (file: string) => {
      const ref = file.startsWith((cwd ?? '') + '/') ? file.slice((cwd ?? '').length + 1) : file.replace(/^\.\//, '');
      const artifact = artifacts?.find(a => a.path_or_ref === file || a.path_or_ref === ref);
      return artifact && artifact.meta.preview_ref === artifact.path_or_ref ? artifact.id : undefined;
    };
    return {
      autoLink: true,
      image: () => null,
      media: (file: string) => mediaKind(file) ? <MediaCard key={file} session={sessionId} file={file} artifact={find(file)} /> : null,
      link: (target: string) => {
        const file = fileReference(target);
        if (!file) return null;
        return () => void openFilePreview(sessionId, file, 'sessions', undefined, find(file));
      },
    };
  }, [sessionId, artifacts, cwd, openFilePreview]);
}
