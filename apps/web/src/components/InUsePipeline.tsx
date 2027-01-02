import { useEffect, useState } from 'react';
import { outlineText, type Pipeline, type Project } from '@relay/shared';
import { listPipelines } from '../api/flowApi';
import { useRelay } from '../store/RelayContext';
import { pipelineInUse } from '../utils/pipeline-in-use';
import { Icon } from './Icon';

/** Which pipeline a new chat of this project goes through. */
export function InUsePipeline({ project, onOpen }: { project: Project; /** Before the settings are opened. */ onOpen?: () => void }) {
  const { pipelinesVersion, openSettings } = useRelay();
  const [pipeline, setPipeline] = useState<Pipeline | null>(null);
  useEffect(() => {
    let stale = false;
    listPipelines(project.id).then(list => { if (!stale) setPipeline(pipelineInUse(list, project) ?? null); }, () => {});
    return () => { stale = true; };
  }, [project.id, project.pipeline_id, project.workflow_template, pipelinesVersion]);
  if (!pipeline) return null;
  return <button type="button" className="textbtn new-chat-pipeline" title={outlineText(pipeline)} onClick={() => { onOpen?.(); openSettings('pipelines'); }}>
    <Icon name="Workflow" size={14} />流水线：{pipeline.name}</button>;
}
