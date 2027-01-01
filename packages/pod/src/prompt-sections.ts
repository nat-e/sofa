import type {WorkspaceConfig} from '@sofa/contract';

/** Returns the sections that Pi's system prompt gets in this workspace, by the name of their tag. */
export function buildPromptSections({
  name,
  project,
  user,
  instructions,
}: WorkspaceConfig): Record<string, string> {
  const workspace = `You run in the workspace "${name}" of the project "${project}" in Sofa, which runs coding agents. You work for ${user.name}, whose email is ${user.login}.`;
  return {
    sofa_workspace: workspace,
    ...(instructions !== null && {project_instructions: instructions}),
  };
}
