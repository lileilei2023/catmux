import { pipelineIdForTemplate, type Pipeline, type Project } from '@relay/shared';

/** The one a project goes by, the same everywhere it is shown. A deleted choice falls back to its template, as the server does. */
export const pipelineInUse = (list: Pipeline[], project: Pick<Project, 'pipeline_id' | 'workflow_template'>): Pipeline | undefined =>
  list.find(p => p.id === project.pipeline_id) ?? list.find(p => p.id === pipelineIdForTemplate(project.workflow_template));
