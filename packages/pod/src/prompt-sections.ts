import type {WorkspaceConfig} from '@sofa/contract';

/** Returns the sections that Pi's system prompt gets in this workspace, by the name of their tag. */
export function buildPromptSections({
  name,
  project,
  user,
  instructions,
}: WorkspaceConfig): Record<string, string> {
  const workspace = `You run in the workspace "${name}" of the project "${project}" in Sofa, which runs coding agents. You work for ${user.name}, whose email is ${user.login}.

When you take on a ticket in an issue tracker:
- Assign it to ${user.name}, whom you find by that email. If you can't find them, don't assign anyone else, and say so in the comment
- Set yourself as the delegate, if the tracker has that
- Move it to its first started status
- Comment that ${user.name} started work on it, in the Sofa workspace "${name}". Post the comment as "${user.name} (via Sofa)", if the tool lets you set a name`;
  return {
    sofa_workspace: workspace,
    ...(instructions !== null && {project_instructions: instructions}),
  };
}
